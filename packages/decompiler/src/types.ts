export type EngineKind = 'decompiler' | 'symbolic-execution';
export type EngineAvailability = 'AVAILABLE' | 'UNAVAILABLE' | 'BLOCKED';
export type EngineVerification = 'VERIFIED' | 'UNVERIFIED' | 'BLOCKED';

export interface EngineCapabilities {
  formats: string[];
  architectures: string[];
  intermediateRepresentations: string[];
  outputFormats: string[];
  executesTarget: boolean;
  networkRequired: boolean;
  commercial: boolean;
  approximateMemoryMB: number;
}

export interface EngineDescriptor {
  id: string;
  name: string;
  kind: EngineKind;
  version: string;
  license: string;
  capabilities: EngineCapabilities;
  availability: EngineAvailability;
  verification: EngineVerification;
  detail: string;
  verificationEvidenceSha256?: string;
  /** Present when verification rests on an explicitly bounded run instead of exhaustive exploration. */
  verificationBound?: string[];
}

export interface EngineProbe {
  descriptor: EngineDescriptor;
  checkedAt: string;
}

export interface GhidraRunRequest { kind: 'ghidra'; context: unknown }
export interface AngrRunRequest { kind: 'angr'; analysis: import('@reverse/symbolic-execution').SymbolicAnalysisRequest }
export type EngineRunRequest = GhidraRunRequest | AngrRunRequest;

export interface EngineRunResult {
  engine: string;
  runId: string;
  kind: EngineKind;
  status: 'completed' | 'partial' | 'error' | 'blocked';
  startedAt: string;
  completedAt: string;
  inputSha256: string;
  payload: unknown;
  limitations: string[];
  /** Resource bounds that stopped exploration. Only known bounds may support a bounded verification. */
  boundedReasons?: string[];
  error?: string;
}

export interface DecompilerBackend {
  descriptor: Omit<EngineDescriptor, 'availability' | 'verification' | 'detail' | 'version'> & { version?: string };
  probe(): Promise<{ available: boolean; version?: string; detail: string }>;
  run(request: EngineRunRequest): Promise<{ status: EngineRunResult['status']; inputSha256: string; payload: unknown; limitations: string[] }>;
}
