import { ByteReader } from './bytes.js';
import { LanguageMatrixError, type LanguageFact, type LanguageFinding } from './types.js';

export interface PythonCodeObject {
  name: string;
  qualname: string | null;
  filename: string | null;
  argCount: number;
  posOnlyArgCount: number;
  kwOnlyArgCount: number;
  flags: number;
  /** `optimized`, `newlocals`, `varargs`, `varkeywords`, `nested`, `generator`, `coroutine`, `async-generator`, `future-annotations`. */
  flagNames: string[];
  constsCount: number;
  namesCount: number;
  /** `co_localsplusnames` in 3.11+, `co_varnames` before that. */
  localsCount: number;
  firstLine: number;
  codeLength: number;
  /** Names of nested code objects found in the consts tuple. */
  nestedCode: string[];
  /** True when the consts tuple contains objects this parser does not model. */
  hasUnmodelledConsts: boolean;
}

export interface PythonBytecodeProfile {
  isPythonBytecode: boolean;
  magic: number;
  /** CPython release the magic maps to, or null when the magic is unknown to this build. */
  cpythonVersion: string | null;
  hashBased: boolean;
  checkSource: boolean;
  sourceTimestamp: number | null;
  sourceSize: number | null;
  sourceHash: string | null;
  root: PythonCodeObject | null;
  codeObjectCount: number;
  facts: LanguageFact[];
  findings: LanguageFinding[];
  limitations: string[];
  truncated: boolean;
}

const CODE_FLAG_NAMES: ReadonlyArray<[number, string]> = Object.freeze([
  [0x00000001, 'optimized'], [0x00000002, 'newlocals'], [0x00000004, 'varargs'], [0x00000008, 'varkeywords'],
  [0x00000010, 'nested'], [0x00000020, 'generator'], [0x00000040, 'nofree'], [0x00000080, 'coroutine'],
  [0x00000100, 'iterable-coroutine'], [0x00000200, 'async-generator'], [0x00000400, 'future-annotations'],
]);

/**
 * CPython magic numbers this parser knows. The table is hard-coded on purpose: an unknown magic
 * must be reported as unknown, never guessed from the interpreter running the analysis.
 */
const KNOWN_MAGIC: Readonly<Record<number, string>> = Object.freeze({
  3379: '3.8', 3394: '3.9', 3439: '3.10', 3495: '3.11', 3531: '3.12', 3571: '3.13',
});

/** Marshal type markers. */
const MARKERS: Readonly<Record<string, string>> = Object.freeze({
  c: 'code', s: 'bytes', t: 'interned', u: 'unicode', a: 'ascii', A: 'ascii-interned',
  z: 'short-ascii', Z: 'short-ascii-interned', i: 'int32', I: 'int64', f: 'float', g: 'binary-float',
  x: 'complex', y: 'binary-complex', N: 'none', '0': 'null', T: 'true', F: 'false', S: 'stop-iteration',
  '.': 'ellipsis', '(': 'tuple', ')': 'small-tuple', '[': 'list', '{': 'dict', '<': 'set', '>': 'frozenset', r: 'ref',
});
const INLINE_STRING = new Set(['bytes', 'unicode', 'interned', 'ascii', 'ascii-interned']);
const SHORT_STRING = new Set(['short-ascii', 'short-ascii-interned']);

function flagNames(flags: number): string[] {
  return CODE_FLAG_NAMES.filter(([bit]) => (flags & bit) !== 0).map(([, name]) => name);
}

/**
 * Read marshalled objects, recording code objects.
 *
 * The 3.13 code object layout is:
 *   argcount, posonlyargcount, kwonlyargcount, stacksize, flags, co_code, co_consts,
 *   co_names, co_localsplusnames, co_localspluskinds, co_filename, co_name, co_qualname,
 *   co_firstlineno, co_linetable, co_exceptiontable
 *
 * Type markers carry FLAG_REF (0x80). The reference table is maintained so `r` markers resolve to
 * previously interned strings and tuples; a reference that cannot be resolved stays `null` rather
 * than being fabricated.
 */
