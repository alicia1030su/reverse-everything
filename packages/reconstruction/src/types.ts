export type ReconstructionFailure = 'INVALID_CONTRACT' | 'UNKNOWN_SEMANTICS' | 'BUILD_FAILED' | 'BEHAVIOR_MISMATCH' | 'PROTOCOL_FAILED' | 'SANDBOX_UNAVAILABLE' | 'MODEL_ERROR' | 'BUDGET_EXCEEDED';

export interface FunctionParameterContract {
  name: string;
  cType: string;
  direction: 'in' | 'out' | 'inout';
  description: string;
}

/** A stable, user-declared ABI. adapterSource is verifier-owned and never sent to the model. */
export interface FunctionContract {
  schemaVersion: 1;
  symbolName: string;
  cSignature: string;
  returnType: string;
  parameters: FunctionParameterContract[];
  outputCapacity: number;
  observedBehavior: string[];
  externalDependencies: string[];
  adapterSource: string;
}

export interface HiddenVector {
  id: string;
  inputHex: string;
  /** Expected bytes produced by the verifier-owned adapter, including encoded status. */
  outputHex: string;
}

export type PublicFunctionContract = Omit<FunctionContract, 'adapterSource'>;

export interface CandidateRequest {
  contract: PublicFunctionContract;
  evidence: unknown;
  attempt: number;
  previousSource?: string | undefined;
  compilerDiagnostics?: string | undefined;
}

export interface CandidateResponse {
  source: string;
  notes: string[];
  requestId?: string;
  responseSha256?: string;
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
  providerId?: string;
  model?: string;
  finishReason?: string;
  refusal?: boolean;
  rawResponse?: string;
  generationMode?: 'model' | 'deterministic';
}

export interface ReconstructionAttempt {
  attempt: number;
  status: 'PASSED' | 'FAILED';
  failure?: ReconstructionFailure;
  sourceSha256: string;
  sourcePath: string;
  buildPassed: boolean;
  vectorsPassed: number;
  vectorCount: number;
  compilerDiagnostics?: string;
  candidateSha256?: string;
  requestId?: string;
  responseSha256?: string;
  usage?: CandidateResponse['usage'];
  providerId?: string;
  model?: string;
  finishReason?: string;
  refusal?: boolean;
  generationMode?: 'model' | 'deterministic';
  notes: string[];
}

export interface ReconstructionReport {
  schemaVersion: 1;
  status: 'SAMPLE_EQUIVALENT' | 'FAILED' | 'BLOCKED';
  contractSha256: string;
  programIrSha256: string;
  originalSha256: string;
  hiddenTestsSha256: string;
  sourceExposedToAgent: false;
  attempts: ReconstructionAttempt[];
  startedAt: string;
  completedAt: string;
  error?: string;
  exportDirectory: string;
}

export interface ReconstructionOptions {
  programIr: unknown;
  contract: FunctionContract;
  hiddenTests: HiddenVector[];
  originalPath: string;
  outputDir: string;
  maxAttempts?: number;
  timeoutMs?: number;
  generate: (request: CandidateRequest) => Promise<CandidateResponse>;
}
