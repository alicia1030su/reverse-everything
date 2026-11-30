import { createHash } from 'node:crypto';
import { ProgramQuery } from '@reverse/program-ir';
import { assertProgramIr } from '@reverse/program-ir';
import type { ProgramIr } from '@reverse/program-ir';
import type { FunctionContract, HiddenVector } from './types.js';

export const MAX_EVIDENCE_CHARS = 120_000;
export const MAX_SOURCE_BYTES = 1_048_576;
export const MAX_VECTORS = 512;
export const MAX_VECTOR_BYTES = 1_048_576;
export const MAX_TOTAL_VECTOR_BYTES = 33_554_432;

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export function normalizeSource(source: string): string {
  const trimmed = source.trim();
  const fenced = /^```(?:c|cc|cpp)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  return (fenced ? `${fenced[1]}\n` : source).replace(/\r\n/g, '\n');
}

export function assertContract(value: unknown): asserts value is FunctionContract {
  if (!value || typeof value !== 'object') throw new Error('INVALID_CONTRACT: expected object');
  const c = value as FunctionContract;
  if (c.schemaVersion !== 1 || !/^[A-Za-z_]\w*$/.test(c.symbolName ?? '') || !c.cSignature?.includes(c.symbolName)) throw new Error('INVALID_CONTRACT: invalid symbol or signature');
  if (!c.returnType || !Array.isArray(c.parameters) || c.parameters.length > 32) throw new Error('INVALID_CONTRACT: invalid parameters');
  if (!Number.isInteger(c.outputCapacity) || c.outputCapacity < 1 || c.outputCapacity > MAX_VECTOR_BYTES) throw new Error('INVALID_CONTRACT: invalid output capacity');
  if (!Array.isArray(c.observedBehavior) || c.observedBehavior.length > 128 || !Array.isArray(c.externalDependencies) || c.externalDependencies.length > 64) throw new Error('INVALID_CONTRACT: invalid behavior or dependencies');
  const names = new Set<string>();
  for (const p of c.parameters) {
    if (!p || !/^[A-Za-z_]\w*$/.test(p.name) || names.has(p.name) || !p.cType || p.cType.length > 256 || !['in', 'out', 'inout'].includes(p.direction) || typeof p.description !== 'string') throw new Error('INVALID_CONTRACT: invalid parameter');
    names.add(p.name);
  }
  if (typeof c.adapterSource !== 'string' || c.adapterSource.length > 32_768 || !/size_t\s+re_contract_invoke\s*\(/.test(c.adapterSource) || /#\s*include\s*[<"](?:dlfcn|stdio|stdlib|unistd)/.test(c.adapterSource)) throw new Error('INVALID_CONTRACT: invalid verifier adapter');
}

export function assertHiddenTests(value: unknown): asserts value is HiddenVector[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_VECTORS) throw new Error('INVALID_CONTRACT: hidden test count outside budget');
  const ids = new Set<string>(); let totalBytes = 0;
  for (const vector of value) {
    if (!vector || typeof vector.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(vector.id) || ids.has(vector.id) || !/^(?:[0-9a-fA-F]{2})+$/.test(vector.inputHex) || !/^(?:[0-9a-fA-F]{2})*$/.test(vector.outputHex)) throw new Error('INVALID_CONTRACT: invalid hidden vector');
    if (vector.inputHex.length / 2 > MAX_VECTOR_BYTES || vector.outputHex.length / 2 > MAX_VECTOR_BYTES) throw new Error('INVALID_CONTRACT: hidden vector too large');
    totalBytes += vector.inputHex.length / 2 + vector.outputHex.length / 2;
    ids.add(vector.id);
  }
  if (totalBytes > MAX_TOTAL_VECTOR_BYTES) throw new Error('INVALID_CONTRACT: hidden vectors exceed the 32 MiB total budget');
}

export function buildEvidence(programIr: unknown, contract: FunctionContract): unknown {
  const program = programIr as ProgramIr;
  assertProgramIr(program);
  const query = new ProgramQuery(program);
  const fn = query.function(contract.symbolName);
  if (fn.thunk || fn.external || !fn.signature || !fn.returnType || !fn.callingConvention) throw new Error('UNKNOWN_SEMANTICS: function signature or calling convention is incomplete');
  if (fn.signature.replace(/\s+/g, '') !== contract.cSignature.replace(/\s+/g, '') || fn.returnType.replace(/\s+/g, '') !== contract.returnType.replace(/\s+/g, '')) throw new Error('INVALID_CONTRACT: declared ABI does not match the analyzed function signature');
  const context = query.context(fn.id);
  const instructions = context.blocks.flatMap(block => block.instructionIds).map(id => program.instructions.find(item => item.id === id)).filter((item): item is NonNullable<typeof item> => Boolean(item));
  const missing = instructions.filter(item => item.pcodeStatus !== 'available' || !item.pcode?.length);
  const indirect = query.indirectCalls(fn.id).filter(item => !item.resolved);
  const effects = query.callEffects(fn.id);
  const effectCallees = effects.map(item => item.calleeId);
  if (new Set(effectCallees).size !== effectCallees.length || fn.calleeIds.length !== effects.length || fn.calleeIds.some(id => !effectCallees.includes(id))) throw new Error('UNKNOWN_SEMANTICS: call effect coverage is incomplete');
  if (missing.length || indirect.length || effects.some(item => item.memoryEffects === 'unknown') || query.summary(fn.id).limitations.length) throw new Error('UNKNOWN_SEMANTICS: reachable instructions, indirect calls or call effects are not fully evidenced');
  const evidence = {
    function: { id: fn.id, name: fn.name, entry: fn.entry, signature: fn.signature, callingConvention: fn.callingConvention, returnType: fn.returnType, pseudocode: fn.pseudocode ?? null },
    parameters: context.variables.filter(item => fn.parameterIds.includes(item.id)),
    variables: context.variables,
    blocks: context.blocks,
    instructions: instructions.map(item => ({ address: item.address, mnemonic: item.mnemonic, bytes: item.bytes ?? null, pcode: item.pcode ?? [], evidenceIds: item.evidenceIds })),
    dataflow: query.dataflow(fn.id), summary: query.summary(fn.id), memoryAccesses: query.memoryAccesses(fn.id),
    callEffects: effects, loops: query.loops(fn.id), typeInferences: query.typeInferences(fn.id), callees: context.callees,
    evidence: context.evidence, limitations: program.limitations,
  };
  const serialized = JSON.stringify(evidence);
  if (serialized.length > MAX_EVIDENCE_CHARS) throw new Error('UNKNOWN_SEMANTICS: evidence exceeds the model context budget; select a smaller function');
  return evidence;
}

export function assertCandidateSource(source: string): void {
  if (/\\\r?\n/.test(source)) throw new Error('INVALID_CONTRACT: line splicing is outside the standalone C reconstruction subset');
  if (/\b__asm__\b|\b__asm\b|\basm\s*\(|\.(?:global|globl)\b|__attribute__|\bpragma\b/i.test(source)) throw new Error('INVALID_CONTRACT: assembly, pragma and symbol aliasing constructs are outside the standalone C reconstruction subset');
}

export function publicContract(contract: FunctionContract): Omit<FunctionContract, 'adapterSource'> {
  const { adapterSource: _adapterSource, ...safe } = contract;
  return safe;
}
