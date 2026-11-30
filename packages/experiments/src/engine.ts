import { createHash, randomUUID } from 'node:crypto';
import type { JsonObject } from '@reverse/contracts';
import { ExperimentStore } from './store.js';
import type {
  Experiment, ExperimentKind, ExperimentRunner, Hypothesis, HypothesisEvaluation, HypothesisEvaluator,
  PlanExperimentInput, ProposeHypothesisInput, ReviewHypothesisInput,
} from './types.js';

const SHA256 = /^[a-f0-9]{64}$/i;
const MAX_JSON_BYTES = 2 * 1024 * 1024;

export class ExperimentEngineError extends Error {
  constructor(message: string, readonly code: string, readonly status = 409) { super(message); this.name = 'ExperimentEngineError'; }
}

export interface ExperimentEngineOptions {
  store: ExperimentStore;
  runners: ExperimentRunner[];
  now?: () => Date;
  idFactory?: () => string;
}

function text(value: unknown, label: string, max = 4096): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new ExperimentEngineError(`${label} must be a non-empty string of at most ${max} characters`, 'EXPERIMENT_INPUT_INVALID', 400);
  return value.trim();
}

function sha(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA256.test(value)) throw new ExperimentEngineError(`${label} must be a SHA-256 digest`, 'EXPERIMENT_INPUT_INVALID', 400);
  return value.toLowerCase();
}

function positive(value: unknown, label: string, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > maximum) throw new ExperimentEngineError(`${label} must be a positive integer no greater than ${maximum}`, 'EXPERIMENT_INPUT_INVALID', 400);
  return value;
}

function confidence(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new ExperimentEngineError('confidence must be between 0 and 1', 'EXPERIMENT_INPUT_INVALID', 400);
  return value;
}

function strings(value: unknown, label: string, required = false): string[] {
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || (required && value.length === 0) || value.length > 256 || value.some(item => typeof item !== 'string' || !item.trim() || item.length > 2048)) throw new ExperimentEngineError(`${label} must contain ${required ? 'at least one and ' : ''}at most 256 bounded non-empty strings`, 'EXPERIMENT_INPUT_INVALID', 400);
  return [...new Set((value as string[]).map(item => item.trim()))];
}

function jsonObject(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ExperimentEngineError(`${label} must be a JSON object`, 'EXPERIMENT_INPUT_INVALID', 400);
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_JSON_BYTES) throw new ExperimentEngineError(`${label} exceeds the JSON byte budget`, 'EXPERIMENT_INPUT_INVALID', 413);
  return value as JsonObject;
}

function digest(value: string): string { return createHash('sha256').update(value).digest('hex'); }

function requireHypothesis(store: ExperimentStore, id: string): Hypothesis {
  const hypothesis = store.getHypothesis(id);
  if (!hypothesis) throw new ExperimentEngineError(`Unknown hypothesis: ${id}`, 'EXPERIMENT_NOT_FOUND', 404);
  return hypothesis;
}

function requireExperiment(store: ExperimentStore, id: string): Experiment {
  const experiment = store.getExperiment(id);
  if (!experiment) throw new ExperimentEngineError(`Unknown experiment: ${id}`, 'EXPERIMENT_NOT_FOUND', 404);
  return experiment;
}

function assertSandbox(experiment: Experiment): void {
  if (experiment.kind === 'binary-diff:compare' && experiment.sandbox.status === 'not-required') return;
  if (experiment.sandbox.status !== 'enclosed' || !experiment.sandbox.mechanism) throw new ExperimentEngineError('Dynamic and symbolic experiments require an enclosed operating-system sandbox', 'EXPERIMENT_SANDBOX_REQUIRED', 422);
}

export class ExperimentEngine {
  private readonly store: ExperimentStore;
  private readonly runners: Map<ExperimentKind, ExperimentRunner>;
  private readonly now: () => Date;
  private readonly idFactory: () => string;

  constructor(options: ExperimentEngineOptions) {
    this.store = options.store;
    this.runners = new Map(options.runners.map(runner => [runner.kind, runner]));
    if (this.runners.size !== options.runners.length) throw new ExperimentEngineError('Duplicate experiment runner kind', 'EXPERIMENT_CONFIG_INVALID', 500);
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? randomUUID;
  }

