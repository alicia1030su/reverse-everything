import type { JsonObject } from '@reverse/contracts';

export type HypothesisStatus = 'PROPOSED' | 'EXPERIMENT_PENDING' | 'SUPPORTED' | 'REFUTED' | 'INCONCLUSIVE';
export type HypothesisVerdict = 'SUPPORTED' | 'REFUTED' | 'INCONCLUSIVE';
export type ExperimentKind = 'dynamic:trace' | 'symbolic:solve' | 'binary-diff:compare';
export type ExperimentStatus = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'INCONCLUSIVE';
export type SandboxStatus = 'enclosed' | 'not-required' | 'missing';

export interface HypothesisRevision {
  revision: number;
  at: string;
  from: HypothesisStatus;
  to: HypothesisStatus;
  reason: string;
  experimentId?: string;
}

export interface Hypothesis {
  schemaVersion: 1;
  id: string;
  projectId: string;
  programId: string;
  programVersion: string;
  functionId?: string;
  moduleId?: string;
  statement: string;
  originalEvidenceIds: string[];
  supportingEvidenceIds: string[];
  refutingEvidenceIds: string[];
  openQuestions: string[];
  experimentIds: string[];
  confidence: number;
  status: HypothesisStatus;
  authorization: { confirmed: true; scope: string; targetSha256: string };
  budget: { maxExperiments: number; maxDurationMs: number; maxOutputBytes: number };
  revision: number;
  history: HypothesisRevision[];
  createdAt: string;
  updatedAt: string;
}

export interface Experiment {
  schemaVersion: 1;
  id: string;
  hypothesisId: string;
  kind: ExperimentKind;
  status: ExperimentStatus;
  programIrSha256: string;
  inputSampleSha256: string;
  analyzer: { name: string; version: string };
  input: JsonObject;
  environment: { platform: string; arch: string; isolationRoot?: string };
  budget: { timeoutMs: number; maxOutputBytes: number };
  sandbox: { status: SandboxStatus; mechanism?: string };
  rawOutput?: string;
  outputSha256?: string;
  result?: JsonObject;
  incompleteReason?: string;
  error?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
}

export interface ExperimentRunContext { signal: AbortSignal }

export interface ExperimentOutcome {
  rawOutput: string;
  result: JsonObject;
  inputSha256?: string;
  incompleteReason?: string;
}

export interface ExperimentRunner {
  readonly kind: ExperimentKind;
  readonly name: string;
  readonly version: string;
  run(experiment: Experiment, context: ExperimentRunContext): Promise<ExperimentOutcome>;
}

export interface HypothesisEvaluation {
  verdict: HypothesisVerdict;
  rationale: string;
  evidenceIds: string[];
  confidence: number;
}

export type HypothesisEvaluator = (hypothesis: Hypothesis, experiment: Experiment) => Promise<HypothesisEvaluation> | HypothesisEvaluation;

export interface ProposeHypothesisInput {
  projectId: string;
  programId: string;
  programVersion: string;
  statement: string;
  functionId?: string;
  moduleId?: string;
  originalEvidenceIds: string[];
  openQuestions?: string[];
  authorization: Hypothesis['authorization'];
  budget?: Partial<Hypothesis['budget']>;
  confidence?: number;
}

export interface PlanExperimentInput {
  hypothesisId: string;
  kind: ExperimentKind;
  programIrSha256: string;
  inputSampleSha256: string;
  input: JsonObject;
  environment: Experiment['environment'];
  budget?: Partial<Experiment['budget']>;
  sandbox: Experiment['sandbox'];
}

export interface ReviewHypothesisInput {
  hypothesisId: string;
  expectedRevision: number;
  verdict: HypothesisVerdict;
  rationale: string;
  evidenceIds: string[];
  confidence: number;
}