class MarshalReader {
  codeObjects: PythonCodeObject[] = [];
  hasUnmodelled = false;
  truncated = false;
  /** References that pointed at an empty or unreserved slot. */
  unresolvedReferences = 0;
  /**
   * CPython's `r_ref` table, 1-based: `TYPE_REF n` addresses the n-th object whose marker carried
   * FLAG_REF. Two verified facts shape this (CPython 3.13):
   *   - `co_code` is read with `r_string`, so it never takes a slot even though its marker has
   *     FLAG_REF set; counting it shifts every later reference by one.
   *   - Containers without FLAG_REF (`co_consts`, `co_names` when unflagged) take no slot, but a
   *     flagged container such as `co_localsplusnames` does.
   */
  private readonly references: Array<unknown> = [];

  constructor(private readonly reader: ByteReader, private readonly limits: { maxObjects: number; maxDepth: number }) {}

  /**
   * Read a marker and, when it carries FLAG_REF, reserve the 1-based slot its value will land in.
   * `refSlot` is null for the code object's own fixed fields that CPython reads with `r_*`
   * primitives; those must not consume a slot.
   */
  private tag(refSlot: { index: number } | null = { index: -1 }): { kind: string; slot: number } {
    const raw = this.reader.u8();
    const kind = MARKERS[String.fromCharCode(raw & 0x7f)];
    if (!kind) throw new LanguageMatrixError(`Unknown marshal type marker 0x${raw.toString(16)}`, 'MALFORMED');
    let slot = -1;
    // TYPE_CODE always occupies a slot: CPython registers code objects in the reference table
    // whether or not the writer set FLAG_REF on the marker.
    if (refSlot && ((raw & 0x80) !== 0 || kind === 'code')) { refSlot.index = this.references.length + 1; this.references.push(null); slot = this.references.length - 1; }
    return { kind, slot };
  }

  private fill(slot: number, value: unknown): void { if (slot >= 0) this.references[slot] = value; }

  /**
   * Resolve a `TYPE_REF` index. CPython's reference table is filled lazily as objects complete,
   * so an index may legitimately point at a slot that is still null, and a stream may reference a
   * slot the reader has not reserved. Both cases resolve to `null` and are counted, never guessed.
   */
  private resolveRef(index: number): unknown {
    if (index < 1 || index > this.references.length) { this.unresolvedReferences++; return null; }
    const value = this.references[index - 1];
    if (value === null || value === undefined) this.unresolvedReferences++;
    return value ?? null;
  }

  /** Read one object of any supported type. Code objects are recorded, not skipped. */
  read(depth: number): void { void this.readValue(depth); }