  propose(input: ProposeHypothesisInput): Hypothesis {
    const at = this.now().toISOString();
    const budget = {
      maxExperiments: positive(input.budget?.maxExperiments ?? 8, 'maxExperiments', 64),
      maxDurationMs: positive(input.budget?.maxDurationMs ?? 300_000, 'maxDurationMs', 3_600_000),
      maxOutputBytes: positive(input.budget?.maxOutputBytes ?? 16 * 1024 * 1024, 'maxOutputBytes', 128 * 1024 * 1024),
    };
    if (input.authorization?.confirmed !== true) throw new ExperimentEngineError('Explicit authorization confirmation is required', 'EXPERIMENT_NOT_AUTHORIZED', 403);
    const record: Hypothesis = {
      schemaVersion: 1,
      id: this.idFactory(),
      projectId: text(input.projectId, 'projectId', 128),
      programId: text(input.programId, 'programId', 256),
      programVersion: text(input.programVersion, 'programVersion', 128),
      statement: text(input.statement, 'statement', 16_000),
      originalEvidenceIds: strings(input.originalEvidenceIds, 'originalEvidenceIds', true),
      supportingEvidenceIds: [],
      refutingEvidenceIds: [],
      openQuestions: strings(input.openQuestions, 'openQuestions'),
      experimentIds: [],
      confidence: confidence(input.confidence ?? 0),
      status: 'PROPOSED',
      authorization: { confirmed: true, scope: text(input.authorization.scope, 'authorization.scope', 2048), targetSha256: sha(input.authorization.targetSha256, 'authorization.targetSha256') },
      budget,
      revision: 1,
      history: [{ revision: 1, at, from: 'PROPOSED', to: 'PROPOSED', reason: 'Hypothesis proposed from cited evidence' }],
      createdAt: at,
      updatedAt: at,
      ...(input.functionId !== undefined ? { functionId: text(input.functionId, 'functionId', 512) } : {}),
      ...(input.moduleId !== undefined ? { moduleId: text(input.moduleId, 'moduleId', 512) } : {}),
    };
    this.store.createHypothesis(record);
    return record;
  }

  plan(input: PlanExperimentInput): Experiment {
    const hypothesis = requireHypothesis(this.store, input.hypothesisId);
    if (hypothesis.status === 'SUPPORTED' || hypothesis.status === 'REFUTED') throw new ExperimentEngineError('Terminal hypotheses cannot accept new experiments', 'EXPERIMENT_STATE_CONFLICT', 409);
    if (hypothesis.experimentIds.length >= hypothesis.budget.maxExperiments) throw new ExperimentEngineError('Hypothesis experiment budget exhausted', 'EXPERIMENT_BUDGET_EXCEEDED', 422);
    const runner = this.runners.get(input.kind);
    if (!runner) throw new ExperimentEngineError(`Experiment runner is unavailable: ${input.kind}`, 'EXPERIMENT_RUNNER_UNAVAILABLE', 503);
    const timeoutMs = positive(input.budget?.timeoutMs ?? 30_000, 'timeoutMs', 600_000);
    const maxOutputBytes = positive(input.budget?.maxOutputBytes ?? 8 * 1024 * 1024, 'maxOutputBytes', 128 * 1024 * 1024);
    const existing = this.store.listExperiments(hypothesis.id, 1000);
    const allocated = existing.reduce((total, item) => total + item.budget.timeoutMs, 0);
    if (allocated + timeoutMs > hypothesis.budget.maxDurationMs) throw new ExperimentEngineError('Hypothesis duration budget exhausted', 'EXPERIMENT_BUDGET_EXCEEDED', 422);
    if (maxOutputBytes > hypothesis.budget.maxOutputBytes) throw new ExperimentEngineError('Experiment output budget exceeds hypothesis budget', 'EXPERIMENT_BUDGET_EXCEEDED', 422);
    if (!['enclosed', 'not-required', 'missing'].includes(input.sandbox.status)) throw new ExperimentEngineError('Invalid sandbox status', 'EXPERIMENT_INPUT_INVALID', 400);
    const at = this.now().toISOString();
    const experiment: Experiment = {
      schemaVersion: 1,
      id: this.idFactory(),
      hypothesisId: hypothesis.id,
      kind: input.kind,
      status: 'PENDING',
      programIrSha256: sha(input.programIrSha256, 'programIrSha256'),
      inputSampleSha256: sha(input.inputSampleSha256, 'inputSampleSha256'),
      analyzer: { name: runner.name, version: runner.version },
      input: jsonObject(input.input, 'input'),
      environment: {
        platform: text(input.environment.platform, 'environment.platform', 64),
        arch: text(input.environment.arch, 'environment.arch', 64),
        ...(input.environment.isolationRoot !== undefined ? { isolationRoot: text(input.environment.isolationRoot, 'environment.isolationRoot', 4096) } : {}),
      },
      budget: { timeoutMs, maxOutputBytes },
      sandbox: {
        status: input.sandbox.status,
        ...(input.sandbox.mechanism !== undefined ? { mechanism: text(input.sandbox.mechanism, 'sandbox.mechanism', 256) } : {}),
      },
      createdAt: at,
    };
    assertSandbox(experiment);
    this.store.createExperiment(experiment);
    const revision = hypothesis.revision + 1;
    this.store.saveHypothesis({
      ...hypothesis,
      status: 'EXPERIMENT_PENDING',
      experimentIds: [...hypothesis.experimentIds, experiment.id],
      revision,
      updatedAt: at,
      history: [...hypothesis.history, { revision, at, from: hypothesis.status, to: 'EXPERIMENT_PENDING', reason: `Planned ${experiment.kind}`, experimentId: experiment.id }],
    }, hypothesis.revision);
    return experiment;
  }

