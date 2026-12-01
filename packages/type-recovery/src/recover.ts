import { createHash } from 'node:crypto';
import { assertProgramIr, type ProgramIr, type TypeIr } from '@reverse/program-ir';
import { aggregateLayout, alignUp, arrayType, canonicalSpelling, isSafeEnumValue, isSafeIdentifier, primitiveType } from './ctype.js';
import type { CType, StructLayoutCheck, TypeEvidence, TypeFact, TypeRecoveryOptions, TypeRecoveryReport } from './types.js';

/** Primitive spellings that may be emitted verbatim into generated C. */
const SAFE_PRIMITIVES = new Set(['void', 'char', 'signed char', 'unsigned char', 'short', 'unsigned short', 'int', 'unsigned int', 'long', 'unsigned long', 'long long', 'unsigned long long', 'float', 'double', '_Bool', 'int8_t', 'uint8_t', 'int16_t', 'uint16_t', 'int32_t', 'uint32_t', 'int64_t', 'uint64_t', 'size_t']);
const MAX_TYPES = 20_000;
const MAX_ARRAY_ELEMENTS = 1_000_000;
const MAX_EVIDENCE_PER_FACT = 256;

function evidenceOf(origin: TypeEvidence['origin'], detail: string, evidenceIds: string[]): TypeEvidence {
  return { origin, detail, evidenceIds: [...new Set(evidenceIds)].slice(0, 8), derived: evidenceIds.length === 0 };
}

/** Read an array count from the IR and reject anything that is not a bounded positive integer. */
function safeCount(raw: string | number | undefined): { count?: number; issue?: string } {
  const value = typeof raw === 'number' ? raw : Number(raw ?? NaN);
  if (!Number.isSafeInteger(value) || value < 1) return { issue: `array count ${String(raw)} is not a positive integer` };
  if (value > MAX_ARRAY_ELEMENTS) return { issue: `array count ${value} exceeds the ${MAX_ARRAY_ELEMENTS} element limit` };
  return { count: value };
}

/**
 * Resolve an IR type to a C type using only validated sizes. A nested aggregate's declared size is
 * never trusted: the value comes from the computed layout, and any layout issue propagates upward
 * through `issues` so an invalid child cannot make its parent look valid.
 */
