import type { CType } from './types.js';

/** ABI facts for the primitives a decompiler actually emits. Widths are in bits. */
const PRIMITIVES: Record<string, { sizeBits: number; alignBits: number; signed?: boolean }> = {
  void: { sizeBits: 0, alignBits: 8 },
  char: { sizeBits: 8, alignBits: 8, signed: true },
  signed_char: { sizeBits: 8, alignBits: 8, signed: true },
  unsigned_char: { sizeBits: 8, alignBits: 8, signed: false },
  short: { sizeBits: 16, alignBits: 16, signed: true },
  unsigned_short: { sizeBits: 16, alignBits: 16, signed: false },
  int: { sizeBits: 32, alignBits: 32, signed: true },
  unsigned_int: { sizeBits: 32, alignBits: 32, signed: false },
  long: { sizeBits: 64, alignBits: 64, signed: true },
  unsigned_long: { sizeBits: 64, alignBits: 64, signed: false },
  long_long: { sizeBits: 64, alignBits: 64, signed: true },
  unsigned_long_long: { sizeBits: 64, alignBits: 64, signed: false },
  float: { sizeBits: 32, alignBits: 32 },
  double: { sizeBits: 64, alignBits: 64 },
  bool: { sizeBits: 8, alignBits: 8, signed: false },
  _bool: { sizeBits: 8, alignBits: 8, signed: false },
  size_t: { sizeBits: 64, alignBits: 64, signed: false },
  ssize_t: { sizeBits: 64, alignBits: 64, signed: true },
  intptr_t: { sizeBits: 64, alignBits: 64, signed: true },
  uintptr_t: { sizeBits: 64, alignBits: 64, signed: false },
};

export const FIXED_WIDTH: Record<string, number> = { int8_t: 8, uint8_t: 8, int16_t: 16, uint16_t: 16, int32_t: 32, uint32_t: 32, int64_t: 64, uint64_t: 64 };

/** Normalize decompiler spellings so `unsigned int`, `unsigned`, and `uint32_t` compare structurally. */
export function canonicalSpelling(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').replace(/\s*(\*)/g, ' *').replace(/(?:^|\s)const\s+/g, '').replace(/(?:^|\s)volatile\s+/g, '').trim();
  // Order matters: resolve multi-word forms before the single-word shorthands.
  return collapsed
    .replace(/\bunsigned\s+long\s+long\b/g, 'unsigned_long_long')
    .replace(/\bunsigned\s+long\b/g, 'unsigned_long')
    .replace(/\bunsigned\s+short\b/g, 'unsigned_short')
    .replace(/\bunsigned\s+char\b/g, 'unsigned_char')
    .replace(/\bunsigned\s+int\b/g, 'unsigned_int')
    .replace(/\bunsigned\b/g, 'unsigned_int')
    .replace(/\blong\s+long\b/g, 'long_long')
    .replace(/\bsigned\s+int\b/g, 'int')
    .replace(/\bsigned\b/g, 'int')
    .replace(/\bbool\b/g, '_bool');
}

export function primitiveType(raw: string): CType | null {
  const canonical = canonicalSpelling(raw);
  const stars = (raw.match(/\*/g) ?? []).length;
  const base = canonical.replace(/\s*\*\s*/g, '').trim();
  let baseType: CType;
  if (FIXED_WIDTH[base] !== undefined) {
    const bits = FIXED_WIDTH[base]!;
    baseType = { kind: 'primitive', spelling: base, sizeBits: bits, alignBits: bits, signed: !base.startsWith('u') };
  } else if (PRIMITIVES[base]) {
    const info = PRIMITIVES[base]!;
    baseType = { kind: 'primitive', spelling: base, sizeBits: info.sizeBits, alignBits: info.alignBits, ...(info.signed !== undefined ? { signed: info.signed } : {}) };
  } else if (/^u?int(?:8|16|32|64)_t$/.test(base)) {
    const bits = Number(/^u?int(\d+)_t$/.exec(base)![1]); baseType = { kind: 'primitive', spelling: base, sizeBits: bits, alignBits: bits, signed: !base.startsWith('u') };
  } else return null;
  let type = baseType;
  for (let index = 0; index < stars; index += 1) { const pointer: CType = { kind: 'pointer', spelling: `${type.spelling} *`, target: type, sizeBits: 64, alignBits: 64 }; type = pointer; }
  return type;
}

