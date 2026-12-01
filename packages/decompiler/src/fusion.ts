import { assertProgramIr, type ProgramIr } from '@reverse/program-ir';
import { assertFusionReport, programPayload, fusionSha256, type DecompilerFusionReport, type EvidenceKind, type FieldCandidate, type FieldResolution, type FusionEvidenceAnchor, type FusionField, type FusionRun, type FunctionFusion } from './fusion-contract.js';
import type { EngineRunResult } from './types.js';

const FIELDS: FusionField[] = ['identity', 'signature', 'types', 'cfg', 'expressions', 'pseudocode'];
const STRENGTH: Record<EvidenceKind, number> = { UNKNOWN: 1, INFERENCE: 2, EVIDENCE: 3, VERIFIED: 4 };

function address(value: string): string { const match = /^(?:0x)?([0-9a-f]+)$/i.exec(value.trim()); return match ? `0x${BigInt(`0x${match[1]}`).toString(16)}` : value.trim(); }
function canonicalText(value: string): string { return value.replace(/\s+/g, ' ').trim(); }
function anchor(runId: string, pointer: string, kind: EvidenceKind, summary: string): FusionEvidenceAnchor { return { runId, jsonPointer: pointer, kind, summary }; }

interface Extracted {
  run: FusionRun;
  entry: string;
  name: string;
  signature?: { raw: string; canonical: string; returnType?: string; callingConvention?: string };
  types: Array<{ name: string; dataType: string }>;
  cfg: { blocks: string[]; edges: string[] };
  expressions: Array<{ address: string; pcode: string[]; pcodeStatus: 'available' | 'unavailable' }>;
  pseudocode?: string;
  pointers: Record<FusionField, string[]>;
}

function extract(result: EngineRunResult): Extracted[] {
  const payload = structuredClone(result.payload);
  const run: FusionRun = { runId: result.runId, engine: result.engine, inputSha256: result.inputSha256, status: result.status, payload, payloadSha256: fusionSha256(payload), limitations: [...result.limitations] };
  if (result.status === 'error' || result.status === 'blocked') return [];
  const program = programPayload(result.payload); if (!program) return [];
  assertProgramIr(program, { allowPartial: true });
  if (program.provenance?.inputSha256 !== undefined && program.provenance.inputSha256 !== result.inputSha256) throw new Error('Program IR provenance does not match the engine input hash');
  if (result.status === 'completed' && program.provenance?.inputSha256 !== result.inputSha256) throw new Error('Completed Program IR is missing matching input provenance');
  const variablesById = new Map(program.variables.map(item => [item.id, item])); const blocksById = new Map(program.blocks.map(item => [item.id, item])); const instructionsById = new Map(program.instructions.map(item => [item.id, item]));
  const variableIndex = new Map(program.variables.map((item, index) => [item.id, index])); const blockIndex = new Map(program.blocks.map((item, index) => [item.id, index])); const instructionIndex = new Map(program.instructions.map((item, index) => [item.id, index]));
  return program.functions.map((fn, fnIndex) => ({ fn, fnIndex })).filter(({ fn }) => !fn.external && !fn.thunk).map(({ fn, fnIndex }) => {
    const variables = [...fn.parameterIds, ...fn.localIds].map(id => variablesById.get(id)).filter((item): item is NonNullable<typeof item> => Boolean(item));
    const blocks = fn.blockIds.map(id => blocksById.get(id)).filter((item): item is NonNullable<typeof item> => Boolean(item));
    const instructions = blocks.flatMap(block => block.instructionIds).map(id => instructionsById.get(id)).filter((item): item is NonNullable<typeof item> => Boolean(item));
    const entry = address(fn.entry);
    return {
      run, entry, name: fn.name,
      ...(fn.signature ? { signature: { raw: fn.signature, canonical: fn.signature.replace(/\s+/g, ''), ...(fn.returnType ? { returnType: fn.returnType } : {}), ...(fn.callingConvention ? { callingConvention: fn.callingConvention } : {}) } } : {}),
      types: variables.map(item => ({ name: item.name, dataType: item.dataType })).sort((a, b) => a.name.localeCompare(b.name)),
      cfg: { blocks: blocks.map(block => address(block.start)).sort(), edges: blocks.flatMap(block => block.successorIds.map(id => `${address(block.start)}->${address(blocksById.get(id)?.start ?? id)}`)).sort() },
      expressions: instructions.map(item => ({ address: address(item.address), pcode: (item.pcode ?? []).map(canonicalText), pcodeStatus: item.pcodeStatus })).sort((a, b) => a.address.localeCompare(b.address)),
      ...(fn.pseudocode ? { pseudocode: fn.pseudocode } : {}),
      pointers: {
        identity: [`/programIr/functions/${fnIndex}/name`, `/programIr/functions/${fnIndex}/entry`],
        signature: [`/programIr/functions/${fnIndex}/signature`, ...(fn.returnType ? [`/programIr/functions/${fnIndex}/returnType`] : []), ...(fn.callingConvention ? [`/programIr/functions/${fnIndex}/callingConvention`] : [])],
        types: [`/programIr/functions/${fnIndex}/parameterIds`, `/programIr/functions/${fnIndex}/localIds`, ...variables.map(item => `/programIr/variables/${variableIndex.get(item.id)!}`)],
        cfg: [`/programIr/functions/${fnIndex}/blockIds`, ...blocks.map(item => `/programIr/blocks/${blockIndex.get(item.id)!}`)],
        expressions: [`/programIr/functions/${fnIndex}/blockIds`, ...instructions.map(item => `/programIr/instructions/${instructionIndex.get(item.id)!}`)],
        pseudocode: [`/programIr/functions/${fnIndex}/pseudocode`],
      },
    };
  });
}

