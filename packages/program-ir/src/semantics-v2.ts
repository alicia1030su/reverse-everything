import { createHash } from 'node:crypto';
import { ProgramQuery } from './query.js';
import type { DataFlowEdgeIr, FunctionSummaryIr, InstructionIr, ProgramIr } from './types.js';

const writeFirstOperations = new Set([
  'COPY', 'INT_ADD', 'INT_SUB', 'INT_MULT', 'INT_DIV', 'INT_SDIV', 'INT_REM', 'INT_SREM',
  'INT_XOR', 'INT_AND', 'INT_OR', 'INT_NEGATE', 'INT_ZEXT', 'INT_SEXT', 'INT_LEFT',
  'INT_RIGHT', 'INT_SRIGHT', 'BOOL_AND', 'BOOL_OR', 'BOOL_XOR', 'BOOL_NEGATE',
  'FLOAT_ADD', 'FLOAT_SUB', 'FLOAT_MULT', 'FLOAT_DIV', 'FLOAT_NEGATE', 'FLOAT_ABS',
]);
const readOnlyOperations = new Set([
  'INT_EQUAL', 'INT_NOTEQUAL', 'INT_LESS', 'INT_SLESS', 'INT_LESSEQUAL', 'INT_SLESSEQUAL',
  'INT_CARRY', 'INT_SCARRY', 'INT_SBORROW', 'FLOAT_EQUAL', 'FLOAT_NOTEQUAL', 'FLOAT_LESS',
  'FLOAT_LESSEQUAL', 'CBRANCH', 'RETURN',
]);
const ignoredOperations = new Set(['BRANCH', 'CALL', 'CALLIND', 'STORE', 'LOAD', 'NEW', 'DELETE']);

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

function variableTokens(value: string): string[] {
  return value.replace(/\*\[[^\]]+\]\s*/g, ' ').replace(/\*:\d+\s+/g, ' ').split(',').map(item => item.trim()).filter(item => {
    if (!item || item === '*' || item === 'flag' || item.startsWith('*')) return false;
    if (/^[-+]?\d+$/.test(item) || /^0x[0-9a-f]+$/i.test(item)) return false;
    if (/^[*]+\[/.test(item) || /^\[.*\]$/.test(item)) return false;
    return true;
  });
}

function instructionAccesses(instruction: InstructionIr): { reads: string[]; writes: string[]; interpreted: boolean } {
  const reads = new Set<string>();
  const writes = new Set<string>();
  let interpreted = false;
  for (const line of instruction.pcode ?? []) {
    const match = /^([A-Z_]+)\b\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    const operation = match[1]!;
    const tokens = variableTokens(match[2] ?? '');
    if (ignoredOperations.has(operation)) {
      interpreted = true;
      continue;
    }
    if (readOnlyOperations.has(operation)) {
      for (const token of tokens) reads.add(token);
      interpreted = true;
      continue;
    }
    if (writeFirstOperations.has(operation) && tokens.length > 0) {
      writes.add(tokens[0]!);
      for (const token of tokens.slice(1)) reads.add(token);
      interpreted = true;
    }
  }
  return { reads: [...reads], writes: [...writes], interpreted };
}

/** Adds conservative, evidence-bound dataflow edges and function summaries as Program IR schema v2. */
export function upgradeProgramIrToV2(program: ProgramIr): ProgramIr {
  if (program.schemaVersion !== 1 && program.schemaVersion !== 2) throw new Error('Unsupported Program IR schema');
  const dataflow: DataFlowEdgeIr[] = [];
  const summaries: FunctionSummaryIr[] = [];
  const backEdges = new ProgramQuery(program).backEdges();
  const instructionsByFunction = new Map<string, InstructionIr[]>();
  for (const instruction of program.instructions) {
    const items = instructionsByFunction.get(instruction.functionId) ?? [];
    items.push(instruction);
    instructionsByFunction.set(instruction.functionId, items);
  }
  for (const fn of program.functions) {
    const functionInstructions = instructionsByFunction.get(fn.id) ?? [];
    const readVariables = new Set<string>();
    const writtenVariables = new Set<string>();
    const returnVariables = new Set<string>();
    const evidenceIds = new Set(fn.evidenceIds);
    let uninterpreted = 0;
    for (const instruction of functionInstructions) {
      const accesses = instructionAccesses(instruction);
      if (!accesses.interpreted && (instruction.pcode?.length ?? 0) > 0) uninterpreted++;
      for (const variable of accesses.reads) {
        readVariables.add(variable);
        dataflow.push({ id: `flow:${digest(`${fn.id}:${instruction.id}:${variable}:read`)}`, functionId: fn.id, instructionId: instruction.id, variable, access: 'read', kindEvidence: 'INFERENCE', evidenceIds: [...instruction.evidenceIds] });
      }
      for (const variable of accesses.writes) {
        writtenVariables.add(variable);
        dataflow.push({ id: `flow:${digest(`${fn.id}:${instruction.id}:${variable}:write`)}`, functionId: fn.id, instructionId: instruction.id, variable, access: 'write', kindEvidence: 'INFERENCE', evidenceIds: [...instruction.evidenceIds] });
      }
      for (const line of instruction.pcode ?? []) {
        const match = /^RETURN\b\s*(.*)$/.exec(line.trim());
        if (match) for (const variable of variableTokens(match[1] ?? '')) returnVariables.add(variable);
      }
      for (const id of instruction.evidenceIds) evidenceIds.add(id);
    }
    const limitations: string[] = [];
    if (functionInstructions.length === 0) limitations.push('No instruction records were available for dataflow analysis');
    else if (functionInstructions.every(item => (item.pcode?.length ?? 0) === 0)) limitations.push('No P-Code records were available for dataflow analysis');
    if (uninterpreted > 0) limitations.push(`${uninterpreted} P-Code instruction record(s) were not interpreted`);
    summaries.push({
      id: `summary:${digest(fn.id)}`,
      functionId: fn.id,
      readVariables: [...readVariables],
      writtenVariables: [...writtenVariables],
      returnVariables: [...returnVariables],
      calleeIds: [...fn.calleeIds],
      loopCount: backEdges.filter(edge => edge.source.functionId === fn.id).length,
      kindEvidence: 'INFERENCE',
      evidenceIds: [...evidenceIds],
      limitations,
    });
  }
  const limitations = new Set(program.limitations);
  limitations.add('Schema v2 dataflow and function summaries are conservative inferences from P-Code and CFG evidence');
  return { ...program, schemaVersion: 2, dataflow, summaries, limitations: [...limitations] };
}