/** Array spelling such as `uint8_t[16]`; the count is kept for layout checks. */
export function arrayType(raw: string): CType | null {
  const match = /^([A-Za-z0-9_ ]+\s*\*?)\s*\[(\d+)\]$/.exec(raw.replace(/\s+/g, ' ').trim());
  if (!match) return null;
  const element = primitiveType(match[1]!);
  if (!element) return null;
  const count = Number(match[2]);
  if (!Number.isInteger(count) || count < 1 || count > 1_000_000) return null;
  return { kind: 'array', spelling: `${element.spelling}[${count}]`, target: element, elementCount: count, sizeBits: (element.sizeBits ?? 0) * count, ...(element.alignBits !== undefined ? { alignBits: element.alignBits } : {}) };
}

export const isScalar = (type: CType): boolean => type.kind === 'primitive' || type.kind === 'enum';
export const isPointer = (type: CType): boolean => type.kind === 'pointer';

/** Round up to the next multiple of `align`, matching the ABI layout rule. */
export function alignUp(value: number, align: number): number { return align <= 0 ? value : Math.ceil(value / align) * align; }

/**
 * Compute struct size/alignment from field offsets. The engine never guesses padding: it only
 * accepts a layout whose offsets are non-decreasing, non-overlapping and ABI-consistent.
 */
export function structLayout(fields: Array<{ name: string; offsetBits: number; type: CType }>): { sizeBits: number; alignBits: number; issues: string[] } {
  const issues: string[] = [];
  let cursor = 0; let align = 8;
  for (const field of fields) {
    const size = field.type.sizeBits;
    const fieldAlign = field.type.alignBits ?? 8;
    if (size === undefined || !Number.isFinite(size) || size < 0) { issues.push(`field ${field.name} has unknown size`); continue; }
    if (!Number.isFinite(field.offsetBits) || field.offsetBits < 0 || field.offsetBits % 8 !== 0) issues.push(`field ${field.name} offset ${field.offsetBits} is not byte-aligned`);
    if (field.offsetBits < cursor) issues.push(`field ${field.name} overlaps the previous field`);
    const expected = alignUp(cursor, fieldAlign);
    if (field.offsetBits !== expected) issues.push(`field ${field.name} offset ${field.offsetBits} does not match the ABI-aligned offset ${expected}`);
    cursor = field.offsetBits + size;
    align = Math.max(align, fieldAlign);
  }
  return { sizeBits: alignUp(cursor, align), alignBits: align, issues };
}

/**
 * Union layout: every field starts at offset 0 and the size is the largest field rounded up to the
 * largest alignment. Overlap is required here, so it must not reuse the struct rule.
 */
export function unionLayout(fields: Array<{ name: string; offsetBits: number; type: CType }>): { sizeBits: number; alignBits: number; issues: string[] } {
  const issues: string[] = [];
  let size = 0; let align = 8;
  for (const field of fields) {
    if (!Number.isFinite(field.offsetBits) || field.offsetBits !== 0) issues.push(`field ${field.name} of a union must start at offset 0`);
    const fieldSize = field.type.sizeBits;
    if (fieldSize === undefined || !Number.isFinite(fieldSize) || fieldSize < 0) { issues.push(`field ${field.name} has unknown size`); continue; }
    size = Math.max(size, fieldSize);
    align = Math.max(align, field.type.alignBits ?? 8);
  }
  return { sizeBits: alignUp(size || 0, align), alignBits: align, issues };
}

/** Dispatch on the aggregate kind so union overlap is legal and struct overlap is not. */
export function aggregateLayout(kind: 'struct' | 'union', fields: Array<{ name: string; offsetBits: number; type: CType }>): { sizeBits: number; alignBits: number; issues: string[] } {
  return kind === 'union' ? unionLayout(fields) : structLayout(fields);
}

/** A field/type name must be a plain C identifier before it may appear in generated code. */
export function isSafeIdentifier(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && name.length <= 128;
}

/** Enum member values must be integer literals; expressions are refused, not evaluated. */
export function isSafeEnumValue(value: string): boolean {
  return /^-?(?:0[xX][0-9A-Fa-f]+|[0-9]+)[uUlL]*$/.test(value.trim());
}
