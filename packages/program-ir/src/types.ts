export type EvidenceKind = 'EVIDENCE' | 'INFERENCE' | 'UNKNOWN' | 'VERIFIED';
export type VariableKind = 'parameter' | 'local' | 'global';
export type DataKind = 'string' | 'pointer' | 'integer' | 'bytes' | 'unknown';
export type PcodeStatus = 'available' | 'unavailable';

export interface EvidenceRef {
  id: string;
  kind: EvidenceKind;
  source: string;
  locator: string;
  summary: string;
  artifactId?: string;
  importId?: string;
  jsonPointer?: string;
  derivedFromEvidenceIds?: string[];
  transformation?: string;
  observedAt?: string;
}

export interface InstructionIr {
  id: string;
  functionId: string;
  blockId: string;
  address: string;
  mnemonic: string;
  bytes?: string;
  pcode?: string[];
  pcodeStatus: PcodeStatus;
  importId?: string;
  sourceOffset?: number;
  decoder?: { name: string; version: string };
  evidenceIds: string[];
}

export interface BasicBlockIr {
  id: string;
  functionId: string;
  start: string;
  end: string;
  instructionIds: string[];
  successorIds: string[];
  predecessorIds: string[];
  evidenceIds: string[];
}

export interface VariableIr {
  id: string;
  functionId: string | null;
  name: string;
  kind: VariableKind;
  dataType: string;
  storage?: string;
  parameterIndex?: number;
  moduleId?: string;
  typeId?: string;
  evidenceIds: string[];
}

export interface FunctionIr {
  id: string;
  name: string;
  entry: string;
  bodyStart: string;
  thunk: boolean;
  external: boolean;
  signature?: string;
  callingConvention?: string;
  returnType?: string;
  parameterIds: string[];
  localIds: string[];
  blockIds: string[];
  calleeIds: string[];
  callerIds: string[];
  pseudocode?: string;
  moduleId?: string;
  signatureId?: string;
  evidenceIds: string[];
}

export interface CallSiteIr {
  id: string;
  callerId: string;
  calleeId: string;
  address?: string;
  instructionId?: string;
  evidenceIds: string[];
}

export interface DataItemIr {
  id: string;
  address: string;
  kind: DataKind;
  value?: string;
  dataType?: string;
  size?: number;
  moduleId?: string;
  typeId?: string;
  evidenceIds: string[];
}

export interface XrefIr {
  id: string;
  from: string;
  to: string;
  type: string;
  functionId: string | null;
  evidenceIds: string[];
}

export interface SemanticHypothesis {
  id: string;
  functionId: string;
  kind: string;
  summary: string;
  confidence: number;
  kindEvidence: EvidenceKind;
  evidenceIds: string[];
  falsification: string;
}

export interface DataFlowEdgeIr {
  id: string;
  functionId: string;
  instructionId: string;
  variable: string;
  access: 'read' | 'write';
  kindEvidence: 'INFERENCE';
  evidenceIds: string[];
}

export interface FunctionSummaryIr {
  id: string;
  functionId: string;
  readVariables: string[];
  writtenVariables: string[];
  returnVariables: string[];
  calleeIds: string[];
  loopCount: number;
  kindEvidence: 'INFERENCE';
  evidenceIds: string[];
  limitations: string[];
}

export type MemorySpace = 'stack' | 'heap' | 'global' | 'readonly' | 'unknown';

export interface MemoryAccessIr {
  id: string;
  functionId: string;
  instructionId: string;
  variable?: string;
  address?: string;
  space: MemorySpace;
  access: 'read' | 'write';
  sizeBits?: number;
  kindEvidence: 'INFERENCE' | 'UNKNOWN';
  evidenceIds: string[];
}

export interface TypeInferenceIr {
  id: string;
  functionId: string | null;
  variableId?: string;
  location: string;
  inferredType: string;
  widthBits?: number;
  source: 'ghidra' | 'pcode' | 'propagation';
  confidence: number;
  kindEvidence: 'EVIDENCE' | 'INFERENCE';
  evidenceIds: string[];
}

