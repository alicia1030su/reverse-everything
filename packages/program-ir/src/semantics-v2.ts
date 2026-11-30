import { createHash } from 'node:crypto';
import type {
  BasicBlockIr, CallEffectIr, DataFlowEdgeIr, FunctionIr, FunctionSummaryIr, InstructionIr,
  IndirectCallIr, LoopIr, MemoryAccessIr, MemorySpace, ProgramIr, TypeInferenceIr,
} from './types.js';

const writeFirstOperations = new Set([
  'COPY', 'INT_ADD', 'INT_SUB', 'INT_MULT', 'INT_DIV', 'INT_SDIV', 'INT_REM', 'INT_SREM',
  'INT_XOR', 'INT_AND', 'INT_OR', 'INT_NEGATE', 'INT_ZEXT', 'INT_SEXT', 'INT_LEFT',
  'INT_RIGHT', 'INT_SRIGHT', 'BOOL_AND', 'BOOL_OR', 'BOOL_XOR', 'BOOL_NEGATE', 'MULTIEQUAL',
  'PIECE', 'SUBPIECE', 'FLOAT_ADD', 'FLOAT_SUB', 'FLOAT_MULT', 'FLOAT_DIV', 'FLOAT_NEGATE', 'FLOAT_ABS',
]);
const readOnlyOperations = new Set([
  'INT_EQUAL', 'INT_NOTEQUAL', 'INT_LESS', 'INT_SLESS', 'INT_LESSEQUAL', 'INT_SLESSEQUAL',
  'INT_CARRY', 'INT_SCARRY', 'INT_SBORROW', 'FLOAT_EQUAL', 'FLOAT_NOTEQUAL', 'FLOAT_LESS',
  'FLOAT_LESSEQUAL', 'CBRANCH', 'RETURN',
]);
const ignoredOperations = new Set(['BRANCH', 'CALL']);

interface InstructionAccesses {
  reads: string[];
  writes: string[];
  memory: Array<{ variable?: string; address?: string; space: MemorySpace; access: 'read' | 'write'; sizeBits?: number }>;
  indirectCall: boolean;
  interpreted: boolean;
}

function digest(value: string): string { return createHash('sha256').update(value).digest('hex').slice(0, 24); }

function variableTokens(value: string): string[] {
  return value.replace(/\*\[[^\]]+\]\s*/g, ' ').replace(/\*:\d+\s+/g, ' ').split(',').map(item => item.trim()).filter(item => {
    if (!item || item === '*' || item === 'flag' || item.startsWith('*')) return false;
    if (/^[-+]?\d+$/.test(item) || /^0x[0-9a-f]+$/i.test(item)) return false;
    if (/^[*]+\[/.test(item) || /^\[.*\]$/.test(item)) return false;
    return true;
  });
}

function variableName(token: string): string { return token.replace(/:\d+$/, ''); }

function widthBits(token: string): number | undefined {
  const match = /:(\d+)$/.exec(token);
  if (!match) return undefined;
  const bytes = Number(match[1]);
  return Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 32 ? bytes * 8 : undefined;
}

function memorySpace(token: string | undefined): MemorySpace {
  const value = token?.trim().toLowerCase() ?? '';
  if (value === 'stack') return 'stack';
  if (value === 'heap') return 'heap';
  if (value === 'const' || value === 'readonly') return 'readonly';
  if (value === 'global') return 'global';
  return 'unknown';
}