function resolveType(type: TypeIr, byId: Map<string, TypeIr>, issues: string[], visiting = new Set<string>()): CType {
  if (visiting.has(type.id)) {
    // A pointer cycle is legal C; the reference degrades to the tag name plus a forward declaration.
    const tag = type.name.replace(/^(?:struct|union|enum)\s+/, '');
    const kind = type.kind === 'union' ? 'union' : 'struct';
    return { kind, spelling: `${kind} ${tag}` };
  }
  if (type.kind === 'opaque' || type.kind === 'unknown') {
    const raw = type.rawType ?? type.name;
    const resolved = primitiveType(raw) ?? arrayType(raw);
    if (resolved) return resolved;
    issues.push(`type ${type.name} is opaque with no resolvable spelling`);
    return { kind: 'opaque', spelling: 'void *' };
  }
  const next = new Set(visiting).add(type.id);
  if (type.definition.kind === 'primitive') {
    // A primitive spelling is written verbatim into C: it must be a known single-token type name.
    const standard = type.definition.standardName.trim();
    if (!SAFE_PRIMITIVES.has(standard)) { issues.push(`primitive spelling ${JSON.stringify(standard).slice(0, 60)} is not an allowed C type name`); return { kind: 'opaque', spelling: 'void *' }; }
    return { kind: 'primitive', spelling: standard, ...(type.sizeBits !== undefined ? { sizeBits: type.sizeBits } : {}), ...(type.alignBits !== undefined ? { alignBits: type.alignBits } : {}), signed: !/^(?:u|unsigned)/.test(type.definition.standardName) };
  }
  if (type.definition.kind === 'pointer') {
    const target = byId.get(type.definition.targetTypeId);
    const resolvedTarget = target ? resolveType(target, byId, issues, next) : { kind: 'unknown' as const, spelling: 'void' };
    return { kind: 'pointer', spelling: `${resolvedTarget.spelling} *`, target: resolvedTarget, sizeBits: 64, alignBits: 64 };
  }
  if (type.definition.kind === 'struct' || type.definition.kind === 'union') {
    const kind = type.definition.kind;
    const fields = type.definition.fields.map(field => {
      const fieldIr = byId.get(field.typeId);
      if (!isSafeIdentifier(field.name)) issues.push(`field name ${JSON.stringify(field.name)} is not a valid C identifier`);
      const fieldType = fieldIr ? resolveType(fieldIr, byId, issues, next) : { kind: 'unknown' as const, spelling: 'void *' };
      return { name: field.name, offsetBits: field.offsetBits, type: fieldType };
    });
    const layout = aggregateLayout(kind, fields);
    for (const issue of layout.issues) issues.push(`${type.name}: ${issue}`);
    if (type.sizeBits !== undefined && type.sizeBits !== layout.sizeBits) issues.push(`${type.name}: declared size ${type.sizeBits} bits disagrees with computed ${layout.sizeBits} bits`);
    const tag = type.name.replace(/^(?:struct|union)\s+/, '');
    if (!isSafeIdentifier(tag)) issues.push(`type tag ${JSON.stringify(tag)} is not a valid C identifier`);
    return { kind, spelling: `${kind} ${tag}`, fields, sizeBits: layout.sizeBits, alignBits: layout.alignBits };
  }
  if (type.definition.kind === 'enum') {
    const base = byId.get(type.definition.baseTypeId);
    const baseType = base ? resolveType(base, byId, issues, next) : { kind: 'primitive' as const, spelling: 'int', sizeBits: 32, alignBits: 32, signed: true };
    const tag = type.name.replace(/^enum\s+/, '');
    if (!isSafeIdentifier(tag)) issues.push(`enum tag ${JSON.stringify(tag)} is not a valid C identifier`);
    for (const member of type.definition.members) {
      if (!isSafeIdentifier(member.name)) issues.push(`enum member ${JSON.stringify(member.name)} is not a valid C identifier`);
      if (!isSafeEnumValue(member.value)) issues.push(`enum value ${JSON.stringify(member.value)} is not an integer literal`);
    }
    return { kind: 'enum', spelling: `enum ${tag}`, members: type.definition.members, ...(baseType.sizeBits !== undefined ? { sizeBits: baseType.sizeBits } : {}), ...(baseType.alignBits !== undefined ? { alignBits: baseType.alignBits } : {}) };
  }
  if (type.definition.kind === 'array' || type.definition.kind === 'typedef') {
    const target = byId.get(type.definition.targetTypeId);
    const resolved = target ? resolveType(target, byId, issues, next) : { kind: 'unknown' as const, spelling: 'void *' };
    if (type.definition.kind === 'array') {
      const { count, issue } = safeCount(type.definition.count);
      if (issue) issues.push(`${type.name}: ${issue}`);
      const tag = type.name;
      if (!isSafeIdentifier(tag)) issues.push(`array type ${JSON.stringify(tag)} is not a valid C identifier`);
      return { kind: 'array', spelling: tag, target: resolved, elementCount: count ?? 0, sizeBits: (resolved.sizeBits ?? 0) * (count ?? 0), ...(resolved.alignBits !== undefined ? { alignBits: resolved.alignBits } : {}) };
    }
    const tag = type.name;
    if (!isSafeIdentifier(tag)) issues.push(`typedef ${JSON.stringify(tag)} is not a valid C identifier`);
    return { kind: 'typedef', spelling: tag, target: resolved, ...(resolved.sizeBits !== undefined ? { sizeBits: resolved.sizeBits } : {}), ...(resolved.alignBits !== undefined ? { alignBits: resolved.alignBits } : {}) };
  }
  return { kind: 'function', spelling: isSafeIdentifier(type.name) ? type.name : 'void' };
}

/**
 * Recover a unified type table from Program IR v3. Every type keeps its origin and evidence;
 * conflicting observations are reported instead of silently picking one representation.
 */