export interface CallEffectIr {
  id: string;
  callSiteId: string;
  callerId: string;
  calleeId: string;
  parameterReads: number[];
  returnVariable?: string;
  globalReads: string[];
  globalWrites: string[];
  memoryEffects: 'unknown' | 'none' | 'read' | 'write' | 'read-write';
  kindEvidence: 'INFERENCE' | 'UNKNOWN';
  evidenceIds: string[];
}

export interface LoopIr {
  id: string;
  functionId: string;
  /** Natural loops have one dominating header; irreducible loops do not. */
  headerBlockId?: string;
  bodyBlockIds: string[];
  exitBlockIds: string[];
  backEdgeSourceIds: string[];
  kind: 'natural' | 'irreducible';
  kindEvidence: 'INFERENCE';
  evidenceIds: string[];
}

export interface IndirectCallIr {
  id: string;
  functionId: string;
  instructionId: string;
  target?: string;
  resolved: boolean;
  kindEvidence: 'UNKNOWN' | 'INFERENCE';
  evidenceIds: string[];
}

export interface ProgramProvenance {
  inputSha256?: string;
  analyzer?: string;
  analyzerVersion?: string;
  commit?: string;
  generatedAt?: string;
  environment?: string;
  parentProgramIrSha256?: string;
  sourceImportIds?: string[];
  pipeline?: Array<{ name: string; version: string; inputSha256: string; outputSha256: string }>;
}

export interface TypeIr {
  id: string; moduleId: string; name: string; revision: number; supersedesId?: string;
  kind: 'primitive' | 'pointer' | 'struct' | 'union' | 'array' | 'enum' | 'function' | 'typedef' | 'opaque' | 'unknown';
  sizeBits?: number; alignBits?: number; rawType?: string;
  definition: { kind: 'primitive'; standardName: string } | { kind: 'pointer' | 'array' | 'typedef'; targetTypeId: string; count?: string | number } | { kind: 'struct' | 'union'; fields: Array<{ id: string; name: string; typeId: string; offsetBits: number }> } | { kind: 'enum'; baseTypeId: string; members: Array<{ name: string; value: string }> } | { kind: 'function'; signatureId: string } | { kind: 'opaque' | 'unknown' };
  kindEvidence: EvidenceKind; evidenceIds: string[];
}

export interface SignatureIr {
  id: string; moduleId: string; functionId: string; revision: number; supersedesId?: string;
  raw: string; canonical: string; returnTypeId?: string; parameterTypeIds: string[]; callingConvention?: string; variadic?: boolean; parseStatus: 'structured' | 'raw-only';
  kindEvidence: EvidenceKind; evidenceIds: string[];
}

export interface ExpressionIr {
  id: string; moduleId?: string; functionId: string; blockId: string; instructionId: string;
  dialect: 'ghidra-pcode-v1' | 'vex-v1' | 'c-ast-v1' | 'unknown'; op: string; pcodeIndex?: number;
  operands: Array<{ kind: 'variable' | 'temporary' | 'constant' | 'memory' | 'function'; id?: string; name?: string; text: string; typeId?: string; widthBits?: number; addressSpace?: string }>;
  rawText: string; canonicalText?: string; typeId?: string; parseStatus: 'structured' | 'raw-only'; kindEvidence: EvidenceKind; evidenceIds: string[];
}

export interface DataDependencyIr {
  id: string; moduleId?: string; functionId: string; scope: 'intraprocedural' | 'interprocedural'; kind: 'def-use' | 'memory-address' | 'call-argument' | 'call-return' | 'global';
  source: { kind: 'instruction' | 'expression' | 'variable' | 'memory' | 'parameter' | 'return'; id?: string; instructionId?: string; expressionId?: string; variableId?: string; name?: string; address?: string; parameterIndex?: number };
  target: { kind: 'instruction' | 'expression' | 'variable' | 'memory' | 'parameter' | 'return'; id?: string; instructionId?: string; expressionId?: string; variableId?: string; name?: string; address?: string; parameterIndex?: number };
  callSiteId?: string; kindEvidence: EvidenceKind; evidenceIds: string[];
}

