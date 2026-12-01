import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { EvidenceKind, ProgramIr } from '@reverse/program-ir';
export type { EvidenceKind, ProgramIr } from '@reverse/program-ir';

export type FusionField = 'identity' | 'signature' | 'types' | 'cfg' | 'expressions' | 'pseudocode';
export type FusionResolutionStatus = 'ACCEPTED' | 'COMPOSITE' | 'CONFLICT' | 'UNKNOWN' | 'UNSUPPORTED';

export interface FusionRun {
  runId: string;
  engine: string;
  engineVersion?: string;
  inputSha256: string;
  status: 'completed' | 'partial' | 'error' | 'blocked';
  payload: unknown;
  payloadSha256: string;
  limitations: string[];
}

export interface FusionEvidenceAnchor {
  runId: string;
  evidenceId?: string;
  jsonPointer: string;
  kind: EvidenceKind;
  summary: string;
}

export interface FieldCandidate<T = unknown> {
  candidateId: string;
  runId: string;
  value: T;
  rawValue: unknown;
  evidence: FusionEvidenceAnchor[];
  limitations: string[];
}

export interface FieldResolution<T = unknown> {
  field: FusionField;
  status: FusionResolutionStatus;
  candidates: FieldCandidate<T>[];
  selected?: FieldCandidate<T>;
  reason?: string;
}

export interface FunctionFusion {
  functionKey: string;
  inputSha256: string;
  entry: string;
  identity: FieldResolution<{ name: string; entry: string }>;
  signature: FieldResolution<{ raw: string; canonical: string; returnType?: string; callingConvention?: string }>;
  types: FieldResolution<Array<{ name: string; dataType: string }>>;
  cfg: FieldResolution<{ blocks: string[]; edges: string[] }>;
  expressions: FieldResolution<Array<{ address: string; pcode: string[]; pcodeStatus: 'available' | 'unavailable' }>>;
  pseudocode: FieldResolution<string>;
  diffs: Array<{ field: FusionField; values: Array<{ runId: string; canonical: string }> }>;
}

export interface DecompilerFusionReport {
  schemaVersion: 1;
  inputSha256: string;
  runs: FusionRun[];
  functions: FunctionFusion[];
  limitations: string[];
}

export function canonicalJson(value: unknown): string { return JSON.stringify(value); }
export function fusionSha256(value: unknown): string { return createHash('sha256').update(canonicalJson(value)).digest('hex'); }

export function resolveJsonPointer(value: unknown, pointer: string): unknown {
  if (!pointer.startsWith('/')) throw new Error('JSON pointer must start with /');
  let current = value;
  for (const raw of pointer.slice(1).split('/')) {
    const token = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(current)) current = current[Number(token)];
    else if (current && typeof current === 'object') current = (current as Record<string, unknown>)[token];
    else return undefined;
  }
  return current;
}