export function recoverTypes(options: TypeRecoveryOptions): TypeRecoveryReport {
  const program: ProgramIr = options.programIr;
  assertProgramIr(program, { allowPartial: true });
  if (program.schemaVersion !== 3) throw new Error('Type recovery requires Program IR v3');
  const types = program.types ?? [];
  if (types.length > MAX_TYPES) throw new Error(`Program IR has ${types.length} types, above the recovery limit`);

  const facts = new Map<string, TypeFact>();
  const layouts: StructLayoutCheck[] = [];
  const skippedDeclarations: Array<{ typeKey: string; reason: string }> = [];
  const typeById = new Map(types.map(type => [type.id, type]));
  const functionsById = new Map(program.functions.map(item => [item.id, item]));

  // Key includes the kind: `struct uint32_t` must never merge into the primitive `uint32_t` fact.
  const factKey = (type: CType): string => `${type.kind}:${type.spelling}`;

  const record = (type: CType, confidence: TypeFact['confidence'], evidence: TypeEvidence, observed: TypeFact['observedIn'][number], limitations: string[] = []): void => {
    const key = factKey(type);
    const existing = facts.get(key);
    if (existing) {
      if (existing.evidence.length < MAX_EVIDENCE_PER_FACT) existing.evidence.push(evidence);
      if (existing.observedIn.length < MAX_EVIDENCE_PER_FACT) existing.observedIn.push(observed);
      for (const item of limitations) if (!existing.limitations.includes(item)) existing.limitations.push(item);
      const rank = { UNKNOWN: 0, INFERENCE: 1, EVIDENCE: 2, VERIFIED: 3 } as const;
      if (rank[confidence] > rank[existing.confidence]) existing.confidence = confidence;
      // Two observations of the same key must agree on the structure, otherwise it is a conflict.
      const previousShape = shapeOf(existing.type);
      const nextShape = shapeOf(type);
      if (previousShape !== nextShape) existing.conflicts.push(`conflicting definitions for ${key}: ${previousShape} vs ${nextShape}`);
      return;
    }
    facts.set(key, { key, signature: shapeOf(type), type, confidence, evidence: [evidence], observedIn: [observed], conflicts: [], limitations: [...limitations] });
  };

  for (const variable of program.variables) {
    const raw = variable.dataType.trim();
    if (!raw) continue;
    const type = arrayType(raw) ?? primitiveType(raw);
    if (!type) continue;
    const fn = variable.functionId ? functionsById.get(variable.functionId) : undefined;
    const confidence: TypeFact['confidence'] = type.kind === 'primitive' ? 'EVIDENCE' : 'INFERENCE';
    const limitations = type.kind === 'pointer' ? ['Pointer target type is not established by width alone'] : [];
    record(type, confidence, evidenceOf('decompiler', `variable ${variable.name} declared as ${raw}`, variable.evidenceIds), { ...(fn?.id ? { functionId: fn.id } : {}), variableId: variable.id, role: variable.kind === 'parameter' ? 'parameter' : variable.kind === 'global' ? 'global' : 'variable' }, limitations);
  }

  for (const type of types) {
    if (type.definition.kind !== 'struct' && type.definition.kind !== 'union') continue;
    const issues: string[] = [];
    const resolved = resolveType(type, typeById, issues);
    if (!resolved.fields) continue;
    const layout = aggregateLayout(type.definition.kind, resolved.fields);
    layouts.push({
      typeKey: resolved.spelling,
      kind: type.definition.kind,
      signature: shapeOf(resolved),
      ...(type.sizeBits !== undefined ? { declaredSizeBits: type.sizeBits } : {}),
      computedSizeBits: layout.sizeBits, computedAlignBits: layout.alignBits,
      layoutValid: issues.length === 0, issues,
    });
    const key = `${resolved.kind}:${resolved.spelling}`;
    const existing = facts.get(key);
    // A valid reconstruction supersedes a rejected one for the same tag; the loser stays recorded
    // as a conflict so the disagreement is still visible.
    if (existing && issues.length === 0 && existing.limitations.length > 0) {
      existing.type = resolved; existing.signature = shapeOf(resolved); existing.confidence = 'EVIDENCE';
      existing.limitations = []; existing.conflicts.push(`superseded an invalid reconstruction of ${resolved.spelling}`);
      existing.evidence.push(evidenceOf('decompiler', `${type.definition.kind} ${type.name} with ${resolved.fields.length} field(s)`, type.evidenceIds));
      continue;
    }
    record(resolved, issues.length ? 'INFERENCE' : 'EVIDENCE', evidenceOf('decompiler', `${type.definition.kind} ${type.name} with ${resolved.fields.length} field(s)`, type.evidenceIds), { role: 'field' }, issues);
  }

  // Every declared type is validated, not only the ones reached from an aggregate: a bad primitive
  // spelling must be reported even when nothing references it yet.
  for (const type of types) {
    if (type.definition.kind === 'pointer') continue;
    if (type.definition.kind !== 'enum' && type.definition.kind !== 'typedef' && type.definition.kind !== 'array' && type.definition.kind !== 'primitive') continue;
    const issues: string[] = [];
    const resolved = resolveType(type, typeById, issues);
    if (issues.length) for (const issue of issues) skippedDeclarations.push({ typeKey: type.name, reason: issue });
    record(resolved, issues.length ? 'INFERENCE' : 'EVIDENCE', evidenceOf('decompiler', `${type.definition.kind} ${type.name}`, type.evidenceIds), { role: 'field' }, issues);
  }

  // The same tag name used with two different layouts is a conflict a reader must resolve.
  const inconsistencies: TypeRecoveryReport['inconsistencies'] = [];
  const layoutsByTag = new Map<string, Array<{ signature: string }>>();
  for (const layout of layouts) {
    const tag = layout.typeKey.replace(/^(?:struct|union)\s+/, '');
    const entries = layoutsByTag.get(tag) ?? []; entries.push({ signature: layout.signature }); layoutsByTag.set(tag, entries);
  }
  for (const [tag, entries] of layoutsByTag) {
    if (new Set(entries.map(item => item.signature)).size < 2) continue;
    const detail = `${tag} is reconstructed with ${new Set(entries.map(item => item.signature)).size} different layouts`;
    inconsistencies.push({ typeKey: tag, functionIds: [], detail });
  }
  // A single function must not declare one identifier with two different types.
  const declaredInFunction = new Map<string, Map<string, Set<string>>>();
  for (const variable of program.variables) {
    if (!variable.functionId) continue;
    const perName = declaredInFunction.get(variable.functionId) ?? new Map<string, Set<string>>();
    const spellings = perName.get(variable.name) ?? new Set<string>();
    spellings.add(canonicalSpelling(variable.dataType)); perName.set(variable.name, spellings); declaredInFunction.set(variable.functionId, perName);
  }
  for (const [functionId, names] of declaredInFunction) {
    for (const [name, spellings] of names) {
      if (spellings.size < 2) continue;
      inconsistencies.push({ typeKey: [...spellings].sort().join('|'), functionIds: [functionId], detail: `${functionId} declares ${name} with conflicting types: ${[...spellings].join(', ')}` });
    }
  }
  for (const inconsistency of inconsistencies) {
    for (const fact of facts.values()) if (fact.type.spelling === inconsistency.typeKey || inconsistency.detail.includes(fact.type.spelling)) fact.conflicts.push(inconsistency.detail);
  }

  for (const sample of options.ioSamples ?? []) {
    const fact = facts.get(sample.typeKey) ?? [...facts.values()].find(item => item.key === sample.typeKey || item.type.spelling === sample.typeKey);
    if (!fact) continue;
    if (!Number.isSafeInteger(sample.observedBytes) || sample.observedBytes <= 0) continue;
    const observedBits = sample.observedBytes * 8;
    if (fact.type.sizeBits !== undefined && fact.type.sizeBits !== observedBits) {
      fact.conflicts.push(`IO sample observed ${observedBits} bits but the type declares ${fact.type.sizeBits}`);
      fact.limitations.push('IO sample contradicts the declared width');
    } else fact.evidence.push(evidenceOf('io-sample', `IO sample observed ${sample.observedBytes} bytes${sample.note ? `: ${sample.note}` : ''}`, []));
  }

  const skipped: Array<{ typeKey: string; reason: string }> = [...skippedDeclarations];
  const header = renderHeader([...facts.values()], layouts, skipped);
  return {
    schemaVersion: 1,
    ...(options.programIrArtifactSha256 ? { programIrArtifactSha256: options.programIrArtifactSha256 } : {}),
    programIrCanonicalSha256: createHash('sha256').update(JSON.stringify(program)).digest('hex'),
    types: [...facts.values()].sort((a, b) => a.key.localeCompare(b.key)),
    layouts, header, inconsistencies, skipped, generatedAt: new Date().toISOString(),
    limitations: [
      '类型来自反编译器输出与 ABI 推导，未与调试信息交叉验证时最高为 EVIDENCE。',
      '无法确认的结构体布局不生成断言，避免把无效布局当作已验证。',
      '仅比较总尺寸不足以证明布局一致：报告同时给出字段偏移与声明尺寸。',
    ],
  };
}

