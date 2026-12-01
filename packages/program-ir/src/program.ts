import type { BasicBlockIr, EvidenceKind, EvidenceRef, FunctionIr, ProgramIr, ProgramStats } from './types.js';
import { assertProgramIrV3 } from './v3-validate.js';

export class ProgramIrError extends Error {
  constructor(message: string) { super(message); this.name = 'ProgramIrError'; }
}

export function requireRef<T extends { id: string }>(items: T[], id: string, label: string): T {
  const item = items.find(candidate => candidate.id === id);
  if (!item) throw new ProgramIrError(`Unknown ${label}: ${id}`);
  return item;
}

const evidenceKinds = new Set<EvidenceKind>(['EVIDENCE', 'INFERENCE', 'UNKNOWN', 'VERIFIED']);

export function assertProgramIr(program: ProgramIr, options: { allowPartial?: boolean } = {}): void {
  if (program.schemaVersion !== 1 && program.schemaVersion !== 2 && program.schemaVersion !== 3) throw new ProgramIrError('Unsupported Program IR schema');
  if (program.schemaVersion >= 2 && (!Array.isArray(program.dataflow) || !Array.isArray(program.summaries))) throw new ProgramIrError('Schema v2 requires dataflow and summaries');
  const partial = options.allowPartial === true;
  if (!program.id) throw new ProgramIrError('Program id is required');
  if (!partial && !program.provenance) throw new ProgramIrError('Program provenance is required');
  if (program.provenance) {
    const provenance = program.provenance;
    if (!/^[a-f0-9]{64}$/i.test(provenance.inputSha256 ?? '')) throw new ProgramIrError('Program inputSha256 is invalid');
    if (!provenance.analyzer || !provenance.analyzerVersion || !provenance.environment) throw new ProgramIrError('Program analyzer provenance is incomplete');
    if (!provenance.generatedAt || !Number.isFinite(Date.parse(provenance.generatedAt))) throw new ProgramIrError('Program generatedAt is invalid');
    if (provenance.commit !== undefined && !/^[a-f0-9]{40}$/i.test(provenance.commit)) throw new ProgramIrError('Program commit is invalid');
  }
  const ids = new Map<string, number>();
  for (const collection of [program.functions, program.blocks, program.instructions, program.variables, program.calls, program.data, program.xrefs, program.evidence, program.hypotheses, ...(program.schemaVersion >= 2 ? [program.dataflow!, program.summaries!, ...(program.memoryAccesses ? [program.memoryAccesses] : []), ...(program.typeInferences ? [program.typeInferences] : []), ...(program.callEffects ? [program.callEffects] : []), ...(program.loops ? [program.loops] : []), ...(program.indirectCalls ? [program.indirectCalls] : []), ...(program.schemaVersion === 3 ? [program.types!, program.signatures!, program.expressions!, program.dependencies!, program.decompilations!, program.behaviorVerifications!, program.imports!, program.artifacts!] : [])] : [])]) {
    for (const item of collection) ids.set(item.id, (ids.get(item.id) ?? 0) + 1);
  }
  for (const [id, count] of ids) if (count !== 1) throw new ProgramIrError(`Duplicate IR id: ${id}`);
  if (!program.modules.length) throw new ProgramIrError('At least one module is required');
  for (const module of program.modules) for (const id of module.evidenceIds) requireRef(program.evidence, id, 'module evidence');
  for (const evidence of program.evidence) if (!evidenceKinds.has(evidence.kind) || !evidence.source || !evidence.locator || !evidence.summary) throw new ProgramIrError(`Invalid evidence record: ${evidence.id}`);
  for (const fn of program.functions) {
    if (!fn.id || !fn.name || !fn.entry || !fn.bodyStart) throw new ProgramIrError('Function identity fields are incomplete');
    if (!partial && !fn.external && fn.blockIds.length === 0) throw new ProgramIrError(`Internal function ${fn.id} has no control-flow blocks`);
    for (const id of fn.parameterIds) { const variable = requireRef(program.variables, id, 'parameter'); if (variable.functionId !== fn.id || variable.kind !== 'parameter') throw new ProgramIrError(`Parameter ${id} has inconsistent ownership`); }
    for (const id of fn.localIds) { const variable = requireRef(program.variables, id, 'local variable'); if (variable.functionId !== fn.id || variable.kind !== 'local') throw new ProgramIrError(`Local variable ${id} has inconsistent ownership`); }
    for (const id of fn.blockIds) { const block = requireRef(program.blocks, id, 'function block'); if (block.functionId !== fn.id) throw new ProgramIrError(`Block ${id} has inconsistent function ownership`); }
    for (const id of fn.calleeIds) requireRef(program.functions, id, 'callee');
    for (const id of fn.callerIds) requireRef(program.functions, id, 'caller');
    for (const id of fn.evidenceIds) requireRef(program.evidence, id, 'function evidence');
  }
  for (const variable of program.variables) {
    if (variable.functionId !== null) requireRef(program.functions, variable.functionId, 'variable function');
    if (variable.kind === 'global' && variable.functionId !== null) throw new ProgramIrError(`Global variable ${variable.id} cannot belong to a function`);
    for (const id of variable.evidenceIds) requireRef(program.evidence, id, 'variable evidence');
  }
  for (const block of program.blocks) {
    const fn = requireRef(program.functions, block.functionId, 'block function');
    if (!fn.blockIds.includes(block.id)) throw new ProgramIrError(`Block ${block.id} is not owned by function ${fn.id}`);
    if (!partial && block.instructionIds.length === 0) throw new ProgramIrError(`Block ${block.id} has no instructions`);
    for (const id of block.evidenceIds) requireRef(program.evidence, id, 'block evidence');
    for (const id of block.instructionIds) {
      const instruction = requireRef(program.instructions, id, 'block instruction');
      if (instruction.blockId !== block.id || instruction.functionId !== block.functionId) throw new ProgramIrError(`Instruction ${id} has inconsistent block ownership`);
    }
    for (const id of [...block.successorIds, ...block.predecessorIds]) {
      const target = requireRef(program.blocks, id, 'block edge');
      if (target.functionId !== block.functionId) throw new ProgramIrError(`Cross-function CFG edge: ${block.id} -> ${id}`);
    }
  }
  for (const instruction of program.instructions) {
    requireRef(program.functions, instruction.functionId, 'instruction function');
    const block = requireRef(program.blocks, instruction.blockId, 'instruction block');
    if (!block.instructionIds.includes(instruction.id)) throw new ProgramIrError(`Instruction ${instruction.id} is missing from its block`);
    if (!partial && instruction.pcodeStatus === 'available' && (!instruction.pcode || instruction.pcode.length === 0)) throw new ProgramIrError(`Instruction ${instruction.id} has no P-Code evidence`);
    if (!partial && instruction.pcodeStatus === 'unavailable') {
      if (!program.limitations.some(item => item.includes('P-Code was unavailable'))) throw new ProgramIrError(`Instruction ${instruction.id} has undisclosed unavailable P-Code`);
      if (!instruction.evidenceIds.some(id => program.evidence.find(item => item.id === id)?.kind === 'UNKNOWN')) throw new ProgramIrError(`Instruction ${instruction.id} lacks UNKNOWN P-Code evidence`);
    }
    for (const id of instruction.evidenceIds) requireRef(program.evidence, id, 'instruction evidence');
  }
  for (const edge of program.dataflow ?? []) {
    const fn = requireRef(program.functions, edge.functionId, 'dataflow function');
    const instruction = requireRef(program.instructions, edge.instructionId, 'dataflow instruction');
    if (instruction.functionId !== fn.id) throw new ProgramIrError(`Dataflow edge ${edge.id} has inconsistent function ownership`);
    if (!edge.variable || (edge.access !== 'read' && edge.access !== 'write')) throw new ProgramIrError(`Invalid dataflow edge: ${edge.id}`);
    if (edge.kindEvidence !== 'INFERENCE') throw new ProgramIrError(`Dataflow edge ${edge.id} cannot be promoted to fact`);
    for (const id of edge.evidenceIds) requireRef(program.evidence, id, 'dataflow evidence');
  }
  for (const summary of program.summaries ?? []) {
    requireRef(program.functions, summary.functionId, 'summary function');
    if (summary.kindEvidence !== 'INFERENCE') throw new ProgramIrError(`Function summary ${summary.id} cannot be promoted to fact`);
    if (!Number.isSafeInteger(summary.loopCount) || summary.loopCount < 0) throw new ProgramIrError(`Invalid loop count for ${summary.id}`);
    if (!Array.isArray(summary.limitations)) throw new ProgramIrError(`Summary ${summary.id} limitations must be an array`);
    for (const id of summary.calleeIds) requireRef(program.functions, id, 'summary callee');
    for (const id of summary.evidenceIds) requireRef(program.evidence, id, 'summary evidence');
  }
  for (const access of program.memoryAccesses ?? []) {
    const fn = requireRef(program.functions, access.functionId, 'memory access function');
    const instruction = requireRef(program.instructions, access.instructionId, 'memory access instruction');
    if (instruction.functionId !== fn.id) throw new ProgramIrError(`Memory access ${access.id} has inconsistent function ownership`);
    if (!['stack', 'heap', 'global', 'readonly', 'unknown'].includes(access.space) || !['read', 'write'].includes(access.access)) throw new ProgramIrError(`Invalid memory access: ${access.id}`);
    if (access.kindEvidence !== 'INFERENCE' && access.kindEvidence !== 'UNKNOWN') throw new ProgramIrError(`Memory access ${access.id} has invalid evidence kind`);
    if (access.sizeBits !== undefined && (!Number.isSafeInteger(access.sizeBits) || access.sizeBits <= 0)) throw new ProgramIrError(`Memory access ${access.id} has invalid size`);
    for (const id of access.evidenceIds) requireRef(program.evidence, id, 'memory access evidence');
  }
  for (const inference of program.typeInferences ?? []) {
    if (inference.functionId !== null) requireRef(program.functions, inference.functionId, 'type inference function');
    if (inference.variableId !== undefined) {
      const variable = requireRef(program.variables, inference.variableId, 'type inference variable');
      if (variable.functionId !== inference.functionId) throw new ProgramIrError(`Type inference ${inference.id} has inconsistent variable ownership`);
    }
    if (!['ghidra', 'pcode', 'propagation'].includes(inference.source) || !Number.isFinite(inference.confidence) || inference.confidence < 0 || inference.confidence > 1) throw new ProgramIrError(`Invalid type inference: ${inference.id}`);
    if (inference.widthBits !== undefined && (!Number.isSafeInteger(inference.widthBits) || inference.widthBits <= 0)) throw new ProgramIrError(`Type inference ${inference.id} has invalid width`);
    if (inference.kindEvidence !== 'EVIDENCE' && inference.kindEvidence !== 'INFERENCE') throw new ProgramIrError(`Type inference ${inference.id} has invalid evidence kind`);
    for (const id of inference.evidenceIds) requireRef(program.evidence, id, 'type inference evidence');
  }
  for (const effect of program.callEffects ?? []) {
    const call = requireRef(program.calls, effect.callSiteId, 'call effect call site');
    requireRef(program.functions, effect.callerId, 'call effect caller'); requireRef(program.functions, effect.calleeId, 'call effect callee');
    if (call.callerId !== effect.callerId || call.calleeId !== effect.calleeId) throw new ProgramIrError(`Call effect ${effect.id} has inconsistent call identity`);
    if (!['unknown', 'none', 'read', 'write', 'read-write'].includes(effect.memoryEffects) || (effect.kindEvidence === 'UNKNOWN' && effect.memoryEffects !== 'unknown')) throw new ProgramIrError(`Invalid call effect: ${effect.id}`);
    if (effect.kindEvidence !== 'INFERENCE' && effect.kindEvidence !== 'UNKNOWN') throw new ProgramIrError(`Call effect ${effect.id} has invalid evidence kind`);
    for (const id of effect.evidenceIds) requireRef(program.evidence, id, 'call effect evidence');
  }
  for (const loop of program.loops ?? []) {
    const fn = requireRef(program.functions, loop.functionId, 'loop function');
    if (!['natural', 'irreducible'].includes(loop.kind) || loop.kindEvidence !== 'INFERENCE' || (loop.kind === 'natural' && loop.headerBlockId === undefined)) throw new ProgramIrError(`Invalid loop: ${loop.id}`);
    if (loop.headerBlockId !== undefined && requireRef(program.blocks, loop.headerBlockId, 'loop header').functionId !== fn.id) throw new ProgramIrError(`Invalid loop: ${loop.id}`);
    for (const id of [...loop.bodyBlockIds, ...loop.exitBlockIds, ...loop.backEdgeSourceIds]) {
      const block = requireRef(program.blocks, id, 'loop block');
      if (block.functionId !== fn.id) throw new ProgramIrError(`Loop ${loop.id} has cross-function block ownership`);
    }
    const body = new Set(loop.bodyBlockIds);
    if (body.size === 0 || (loop.kind === 'irreducible' && loop.headerBlockId !== undefined)) throw new ProgramIrError(`Loop ${loop.id} has invalid body or header`);
    if ((loop.kind === 'natural' && !body.has(loop.headerBlockId!)) || loop.backEdgeSourceIds.some(id => !body.has(id) || !requireRef(program.blocks, id, 'loop back-edge source').successorIds.some(target => body.has(target) && (loop.kind === 'irreducible' || target === loop.headerBlockId)))) throw new ProgramIrError(`Loop ${loop.id} has invalid header or back-edge membership`);
    for (const id of loop.exitBlockIds) if (body.has(id)) throw new ProgramIrError(`Loop ${loop.id} has an internal exit block`);
    for (const id of loop.evidenceIds) requireRef(program.evidence, id, 'loop evidence');
  }
  for (const indirect of program.indirectCalls ?? []) {
    const fn = requireRef(program.functions, indirect.functionId, 'indirect call function');
    const instruction = requireRef(program.instructions, indirect.instructionId, 'indirect call instruction');
    if (instruction.functionId !== fn.id || (indirect.kindEvidence !== 'UNKNOWN' && indirect.kindEvidence !== 'INFERENCE')) throw new ProgramIrError(`Invalid indirect call: ${indirect.id}`);
    if (indirect.resolved && (indirect.target === undefined || indirect.kindEvidence !== 'INFERENCE')) throw new ProgramIrError(`Indirect call ${indirect.id} has inconsistent resolution evidence`);
    for (const id of indirect.evidenceIds) requireRef(program.evidence, id, 'indirect call evidence');
  }
  for (const call of program.calls) {
    const caller = requireRef(program.functions, call.callerId, 'caller');
    const callee = requireRef(program.functions, call.calleeId, 'callee');
    if (!caller.calleeIds.includes(callee.id) || !callee.callerIds.includes(caller.id)) throw new ProgramIrError(`Call ${call.id} has asymmetric graph edges`);
    for (const id of call.evidenceIds) requireRef(program.evidence, id, 'call evidence');
    if (call.instructionId !== undefined) {
      const instruction = requireRef(program.instructions, call.instructionId, 'call instruction');
      if (instruction.functionId !== caller.id) throw new ProgramIrError(`Call ${call.id} instruction belongs to another function`);
      if (call.address !== undefined && call.address !== instruction.address) throw new ProgramIrError(`Call ${call.id} address does not match its instruction`);
    } else if (!partial && call.address !== undefined) throw new ProgramIrError(`Call ${call.id} has an address but no instruction anchor`);
  }
  for (const item of program.data) for (const id of item.evidenceIds) requireRef(program.evidence, id, 'data evidence');
  for (const xref of program.xrefs) {
    if (xref.functionId !== null) requireRef(program.functions, xref.functionId, 'xref function');
    for (const id of xref.evidenceIds) requireRef(program.evidence, id, 'xref evidence');
  }
  for (const hypothesis of program.hypotheses) {
    requireRef(program.functions, hypothesis.functionId, 'hypothesis function');
    if (hypothesis.confidence < 0 || hypothesis.confidence > 1) throw new ProgramIrError(`Invalid confidence for ${hypothesis.id}`);
    if (hypothesis.kindEvidence !== 'INFERENCE' && hypothesis.kindEvidence !== 'UNKNOWN') throw new ProgramIrError(`Hypothesis ${hypothesis.id} cannot be promoted to fact`);
    for (const id of hypothesis.evidenceIds) requireRef(program.evidence, id, 'hypothesis evidence');
  }
  if (program.schemaVersion === 3) assertProgramIrV3(program);
}

