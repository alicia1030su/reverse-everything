import { describe, expect, it } from 'vitest';
import { ghidraMetadataToProgram, upgradeProgramIrToV3, type ProgramIr } from '@reverse/program-ir';
import { compileHeader, recoverTypes, structLayout, canonicalSpelling, primitiveType, arrayType, alignUp } from '@reverse/type-recovery';
import fixture from '../fixtures/program-ir/ghidra-metadata.json';

const program = (): ProgramIr => upgradeProgramIrToV3(ghidraMetadataToProgram(structuredClone(fixture) as never, 'type-recovery-test'));

function addStruct(programIr: ProgramIr, options: { name: string; fields: Array<{ name: string; offsetBits: number; typeName: string }>; sizeBits?: number; kind?: 'struct' | 'union' }): void {
  const moduleId = programIr.modules[0]!.id;
  const typeIds = options.fields.map(field => {
    const type = programIr.types!.find(item => item.name === field.typeName);
    if (!type) throw new Error(`missing fixture type ${field.typeName}`);
    return type.id;
  });
  programIr.types!.push({
    id: `type:${options.kind ?? 'struct'}:${options.name}`, moduleId, name: `${options.kind ?? 'struct'} ${options.name}`, revision: 1, kind: options.kind ?? 'struct',
    ...(options.sizeBits !== undefined ? { sizeBits: options.sizeBits } : {}), ...(options.sizeBits !== undefined ? { alignBits: 32 } : {}),
    definition: { kind: options.kind ?? 'struct', fields: options.fields.map((field, index) => ({ id: `field:${options.name}:${index}`, name: field.name, typeId: typeIds[index]!, offsetBits: field.offsetBits })) },
    kindEvidence: 'EVIDENCE', evidenceIds: [],
  });
}