  /**
   * Read one object and return a structural value. Every marker is consumed exactly once on a
   * single code path, so the reference table stays in step with the stream.
   */
  private readValue(depth: number): unknown {
    if (depth > this.limits.maxDepth || this.codeObjects.length >= this.limits.maxObjects) { this.truncated = true; return null; }
    const { kind, slot } = this.tag();
    switch (kind) {
      case 'code': {
        // Reserve the parent slot before descending so parents precede children in the inventory.
        const placeholder: PythonCodeObject = {
          name: '<pending>', qualname: null, filename: null, argCount: 0, posOnlyArgCount: 0, kwOnlyArgCount: 0,
          flags: 0, flagNames: [], constsCount: 0, namesCount: 0, localsCount: 0, firstLine: 0, codeLength: 0,
          nestedCode: [], hasUnmodelledConsts: false,
        };
        this.codeObjects.push(placeholder);
        this.readCode(depth, placeholder);
        this.fill(slot, { code: placeholder.name });
        return { code: placeholder.name };
      }
      case 'null': case 'none': case 'stop-iteration': case 'ellipsis': case 'true': case 'false': return null;
      case 'int32': return this.reader.i32();
      case 'int64': this.reader.take(8); return null;
      case 'float': { const length = this.reader.u8(); this.reader.take(length); return null; }
      case 'binary-float': this.reader.take(8); return null;
      case 'complex': { const length = this.reader.u8(); this.reader.take(length); this.reader.take(1); const imagLength = this.reader.u8(); this.reader.take(imagLength); return null; }
      case 'binary-complex': this.reader.take(16); return null;
      case 'bytes': case 'unicode': case 'interned': case 'ascii': case 'ascii-interned': {
        const value = this.readLongString(kind);
        this.fill(slot, value);
        return value;
      }
      case 'short-ascii': case 'short-ascii-interned': {
        const value = this.reader.take(this.reader.u8()).toString('utf8');
        this.fill(slot, value);
        return value;
      }
      case 'ref': return this.resolveRef(this.reader.u32());
      case 'tuple': case 'list': case 'set': case 'frozenset': {
        const count = this.reader.u32();
        if (count > this.reader.remaining()) throw new LanguageMatrixError(`${kind} declares ${count} items beyond the input`, 'MALFORMED');
        const items: unknown[] = [];
        for (let index = 0; index < count; index++) items.push(this.readValue(depth + 1));
        this.fill(slot, items);
        return items;
      }
      case 'small-tuple': {
        const count = this.reader.u8();
        if (count > this.reader.remaining()) throw new LanguageMatrixError(`small-tuple declares ${count} items beyond the input`, 'MALFORMED');
        const items: unknown[] = [];
        for (let index = 0; index < count; index++) items.push(this.readValue(depth + 1));
        this.fill(slot, items);
        return items;
      }
      case 'dict': {
        const count = this.reader.u32();
        if (count > this.reader.remaining()) throw new LanguageMatrixError(`dict declares ${count} pairs beyond the input`, 'MALFORMED');
        for (let index = 0; index < count; index++) { this.readValue(depth + 1); this.readValue(depth + 1); }
        return null;
      }
      default: this.hasUnmodelled = true; return null;
    }
  }

  private readLongString(kind: string): string {
    const length = this.reader.u32();
    if (length > this.reader.remaining()) throw new LanguageMatrixError(`${kind} declares ${length} bytes beyond the input`, 'MALFORMED');
    return this.reader.take(length).toString('utf8');
  }

  /** Read a name-ish field, which may be a ref marker rather than an inline string. */
  private readNameLike(): string | null {
    const { kind, slot } = this.tag();
    if (SHORT_STRING.has(kind)) {
      const value = this.reader.take(this.reader.u8()).toString('utf8');
      this.fill(slot, value);
      return value;
    }
    if (INLINE_STRING.has(kind)) {
      const value = this.readLongString(kind);
      this.fill(slot, value);
      return value;
    }
    if (kind === 'ref') {
      const value = this.resolveRef(this.reader.u32());
      return typeof value === 'string' ? value : null;
    }
    if (kind === 'none' || kind === 'null') return null;
    throw new LanguageMatrixError(`Unexpected name marker ${kind}`, 'MALFORMED');
  }

  /**
   * Read a tuple of names. The tuple itself may be a `ref` to a previously interned tuple, which
   * is how 3.13 shares `co_names` between code objects.
   */
  /** Read a name field without reserving a reference-table slot. */
  private readNameWithoutSlot(): string | null {
    const raw = this.reader.u8();
    const kind = MARKERS[String.fromCharCode(raw & 0x7f)];
    if (kind && SHORT_STRING.has(kind)) return this.reader.take(this.reader.u8()).toString('utf8');
    if (kind && INLINE_STRING.has(kind)) return this.readLongString(kind);
    if (kind === 'ref') { const value = this.resolveRef(this.reader.u32()); return typeof value === 'string' ? value : null; }
    if (kind === 'none' || kind === 'null') return null;
    throw new LanguageMatrixError(`Unexpected name marker ${kind ?? raw}`, 'MALFORMED');
  }