function instructionAccesses(instruction: InstructionIr): InstructionAccesses {
  const reads = new Set<string>(); const writes = new Set<string>(); const memory: InstructionAccesses['memory'] = [];
  let indirectCall = false; let interpreted = false;
  for (const line of instruction.pcode ?? []) {
    const match = /^([A-Z_]+)\b\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    const operation = match[1]!; const raw = match[2] ?? ''; const tokens = variableTokens(raw);
    const addressSpaces = [...raw.matchAll(/\*\[([^\]]+)\]/g)].map(item => item[1]);
    if (ignoredOperations.has(operation)) { interpreted = true; continue; }
    if (operation === 'CALLIND') { indirectCall = true; interpreted = true; continue; }
    if (operation === 'INDIRECT') continue;
    if (operation === 'LOAD') {
      const destination = tokens[0]; const pointer = tokens[1];
      if (!destination || !pointer) continue;
      const destinationName = variableName(destination); const pointerName = variableName(pointer);
      writes.add(destinationName); reads.add(pointerName);
      const size = widthBits(destination);
      memory.push({ variable: destinationName, address: pointerName, space: memorySpace(addressSpaces[0]), access: 'read', ...(size !== undefined ? { sizeBits: size } : {}) });
      interpreted = true; continue;
    }
    if (operation === 'STORE') {
      const pointer = tokens[0]; const value = tokens[1];
      if (!pointer || !value) continue;
      const pointerName = variableName(pointer); const valueName = variableName(value);
      reads.add(pointerName); reads.add(valueName);
      const size = widthBits(value);
      memory.push({ address: pointerName, space: memorySpace(addressSpaces[0]), access: 'write', ...(size !== undefined ? { sizeBits: size } : {}) });
      interpreted = true; continue;
    }
    if (readOnlyOperations.has(operation)) {
      for (const token of tokens) reads.add(variableName(token));
      interpreted = true; continue;
    }
    if (writeFirstOperations.has(operation) && tokens.length > 0) {
      writes.add(variableName(tokens[0]!)); for (const token of tokens.slice(1)) reads.add(variableName(token));
      interpreted = true;
    }
  }
  return { reads: [...reads], writes: [...writes], memory, indirectCall, interpreted };
}

function orderedInstructions(program: ProgramIr, fn: FunctionIr): InstructionIr[] {
  const blocks = new Map(program.blocks.map(block => [block.id, block]));
  const result: InstructionIr[] = []; const seen = new Set<string>();
  for (const blockId of fn.blockIds) for (const instructionId of blocks.get(blockId)?.instructionIds ?? []) {
    if (seen.has(instructionId)) continue; seen.add(instructionId);
    const instruction = program.instructions.find(item => item.id === instructionId); if (instruction) result.push(instruction);
  }
  return result;
}

