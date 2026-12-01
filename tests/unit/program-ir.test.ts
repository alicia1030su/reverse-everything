import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { assertProgramIr, ghidraMetadataToProgram, inferSemanticHypotheses, ProgramQuery, programStats, upgradeProgramIrToV2, upgradeProgramIrToV3, type GhidraProgramInput } from '@reverse/program-ir';

async function fixture(): Promise<GhidraProgramInput> {
  return JSON.parse(await readFile('tests/fixtures/program-ir/ghidra-metadata.json', 'utf8')) as GhidraProgramInput;
}

describe('Program IR', () => {
  it('converts structured Ghidra output without inventing missing facts', async () => {
    const program = ghidraMetadataToProgram(await fixture(), 'fixture');
    assertProgramIr(program);
    expect(program.functions).toHaveLength(3);
    expect(program.blocks).toHaveLength(5);
    expect(program.instructions).toHaveLength(7);
    expect(program.variables).toHaveLength(4);
    expect(programStats(program)).toMatchObject({ functions: 3, internalFunctions: 2, externalFunctions: 1, calls: 1, xrefs: 2 });
    expect(program.functions.find(fn => fn.name === 'sum_bytes')).toMatchObject({ signature: 'uint8_t sum_bytes(uint8_t *data, uint32_t length)', callingConvention: '__stdcall', returnType: 'uint8_t' });
    expect(program.instructions[0]?.pcode).toContain('INT_EQUAL length,0');
  });

  it('queries function context, call path, data references and CFG loops', async () => {
    const program = ghidraMetadataToProgram(await fixture(), 'fixture');
    const query = new ProgramQuery(program);
    const context = query.context('sum_bytes');
    expect(context.fn.id).toMatch(/^fn:[a-f0-9]{16}:0x101000$/);
    expect(context.variables.map(variable => variable.name)).toEqual(['data', 'length', 'sum']);
    expect(context.callees).toHaveLength(0);
    expect(context.callers.map(fn => fn.name)).toEqual(['main']);
    expect(query.context('main').data.map(item => item.value)).toContain('abc');
    expect(query.callPath('main', 'sum_bytes')?.map(fn => fn.name)).toEqual(['main', 'sum_bytes']);
    expect(query.reachableBlocks('sum_bytes')).toHaveLength(4);
    expect(query.backEdges()).toHaveLength(1);
    expect(query.instructionPcode('sum_bytes', 2)).toHaveLength(2);
    expect(query.searchData('ABC')[0]?.address).toBe('0x103000');
  });

  it('finds every cycle edge across strongly connected components without crossing components', async () => {
    const base = ghidraMetadataToProgram(await fixture(), 'scc-fixture');
    const block = (id: string, successorIds: string[]) => ({ id, functionId: 'fn', start: id, end: id, instructionIds: [], successorIds, predecessorIds: [], evidenceIds: [] });
    const blocks = [block('a', ['b']), block('b', ['c']), block('c', ['a', 'd']), block('d', ['e']), block('e', ['d']), block('f', ['f']), block('g', [])];
    const edges = new ProgramQuery({ ...base, blocks }).backEdges().map(edge => `${edge.source.id}->${edge.target.id}`).sort();
    expect(edges).toEqual(['a->b', 'b->c', 'c->a', 'd->e', 'e->d', 'f->f']);
  });

  it('marks rule-based semantics as inference and supplies a falsification test', async () => {
    const base = ghidraMetadataToProgram(await fixture(), 'fixture');
    const program = { ...base, hypotheses: inferSemanticHypotheses(base) };
    assertProgramIr(program);
    expect(program.hypotheses.map(item => item.kind)).toContain('iteration');
    expect(program.hypotheses.every(item => item.kindEvidence === 'INFERENCE' && item.falsification.length > 10)).toBe(true);
  });

  it('upgrades to schema v2 with conservative dataflow and function summaries', async () => {
    const base = ghidraMetadataToProgram(await fixture(), 'fixture');
    const program = upgradeProgramIrToV2(base);
    assertProgramIr(program);
    expect(program.schemaVersion).toBe(2);
    expect(base.schemaVersion).toBe(1);
    expect(programStats(program)).toMatchObject({ dataflowEdges: 8, functionSummaries: 3 });
    const query = new ProgramQuery(program);
    expect(query.definitions('sum_bytes', 'sum')).toHaveLength(2);
    expect(query.uses('sum_bytes', 'sum')).toHaveLength(3);
    expect(query.uses('sum_bytes', 'data')).toHaveLength(1);
    expect(query.summary('sum_bytes')).toMatchObject({ readVariables: ['length', 'sum', 'data'], writtenVariables: ['sum'], returnVariables: ['sum'], loopCount: 1, kindEvidence: 'INFERENCE' });
    expect(program.dataflow?.every(edge => edge.kindEvidence === 'INFERENCE' && edge.evidenceIds.length > 0)).toBe(true);
    expect(() => new ProgramQuery(base).summary('sum_bytes')).toThrow(/No schema v2 summary/);
  });

  it('models memory, types, loops, call effects and indirect calls without inventing resolution', async () => {
    const metadata = await fixture();
    metadata.functions[0]!.blocks![1]!.instructions![0]!.pcode = ['LOAD RAX:8,[ram],*[ram] RBX', 'STORE [ram],*[ram] RBX,RAX:8', 'INT_ADD sum,sum,data'];
    metadata.functions[1]!.blocks![0]!.instructions![0]!.pcode = ['CALLIND *[ram] RAX'];
    const program = upgradeProgramIrToV2(ghidraMetadataToProgram(metadata, 'semantic-fixture'));
    assertProgramIr(program);
    const query = new ProgramQuery(program);
    expect(query.memoryAccesses('sum_bytes')).toEqual(expect.arrayContaining([
      expect.objectContaining({ access: 'read', address: 'RBX', space: 'unknown' }),
      expect.objectContaining({ access: 'write', address: 'RBX', space: 'unknown' }),
    ]));
    expect(query.typeInferences('sum_bytes')).toEqual(expect.arrayContaining([
      expect.objectContaining({ location: 'RDI', inferredType: 'uint8_t *', source: 'ghidra', kindEvidence: 'EVIDENCE' }),
      expect.objectContaining({ location: 'RAX', inferredType: 'uint64_t', widthBits: 64, source: 'pcode', kindEvidence: 'INFERENCE' }),
    ]));
    expect(query.loops('sum_bytes')).toEqual([expect.objectContaining({ kind: 'natural', headerBlockId: expect.any(String) })]);
    expect(query.loops('sum_bytes')[0]!.bodyBlockIds).not.toContain(program.functions.find(fn => fn.name === 'sum_bytes')!.blockIds[0]);
    expect(query.callEffects('main')).toEqual([expect.objectContaining({ calleeId: program.functions.find(fn => fn.name === 'sum_bytes')!.id, parameterReads: [0, 1], memoryEffects: 'read-write' })]);
    expect(query.indirectCalls('main')).toEqual([expect.objectContaining({ resolved: false, kindEvidence: 'UNKNOWN' })]);
    expect(query.defUseChain('sum_bytes', 'sum').length).toBeGreaterThan(0);
    expect(query.useDefChain('sum_bytes', 'sum').length).toBeGreaterThan(0);
  });

  it('upgrades to v3 without changing v2 semantics and adds traceable raw projections', async () => {
    const base = upgradeProgramIrToV2(ghidraMetadataToProgram(await fixture(), 'v3-fixture'));
    base.provenance = { inputSha256: 'a'.repeat(64), analyzer: 'fixture', analyzerVersion: '1', environment: 'test', generatedAt: '2026-01-01T00:00:00.000Z' };
    const before = new ProgramQuery(base).defUseChain('sum_bytes', 'sum');
    const v3 = upgradeProgramIrToV3(base); assertProgramIr(v3);
    expect(v3.schemaVersion).toBe(3); expect(v3.types?.every(type => type.kind === 'opaque')).toBe(true);
    expect(v3.signatures?.every(signature => signature.parseStatus === 'raw-only')).toBe(true);
    expect(v3.expressions).toHaveLength(base.instructions.length); expect(v3.dependencies).toHaveLength(base.dataflow!.length);
    expect(v3.decompilations?.length).toBeGreaterThan(0); expect(v3.imports).toHaveLength(1); expect(v3.artifacts).toHaveLength(2);
    expect(new ProgramQuery(v3).defUseChain('sum_bytes', 'sum')).toEqual(before);
    expect(upgradeProgramIrToV3(v3)).toEqual(v3);
    expect(programStats(base)).not.toHaveProperty('types');
  });

  it('rejects v3 type cycles, pseudocode hash drift and false equivalence claims', async () => {
    const base = upgradeProgramIrToV2(ghidraMetadataToProgram(await fixture(), 'v3-invalid'));
    base.provenance = { inputSha256: 'a'.repeat(64), analyzer: 'fixture', analyzerVersion: '1', environment: 'test', generatedAt: '2026-01-01T00:00:00.000Z' };
    const cycle = upgradeProgramIrToV3(base); cycle.types![0]!.kind = 'pointer'; cycle.types![0]!.definition = { kind: 'pointer', targetTypeId: cycle.types![0]!.id };
    expect(() => assertProgramIr(cycle)).toThrow(/cycle/);
    const hash = upgradeProgramIrToV3(base); hash.decompilations![0]!.pseudocodeSha256 = 'b'.repeat(64);
    expect(() => assertProgramIr(hash)).toThrow(/hash mismatch/);
    const behavior = upgradeProgramIrToV3(base); behavior.behaviorVerifications = [{ id: 'behavior:1', status: 'SAMPLE_EQUIVALENT', method: 'differential-execution', subjectSha256: 'a'.repeat(64), programIrSha256: 'b'.repeat(64), testSetSha256: 'c'.repeat(64), testCount: 1, environment: 'test', sandbox: { status: 'enclosed' }, completeEquivalenceProven: true, kindEvidence: 'VERIFIED', evidenceIds: [], limitations: [] } as never];
    expect(() => assertProgramIr(behavior)).toThrow(/Invalid behavior/);
    const unsupported = upgradeProgramIrToV3(base); unsupported.behaviorVerifications = [{ id: 'behavior:2', status: 'SUPPORTED', method: 'unit-test', subjectSha256: 'a'.repeat(64), programIrSha256: 'b'.repeat(64), testSetSha256: 'c'.repeat(64), testCount: 0, environment: 'test', sandbox: { status: 'not-required' }, completeEquivalenceProven: false, kindEvidence: 'INFERENCE', evidenceIds: [], limitations: [] }];
    expect(() => assertProgramIr(unsupported)).toThrow(/lacks evidence/);
    const recursive = upgradeProgramIrToV3(base); const node = recursive.types![0]!; node.kind = 'struct'; node.definition = { kind: 'struct', fields: [{ id: 'field:next', name: 'next', typeId: 'type:node-pointer', offsetBits: 0 }] }; recursive.types!.push({ id: 'type:node-pointer', moduleId: node.moduleId, name: 'Node *', revision: 1, kind: 'pointer', definition: { kind: 'pointer', targetTypeId: node.id }, kindEvidence: 'EVIDENCE', evidenceIds: [] });
    expect(() => assertProgramIr(recursive)).not.toThrow();
  });

  it('does not invent reaching definitions across mutually exclusive branches', async () => {
    const source = ghidraMetadataToProgram(await fixture(), 'branches');
    const fn = source.functions.find(item => item.name === 'sum_bytes')!;
    const block = (id: string, predecessorIds: string[], successorIds: string[]) => ({ id, functionId: fn.id, start: id, end: id, instructionIds: [], predecessorIds, successorIds, evidenceIds: [] });
    const instruction = (id: string, blockId: string, pcode: string[]) => ({ id, functionId: fn.id, blockId, address: id, mnemonic: 'COPY', pcode, pcodeStatus: 'available' as const, evidenceIds: [] });
    const blocks = [block('entry', [], ['left', 'right']), block('left', ['entry'], ['exit']), block('right', ['entry'], ['exit']), block('exit', ['left', 'right'], [])];
    blocks[1]!.instructionIds = ['il']; blocks[2]!.instructionIds = ['ir'];
    const instructions = [instruction('il', 'left', ['COPY x,0']), instruction('ir', 'right', ['COPY y,x'])];
    const dataflow = [
      { id: 'dx', functionId: fn.id, instructionId: 'il', variable: 'x', access: 'write' as const, kindEvidence: 'INFERENCE' as const, evidenceIds: [] },
      { id: 'rx', functionId: fn.id, instructionId: 'ir', variable: 'x', access: 'read' as const, kindEvidence: 'INFERENCE' as const, evidenceIds: [] },
      { id: 'dy', functionId: fn.id, instructionId: 'ir', variable: 'y', access: 'write' as const, kindEvidence: 'INFERENCE' as const, evidenceIds: [] },
    ];
    const query = new ProgramQuery({ ...source, schemaVersion: 2, functions: source.functions.map(item => item.id === fn.id ? { ...item, blockIds: blocks.map(block => block.id) } : item), blocks, instructions, dataflow });
    expect(query.defUseChain(fn.id, 'x')).toEqual([]);
    expect(query.useDefChain(fn.id, 'x')).toEqual([]);
  });

  it('uses instruction-local read-before-write semantics for reaching definitions', async () => {
    const source = ghidraMetadataToProgram(await fixture(), 'same-instruction');
    const fn = source.functions.find(item => item.name === 'sum_bytes')!;
    const block = { id: 'b', functionId: fn.id, start: 'b', end: 'b', instructionIds: ['i1', 'i2'], predecessorIds: [], successorIds: [], evidenceIds: [] };
    const instruction = (id: string, pcode: string[]) => ({ id, functionId: fn.id, blockId: 'b', address: id, mnemonic: 'COPY', pcode, pcodeStatus: 'available' as const, evidenceIds: [] });
    const instructions = [instruction('i1', ['COPY x,x']), instruction('i2', ['COPY y,x'])];
    const edge = (id: string, instructionId: string, access: 'read' | 'write') => ({ id, functionId: fn.id, instructionId, variable: 'x', access, kindEvidence: 'INFERENCE' as const, evidenceIds: [] });
    const query = new ProgramQuery({ ...source, schemaVersion: 2, functions: source.functions.map(item => item.id === fn.id ? { ...item, blockIds: ['b'] } : item), blocks: [block], instructions, dataflow: [edge('w1', 'i1', 'write'), edge('r1', 'i1', 'read'), edge('r2', 'i2', 'read')] });
    expect(query.defUseChain(fn.id, 'x').map(pair => `${pair.definition.instructionId}->${pair.use.instructionId}`)).toEqual(['i1->i2']);
    expect(query.useDefChain(fn.id, 'x').map(pair => `${pair.definition.instructionId}->${pair.use.instructionId}`)).toEqual(['i1->i2']);
  });

  it('kills predecessor definitions after a block-local redefinition', async () => {
    const source = ghidraMetadataToProgram(await fixture(), 'kill');
    const fn = source.functions.find(item => item.name === 'sum_bytes')!;
    const block = (id: string, instructionIds: string[], predecessorIds: string[], successorIds: string[]) => ({ id, functionId: fn.id, start: id, end: id, instructionIds, predecessorIds, successorIds, evidenceIds: [] });
    const instruction = (id: string, blockId: string, pcode: string[]) => ({ id, functionId: fn.id, blockId, address: id, mnemonic: 'COPY', pcode, pcodeStatus: 'available' as const, evidenceIds: [] });
    const edge = (id: string, instructionId: string, access: 'read' | 'write') => ({ id, functionId: fn.id, instructionId, variable: 'x', access, kindEvidence: 'INFERENCE' as const, evidenceIds: [] });
    const query = new ProgramQuery({ ...source, schemaVersion: 2,
      functions: source.functions.map(item => item.id === fn.id ? { ...item, blockIds: ['entry', 'b'] } : item),
      blocks: [block('entry', ['i1'], [], ['b']), block('b', ['i2', 'i3'], ['entry'], [])],
      instructions: [instruction('i1', 'entry', ['COPY x,0']), instruction('i2', 'b', ['COPY x,1']), instruction('i3', 'b', ['COPY y,x'])],
      dataflow: [edge('w1', 'i1', 'write'), edge('w2', 'i2', 'write'), edge('r3', 'i3', 'read')],
    });
    expect(query.useDefChain(fn.id, 'x').map(pair => pair.definition.instructionId)).toEqual(['i2']);
  });

  it('reports irreducible cyclic SCCs instead of silently omitting loops', async () => {
    const source = ghidraMetadataToProgram(await fixture(), 'irreducible');
    const original = source.functions.find(item => item.name === 'sum_bytes')!;
    const fn = { ...original, entry: 'entry', bodyStart: 'entry' };
    const block = (id: string, predecessorIds: string[], successorIds: string[]) => ({ id, functionId: fn.id, start: id, end: id, instructionIds: [], predecessorIds, successorIds, evidenceIds: [] });
    const program = upgradeProgramIrToV2({ ...source, functions: [{ ...fn, blockIds: ['a', 'b', 'entry'], parameterIds: [], localIds: [], calleeIds: [], callerIds: [] }], blocks: [block('a', ['entry', 'b'], ['b']), block('b', ['entry', 'a'], ['a']), block('entry', [], ['a', 'b'])], instructions: [], variables: [], calls: [], xrefs: [] });
    assertProgramIr(program, { allowPartial: true });
    expect(new ProgramQuery(program).loops(fn.id)).toEqual([expect.objectContaining({ kind: 'irreducible', bodyBlockIds: ['a', 'b'] })]);
    expect(program.summaries?.find(item => item.functionId === fn.id)?.loopCount).toBe(1);
  });

  it('keeps unknown callee effects unknown and classifies memory only by address space', async () => {
    const metadata = await fixture();
    metadata.functions[0]!.blocks![0]!.instructions![0]!.pcode = ['CALL 0x1'];
    metadata.functions[0]!.blocks![1]!.instructions![0]!.pcode = ['LOAD RAX:8,[ram],*[ram] global_ptr', 'LOAD RBX:8,[stack],*[stack] RAX'];
    const program = upgradeProgramIrToV2(ghidraMetadataToProgram(metadata, 'unknown-effects'));
    const query = new ProgramQuery(program);
    expect(query.callEffects('main')).toEqual([expect.objectContaining({ memoryEffects: 'unknown', kindEvidence: 'UNKNOWN' })]);
    expect(query.memoryAccesses('sum_bytes')).toEqual(expect.arrayContaining([
      expect.objectContaining({ address: 'global_ptr', space: 'unknown' }),
      expect.objectContaining({ address: 'RAX', space: 'stack' }),
    ]));
  });

  it('rejects invalid schema v2 ownership and promoted dataflow claims', async () => {
    const program = upgradeProgramIrToV2(ghidraMetadataToProgram(await fixture(), 'fixture'));
    const badOwnership = structuredClone(program);
    badOwnership.dataflow![0]!.functionId = badOwnership.functions.find(fn => fn.name === 'main')!.id;
    expect(() => assertProgramIr(badOwnership)).toThrow(/inconsistent function ownership/);
    const promoted = structuredClone(program);
    promoted.dataflow![0]!.kindEvidence = 'EVIDENCE' as 'INFERENCE';
    expect(() => assertProgramIr(promoted)).toThrow(/cannot be promoted to fact/);
    const missing = structuredClone(program) as unknown as { schemaVersion: 2; dataflow?: unknown; summaries?: unknown };
    delete missing.dataflow;
    expect(() => assertProgramIr(missing as never)).toThrow(/requires dataflow and summaries/);
  });

  it('propagates transitive memory effects and incomplete callee uncertainty', async () => {
    const source = ghidraMetadataToProgram(await fixture(), 'transitive-effects');
    const caller = source.functions.find(fn => fn.name === 'main')!;
    const wrapper = source.functions.find(fn => fn.name === 'sum_bytes')!;
    const leaf = source.functions.find(fn => fn.name === 'memcpy')!;
    const callInstruction = source.instructions.find(item => item.functionId === wrapper.id)!;
    callInstruction.pcode = ['CALL 0x104000'];
    const leafBlock = { id: 'leaf-block', functionId: leaf.id, start: '0x104000', end: '0x104001', instructionIds: ['leaf-store'], predecessorIds: [], successorIds: [], evidenceIds: [...leaf.evidenceIds] };
    const leafInstruction = { id: 'leaf-store', functionId: leaf.id, blockId: leafBlock.id, address: '0x104000', mnemonic: 'STORE', pcode: ['STORE [ram],*[ram] RBX,RAX:8'], pcodeStatus: 'available' as const, evidenceIds: [...leaf.evidenceIds] };
    const calls = [...source.calls, { id: 'wrapper-leaf', callerId: wrapper.id, calleeId: leaf.id, instructionId: callInstruction.id, evidenceIds: [] }];
    const input = { ...source, functions: source.functions.map(fn => fn.id === wrapper.id ? { ...fn, calleeIds: [leaf.id] } : fn.id === leaf.id ? { ...fn, external: false, entry: leafBlock.start, bodyStart: leafBlock.start, blockIds: [leafBlock.id], callerIds: [wrapper.id] } : fn), blocks: [...source.blocks, leafBlock], instructions: [...source.instructions, leafInstruction], calls };
    const complete = upgradeProgramIrToV2(input);
    expect(complete.summaries?.map(summary => summary.limitations)).toEqual([[], [], []]);
    expect(new ProgramQuery(complete).callEffects(caller.id)).toEqual([expect.objectContaining({ memoryEffects: 'write', kindEvidence: 'INFERENCE' })]);
    const incompleteInput = structuredClone(input);
    const missing = incompleteInput.instructions.find(item => item.id === 'leaf-store')!;
    missing.pcode = []; missing.pcodeStatus = 'unavailable';
    incompleteInput.limitations.push('P-Code was unavailable for leaf-store');
    const incomplete = upgradeProgramIrToV2(incompleteInput);
    expect(new ProgramQuery(incomplete).callEffects(caller.id)).toEqual([expect.objectContaining({ memoryEffects: 'unknown', kindEvidence: 'UNKNOWN' })]);
  });

  it('rejects cross-function loops and unresolved promoted indirect calls', async () => {
    const program = upgradeProgramIrToV2(ghidraMetadataToProgram(await fixture(), 'invalid-semantics'));
    const badLoop = structuredClone(program);
    badLoop.loops![0]!.bodyBlockIds.push(badLoop.functions.find(fn => fn.name === 'main')!.blockIds[0]!);
    expect(() => assertProgramIr(badLoop)).toThrow(/cross-function block ownership/);
    const badIndirect = structuredClone(program);
    badIndirect.indirectCalls = [{ id: 'invalid-indirect', functionId: program.functions[0]!.id, instructionId: program.instructions[0]!.id, resolved: true, kindEvidence: 'UNKNOWN', evidenceIds: [] }];
    expect(() => assertProgramIr(badIndirect)).toThrow(/inconsistent resolution evidence/);
  });

  it('keeps legacy flat metadata compatible and reports absent structure', async () => {
    const metadata = await fixture();
    const program = ghidraMetadataToProgram({ ...metadata, functions: metadata.functions.map(({ blocks: _blocks, parameters: _parameters, locals: _locals, ...fn }) => fn), globals: [], xrefs: [] }, 'legacy');
    assertProgramIr(program, { allowPartial: true });
    expect(program.blocks).toHaveLength(0);
    expect(program.instructions).toHaveLength(0);
    expect(program.limitations).toContain('Ghidra export did not contain control-flow blocks');
    expect(program.limitations).toContain('Ghidra export did not contain instruction or P-Code records');
  });

  it('binds program and function identity to the analyzed content', async () => {
    const metadata = await fixture();
    const changed = structuredClone(metadata);
    changed.functions[0]!.blocks![0]!.instructions![0]!.bytes = 'ffffff';
    const first = ghidraMetadataToProgram(metadata);
    const second = ghidraMetadataToProgram(changed);
    expect(first.id).not.toBe(second.id);
    expect(first.functions[0]!.id).not.toBe(second.functions[0]!.id);
    expect(first.evidence[0]!.id).not.toBe(second.evidence[0]!.id);
  });

  it('requires complete provenance and rejects dangling evidence references', async () => {
    const program = ghidraMetadataToProgram(await fixture(), 'fixture');
    const noProvenance = structuredClone(program); delete noProvenance.provenance;
    expect(() => assertProgramIr(noProvenance)).toThrow(/provenance/);
    const badEvidence = structuredClone(program); badEvidence.variables[0]!.evidenceIds = ['ev:missing'];
    expect(() => assertProgramIr(badEvidence)).toThrow(/Unknown variable evidence/);
    const badFunction = structuredClone(program); badFunction.variables[0]!.functionId = 'fn:missing';
    expect(() => assertProgramIr(badFunction)).toThrow(/inconsistent ownership/);
  });

  it('records unavailable P-Code as UNKNOWN instead of inventing semantics', async () => {
    const metadata = await fixture();
    metadata.functions[0]!.blocks![0]!.instructions![0]!.pcode = [];
    metadata.functions[0]!.blocks![0]!.instructions![0]!.pcodeStatus = 'unavailable';
    const program = ghidraMetadataToProgram(metadata, 'fixture');
    assertProgramIr(program);
    const instruction = program.instructions[0]!;
    expect(instruction.pcodeStatus).toBe('unavailable');
    expect(program.evidence.find(item => item.id === instruction.evidenceIds[1])?.kind).toBe('UNKNOWN');
    expect(program.limitations.join(' ')).toContain('P-Code was unavailable');
  });

  it('classifies bodyless Ghidra functions as unanalyzed instead of inventing CFG', async () => {
    const metadata = await fixture();
    metadata.functions.push({ name: 'external_stub', entry: '0x00105000', body: '0x00105000', thunk: false, external: false, blocks: [] });
    const program = ghidraMetadataToProgram(metadata, 'fixture');
    assertProgramIr(program);
    expect(program.functions.find(fn => fn.name === 'external_stub')).toMatchObject({ external: true, blockIds: [] });
    expect(program.limitations.join(' ')).toContain('no analyzable control-flow blocks');
  });

  it('binds string references only by exact function entry', async () => {
    const metadata = await fixture();
    metadata.stringReferences[0]!.functionEntry = undefined;
    const program = ghidraMetadataToProgram(metadata, 'fixture');
    expect(program.xrefs.some(item => item.type === 'string-reference')).toBe(false);
    expect(program.limitations.join(' ')).toContain('no exact function entry');
  });

  it('rejects ambiguous names rather than attaching evidence to the wrong function', async () => {
    const metadata = await fixture();
    const program = ghidraMetadataToProgram({ ...metadata, functions: [...metadata.functions, { name: 'sum_bytes', entry: '0x00999999', body: '0x00999999', thunk: false, external: false }] });
    const query = new ProgramQuery(program);
    expect(() => query.context('sum_bytes')).toThrow(/Ambiguous function name/);
    expect(query.context(program.functions.find(fn => fn.entry === '0x999999')!.id).fn.entry).toBe('0x999999');
  });
});