  /** Read a name tuple without reserving a reference-table slot. */
  private readNameTupleWithoutSlot(): number {
    const raw = this.reader.u8();
    const kind = MARKERS[String.fromCharCode(raw & 0x7f)];
    if (kind === 'ref') { const value = this.resolveRef(this.reader.u32()); return Array.isArray(value) ? value.length : 0; }
    if (kind === 'small-tuple' || kind === 'tuple') {
      const count = kind === 'small-tuple' ? this.reader.u8() : this.reader.u32();
      for (let index = 0; index < count; index++) this.readNameLike();
      return count;
    }
    if (kind === 'none' || kind === 'null') return 0;
    if (kind && SHORT_STRING.has(kind)) { this.reader.take(this.reader.u8()); return 0; }
    if (kind === 'bytes') { this.readLongString('bytes'); return 0; }
    throw new LanguageMatrixError(`Expected a name tuple, found ${kind ?? raw}`, 'MALFORMED');
  }

  private readNameTuple(): number {
    const { kind, slot } = this.tag();
    if (kind === 'ref') {
      const value = this.resolveRef(this.reader.u32());
      return Array.isArray(value) ? value.length : 0;
    }
    if (kind === 'small-tuple' || kind === 'tuple') {
      const count = kind === 'small-tuple' ? this.reader.u8() : this.reader.u32();
      const names: string[] = [];
      for (let index = 0; index < count; index++) { const name = this.readNameLike(); if (name !== null) names.push(name); }
      this.fill(slot, names);
      return count;
    }
    if (kind === 'short-ascii' || kind === 'short-ascii-interned' || kind === 'bytes') {
      // A zero-length names field can be encoded as an empty string rather than a tuple.
      const value = kind === 'bytes' ? this.readLongString(kind) : this.reader.take(this.reader.u8()).toString('utf8');
      this.fill(slot, value);
      return 0;
    }
    if (kind === 'none' || kind === 'null') return 0;
    throw new LanguageMatrixError(`Expected a name tuple, found ${kind}`, 'MALFORMED');
  }

  /**
   * Read a raw bytes field. These are read with `r_string`/`r_byte` in CPython, so they consume
   * no reference-table slot — reading them through `tag()` would shift every later `TYPE_REF`.
   */
  private readBytesField(field: string, takesSlot: boolean): number {
    const raw = this.reader.u8();
    const kind = MARKERS[String.fromCharCode(raw & 0x7f)];
    let slot = -1;
    if ((raw & 0x80) !== 0 && takesSlot) { slot = this.references.length; this.references.push(null); }
    if (kind === 'ref') { this.resolveRef(this.reader.u32()); return 0; }
    if (kind !== 'bytes') throw new LanguageMatrixError(`Expected ${field} bytes, found ${kind ?? raw}`, 'MALFORMED');
    const length = this.reader.u32();
    if (length > this.reader.remaining()) throw new LanguageMatrixError(`${field} declares ${length} bytes beyond the input`, 'MALFORMED');
    this.reader.take(length);
    // The slot must be filled, otherwise a later TYPE_REF pointing at this field resolves to
    // nothing — which is how co_exceptiontable's shared empty-bytes reference is read.
    if (slot >= 0) this.references[slot] = { field, length };
    return length;
  }