function findLoops(program: ProgramIr, fn: FunctionIr): LoopIr[] {
  const blocks = fn.blockIds.map(id => program.blocks.find(block => block.id === id)).filter((block): block is BasicBlockIr => block !== undefined);
  if (blocks.length === 0) return [];
  const byId = new Map(blocks.map(block => [block.id, block]));
  const entry = blocks.find(block => block.start === fn.entry) ?? blocks.find(block => block.start === fn.bodyStart);
  if (!entry) return [];
  const dominators = new Map<string, Set<string>>(blocks.map(block => [block.id, new Set(block.id === entry.id ? [entry.id] : blocks.map(item => item.id))]));
  let changed = true;
  while (changed) {
    changed = false;
    for (const block of blocks) {
      if (block.id === entry.id) continue;
      const predecessors = block.predecessorIds.filter(id => byId.has(id));
      const intersection = new Set<string>(predecessors.length === 0 ? [] : [...dominators.get(predecessors[0]!)!]);
      for (const id of predecessors.slice(1)) for (const candidate of [...intersection]) if (!dominators.get(id)?.has(candidate)) intersection.delete(candidate);
      intersection.add(block.id);
      const current = dominators.get(block.id)!;
      if (intersection.size !== current.size || [...intersection].some(id => !current.has(id))) { dominators.set(block.id, intersection); changed = true; }
    }
  }
  const backEdges: Array<{ source: BasicBlockIr; header: BasicBlockIr }> = [];
  for (const source of blocks) for (const targetId of source.successorIds) {
    const header = byId.get(targetId);
    if (header && dominators.get(source.id)?.has(header.id)) backEdges.push({ source, header });
  }
  const grouped = new Map<string, { header: BasicBlockIr; sources: BasicBlockIr[] }>();
  for (const edge of backEdges) {
    const group = grouped.get(edge.header.id) ?? { header: edge.header, sources: [] }; group.sources.push(edge.source); grouped.set(edge.header.id, group);
  }
  const loops: LoopIr[] = [];
  for (const [headerId, group] of grouped) {
    const body = new Set<string>([headerId]); const queue = group.sources.map(source => source.id);
    while (queue.length) {
      const current = queue.shift()!;
      if (body.has(current)) continue;
      body.add(current);
      // Stop at the header: its other predecessors are loop preheaders, not body.
      if (current === headerId) continue;
      for (const predecessorId of byId.get(current)?.predecessorIds ?? []) if (!body.has(predecessorId)) queue.push(predecessorId);
    }
    const exits = [...body].flatMap(id => byId.get(id)?.successorIds ?? []).filter(id => !body.has(id));
    const evidenceIds = [...new Set([...body, headerId].flatMap(id => byId.get(id)?.evidenceIds ?? []))];
    loops.push({ id: `loop:${digest(`${fn.id}:${headerId}:${[...body].sort().join(',')}`)}`, functionId: fn.id, headerBlockId: headerId, bodyBlockIds: [...body].sort(), exitBlockIds: [...new Set(exits)].sort(), backEdgeSourceIds: group.sources.map(source => source.id).sort(), kind: 'natural', kindEvidence: 'INFERENCE', evidenceIds });
  }
  // A multi-entry cyclic SCC has no single dominating header. Report it explicitly
  // instead of silently returning zero loops for an irreducible control-flow region.
  const indices = new Map<string, number>(); const lowLinks = new Map<string, number>();
  const stack: string[] = []; const onStack = new Set<string>(); const components: string[][] = [];
  let nextIndex = 0;
  const visit = (id: string): void => {
    const index = nextIndex++; indices.set(id, index); lowLinks.set(id, index); stack.push(id); onStack.add(id);
    for (const successorId of byId.get(id)?.successorIds ?? []) {
      if (!byId.has(successorId)) continue;
      if (!indices.has(successorId)) { visit(successorId); lowLinks.set(id, Math.min(lowLinks.get(id)!, lowLinks.get(successorId)!)); }
      else if (onStack.has(successorId)) lowLinks.set(id, Math.min(lowLinks.get(id)!, indices.get(successorId)!));
    }
    if (lowLinks.get(id) !== indices.get(id)) return;
    const component: string[] = []; let member: string | undefined;
    do { member = stack.pop()!; onStack.delete(member); component.push(member); } while (member !== id);
    components.push(component);
  };
  for (const block of blocks) if (!indices.has(block.id)) visit(block.id);
  for (const component of components) {
    const body = new Set(component);
    const cyclic = component.length > 1 || byId.get(component[0]!)?.successorIds.includes(component[0]!);
    if (!cyclic || component.every(id => loops.some(loop => loop.bodyBlockIds.includes(id)))) continue;
    const exits = component.flatMap(id => byId.get(id)?.successorIds ?? []).filter(id => !body.has(id));
    const evidenceIds = [...new Set(component.flatMap(id => byId.get(id)?.evidenceIds ?? []))];
    loops.push({ id: `loop:${digest(`${fn.id}:irreducible:${[...component].sort().join(',')}`)}`, functionId: fn.id, bodyBlockIds: [...component].sort(), exitBlockIds: [...new Set(exits)].sort(), backEdgeSourceIds: component.filter(id => (byId.get(id)?.successorIds ?? []).some(target => body.has(target))).sort(), kind: 'irreducible', kindEvidence: 'INFERENCE', evidenceIds });
  }
  return loops;
}

function typeWidth(dataType: string, architecture: string): number | undefined {
  const value = dataType.toLowerCase();
  if (value.includes('*')) return architecture.includes('64') ? 64 : 32;
  if (/size_t|uintptr_t/.test(value)) return architecture.includes('64') ? 64 : 32;
  if (/(?:u?int(?:8|16|32|64)_t|char|short|int|long|float|double)/.test(value)) {
    if (/64/.test(value)) return 64;
    if (/16|short/.test(value)) return 16;
    if (/8|char/.test(value)) return 8;
    if (/double/.test(value)) return 64;
    if (/float/.test(value)) return 32;
    if (/long/.test(value)) return architecture.includes('64') ? 64 : 32;
    return 32;
  }
  return undefined;
}