export function programStats(program: ProgramIr): ProgramStats {
  const stats: ProgramStats = {
    functions: program.functions.length,
    internalFunctions: program.functions.filter(fn => !fn.external).length,
    externalFunctions: program.functions.filter(fn => fn.external).length,
    blocks: program.blocks.length,
    instructions: program.instructions.length,
    variables: program.variables.length,
    calls: program.calls.length,
    dataItems: program.data.length,
    xrefs: program.xrefs.length,
    hypotheses: program.hypotheses.length,
    decompiledFunctions: program.functions.filter(fn => fn.pseudocode !== undefined).length,
    dataflowEdges: program.dataflow?.length ?? 0,
    functionSummaries: program.summaries?.length ?? 0,
    memoryAccesses: program.memoryAccesses?.length ?? 0,
    typeInferences: program.typeInferences?.length ?? 0,
    callEffects: program.callEffects?.length ?? 0,
    loops: program.loops?.length ?? 0,
    indirectCalls: program.indirectCalls?.length ?? 0,
  };
  if (program.schemaVersion === 3) Object.assign(stats, { types: program.types!.length, signatures: program.signatures!.length, expressions: program.expressions!.length, dependencies: program.dependencies!.length, decompilations: program.decompilations!.length, behaviorVerifications: program.behaviorVerifications!.length });
  return stats;
}

export function functionById(program: ProgramIr, id: string): FunctionIr { return requireRef(program.functions, id, 'function'); }
export function blockById(program: ProgramIr, id: string): BasicBlockIr { return requireRef(program.blocks, id, 'basic block'); }
export function evidenceById(program: ProgramIr, ids: string[]): EvidenceRef[] { return ids.map(id => requireRef(program.evidence, id, 'evidence')); }
