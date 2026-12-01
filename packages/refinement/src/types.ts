import type { EvidenceKind } from '@reverse/program-ir';

/** A recovered name is a reconstruction, never a claim about the original source symbol. */
export type NameOrigin = 'recovered' | 'preserved';
export type NameConfidence = 'EVIDENCE' | 'INFERENCE' | 'UNKNOWN';

export interface NameEvidence {
  /** Real Program IR evidence record ids that support this fact. */
  evidenceIds: string[];
  /** Synthetic IR locator (function/variable/type id) for review; never an evidence record. */
  locator?: string;
  /** Where the hint came from. Only observed facts may justify EVIDENCE. */
  kind: 'string-literal' | 'call-target' | 'parameter-type' | 'dataflow' | 'field-offset' | 'symbol' | 'model-proposal';
  detail: string;
  /** True when no IR evidence record backs the fact, so it must never be reported as evidence. */
  derived: boolean;
}

export interface RecoveredName {
  /** `null` means the semantics could not be established; the original name must be kept. */
  name: string | null;
  origin: NameOrigin;
  confidence: NameConfidence;
  evidence: NameEvidence[];
  rationale: string;
  /** True when the name was previously seen in the same binary (a real symbol), not invented. */
  fromBinarySymbol: boolean;
}

export interface FieldRefinement {
  fieldId: string;
  offsetBits: number;
  originalName: string;
  refined: RecoveredName;
  typeName?: string;
}

export interface TypeRefinement {
  typeId: string;
  kind: string;
  refined: RecoveredName;
  fields: FieldRefinement[];
  evidence: NameEvidence[];
}

export interface VariableRefinement {
  variableId: string;
  originalName: string;
  kind: 'parameter' | 'local' | 'global';
  typeName: string;
  refined: RecoveredName;
  /** Human readable purpose, only emitted when supported by evidence. */
  purpose?: { zh: string; en: string; confidence: NameConfidence };
}

export interface ParameterDoc {
  name: string;
  typeName: string;
  direction: 'in' | 'out' | 'inout' | 'unknown';
  descriptionZh?: string;
  descriptionEn?: string;
}

export interface FunctionRefinement {
  functionId: string;
  originalName: string;
  refinedName: RecoveredName;
  signature: string;
  parameters: ParameterDoc[];
  returnDoc?: { typeName: string; descriptionZh?: string; descriptionEn?: string };
  variables: VariableRefinement[];
  types: TypeRefinement[];
  /** Algorithm explanation, only when the control flow is fully known. */
  algorithm?: { summaryZh: string; summaryEn: string; steps: string[]; confidence: NameConfidence };
  comments: { summaryZh: string; summaryEn: string; uncertaintyNotes: string[] };
  /** Pseudocode before and after refinement, both retained verbatim. */
  pseudocodeBefore?: string;
  pseudocodeAfter?: string;
  pseudocodeSha256Before?: string;
  pseudocodeSha256After?: string;
  limitations: string[];
}

export interface RefinementReport {
  schemaVersion: 1;
  /** SHA-256 of the verified artifact bytes supplied by the caller, when available. */
  programIrArtifactSha256?: string;
  /** SHA-256 of the canonical JSON used for refinement; matches the artifact only when it is byte-identical. */
  programIrCanonicalSha256: string;
  inputSha256?: string;
  functions: FunctionRefinement[];
  /** Renames are only applied when the same identifier is proven to belong to one function scope. */
  appliedRenames: Array<{ functionId: string; from: string; to: string; scope: 'variable' | 'function' | 'field' }>;
  skippedRenames: Array<{ functionId: string; identifier: string; reason: string }>;
  limitations: string[];
  generatedAt: string;
}

export interface RefinementInput {
  programIr: import('@reverse/program-ir').ProgramIr;
}

export interface ModelNamingRequest {
  functionId: string;
  signature: string;
  /** Budget bucket for the call; all functions of one program share it. */
  taskId?: string;
  /** Only sanitized static facts leave the process; no raw bytes, no hidden tests. */
  facts: string[];
  existingNames: string[];
}

export interface ModelNamingResponse {
  functionName?: string;
  variables?: Array<{ original: string; name: string; reason: string }>;
  fields?: Array<{ typeName: string; fieldName: string; name: string; reason: string }>;
  summaryZh?: string;
  summaryEn?: string;
}

export interface ModelNamingPort {
  propose(request: ModelNamingRequest): Promise<ModelNamingResponse>;
}

export interface RefinementOptions {
  programIr: import('@reverse/program-ir').ProgramIr;
  /** SHA-256 of the artifact bytes the Program IR was verified from; reported verbatim. */
  programIrArtifactSha256?: string;
  model?: ModelNamingPort;
  /** Budget bucket used for model calls; defaults to the Program IR id. */
  modelTaskId?: string;
  /** Reject a rename that collides with anything in this set of reserved identifiers. */
  reservedNames?: string[];
}

export type { EvidenceKind };