function inferTypes(program: ProgramIr, fn: FunctionIr, instructions: InstructionIr[]): TypeInferenceIr[] {
  const result: TypeInferenceIr[] = []; const seen = new Set<string>();
  const add = (item: TypeInferenceIr): void => {
    const key = `${item.functionId}:${item.variableId ?? ''}:${item.location}:${item.inferredType}:${item.widthBits ?? ''}`;
    if (seen.has(key)) return; seen.add(key); result.push(item);
  };
  for (const variable of program.variables.filter(item => item.functionId === fn.id)) {
    if (!variable.dataType || variable.dataType === 'UNKNOWN') continue;
    const width = typeWidth(variable.dataType, program.architecture);
    add({ id: `type:${digest(`${fn.id}:${variable.id}:ghidra`)}`, functionId: fn.id, variableId: variable.id, location: variable.storage ?? variable.name, inferredType: variable.dataType, source: 'ghidra', confidence: 1, kindEvidence: 'EVIDENCE', evidenceIds: [...variable.evidenceIds], ...(width !== undefined ? { widthBits: width } : {}) });
  }
  if (fn.returnType && fn.returnType !== 'UNKNOWN') {
    const width = typeWidth(fn.returnType, program.architecture);
    add({ id: `type:${digest(`${fn.id}:return`)}`, functionId: fn.id, location: `return:${fn.id}`, inferredType: fn.returnType, source: 'ghidra', confidence: 1, kindEvidence: 'EVIDENCE', evidenceIds: [...fn.evidenceIds], ...(width !== undefined ? { widthBits: width } : {}) });
  }
  for (const instruction of instructions) for (const line of instruction.pcode ?? []) for (const token of variableTokens(line.replace(/^[A-Z_]+\b\s*/, ''))) {
    const width = widthBits(token); if (width === undefined) continue;
    const location = token.replace(/:\d+$/, '');
    const inferredType = width <= 8 ? 'uint8_t' : width <= 16 ? 'uint16_t' : width <= 32 ? 'uint32_t' : 'uint64_t';
    add({ id: `type:${digest(`${fn.id}:${instruction.id}:${location}:${width}`)}`, functionId: fn.id, location, inferredType, widthBits: width, source: 'pcode', confidence: 0.55, kindEvidence: 'INFERENCE', evidenceIds: [...instruction.evidenceIds] });
  }
  return result;
}

function inferMemorySpace(fallback: MemorySpace): MemorySpace {
  // Only the explicit P-Code address-space operand can classify memory. A pointer's
  // variable name or local storage does not prove whether it addresses stack or heap.
  return fallback;
}

function fnHasIndirectCall(program: ProgramIr, functionId: string): boolean {
  return program.instructions.some(instruction => instruction.functionId === functionId && (instruction.pcode ?? []).some(line => /^CALLIND\b/.test(line.trim())));
}