  async run(experimentId: string, evaluator?: HypothesisEvaluator): Promise<Experiment> {
    const experiment = requireExperiment(this.store, experimentId);
    if (experiment.status !== 'PENDING') throw new ExperimentEngineError(`Experiment is not pending: ${experiment.id}`, 'EXPERIMENT_STATE_CONFLICT', 409);
    const hypothesis = requireHypothesis(this.store, experiment.hypothesisId);
    if (!hypothesis.authorization.confirmed) throw new ExperimentEngineError('Hypothesis authorization is missing', 'EXPERIMENT_NOT_AUTHORIZED', 403);
    assertSandbox(experiment);
    const runner = this.runners.get(experiment.kind);
    if (!runner) throw new ExperimentEngineError(`Experiment runner is unavailable: ${experiment.kind}`, 'EXPERIMENT_RUNNER_UNAVAILABLE', 503);
    const startedAt = this.now().toISOString();
    const running: Experiment = { ...experiment, status: 'RUNNING', startedAt };
    this.store.saveExperiment(running);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let completed: Experiment;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(new Error(`Experiment exceeded ${experiment.budget.timeoutMs}ms`)); reject(new Error(`Experiment exceeded ${experiment.budget.timeoutMs}ms`)); }, experiment.budget.timeoutMs);
      });
      const outcome = await Promise.race([runner.run(running, { signal: controller.signal }), timeout]);
      if (typeof outcome.rawOutput !== 'string') throw new Error('Experiment runner returned no raw output');
      if (Buffer.byteLength(outcome.rawOutput, 'utf8') > experiment.budget.maxOutputBytes) throw new Error('Experiment output exceeds maxOutputBytes');
      if (outcome.inputSha256 !== undefined && outcome.inputSha256.toLowerCase() !== experiment.inputSampleSha256) throw new Error('Experiment input sample digest does not match the planned sample');
      completed = {
        ...running,
        status: outcome.incompleteReason ? 'INCONCLUSIVE' : 'COMPLETED',
        rawOutput: outcome.rawOutput,
        outputSha256: digest(outcome.rawOutput),
        result: jsonObject(outcome.result, 'result'),
        completedAt: this.now().toISOString(),
        ...(outcome.incompleteReason ? { incompleteReason: text(outcome.incompleteReason, 'incompleteReason', 2048) } : {}),
      };
      this.store.saveExperiment(completed);
    } catch (error) {
      const completedAt = this.now().toISOString();
      const failed: Experiment = { ...running, status: 'FAILED', completedAt, error: String(error instanceof Error ? error.message : error).slice(0, 4096) };
      this.store.saveExperiment(failed);
      this.applyEvaluation(hypothesis, failed, { verdict: 'INCONCLUSIVE', rationale: failed.error ?? 'Experiment failed', evidenceIds: [], confidence: hypothesis.confidence });
      return failed;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (completed.status === 'INCONCLUSIVE') {
      this.applyEvaluation(hypothesis, completed, { verdict: 'INCONCLUSIVE', rationale: completed.incompleteReason ?? 'Experiment incomplete', evidenceIds: [], confidence: hypothesis.confidence });
    } else if (evaluator) {
      try {
        const evaluation = await evaluator(hypothesis, completed);
        this.applyEvaluation(hypothesis, completed, evaluation);
      } catch (error) {
        this.applyEvaluation(hypothesis, completed, { verdict: 'INCONCLUSIVE', rationale: `Evaluation failed: ${String(error instanceof Error ? error.message : error)}`, evidenceIds: [], confidence: hypothesis.confidence });
      }
    }
    return completed;
  }

  review(input: ReviewHypothesisInput): Hypothesis {
    const hypothesis = requireHypothesis(this.store, input.hypothesisId);
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision !== hypothesis.revision) throw new ExperimentEngineError('Hypothesis revision conflict', 'EXPERIMENT_REVISION_CONFLICT', 409);
    const evaluation: HypothesisEvaluation = {
      verdict: input.verdict,
      rationale: text(input.rationale, 'rationale', 16_000),
      evidenceIds: strings(input.evidenceIds, 'evidenceIds', true),
      confidence: confidence(input.confidence),
    };
    return this.applyEvaluation(hypothesis, undefined, evaluation);
  }

  private applyEvaluation(hypothesis: Hypothesis, experiment: Experiment | undefined, evaluation: HypothesisEvaluation): Hypothesis {
    if (!['SUPPORTED', 'REFUTED', 'INCONCLUSIVE'].includes(evaluation.verdict)) throw new ExperimentEngineError('Unsupported hypothesis verdict', 'EXPERIMENT_INPUT_INVALID', 400);
    if (evaluation.verdict !== 'INCONCLUSIVE' && evaluation.evidenceIds.length === 0) throw new ExperimentEngineError('SUPPORTED and REFUTED verdicts require evidence IDs', 'EXPERIMENT_INPUT_INVALID', 400);
    confidence(evaluation.confidence);
    strings(evaluation.evidenceIds, 'evaluation.evidenceIds', evaluation.verdict !== 'INCONCLUSIVE');
    text(evaluation.rationale, 'evaluation.rationale', 16_000);
    const at = this.now().toISOString();
    const revision = hypothesis.revision + 1;
    const supportingEvidenceIds = evaluation.verdict === 'SUPPORTED' ? [...new Set([...hypothesis.supportingEvidenceIds, ...evaluation.evidenceIds])] : hypothesis.supportingEvidenceIds;
    const refutingEvidenceIds = evaluation.verdict === 'REFUTED' ? [...new Set([...hypothesis.refutingEvidenceIds, ...evaluation.evidenceIds])] : hypothesis.refutingEvidenceIds;
    const updated: Hypothesis = {
      ...hypothesis,
      status: evaluation.verdict,
      confidence: evaluation.confidence,
      supportingEvidenceIds,
      refutingEvidenceIds,
      revision,
      updatedAt: at,
      history: [...hypothesis.history, {
        revision, at, from: hypothesis.status, to: evaluation.verdict,
        reason: evaluation.rationale,
        ...(experiment ? { experimentId: experiment.id } : {}),
      }],
    };
    this.store.saveHypothesis(updated, hypothesis.revision);
    return updated;
  }

  getHypothesis(id: string): Hypothesis | undefined { return this.store.getHypothesis(id); }
  listHypotheses(projectId?: string, limit = 100): Hypothesis[] { return this.store.listHypotheses(projectId, limit); }
  getExperiment(id: string): Experiment | undefined { return this.store.getExperiment(id); }
  listExperiments(hypothesisId?: string, limit = 100): Experiment[] { return this.store.listExperiments(hypothesisId, limit); }
}
