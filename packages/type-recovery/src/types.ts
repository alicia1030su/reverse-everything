export type TypeOrigin = 'debug-info' | 'abi' | 'decompiler' | 'io-sample' | 'behavior' | 'inference' | 'unknown';
export type TypeConfidence = 'VERIFIED' | 'EVIDENCE' | 'INFERENCE' | 'UNKNOWN';

/** A resolved C type expression. Only the subset the engine can render and compile is modelled. */
export interface CType {
  kind: 'primitive' | 'pointer' | 'array' | 'struct' | 'union' | 'enum' | 'typedef' | 'function' | 'opaque' | 'unknown';
  /** Canonical spelling used for structural equality, e.g. `uint32_t *`, `struct point`. */
  spelling: string;
  sizeBits?: number;
  alignBits?: number;
  signed?: boolean;
  /** Element/target type for pointer, array and typedef. */
  target?: CType;
  elementCount?: number;
  fields?: Array<{ name: string; offsetBits: number; type: CType }>;
  members?: Array<{ name: string; value: string }>;
  /** Parameters for function types. */
  parameters?: CType[];
  returnType?: CType;
  variadic?: boolean;
}

export interface TypeEvidence {
  origin: TypeOrigin;
  detail: string;
  /** Real Program IR evidence record ids. */
  evidenceIds: string[];
  /** True when the fact is derived locally and has no IR record behind it. */
  derived: boolean;
}

export interface TypeFact {
  /** Stable key: the canonical spelling of the C type. */
  key: string;
  /** Structural signature of this reconstruction, used to pick the matching layout. */
  signature: string;
  type: CType;
  confidence: TypeConfidence;
  evidence: TypeEvidence[];
  /** Where the type was observed, for cross-function consistency review. */
  observedIn: Array<{ functionId?: string; variableId?: string; field?: string; role: 'parameter' | 'return' | 'variable' | 'field' | 'global' }>;
  conflicts: string[];
  limitations: string[];
}

export interface StructLayoutCheck {
  typeKey: string;
  /** Aggregates lay out differently: a union overlaps by definition. */
  kind: 'struct' | 'union';
  /** Structural signature of this particular reconstruction, used to detect conflicting layouts. */
  signature: string;
  declaredSizeBits?: number;
  computedSizeBits: number;
  computedAlignBits: number;
  /** True when offsets are non-decreasing and each field fits inside the declared size. */
  layoutValid: boolean;
  issues: string[];
}

export interface CompiledTypeCheck {
  header: string;
  compiler: string;
  status: 'PASSED' | 'FAILED' | 'BLOCKED';
  diagnostics: string[];
}

export interface TypeRecoveryReport {
  schemaVersion: 1;
  programIrArtifactSha256?: string;
  programIrCanonicalSha256: string;
  types: TypeFact[];
  layouts: StructLayoutCheck[];
  /** C header containing every recovered type, so it can be compiled and diffed. */
  header: string;
  compile?: CompiledTypeCheck;
  inconsistencies: Array<{ typeKey: string; functionIds: string[]; detail: string }>;
  /** Types that were excluded from the header, with the reason, so a compile pass is never over-read. */
  skipped: Array<{ typeKey: string; reason: string }>;
  limitations: string[];
  generatedAt: string;
}

export interface TypeRecoveryOptions {
  programIr: import('@reverse/program-ir').ProgramIr;
  programIrArtifactSha256?: string;
  /** Optional IO samples used to confirm a primitive width (e.g. 4-byte little-endian read). */
  ioSamples?: Array<{ typeKey: string; observedBytes: number; note?: string }>;
}