  private readCode(depth: number, target: PythonCodeObject): void {
    const reader = this.reader;
    const argCount = reader.u32();
    const posOnlyArgCount = reader.u32();
    const kwOnlyArgCount = reader.u32();
    reader.u32(); // stacksize
    const flags = reader.u32();
    const codeLength = this.readBytesField('co_code', false);
    const { kind: constsKind, slot: constsSlot } = this.tag();
    let constsCount = 0;
    if (constsKind === 'small-tuple') constsCount = reader.u8();
    else if (constsKind === 'tuple') constsCount = reader.u32();
    else if (constsKind === 'ref') { reader.u32(); constsCount = 0; }
    else throw new LanguageMatrixError(`Expected a consts tuple, found ${constsKind}`, 'MALFORMED');
    void constsSlot;
    if (constsCount > reader.remaining()) throw new LanguageMatrixError(`code object declares ${constsCount} consts beyond the input`, 'MALFORMED');
    const nestedCode: string[] = [];
    // The placeholder for this object is already in the list, so children start one slot later.
    const childStart = this.codeObjects.length;
    for (let index = 0; index < constsCount; index++) this.read(depth + 1);
    for (let index = childStart; index < this.codeObjects.length; index++) nestedCode.push(this.codeObjects[index]!.name);
    const namesCount = this.readNameTuple();
    const localsCount = this.readNameTuple();
    this.readBytesField('co_localspluskinds', true);
    const filename = this.readNameLike();
    const name = this.readNameLike() ?? '<unnamed>';
    const qualname = this.readNameLike();
    const firstLine = reader.u32();
    this.readBytesField('co_linetable', true);
    this.readBytesField('co_exceptiontable', true);
    target.name = name; target.qualname = qualname; target.filename = filename;
    target.argCount = argCount; target.posOnlyArgCount = posOnlyArgCount; target.kwOnlyArgCount = kwOnlyArgCount;
    target.flags = flags; target.flagNames = flagNames(flags);
    target.constsCount = constsCount; target.namesCount = namesCount; target.localsCount = localsCount;
    target.firstLine = firstLine; target.codeLength = codeLength; target.nestedCode = nestedCode;
    target.hasUnmodelledConsts = this.hasUnmodelled;
  }
}

/**
 * Parse a CPython `.pyc` file: the 16-byte header, then the marshalled module code object.
 * Bytecode is inventoried, not disassembled.
 */