export function assertFusionReport(value: unknown): asserts value is DecompilerFusionReport {
  if (!value || typeof value !== 'object') throw new Error('Fusion report must be an object');
  const report = value as DecompilerFusionReport;
  if (report.schemaVersion !== 1 || !/^[a-f0-9]{64}$/.test(report.inputSha256) || !Array.isArray(report.runs) || !Array.isArray(report.functions) || !Array.isArray(report.limitations)) throw new Error('Invalid fusion report envelope');
  const runs = new Map<string, FusionRun>(); const programs = new Map<string, { program: ProgramIr; functionsByEntry: Map<string, { item: ProgramIr['functions'][number]; index: number }> }>();
  for (const run of report.runs) {
    if (!run || typeof run.runId !== 'string' || runs.has(run.runId) || run.inputSha256 !== report.inputSha256 || fusionSha256(run.payload) !== run.payloadSha256 || !['completed', 'partial', 'error', 'blocked'].includes(run.status)) throw new Error('Invalid or duplicate fusion run');
    const payload = run.payload as { programIr?: ProgramIr } | null;
    if (payload?.programIr) {
      const observed = payload.programIr.provenance?.inputSha256;
      if (observed !== undefined && observed !== run.inputSha256) throw new Error('Fusion run provenance does not match its input hash');
      if (run.status === 'completed' && observed !== run.inputSha256) throw new Error('Completed fusion run is missing matching input provenance');
    }
    if (payload?.programIr) {
      const functionsByEntry = new Map<string, { item: ProgramIr['functions'][number]; index: number }>();
      payload.programIr.functions.forEach((item, index) => { const key = normalizeAddress(item.entry); if (functionsByEntry.has(key)) throw new Error('Duplicate function entry in fusion run'); functionsByEntry.set(key, { item, index }); });
      programs.set(run.runId, { program: payload.programIr, functionsByEntry });
    }
    runs.set(run.runId, run);
  }
  const keys = new Set<string>();
  for (const fn of report.functions) {
    if (!fn || typeof fn.functionKey !== 'string' || keys.has(fn.functionKey) || fn.inputSha256 !== report.inputSha256) throw new Error('Invalid or duplicate fused function');
    keys.add(fn.functionKey);
    for (const field of [fn.identity, fn.signature, fn.types, fn.cfg, fn.expressions, fn.pseudocode]) {
      if (!field || !Array.isArray(field.candidates) || !['ACCEPTED', 'COMPOSITE', 'CONFLICT', 'UNKNOWN', 'UNSUPPORTED'].includes(field.status)) throw new Error('Invalid fusion field resolution');
      const ids = new Set<string>();
      for (const candidate of field.candidates) {
        const run = runs.get(candidate.runId);
        if (!run || ids.has(candidate.candidateId) || !Array.isArray(candidate.evidence) || candidate.evidence.length === 0) throw new Error('Invalid fusion candidate');
        ids.add(candidate.candidateId);
        const context = programs.get(run.runId);
        if (!context) throw new Error('Fusion candidate has no Program IR payload');
        const program = context.program; const target = context.functionsByEntry.get(normalizeAddress(fn.entry));
        if (!target) throw new Error('Fusion candidate does not resolve to exactly one function entry');
        for (const anchor of candidate.evidence) {
          if (anchor.runId !== candidate.runId || !runs.has(anchor.runId) || resolveJsonPointer(run.payload, anchor.jsonPointer) === undefined) throw new Error('Fusion evidence anchor does not resolve');
          const functionPointer = /^\/programIr\/functions\/(\d+)(?:\/(.*))?$/.exec(anchor.jsonPointer);
          const allowed: Record<FusionField, RegExp> = { identity: /^(?:name|entry)$/, signature: /^(?:signature|returnType|callingConvention)$/, types: /^(?:parameterIds|localIds)$/, cfg: /^blockIds$/, expressions: /^blockIds$/, pseudocode: /^pseudocode$/ };
          if (functionPointer) {
            if (Number(functionPointer[1]) !== target.index || !allowed[field.field].test(functionPointer[2] ?? '')) throw new Error(`Fusion evidence anchor does not support field ${field.field}`);
          } else {
            const collection = /^\/programIr\/(variables|blocks|instructions)\/(\d+)$/.exec(anchor.jsonPointer);
            const expected = field.field === 'types' ? 'variables' : field.field === 'cfg' ? 'blocks' : field.field === 'expressions' ? 'instructions' : null;
            if (!collection || collection[1] !== expected) throw new Error(`Fusion evidence anchor does not support field ${field.field}`);
            const item = collection[1] === 'variables' ? program.variables[Number(collection[2])] : collection[1] === 'blocks' ? program.blocks[Number(collection[2])] : program.instructions[Number(collection[2])];
            if (!item || item.functionId !== target.item.id) throw new Error('Fusion evidence anchor belongs to a different function');
          }
        }
      }
      if (field.selected) {
        const selected = field.candidates.find(candidate => candidate.candidateId === field.selected!.candidateId);
        if (!selected || !isDeepStrictEqual(selected, field.selected)) throw new Error('Selected fusion candidate does not match the candidate set');
      }
      if (['CONFLICT', 'UNKNOWN', 'UNSUPPORTED'].includes(field.status) && field.selected) throw new Error('Unresolved fusion field cannot have a selected candidate');
    }
  }
}

function normalizeAddress(value: string): string { const match = /^(?:0x)?([0-9a-f]+)$/i.exec(value.trim()); return match ? `0x${BigInt(`0x${match[1]}`).toString(16)}` : value.trim(); }

export function programPayload(payload: unknown): ProgramIr | null {
  if (!payload || typeof payload !== 'object') return null;
  const value = payload as { programIr?: ProgramIr };
  return value.programIr && Array.isArray(value.programIr.functions) ? value.programIr : null;
}