/** Structural signature used to compare two observations of the same type. */
function shapeOf(type: CType): string {
  switch (type.kind) {
    case 'primitive': return `primitive:${type.spelling}:${type.sizeBits ?? '?'}`;
    case 'pointer': return `pointer:${shapeOf(type.target ?? { kind: 'unknown', spelling: 'void' })}`;
    case 'array': return `array:${type.elementCount ?? '?'}:${shapeOf(type.target ?? { kind: 'unknown', spelling: 'void' })}`;
    case 'struct':
    case 'union': return `${type.kind}:${(type.fields ?? []).map(field => `${field.name}@${field.offsetBits}:${shapeOf(field.type)}`).join(',')}`;
    case 'enum': return `enum:${(type.members ?? []).map(member => `${member.name}=${member.value}`).join(',')}`;
    case 'typedef': return `typedef:${shapeOf(type.target ?? { kind: 'unknown', spelling: 'void' })}`;
    default: return `${type.kind}:${type.spelling}`;
  }
}

/** Render a declarator correctly: `T name`, `T *name`, `T name[n]`. */
function declarator(type: CType, name: string): string | null {
  if (type.kind === 'array') { const element = type.target ? renderPlain(type.target) : null; return element ? `${element} ${name}[${type.elementCount ?? 0}];` : null; }
  if (type.kind === 'pointer') { const target = type.target ? renderPlain(type.target) : null; return target ? `${target} *${name};` : null; }
  const plain = renderPlain(type); return plain ? `${plain} ${name};` : null;
}

