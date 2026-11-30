import type { JsonObject } from '@reverse/contracts';
import { ExperimentEngine, ExperimentEngineError, type ExperimentKind, type Hypothesis, type Experiment } from '@reverse/experiments';
import { AutopilotError, type ToolDefinition } from './types.js';
import type { ToolRegistry } from './tools.js';

const stringSchema = { type: 'string', minLength: 1, maxLength: 4096 };
const shortStringSchema = { type: 'string', minLength: 1, maxLength: 512 };
const shaSchema = { type: 'string', pattern: '^[0-9a-f]{64}$' };
const jsonSchema = { type: 'object', additionalProperties: true };
const outputSchema = { type: 'object', additionalProperties: true };

function definition(name: string, description: string, inputSchema: JsonObject, permissions: string[]): ToolDefinition {
  return { name, description, inputSchema, outputSchema, platforms: ['Web', 'Windows', 'macOS', 'Linux'], formats: ['JSON'], permissions, environment: 'isolated-local', budget: { timeoutMs: 600_000, maxDiskMB: 64 }, version: '1.0.0', available: true, verification: 'IMPLEMENTED', source: '@reverse/experiments' };
}

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: 'object', properties, required, additionalProperties: false };
}

function call<T>(operation: () => T): T {
  try { return operation(); }
  catch (error) {
    if (error instanceof ExperimentEngineError) throw new AutopilotError(error.message, error.code, error.status);
    throw error;
  }
}

async function callAsync<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) {
    if (error instanceof ExperimentEngineError) throw new AutopilotError(error.message, error.code, error.status);
    throw error;
  }
}

function record(value: unknown): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AutopilotError('Expected an object', 'TOOL_INPUT_INVALID', 400);
  return value as JsonObject;
}