function strength(candidate: FieldCandidate): number { return Math.max(0, ...candidate.evidence.map(item => STRENGTH[item.kind])) + Math.min(candidate.evidence.length, 10) / 100; }

function resolve<T>(field: FusionField, candidates: Array<{ run: FusionRun; value: T; pointers: string[]; summary: string }>, kind: EvidenceKind = 'EVIDENCE'): FieldResolution<T> {
  const normalized = candidates.map((item, index) => ({ candidateId: `${item.run.runId}:${field}:${index}`, runId: item.run.runId, value: item.value, rawValue: item.value, evidence: item.pointers.map(pointer => anchor(item.run.runId, pointer, kind, item.summary)), limitations: item.run.limitations }));
  if (field === 'expressions' && normalized.some(candidate => (candidate.value as Array<{ pcodeStatus: string; pcode: string[] }>).some(item => item.pcodeStatus !== 'available' || item.pcode.length === 0))) return { field, status: 'UNKNOWN', candidates: normalized, reason: 'One or more reachable instructions have unavailable P-Code' };
  if (!normalized.length) return { field, status: 'UNKNOWN', candidates: [], reason: 'No engine produced this field' };
  const groups = new Map<string, typeof normalized>();
  for (const candidate of normalized) { const key = JSON.stringify(candidate.value); groups.set(key, [...(groups.get(key) ?? []), candidate]); }
  if (groups.size === 1) return { field, status: 'ACCEPTED', candidates: normalized, selected: normalized[0]!, reason: 'All observed values agree after conservative normalization' };
  const ranked = [...groups.values()].map(group => ({ group, score: Math.max(...group.map(strength)) })).sort((a, b) => b.score - a.score);
  if (ranked.length > 1 && ranked[0]!.score > ranked[1]!.score) return { field, status: 'ACCEPTED', candidates: normalized, selected: ranked[0]!.group[0]!, reason: 'One candidate has strictly stronger direct evidence; no majority vote was used' };
  return { field, status: 'CONFLICT', candidates: normalized, reason: 'Distinct values have no strictly dominant evidence; all candidates are retained' };
}