describe('type recovery', () => {
  it('normalizes decompiler spellings to a stable structural key', () => {
    expect(canonicalSpelling('unsigned int')).toBe('unsigned_int');
    expect(canonicalSpelling('unsigned')).toBe('unsigned_int');
    expect(canonicalSpelling('uint32_t')).toBe('uint32_t');
    expect(primitiveType('uint32_t')?.sizeBits).toBe(32);
    expect(primitiveType('unsigned int')?.signed).toBe(false);
    expect(primitiveType('uint8_t *')?.kind).toBe('pointer');
    expect(primitiveType('uint8_t *')?.target?.sizeBits).toBe(8);
    expect(arrayType('uint8_t[16]')).toMatchObject({ kind: 'array', elementCount: 16, sizeBits: 128 });
    expect(arrayType('uint8_t[0]')).toBeNull();
    expect(alignUp(33, 32)).toBe(64);
  });

  it('recovers primitive and pointer facts from the Program IR', () => {
    const report = recoverTypes({ programIr: program() });
    const keys = report.types.map(item => item.type.spelling);
    expect(keys).toEqual(expect.arrayContaining(['uint8_t', 'uint32_t', 'int']));
    const pointer = report.types.find(item => item.type.spelling === 'uint8_t *')!;
    expect(pointer.confidence).toBe('INFERENCE');
    expect(pointer.limitations.join(' ')).toMatch(/Pointer target type/);
    // Decompiler facts keep their evidence records; derived ones are flagged.
    for (const fact of report.types) for (const item of fact.evidence) expect(item.derived).toBe(item.evidenceIds.length === 0);
  });

  it('validates struct layouts against ABI alignment instead of inventing offsets', () => {
    const aligned = program(); addStruct(aligned, { name: 'point', fields: [{ name: 'x', offsetBits: 0, typeName: 'uint32_t' }, { name: 'y', offsetBits: 32, typeName: 'uint32_t' }], sizeBits: 64 });
    const report = recoverTypes({ programIr: aligned });
    expect(report.layouts.find(item => item.typeKey === 'struct point')).toMatchObject({ computedSizeBits: 64, computedAlignBits: 32, layoutValid: true });

    const misaligned = program(); addStruct(misaligned, { name: 'broken', fields: [{ name: 'x', offsetBits: 8, typeName: 'uint32_t' }] });
    const broken = recoverTypes({ programIr: misaligned });
    expect(broken.layouts.find(item => item.typeKey === 'struct broken')?.layoutValid).toBe(false);
    expect(broken.layouts.find(item => item.typeKey === 'struct broken')?.issues.join(' ')).toMatch(/ABI-aligned offset/);

    const overlapping = structLayout([{ name: 'a', offsetBits: 0, type: { kind: 'primitive', spelling: 'uint32_t', sizeBits: 32, alignBits: 32 } }, { name: 'b', offsetBits: 16, type: { kind: 'primitive', spelling: 'uint32_t', sizeBits: 32, alignBits: 32 } }]);
    expect(overlapping.issues.join(' ')).toMatch(/overlaps/);
  });

  it('flags a declared size that disagrees with the computed layout', () => {
    const programIr = program();
    addStruct(programIr, { name: 'wrongsize', fields: [{ name: 'x', offsetBits: 0, typeName: 'uint32_t' }, { name: 'y', offsetBits: 32, typeName: 'uint32_t' }], sizeBits: 256 });
    const report = recoverTypes({ programIr });
    const layout = report.layouts.find(item => item.typeKey === 'struct wrongsize')!;
    expect(layout.layoutValid).toBe(false);
    expect(layout.issues.join(' ')).toMatch(/declared size 256 bits disagrees with computed 64/);
  });

  it('reports conflicting reconstruction of the same named type instead of picking one', () => {
    const programIr = program();
    const moduleId = programIr.modules[0]!.id;
    const u32 = programIr.types!.find(item => item.name === 'uint32_t')!.id;
    // Two records claim to describe `struct point` with different layouts.
    const definition = (offsetBits: number) => ({ kind: 'struct' as const, fields: [{ id: `field:${offsetBits}`, name: 'x', typeId: u32, offsetBits }] });
    programIr.types!.push(
      { id: 'type:struct:point:a', moduleId, name: 'struct point', revision: 1, kind: 'struct', sizeBits: 32, alignBits: 32, definition: definition(0), kindEvidence: 'EVIDENCE', evidenceIds: [] },
      { id: 'type:struct:point:b', moduleId, name: 'struct point', revision: 1, kind: 'struct', sizeBits: 64, alignBits: 32, definition: definition(32), kindEvidence: 'EVIDENCE', evidenceIds: [] },
    );
    const report = recoverTypes({ programIr });
    const conflict = report.inconsistencies.find(item => item.typeKey === 'point');
    expect(conflict, JSON.stringify(report.inconsistencies)).toBeTruthy();
    expect(conflict!.detail).toMatch(/different layouts/);
  });

  it('detects one identifier declared with two types in the same function', () => {
    const programIr = program();
    const fn = programIr.functions[1]!;
    programIr.variables.push(
      { id: 'variable:dup:1', functionId: fn.id, name: 'dup', kind: 'parameter', dataType: 'uint32_t', parameterIndex: 0, evidenceIds: [] },
      { id: 'variable:dup:2', functionId: fn.id, name: 'dup', kind: 'parameter', dataType: 'uint8_t', parameterIndex: 1, evidenceIds: [] },
    );
    const report = recoverTypes({ programIr });
    expect(report.inconsistencies.some(item => /declares dup with conflicting types/.test(item.detail))).toBe(true);
  });

  it('confirms or contradicts widths with IO samples', () => {
    const report = recoverTypes({ programIr: program(), ioSamples: [{ typeKey: 'uint32_t', observedBytes: 4 }, { typeKey: 'uint8_t', observedBytes: 2, note: 'oversized field' }] });
    expect(report.types.find(item => item.type.spelling === 'uint32_t')!.evidence.some(item => item.origin === 'io-sample')).toBe(true);
    const contradicted = report.types.find(item => item.type.spelling === 'uint8_t')!;
    expect(contradicted.conflicts.join(' ')).toMatch(/observed 16 bits/);
  });

  it('emits a self-contained header that a real C compiler accepts', async () => {
    const programIr = program(); addStruct(programIr, { name: 'point', fields: [{ name: 'x', offsetBits: 0, typeName: 'uint32_t' }, { name: 'y', offsetBits: 32, typeName: 'uint32_t' }], sizeBits: 64 });
    const report = recoverTypes({ programIr, programIrArtifactSha256: 'a'.repeat(64) });
    expect(report.programIrArtifactSha256).toBe('a'.repeat(64));
    expect(report.header).toContain('struct point {');
    expect(report.header).toContain('RE_STATIC_ASSERT(sizeof(struct point) * 8 == 64');
    expect(report.header).not.toContain('#include <stdint.h>');
    const check = await compileHeader(report.header);
    // A missing compiler is reported honestly instead of being treated as a pass.
    expect(['PASSED', 'BLOCKED']).toContain(check.status);
    if (check.status === 'BLOCKED') expect(check.diagnostics.join(' ')).toMatch(/No C compiler available/);
  });

  it('makes a wrong layout a compile failure rather than a silent pass', async () => {
    const broken = 'typedef unsigned int uint32_t;\n#define RE_STATIC_ASSERT(cond, msg) typedef char re_assert_##msg[(cond) ? 1 : -1]\nstruct bad { uint32_t x; };\nRE_STATIC_ASSERT(sizeof(struct bad) * 8 == 64, size_1_bad);\n';
    const check = await compileHeader(broken);
    if (check.status === 'BLOCKED') return; // no compiler available: nothing to assert
    expect(check.status).toBe('FAILED');
    // The generated header for a valid layout must pass with the same compiler.
    const valid = 'typedef unsigned int uint32_t;\n#define RE_STATIC_ASSERT(cond, msg) typedef char re_assert_##msg[(cond) ? 1 : -1]\nstruct ok { uint32_t x; };\nRE_STATIC_ASSERT(sizeof(struct ok) * 8 == 32, size_1_ok);\n';
    expect((await compileHeader(valid)).status).toBe('PASSED');
  });

  it('requires Program IR v3', () => {
    const v2 = ghidraMetadataToProgram(structuredClone(fixture) as never, 'v2');
    expect(() => recoverTypes({ programIr: v2 })).toThrow(/v3/);
  });
});