export function analyzePythonBytecode(bytes: Buffer, limits: { maxObjects: number; maxDepth: number }): PythonBytecodeProfile {
  const facts: LanguageFact[] = [];
  const findings: LanguageFinding[] = [];
  const limitations: string[] = [];
  const base: PythonBytecodeProfile = {
    isPythonBytecode: false, magic: 0, cpythonVersion: null, hashBased: false, checkSource: false,
    sourceTimestamp: null, sourceSize: null, sourceHash: null, root: null, codeObjectCount: 0,
    facts, findings, limitations, truncated: false,
  };
  if (bytes.length < 16) return { ...base, limitations: ['Input is shorter than the 16-byte pyc header'] };
  if (bytes[2] !== 0x0d || bytes[3] !== 0x0a) return { ...base, limitations: ['Input does not carry the pyc magic CRLF terminator'] };
  const magic = bytes.readUInt16LE(0);
  // CPython magics sit in a narrow band; anything outside it is data that happens to align.
  if (magic < 3000 || magic > 4000) return { ...base, limitations: [`pyc magic ${magic} is outside the CPython magic range`] };
  const known = KNOWN_MAGIC[magic];
  base.isPythonBytecode = true; base.magic = magic; base.cpythonVersion = known ?? null;
  facts.push({ key: 'pyc.magic', value: String(magic), confidence: 'EVIDENCE', locator: { offset: 0, length: 2 }, rationale: 'pyc magic number field' });
  if (known) facts.push({ key: 'pyc.cpythonVersion', value: known, confidence: 'EVIDENCE', locator: { offset: 0, length: 2 }, rationale: 'Known CPython magic number table' });
  else limitations.push(`pyc magic ${magic} is not in the known CPython table; the interpreter version was not established`);

  const flags = bytes.readUInt32LE(4);
  base.hashBased = (flags & 0x01) !== 0;
  base.checkSource = (flags & 0x02) !== 0;
  facts.push({ key: 'pyc.flags', value: `0x${flags.toString(16).padStart(8, '0')}`, confidence: 'EVIDENCE', locator: { offset: 4, length: 4 }, rationale: 'pyc flags field' });
  if (base.hashBased) {
    base.sourceHash = bytes.subarray(8, 16).toString('hex');
    facts.push({ key: 'pyc.sourceHash', value: base.sourceHash, confidence: 'EVIDENCE', locator: { offset: 8, length: 8 }, rationale: 'Hash-based pyc source hash field' });
    if (base.checkSource) findings.push({ id: 'pyc.check-source', severity: 'INFO', title: 'Source hash check enabled', detail: 'The interpreter validates the source hash before running this pyc', confidence: 'EVIDENCE', locator: { offset: 4, length: 4 } });
  } else {
    base.sourceTimestamp = bytes.readUInt32LE(8);
    base.sourceSize = bytes.readUInt32LE(12);
    facts.push({ key: 'pyc.sourceTimestamp', value: String(base.sourceTimestamp), confidence: 'EVIDENCE', locator: { offset: 8, length: 4 }, rationale: 'Timestamp-based pyc source mtime field' });
    facts.push({ key: 'pyc.sourceSize', value: String(base.sourceSize), confidence: 'EVIDENCE', locator: { offset: 12, length: 4 }, rationale: 'Timestamp-based pyc source size field' });
    findings.push({ id: 'pyc.timestamp-validation', severity: 'MEDIUM', title: 'Timestamp-based validation', detail: 'The pyc is validated by source mtime and size only; a same-size edit with a preserved mtime is not detected', confidence: 'EVIDENCE', locator: { offset: 4, length: 4 } });
  }
  if ((flags & ~0x03) !== 0) limitations.push(`pyc flags 0x${flags.toString(16)} set undocumented bits`);

  const reader = new ByteReader(bytes);
  reader.seek(16);
  const marshal = new MarshalReader(reader, limits);
  try { marshal.read(0); }
  catch (error) {
    limitations.push(`Marshalled code object could not be fully read: ${error instanceof Error ? error.message : String(error)}`);
    base.truncated = true;
  }
  base.codeObjectCount = marshal.codeObjects.length;
  base.root = marshal.codeObjects[0] ?? null;
  base.truncated = base.truncated || marshal.truncated;
  if (marshal.hasUnmodelled) limitations.push('Some marshalled constants use types this parser does not model; they were not interpreted');
  if (marshal.unresolvedReferences > 0) limitations.push(`${marshal.unresolvedReferences} marshal reference(s) resolved to an empty slot; the referenced value was not reported`);
  if (base.root) {
    facts.push({ key: 'pyc.rootName', value: base.root.name, confidence: 'EVIDENCE', rationale: 'Root code object name field' });
    facts.push({ key: 'pyc.codeObjects', value: String(marshal.codeObjects.length), confidence: 'EVIDENCE', rationale: 'Count of code objects found in the marshalled stream' });
    if (base.root.flagNames.includes('optimized')) findings.push({ id: 'pyc.optimized', severity: 'INFO', title: 'Optimized code object', detail: 'CO_OPTIMIZED is set; assert statements and docstrings may be absent', confidence: 'EVIDENCE' });
    if (base.root.flagNames.includes('future-annotations')) findings.push({ id: 'pyc.future-annotations', severity: 'INFO', title: 'PEP 563 annotations', detail: 'CO_FUTURE_ANNOTATIONS is set; annotations are stored as strings', confidence: 'EVIDENCE' });
  } else limitations.push('No root code object was recovered from the marshalled stream');
  limitations.push('Bytecode instructions are not disassembled; a Python decompiler is required for readable source');
  limitations.push('Marshal layout differs across CPython releases; only the known magic table is interpreted');
  return base;
}