export function fuseDecompilerResults(results: EngineRunResult[]): DecompilerFusionReport {
  if (!results.length) throw new Error('At least one engine result is required');
  const inputHashes = new Set(results.map(result => result.inputSha256));
  if (inputHashes.size !== 1 || !/^[a-f0-9]{64}$/.test([...inputHashes][0]!)) throw new Error('Cannot fuse results with different or invalid input hashes');
  const runIds = new Set<string>(); const extracted: Extracted[] = []; const runs: FusionRun[] = [];
  for (const result of results) {
    if (runIds.has(result.runId)) throw new Error(`Duplicate engine runId: ${result.runId}`); runIds.add(result.runId);
    const values = extract(result); runs.push(values[0]?.run ?? { runId: result.runId, engine: result.engine, inputSha256: result.inputSha256, status: result.status, payload: structuredClone(result.payload), payloadSha256: fusionSha256(result.payload), limitations: [...result.limitations] }); extracted.push(...values);
  }
  const groups = new Map<string, Extracted[]>();
  for (const item of extracted) groups.set(item.entry, [...(groups.get(item.entry) ?? []), item]);
  const functions: FunctionFusion[] = [];
  for (const [entry, items] of groups) {
    const identity = resolve('identity', items.map(item => ({ run: item.run, value: { name: item.name, entry: item.entry }, pointers: item.pointers.identity, summary: 'Function identity' })));
    const signature = resolve('signature', items.filter(item => item.signature).map(item => ({ run: item.run, value: item.signature!, pointers: item.pointers.signature, summary: 'Function signature' })));
    const types = resolve('types', items.map(item => ({ run: item.run, value: item.types, pointers: item.pointers.types, summary: 'Variable and parameter types' })), 'INFERENCE');
    const cfg = resolve('cfg', items.map(item => ({ run: item.run, value: item.cfg, pointers: item.pointers.cfg, summary: 'Address-anchored control flow' })));
    const expressions = resolve('expressions', items.map(item => ({ run: item.run, value: item.expressions, pointers: item.pointers.expressions, summary: 'Instruction P-Code' })));
    const pseudocode = resolve('pseudocode', items.filter(item => item.pseudocode).map(item => ({ run: item.run, value: canonicalText(item.pseudocode!), pointers: item.pointers.pseudocode, summary: 'Decompiler pseudocode' })));
    const resolutions = { identity, signature, types, cfg, expressions, pseudocode };
    const diffs = FIELDS.filter(field => resolutions[field].status === 'CONFLICT').map(field => ({ field, values: resolutions[field].candidates.map(candidate => ({ runId: candidate.runId, canonical: JSON.stringify(candidate.value) })) }));
    functions.push({ functionKey: `${results[0]!.inputSha256}:${entry}`, inputSha256: results[0]!.inputSha256, entry, ...resolutions, diffs });
  }
  const report: DecompilerFusionReport = { schemaVersion: 1, inputSha256: results[0]!.inputSha256, runs, functions, limitations: results.flatMap(result => result.limitations.map(item => `${result.engine}:${result.runId}: ${item}`)) };
  return report;
}

export function requireResolvedFunction(report: DecompilerFusionReport, symbolName: string): FunctionFusion {
  assertFusionReport(report);
  const matches = report.functions.filter(fn => fn.identity.candidates.some(candidate => (candidate.value as { name: string }).name === symbolName));
  if (matches.length !== 1) throw new Error(`UNKNOWN_SEMANTICS: symbol ${symbolName} does not resolve to exactly one fused function`);
  const fn = matches[0]!;
  for (const field of [fn.identity, fn.signature, fn.types, fn.cfg, fn.expressions]) if (field.status !== 'ACCEPTED' || !field.selected) throw new Error(`UNKNOWN_SEMANTICS: fused ${field.field} is ${field.status}`);
  return fn;
}