/** Render a type as it appears before a declarator. Unresolvable types are refused. */
function renderPlain(type: CType): string | null {
  switch (type.kind) {
    case 'primitive': return cSpelling(type.spelling);
    case 'enum': return type.spelling.startsWith('enum ') ? type.spelling : null;
    case 'struct':
    case 'union': return type.spelling.startsWith(`${type.kind} `) ? type.spelling : null;
    case 'typedef': return isSafeIdentifier(type.spelling) ? type.spelling : null;
    default: return null;
  }
}

/** Map the canonical key spelling back to an actual C keyword form. */
function cSpelling(spelling: string): string {
  const map: Record<string, string> = {
    unsigned_int: 'unsigned int', unsigned_char: 'unsigned char', unsigned_short: 'unsigned short',
    unsigned_long: 'unsigned long', unsigned_long_long: 'unsigned long long',
    signed_char: 'signed char', long_long: 'long long', _bool: '_Bool',
    size_t: 'unsigned long long', ssize_t: 'long long', intptr_t: 'long long', uintptr_t: 'unsigned long long',
  };
  return map[spelling] ?? spelling;
}

/**
 * Emit a self-contained header. Invalid or unrenderable types are excluded and reported through
 * `skipped` so a compile pass can never be mistaken for a verified layout. Types are emitted in
 * dependency order and every field offset plus the declared size is asserted.
 */