/** Adds conservative, evidence-bound dataflow, memory, type, loop, call-effect and indirect-call semantics as Program IR schema v2. */
export function upgradeProgramIrToV2(program: ProgramIr): ProgramIr {
  if (program.schemaVersion !== 1 && program.schemaVersion !== 2) throw new Error('Unsupported Program IR schema');
  const dataflow: DataFlowEdgeIr[] = []; const summaries: FunctionSummaryIr[] = []; const memoryAccesses: MemoryAccessIr[] = [];
  const typeInferences: TypeInferenceIr[] = []; const loops: LoopIr[] = []; const indirectCalls: IndirectCallIr[] = [];
  for (const fn of program.functions) {
    const functionInstructions = orderedInstructions(program, fn);
    const readVariables = new Set<string>(); const writtenVariables = new Set<string>(); const returnVariables = new Set<string>(); const evidenceIds = new Set(fn.evidenceIds);
    let uninterpreted = 0;
    for (const instruction of functionInstructions) {
      const accesses = instructionAccesses(instruction);
      const unanchoredCall = (instruction.pcode ?? []).some(line => /^CALL\b/.test(line.trim())) && !program.calls.some(call => call.instructionId === instruction.id);
      if ((!accesses.interpreted || unanchoredCall) && (instruction.pcode?.length ?? 0) > 0) uninterpreted++;
      for (const variable of accesses.reads) {
        readVariables.add(variable);
        dataflow.push({ id: `flow:${digest(`${fn.id}:${instruction.id}:${variable}:read`)}`, functionId: fn.id, instructionId: instruction.id, variable, access: 'read', kindEvidence: 'INFERENCE', evidenceIds: [...instruction.evidenceIds] });
      }
      for (const variable of accesses.writes) {
        writtenVariables.add(variable);
        dataflow.push({ id: `flow:${digest(`${fn.id}:${instruction.id}:${variable}:write`)}`, functionId: fn.id, instructionId: instruction.id, variable, access: 'write', kindEvidence: 'INFERENCE', evidenceIds: [...instruction.evidenceIds] });
      }
      for (const [index, access] of accesses.memory.entries()) {
        memoryAccesses.push({ id: `mem:${digest(`${fn.id}:${instruction.id}:${index}:${access.access}`)}`, functionId: fn.id, instructionId: instruction.id, space: inferMemorySpace(access.space), access: access.access, kindEvidence: 'INFERENCE', evidenceIds: [...instruction.evidenceIds], ...(access.variable !== undefined ? { variable: access.variable } : {}), ...(access.address !== undefined ? { address: access.address } : {}), ...(access.sizeBits !== undefined ? { sizeBits: access.sizeBits } : {}) });
      }
      if (accesses.indirectCall) indirectCalls.push({ id: `icall:${digest(`${fn.id}:${instruction.id}`)}`, functionId: fn.id, instructionId: instruction.id, resolved: false, kindEvidence: 'UNKNOWN', evidenceIds: [...instruction.evidenceIds] });
      for (const line of instruction.pcode ?? []) {
        const match = /^RETURN\b\s*(.*)$/.exec(line.trim());
        if (match) for (const variable of variableTokens(match[1] ?? '')) returnVariables.add(variable);
      }
      for (const id of instruction.evidenceIds) evidenceIds.add(id);
    }
    const functionLoops = findLoops(program, fn); loops.push(...functionLoops); typeInferences.push(...inferTypes(program, fn, functionInstructions));
    const limitations: string[] = [];
    if (fn.blockIds.length > 0 && !program.blocks.some(block => block.functionId === fn.id && (block.start === fn.entry || block.start === fn.bodyStart))) limitations.push('CFG entry block could not be matched to the function entry');
    if (functionInstructions.length === 0) limitations.push('No instruction records were available for dataflow analysis');
    else if (functionInstructions.every(item => (item.pcode?.length ?? 0) === 0)) limitations.push('No P-Code records were available for dataflow analysis');
    const unavailablePcode = functionInstructions.filter(item => item.pcodeStatus === 'unavailable' || (item.pcode?.length ?? 0) === 0).length;
    if (unavailablePcode > 0) limitations.push(`${unavailablePcode} instruction record(s) lack P-Code and have unknown effects`);
    if (uninterpreted > 0) limitations.push(`${uninterpreted} P-Code instruction record(s) were not interpreted`);
    summaries.push({ id: `summary:${digest(fn.id)}`, functionId: fn.id, readVariables: [...readVariables], writtenVariables: [...writtenVariables], returnVariables: [...returnVariables], calleeIds: [...fn.calleeIds], loopCount: functionLoops.length, kindEvidence: 'INFERENCE', evidenceIds: [...evidenceIds], limitations });
  }
  const summaryByFunction = new Map(summaries.map(summary => [summary.functionId, summary]));
  for (const summary of summaries) {
    const calls = program.calls.filter(call => call.callerId === summary.functionId);
    if (calls.some(call => call.instructionId === undefined)) summary.limitations.push('A direct call lacks an instruction anchor');
    if (fnHasIndirectCall(program, summary.functionId)) summary.limitations.push('Indirect call effects are unresolved');
    for (const calleeId of summary.calleeIds) if (!calls.some(call => call.calleeId === calleeId)) summary.limitations.push('A declared callee lacks a direct call site');
  }
  const completeFunctions = new Set(summaries.filter(summary => summary.limitations.length === 0 && !program.functions.find(fn => fn.id === summary.functionId)?.external).map(summary => summary.functionId));
  let completenessChanged = true;
  while (completenessChanged) {
    completenessChanged = false;
    for (const summary of summaries) {
      if (!completeFunctions.has(summary.functionId)) continue;
      const calls = program.calls.filter(call => call.callerId === summary.functionId);
      if (calls.some(call => !completeFunctions.has(call.calleeId))) {
        completeFunctions.delete(summary.functionId); summary.limitations.push('Transitive callee effects could not be proven complete'); completenessChanged = true;
      }
    }
  }
  type Effect = NonNullable<CallEffectIr['memoryEffects']>;
  const mergeEffects = (left: Effect, right: Effect): Effect => left === 'read-write' || right === 'read-write' || (left === 'read' && right === 'write') || (left === 'write' && right === 'read') ? 'read-write' : left === 'none' ? right : right === 'none' ? left : left;
  const functionEffects = new Map<string, Effect>();
  for (const summary of summaries) {
    const memory = memoryAccesses.filter(item => item.functionId === summary.functionId);
    functionEffects.set(summary.functionId, memory.some(item => item.access === 'write') ? (memory.some(item => item.access === 'read') ? 'read-write' : 'write') : memory.some(item => item.access === 'read') ? 'read' : 'none');
  }
  let effectsChanged = true;
  while (effectsChanged) {
    effectsChanged = false;
    for (const summary of summaries) {
      if (!completeFunctions.has(summary.functionId)) continue;
      let effect = functionEffects.get(summary.functionId) ?? 'none';
      for (const call of program.calls.filter(call => call.callerId === summary.functionId)) effect = mergeEffects(effect, functionEffects.get(call.calleeId) ?? 'unknown');
      if (effect !== functionEffects.get(summary.functionId)) { functionEffects.set(summary.functionId, effect); effectsChanged = true; }
    }
  }
  const nonGlobalNames = new Set(program.variables.filter(variable => variable.functionId !== null).map(variable => variable.name));
  const globalNames = new Set(program.variables.filter(variable => variable.kind === 'global' && !nonGlobalNames.has(variable.name)).map(variable => variable.name));
  const callEffects: CallEffectIr[] = [];
  for (const call of program.calls) {
    const callee = program.functions.find(fn => fn.id === call.calleeId); const summary = summaryByFunction.get(call.calleeId);
    if (!callee || !summary) continue;
    const parameterReads = callee.parameterIds.flatMap(id => {
      const variable = program.variables.find(item => item.id === id);
      return variable && summary.readVariables.includes(variable.name) && variable.parameterIndex !== undefined ? [variable.parameterIndex] : [];
    });
    const complete = !callee.external && completeFunctions.has(callee.id);
    const memoryEffects: Effect = complete ? functionEffects.get(callee.id) ?? 'unknown' : 'unknown';
    callEffects.push({ id: `effect:${digest(call.id)}`, callSiteId: call.id, callerId: call.callerId, calleeId: call.calleeId, parameterReads: [...new Set(parameterReads)].sort((a, b) => a - b), globalReads: summary.readVariables.filter(name => globalNames.has(name)), globalWrites: summary.writtenVariables.filter(name => globalNames.has(name)), memoryEffects, kindEvidence: complete ? 'INFERENCE' : 'UNKNOWN', evidenceIds: [...new Set([...call.evidenceIds, ...summary.evidenceIds])], ...(summary.returnVariables[0] !== undefined ? { returnVariable: summary.returnVariables[0] } : {}) });
  }
  const limitations = new Set(program.limitations);
  limitations.add('Schema v2 semantics are conservative inferences from P-Code, CFG and variable evidence; unknown operations remain UNKNOWN');
  return { ...program, schemaVersion: 2, dataflow, summaries, memoryAccesses, typeInferences, callEffects, loops, indirectCalls, limitations: [...limitations] };
}