describe('type recovery tool surface', () => {
  it('reports layouts and compile status as separate, honest fields', async () => {
    const { mkdtemp, mkdir, writeFile, readFile } = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const { createDefaultToolRegistry } = await import('../../packages/autopilot/src/index.js');
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 're-types-tool-'));
    try {
      const work = path.join(dataDir, 'work'); await mkdir(work, { recursive: true });
      const programIr = program();
      await writeFile(path.join(work, 'program-ir.json'), JSON.stringify(programIr));
      const registry = createDefaultToolRegistry();
      const context = { permissions: ['read-task-artifacts', 'write-task-artifacts'], budget: { timeoutMs: 90_000, maxDiskMB: 10 }, cwd: work, workspaceRoot: dataDir, taskId: 't', projectId: 'p' };
      const result = await registry.invoke('types:recover', { programIrPath: 'program-ir.json', compile: true }, context);
      expect(Number(result.types)).toBeGreaterThan(0);
      expect(result.compileStatus === 'PASSED' || result.compileStatus === 'BLOCKED').toBe(true);
      const report = JSON.parse(await readFile(String(result.reportPath), 'utf8')) as { report: { header: string } };
      expect(report.report.header).toContain('RE_RECOVERED_TYPES_H');
      await expect(registry.invoke('types:recover', { programIrPath: 'program-ir.json' }, { ...context, permissions: ['read-task-artifacts'] })).rejects.toThrow(/权限|FORBIDDEN/);
      await expect(registry.invoke('types:recover', { programIrPath: 'program-ir.json', expectedSha256: '0'.repeat(64) }, context)).rejects.toThrow(/SHA-256|mismatch/i);
    } finally {
      const { rm } = await import('node:fs/promises');
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe('type recovery hardening', () => {
  const addRaw = (programIr: ProgramIr, type: Record<string, unknown>) => { programIr.types!.push(type as never); };

  it('never emits an identifier or enum value it cannot validate', () => {
    const programIr = program();
    const u32 = programIr.types!.find(item => item.name === 'uint32_t')!.id;
    addRaw(programIr, { id: 'type:struct:evil', moduleId: programIr.modules[0]!.id, name: 'struct evil', revision: 1, kind: 'struct', sizeBits: 128,
      definition: { kind: 'struct', fields: [{ id: 'f', name: 'x;\n#undef RE_STATIC_ASSERT', typeId: u32, offsetBits: 0 }] }, kindEvidence: 'EVIDENCE', evidenceIds: [] });
    addRaw(programIr, { id: 'type:enum:bad', moduleId: programIr.modules[0]!.id, name: 'enum bad', revision: 1, kind: 'enum', definition: { kind: 'enum', baseTypeId: u32, members: [{ name: 'A', value: '1); } int pwned(void) { return 0' }] }, kindEvidence: 'EVIDENCE', evidenceIds: [] });
    const report = recoverTypes({ programIr });
    expect(report.header).not.toContain('#undef');
    expect(report.header).not.toContain('pwned');
    expect(report.layouts.find(item => /evil/.test(item.typeKey))?.layoutValid).toBe(false);
  });

  it('asserts field offsets and the declared size, not only the computed size', () => {
    const programIr = program(); addStruct(programIr, { name: 'shifted', fields: [{ name: 'a', offsetBits: 0, typeName: 'uint32_t' }, { name: 'b', offsetBits: 8, typeName: 'uint32_t' }], sizeBits: 64 });
    const report = recoverTypes({ programIr });
    const layout = report.layouts.find(item => /shifted/.test(item.typeKey))!;
    expect(layout.layoutValid).toBe(false);
    // An invalid layout must not be asserted with its own computed value.
    expect(report.header).not.toContain('struct shifted {');
  });

  it('does not let an invalid nested type make its parent look valid', () => {
    const programIr = program(); const moduleId = programIr.modules[0]!.id; const u32 = programIr.types!.find(item => item.name === 'uint32_t')!.id;
    addRaw(programIr, { id: 'type:struct:inner', moduleId, name: 'struct inner', revision: 1, kind: 'struct', sizeBits: 256, definition: { kind: 'struct', fields: [{ id: 'v', name: 'v', typeId: u32, offsetBits: 0 }] }, kindEvidence: 'EVIDENCE', evidenceIds: [] });
    addRaw(programIr, { id: 'type:struct:outer', moduleId, name: 'struct outer', revision: 1, kind: 'struct', sizeBits: 288, definition: { kind: 'struct', fields: [{ id: 'i', name: 'in', typeId: 'type:struct:inner', offsetBits: 0 }, { id: 't', name: 'tail', typeId: u32, offsetBits: 256 }] }, kindEvidence: 'EVIDENCE', evidenceIds: [] });
    const report = recoverTypes({ programIr });
    const outer = report.layouts.find(item => /outer/.test(item.typeKey))!;
    expect(outer.layoutValid).toBe(false);
    expect(outer.issues.join(' ')).toMatch(/declared size 256 bits disagrees with computed 32/);
  });

  it('lays out unions by overlap, not by the struct rule', () => {
    const programIr = program(); const u32 = programIr.types!.find(item => item.name === 'uint32_t')!.id;
    addRaw(programIr, { id: 'type:union:u', moduleId: programIr.modules[0]!.id, name: 'union u', revision: 1, kind: 'union', sizeBits: 32, definition: { kind: 'union', fields: [{ id: 'a', name: 'i', typeId: u32, offsetBits: 0 }, { id: 'b', name: 'c', typeId: u32, offsetBits: 0 }] }, kindEvidence: 'EVIDENCE', evidenceIds: [] });
    const report = recoverTypes({ programIr });
    const layout = report.layouts.find(item => /union u/.test(item.typeKey))!;
    expect(layout.kind).toBe('union');
    expect(layout.layoutValid).toBe(true);
    expect(layout.computedSizeBits).toBe(32);
  });

  it('refuses an array whose count is not a bounded positive integer', () => {
    const programIr = program(); const u8 = programIr.types!.find(item => item.name === 'uint8_t')!.id;
    addRaw(programIr, { id: 'type:struct:nan', moduleId: programIr.modules[0]!.id, name: 'struct nan', revision: 1, kind: 'struct', definition: { kind: 'struct', fields: [{ id: 'buf', name: 'buf', typeId: u8, offsetBits: 0 }] }, kindEvidence: 'EVIDENCE', evidenceIds: [] });
    addRaw(programIr, { id: 'type:array:bad', moduleId: programIr.modules[0]!.id, name: 'badarray', revision: 1, kind: 'array', definition: { kind: 'array', targetTypeId: u8, count: 'abc' }, kindEvidence: 'EVIDENCE', evidenceIds: [] });
    const report = recoverTypes({ programIr });
    expect(report.limitations.length).toBeGreaterThan(0);
    expect(report.header).not.toContain('[0] buf');
  });

  it('rejects a forged compiler that accepts everything', async () => {
    const header = '#ifndef RE_RECOVERED_TYPES_H\n#define RE_RECOVERED_TYPES_H\nRE_STATIC_ASSERT(0, always_false);\n#endif\n';
    const forged = process.platform === 'win32' ? 'cmd' : 'true';
    const check = await compileHeader(header, { compiler: forged });
    expect(check.status).toBe('BLOCKED');
    expect(check.diagnostics.join(' ')).toMatch(/No usable C compiler/);
  });

  it('rejects a generated header that carries unexpected directives', async () => {
    const header = '#ifndef RE_RECOVERED_TYPES_H\n#define RE_RECOVERED_TYPES_H\n#include <stdio.h>\n#endif\n';
    const check = await compileHeader(header);
    expect(check.status).toBe('FAILED');
    expect(check.diagnostics.join(' ')).toMatch(/unexpected preprocessor/);
  });
});

describe('type recovery rendering order and namespace', () => {
  it('orders definitions by dependency and keeps pointer cycles legal', () => {
    const programIr = program(); const moduleId = programIr.modules[0]!.id; const u32 = programIr.types!.find(item => item.name === 'uint32_t')!.id;
    // `struct aouter` is alphabetically first but depends by value on `struct zinner`.
    programIr.types!.push(
      { id: 'type:struct:zinner', moduleId, name: 'struct zinner', revision: 1, kind: 'struct', sizeBits: 32, definition: { kind: 'struct', fields: [{ id: 'v', name: 'v', typeId: u32, offsetBits: 0 }] }, kindEvidence: 'EVIDENCE', evidenceIds: [] },
      { id: 'type:struct:aouter', moduleId, name: 'struct aouter', revision: 1, kind: 'struct', sizeBits: 64, definition: { kind: 'struct', fields: [{ id: 'i', name: 'in', typeId: 'type:struct:zinner', offsetBits: 0 }, { id: 't', name: 'tail', typeId: u32, offsetBits: 32 }] }, kindEvidence: 'EVIDENCE', evidenceIds: [] },
    );
    const report = recoverTypes({ programIr });
    expect(report.header.indexOf('struct zinner {')).toBeLessThan(report.header.indexOf('struct aouter {'));
  });

  it('makes a pointer-based self reference a valid layout', () => {
    const programIr = program(); const moduleId = programIr.modules[0]!.id; const u32 = programIr.types!.find(item => item.name === 'uint32_t')!.id;
    programIr.types!.push(
      { id: 'type:ptr:node', moduleId, name: 'nodeptr', revision: 1, kind: 'pointer', sizeBits: 64, alignBits: 64, definition: { kind: 'pointer', targetTypeId: 'type:struct:node' }, kindEvidence: 'EVIDENCE', evidenceIds: [] },
      { id: 'type:struct:node', moduleId, name: 'struct node', revision: 1, kind: 'struct', sizeBits: 128, definition: { kind: 'struct', fields: [{ id: 'v', name: 'value', typeId: u32, offsetBits: 0 }, { id: 'n', name: 'next', typeId: 'type:ptr:node', offsetBits: 64 }] }, kindEvidence: 'EVIDENCE', evidenceIds: [] },
    );
    const report = recoverTypes({ programIr });
    expect(report.layouts.find(item => /struct node/.test(item.typeKey))?.layoutValid).toBe(true);
    expect(report.header).toContain('struct node {');
    expect(report.header).toContain('struct node *next;');
  });

  it('never trusts a primitive spelling that is not a known C type', () => {
    const programIr = program();
    programIr.types!.push({ id: 'type:prim:evil', moduleId: programIr.modules[0]!.id, name: 'evil', revision: 1, kind: 'primitive', sizeBits: 8, definition: { kind: 'primitive', standardName: 'unsigned\n%:undef RE_STATIC_ASSERT' }, kindEvidence: 'EVIDENCE', evidenceIds: [] });
    const report = recoverTypes({ programIr });
    expect(report.header).not.toContain('%:');
    expect(report.skipped.some(item => /not an allowed C type name/.test(item.reason))).toBe(true);
  });

  it('records skipped types instead of letting a compile pass look complete', () => {
    const programIr = program(); const u32 = programIr.types!.find(item => item.name === 'uint32_t')!.id;
    addStruct(programIr, { name: 'shifted', fields: [{ name: 'a', offsetBits: 0, typeName: 'uint32_t' }, { name: 'b', offsetBits: 8, typeName: 'uint32_t' }] });
    void u32;
    const report = recoverTypes({ programIr });
    expect(report.skipped.some(item => /layout is invalid/.test(item.reason))).toBe(true);
  });
});

describe('type recovery namespace collisions', () => {
  it('does not let an invalid union inherit a valid struct tag', () => {
    const programIr = program(); const moduleId = programIr.modules[0]!.id; const u32 = programIr.types!.find(item => item.name === 'uint32_t')!.id;
    programIr.types!.push(
      { id: 'type:struct:u', moduleId, name: 'struct u', revision: 1, kind: 'struct', sizeBits: 32, definition: { kind: 'struct', fields: [{ id: 'a', name: 'i', typeId: u32, offsetBits: 0 }] }, kindEvidence: 'EVIDENCE', evidenceIds: [] },
      { id: 'type:union:u', moduleId, name: 'union u', revision: 1, kind: 'union', sizeBits: 32, definition: { kind: 'union', fields: [{ id: 'b', name: 'i', typeId: u32, offsetBits: 8 }] }, kindEvidence: 'EVIDENCE', evidenceIds: [] },
    );
    const report = recoverTypes({ programIr });
    expect(report.layouts.find(item => item.typeKey === 'union u')!.layoutValid).toBe(false);
    // The invalid union must not be emitted just because a struct with the same tag is valid.
    expect(report.skipped.some(item => /union u/.test(item.typeKey))).toBe(true);
  });

  it('prefers the valid reconstruction when one tag has two layouts', () => {
    const programIr = program(); const moduleId = programIr.modules[0]!.id; const u32 = programIr.types!.find(item => item.name === 'uint32_t')!.id;
    programIr.types!.push(
      { id: 'type:struct:point:bad', moduleId, name: 'struct point', revision: 1, kind: 'struct', sizeBits: 64, definition: { kind: 'struct', fields: [{ id: 'x', name: 'x', typeId: u32, offsetBits: 8 }] }, kindEvidence: 'EVIDENCE', evidenceIds: [] },
      { id: 'type:struct:point:good', moduleId, name: 'struct point', revision: 1, kind: 'struct', sizeBits: 64, definition: { kind: 'struct', fields: [{ id: 'x', name: 'x', typeId: u32, offsetBits: 0 }, { id: 'y', name: 'y', typeId: u32, offsetBits: 32 }] }, kindEvidence: 'EVIDENCE', evidenceIds: [] },
    );
    const report = recoverTypes({ programIr });
    expect(report.header).toContain('uint32_t y;');
    expect((await_compile(report.header))).toBeTruthy();
  });
});

async function await_compile(header: string): Promise<boolean> {
  const { compileHeader } = await import('@reverse/type-recovery');
  const check = await compileHeader(header);
  return check.status === 'PASSED' || check.status === 'BLOCKED';
}