export function registerExperimentTools(registry: ToolRegistry, engine: ExperimentEngine): void {
  registry.register(definition('hypothesis:create', 'Create an evidence-bound hypothesis with explicit authorization and budget', objectSchema({
    projectId: shortStringSchema, programId: shortStringSchema, programVersion: shortStringSchema, statement: stringSchema,
    functionId: shortStringSchema, moduleId: shortStringSchema,
    originalEvidenceIds: { type: 'array', items: shortStringSchema, maxItems: 256 },
    openQuestions: { type: 'array', items: stringSchema, maxItems: 256 },
    authorization: objectSchema({ confirmed: { type: 'boolean' }, scope: stringSchema, targetSha256: shaSchema }, ['confirmed', 'scope', 'targetSha256']),
    budget: objectSchema({ maxExperiments: { type: 'number', minimum: 1, maximum: 64 }, maxDurationMs: { type: 'number', minimum: 1, maximum: 3_600_000 }, maxOutputBytes: { type: 'number', minimum: 1, maximum: 134_217_728 } }, []),
    confidence: { type: 'number', minimum: 0, maximum: 1 },
  }, ['projectId', 'programId', 'programVersion', 'statement', 'originalEvidenceIds', 'authorization']), ['read-task-artifacts', 'write-task-artifacts']), input => {
    const hypothesis = call(() => engine.propose({
      projectId: String(input.projectId), programId: String(input.programId), programVersion: String(input.programVersion), statement: String(input.statement),
      originalEvidenceIds: input.originalEvidenceIds as string[],
      ...(input.functionId !== undefined ? { functionId: String(input.functionId) } : {}),
      ...(input.moduleId !== undefined ? { moduleId: String(input.moduleId) } : {}),
      ...(input.openQuestions !== undefined ? { openQuestions: input.openQuestions as string[] } : {}),
      authorization: record(input.authorization) as unknown as Hypothesis['authorization'],
      ...(input.budget !== undefined ? { budget: record(input.budget) as Partial<Hypothesis['budget']> } : {}),
      ...(input.confidence !== undefined ? { confidence: Number(input.confidence) } : {}),
    }));
    return { hypothesis };
  });

  registry.register(definition('experiment:plan', 'Plan a bounded dynamic, symbolic or Binary Diff experiment for a hypothesis', objectSchema({
    hypothesisId: shortStringSchema,
    kind: { type: 'string', enum: ['dynamic:trace', 'symbolic:solve', 'binary-diff:compare'] },
    programIrSha256: shaSchema, inputSampleSha256: shaSchema, input: jsonSchema,
    environment: objectSchema({ platform: shortStringSchema, arch: shortStringSchema, isolationRoot: stringSchema }, ['platform', 'arch']),
    budget: objectSchema({ timeoutMs: { type: 'number', minimum: 1, maximum: 600_000 }, maxOutputBytes: { type: 'number', minimum: 1, maximum: 134_217_728 } }, []),
    sandbox: objectSchema({ status: { type: 'string', enum: ['enclosed', 'not-required', 'missing'] }, mechanism: shortStringSchema }, ['status']),
  }, ['hypothesisId', 'kind', 'programIrSha256', 'inputSampleSha256', 'input', 'environment', 'sandbox']), ['read-task-artifacts', 'write-task-artifacts']), input => {
    const experiment = call(() => engine.plan({
      hypothesisId: String(input.hypothesisId), kind: input.kind as ExperimentKind,
      programIrSha256: String(input.programIrSha256), inputSampleSha256: String(input.inputSampleSha256), input: record(input.input),
      environment: record(input.environment) as Experiment['environment'],
      ...(input.budget !== undefined ? { budget: record(input.budget) as Partial<Experiment['budget']> } : {}),
      sandbox: record(input.sandbox) as Experiment['sandbox'],
    }));
    return { experiment };
  });

  for (const [name, kind] of [['dynamic:trace', 'dynamic:trace'], ['symbolic:solve', 'symbolic:solve'], ['binary-diff:compare', 'binary-diff:compare']] as const) {
    registry.register(definition(name, `Execute a planned ${kind} experiment and store raw output with a SHA-256 digest`, objectSchema({ experimentId: shortStringSchema }, ['experimentId']), ['read-task-artifacts', 'execute-experiment']), async input => {
      const experiment = call(() => engine.getExperiment(String(input.experimentId)));
      if (!experiment) throw new AutopilotError('Unknown experiment', 'EXPERIMENT_NOT_FOUND', 404);
      if (experiment.kind !== kind) throw new AutopilotError(`Experiment kind mismatch: expected ${kind}`, 'TOOL_INPUT_INVALID', 400);
      const completed = await callAsync(() => engine.run(experiment.id));
      return { experiment: completed };
    });
  }

  registry.register(definition('hypothesis:update', 'Record an evidence-backed SUPPORTED, REFUTED or INCONCLUSIVE verdict; VERIFIED is not accepted', objectSchema({
    hypothesisId: shortStringSchema, expectedRevision: { type: 'number', minimum: 1 },
    verdict: { type: 'string', enum: ['SUPPORTED', 'REFUTED', 'INCONCLUSIVE'] },
    rationale: stringSchema, evidenceIds: { type: 'array', items: shortStringSchema, minItems: 1, maxItems: 256 },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
  }, ['hypothesisId', 'expectedRevision', 'verdict', 'rationale', 'evidenceIds', 'confidence']), ['read-task-artifacts', 'write-task-artifacts']), input => {
    const hypothesis = call(() => engine.review({
      hypothesisId: String(input.hypothesisId), expectedRevision: Number(input.expectedRevision),
      verdict: input.verdict as 'SUPPORTED' | 'REFUTED' | 'INCONCLUSIVE', rationale: String(input.rationale),
      evidenceIds: input.evidenceIds as string[], confidence: Number(input.confidence),
    }));
    return { hypothesis };
  });

  registry.register(definition('experiment:status', 'Read a hypothesis and its experiment history', objectSchema({ hypothesisId: shortStringSchema, experimentId: shortStringSchema }, []), ['read-task-artifacts']), input => {
    const hypothesis = input.hypothesisId === undefined ? undefined : call(() => engine.getHypothesis(String(input.hypothesisId)));
    const experiment = input.experimentId === undefined ? undefined : call(() => engine.getExperiment(String(input.experimentId)));
    if (!hypothesis && !experiment) throw new AutopilotError('hypothesisId or experimentId is required', 'TOOL_INPUT_INVALID', 400);
    return {
      ...(hypothesis ? { hypothesis } : {}),
      ...(experiment ? { experiment } : {}),
      ...(hypothesis ? { experiments: engine.listExperiments(hypothesis.id, 100) } : {}),
    };
  });
}