function renderHeader(facts: TypeFact[], layouts: StructLayoutCheck[], skipped: Array<{ typeKey: string; reason: string }>): string {
  const lines: string[] = [
    '/* Recovered type definitions. Generated by reverse-everything; not original source. */',
    '#ifndef RE_RECOVERED_TYPES_H', '#define RE_RECOVERED_TYPES_H',
    'typedef signed char int8_t;', 'typedef unsigned char uint8_t;',
    'typedef short int16_t;', 'typedef unsigned short uint16_t;',
    'typedef int int32_t;', 'typedef unsigned int uint32_t;',
    'typedef long long int64_t;', 'typedef unsigned long long uint64_t;',
    '', '#define RE_STATIC_ASSERT(cond, msg) typedef char re_assert_##msg[(cond) ? 1 : -1]',
    '',
  ];
  // Choose one layout per kind:tag; a valid reconstruction wins over an invalid one.
  const byKindTag = new Map<string, { fact: TypeFact; layout: StructLayoutCheck }>();
  for (const fact of facts) {
    if (fact.type.kind !== 'struct' && fact.type.kind !== 'union') continue;
    const tag = fact.type.spelling.replace(/^(?:struct|union)\s+/, '');
    if (!isSafeIdentifier(tag)) { skipped.push({ typeKey: fact.type.spelling, reason: 'type tag is not a valid C identifier' }); continue; }
    const key = `${fact.type.kind}:${tag}`;
    const candidates = layouts.filter(layout => layout.typeKey === fact.type.spelling);
    const chosen = candidates.find(layout => layout.layoutValid) ?? candidates[0];
    if (!chosen) { skipped.push({ typeKey: fact.type.spelling, reason: 'no layout was computed' }); continue; }
    // The fact must match the chosen layout, otherwise a rejected reconstruction would be emitted.
    const matchingFact = facts.find(item => item.key === `${fact.type.kind}:${fact.type.spelling}` && item.signature === chosen.signature) ?? fact;
    const entry = { fact: matchingFact, layout: chosen };
    const existing = byKindTag.get(key);
    if (!existing || (!existing.layout.layoutValid && chosen.layoutValid)) byKindTag.set(key, entry);
  }
  // Forward declarations make pointer cycles legal without emitting a definition twice.
  for (const [key, entry] of byKindTag) lines.push(`${entry.fact.type.kind} ${key.split(':')[1]!};`);
  lines.push('');

  // Topological order: a by-value field must be defined before its parent.
  const emitted = new Set<string>();
  const emitting = new Set<string>();
  const ordered: Array<{ key: string; fact: TypeFact; layout: StructLayoutCheck }> = [];
  const visit = (key: string): void => {
    if (emitted.has(key) || emitting.has(key)) return;
    const entry = byKindTag.get(key); if (!entry) return;
    emitting.add(key);
    for (const field of entry.fact.type.fields ?? []) {
      const fieldKind = field.type.kind;
      if (fieldKind !== 'struct' && fieldKind !== 'union') continue;
      const tag = field.type.spelling.replace(/^(?:struct|union)\s+/, '');
      visit(`${fieldKind}:${tag}`);
    }
    emitting.delete(key); emitted.add(key); ordered.push({ key, ...entry });
  };
  for (const key of byKindTag.keys()) visit(key);

  let assertions = 0;
  for (const entry of ordered) {
    const type = entry.fact.type;
    const tag = entry.key.split(':')[1]!;
    if (!entry.layout.layoutValid) {
      skipped.push({ typeKey: type.spelling, reason: `layout is invalid: ${entry.layout.issues.slice(0, 2).join('; ')}` });
      continue;
    }
    const body: string[] = [];
    let renderable = true;
    for (const field of type.fields ?? []) {
      if (!isSafeIdentifier(field.name)) { skipped.push({ typeKey: type.spelling, reason: `field name ${JSON.stringify(field.name)} is not a valid C identifier` }); renderable = false; break; }
      const declaration = declarator(field.type, field.name);
      if (!declaration) { skipped.push({ typeKey: type.spelling, reason: `field ${field.name} has an unrenderable type` }); renderable = false; break; }
      body.push(`  ${declaration}`);
    }
    if (!renderable) continue;
    lines.push(`${type.kind} ${tag} {`, ...body, '};');
    for (const field of type.fields ?? []) lines.push(`RE_STATIC_ASSERT(__builtin_offsetof(${type.kind} ${tag}, ${field.name}) * 8 == ${field.offsetBits}, off_${assertions += 1}_${tag}_${field.name});`);
    const expectedSize = entry.layout.declaredSizeBits ?? entry.layout.computedSizeBits;
    lines.push(`RE_STATIC_ASSERT(sizeof(${type.kind} ${tag}) * 8 == ${expectedSize}, size_${assertions += 1}_${tag});`, '');
  }
  for (const fact of facts.filter(item => item.type.kind === 'enum').sort((a, b) => a.key.localeCompare(b.key))) {
    const tag = fact.type.spelling.replace(/^enum\s+/, '');
    const members = fact.type.members ?? [];
    if (!isSafeIdentifier(tag) || members.some(member => !isSafeIdentifier(member.name) || !isSafeEnumValue(member.value))) continue;
    lines.push(`enum ${tag} {`, ...members.map(member => `  ${member.name} = ${member.value},`), '};', '');
  }
  for (const fact of facts.filter(item => item.type.kind === 'typedef').sort((a, b) => a.key.localeCompare(b.key))) {
    const target = fact.type.target ? renderPlain(fact.type.target) : null;
    if (!target || !isSafeIdentifier(fact.type.spelling)) continue;
    lines.push(`typedef ${target} ${fact.type.spelling};`);
  }
  lines.push('', '#endif');
  return `${lines.join('\n')}\n`;
}

export { alignUp, arrayType, canonicalSpelling, primitiveType, aggregateLayout } from './ctype.js';