export interface DecompilationIr {
  id: string; moduleId: string; functionId: string; importId: string; engine: string; engineVersion: string;
  status: 'available' | 'partial' | 'failed' | 'unavailable'; pseudocode?: string; pseudocodeSha256?: string; rawArtifactId?: string;
  kindEvidence: EvidenceKind; evidenceIds: string[]; limitations: string[];
}

export interface BehaviorVerificationIr {
  id: string; moduleId?: string; functionId?: string; hypothesisId?: string;
  status: 'SUPPORTED' | 'REFUTED' | 'INCONCLUSIVE' | 'SAMPLE_EQUIVALENT' | 'FAILED' | 'BLOCKED';
  method: 'differential-execution' | 'dynamic-trace' | 'symbolic' | 'unit-test' | 'other';
  subjectSha256: string; programIrSha256: string; testSetSha256: string; testCount: number; reportArtifactId?: string;
  environment: string; sandbox: { status: 'enclosed' | 'not-required' | 'missing'; mechanism?: string }; completeEquivalenceProven: false;
  kindEvidence: EvidenceKind; evidenceIds: string[]; limitations: string[];
}

export interface ImportIr {
  id: string; engine: string; engineVersion: string; runId: string; inputSha256: string; inputArtifactId?: string;
  rawPayloadSha256: string; rawArtifactId?: string; programIrSchemaVersion: number; status: 'completed' | 'partial' | 'error' | 'blocked';
  importedAt: string; limitations: string[]; evidenceIds: string[];
}

export interface ArtifactIr {
  id: string; kind: 'input-binary' | 'raw-engine-output' | 'decompiler-output' | 'test-report' | 'trace' | 'other';
  sha256: string; mediaType: string; sizeBytes: number; locator: string;
}

export interface ProgramIr {
  schemaVersion: 1 | 2 | 3;
  id: string;
  provenance?: ProgramProvenance;
  format: string;
  architecture: string;
  compilerSpec: string;
  imageBase: string;
  modules: Array<{ id: string; name: string; evidenceIds: string[]; kind?: 'binary' | 'shared-library' | 'object' | 'firmware-component' | 'unknown'; format?: string; architecture?: string; imageBase?: string; functionIds?: string[]; typeIds?: string[] }>;
  functions: FunctionIr[];
  blocks: BasicBlockIr[];
  instructions: InstructionIr[];
  variables: VariableIr[];
  calls: CallSiteIr[];
  data: DataItemIr[];
  xrefs: XrefIr[];
  evidence: EvidenceRef[];
  hypotheses: SemanticHypothesis[];
  dataflow?: DataFlowEdgeIr[];
  summaries?: FunctionSummaryIr[];
  memoryAccesses?: MemoryAccessIr[];
  typeInferences?: TypeInferenceIr[];
  callEffects?: CallEffectIr[];
  loops?: LoopIr[];
  indirectCalls?: IndirectCallIr[];
  types?: TypeIr[];
  signatures?: SignatureIr[];
  expressions?: ExpressionIr[];
  dependencies?: DataDependencyIr[];
  decompilations?: DecompilationIr[];
  behaviorVerifications?: BehaviorVerificationIr[];
  imports?: ImportIr[];
  artifacts?: ArtifactIr[];
  limitations: string[];
}

export interface FunctionContext {
  fn: FunctionIr;
  blocks: BasicBlockIr[];
  variables: VariableIr[];
  callees: FunctionIr[];
  callers: FunctionIr[];
  data: DataItemIr[];
  hypotheses: SemanticHypothesis[];
  evidence: EvidenceRef[];
}

export interface ProgramStats {
  functions: number;
  internalFunctions: number;
  externalFunctions: number;
  blocks: number;
  instructions: number;
  variables: number;
  calls: number;
  dataItems: number;
  xrefs: number;
  hypotheses: number;
  decompiledFunctions: number;
  dataflowEdges: number;
  functionSummaries: number;
  memoryAccesses?: number;
  typeInferences?: number;
  callEffects?: number;
  loops?: number;
  indirectCalls?: number;
  types?: number;
  signatures?: number;
  expressions?: number;
  dependencies?: number;
  decompilations?: number;
  behaviorVerifications?: number;
}
