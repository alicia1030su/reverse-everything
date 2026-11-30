import type { FastifyInstance } from 'fastify';
import { AppError, type ErrorCode } from '@reverse/contracts';
import { ExperimentEngine, ExperimentEngineError, type PlanExperimentInput, type ProposeHypothesisInput, type ReviewHypothesisInput } from '@reverse/experiments';
import type { Database } from '@reverse/workflow';

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('BAD_REQUEST', 'A JSON object body is required', 400);
  return value as Record<string, unknown>;
}

function project(db: Database, id: unknown): string {
  if (typeof id !== 'string' || !id) throw new AppError('BAD_REQUEST', 'projectId is required', 400);
  if (!db.getProject(id)) throw new AppError('NOT_FOUND', 'Project not found', 404);
  return id;
}

function call<T>(operation: () => T): T {
  try { return operation(); }
  catch (error) {
    if (error instanceof ExperimentEngineError) throw new AppError(error.code as ErrorCode, error.message, error.status);
    throw error;
  }
}

async function callAsync<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) {
    if (error instanceof ExperimentEngineError) throw new AppError(error.code as ErrorCode, error.message, error.status);
    throw error;
  }
}

export function registerExperimentRoutes(app: FastifyInstance, options: { db: Database; engine: ExperimentEngine }): void {
  const { db, engine } = options;
  const hypothesis = (id: string, projectId: unknown) => {
    const expected = project(db, projectId);
    const value = call(() => engine.getHypothesis(id));
    if (!value || value.projectId !== expected) throw new AppError('NOT_FOUND', 'Hypothesis not found', 404);
    return value;
  };
  const experiment = (id: string, projectId: unknown) => {
    const expected = project(db, projectId);
    const value = call(() => engine.getExperiment(id));
    if (!value) throw new AppError('NOT_FOUND', 'Experiment not found', 404);
    hypothesis(value.hypothesisId, expected);
    return value;
  };

  app.post('/api/experiments/hypotheses', async (_req, reply) => {
    const body = object(_req.body);
    project(db, body.projectId);
    const created = call(() => engine.propose(body as unknown as ProposeHypothesisInput));
    return reply.code(201).send(created);
  });

  app.get('/api/experiments/hypotheses', async req => {
    const projectId = project(db, (req.query as Record<string, unknown>).projectId);
    const limit = Number((req.query as Record<string, unknown>).limit ?? 100);
    return call(() => engine.listHypotheses(projectId, limit));
  });

  app.get('/api/experiments/hypotheses/:id', async req => {
    const value = hypothesis((req.params as { id: string }).id, (req.query as Record<string, unknown>).projectId);
    return { hypothesis: value, experiments: call(() => engine.listExperiments(value.id, 100)) };
  });

  app.post('/api/experiments/plans', async (_req, reply) => {
    const body = object(_req.body);
    const input = body as unknown as PlanExperimentInput;
    hypothesis(input.hypothesisId, body.projectId);
    const created = call(() => engine.plan(input));
    return reply.code(201).send(created);
  });

  app.get('/api/experiments/:id', async req => {
    return experiment((req.params as { id: string }).id, (req.query as Record<string, unknown>).projectId);
  });

  app.post('/api/experiments/:id/run', async req => {
    const body = object(req.body);
    const value = experiment((req.params as { id: string }).id, body.projectId);
    return callAsync(() => engine.run(value.id));
  });

  app.post('/api/experiments/hypotheses/:id/review', async req => {
    const body = object(req.body);
    const input = { ...body, hypothesisId: (req.params as { id: string }).id } as unknown as ReviewHypothesisInput;
    hypothesis(input.hypothesisId, body.projectId);
    return call(() => engine.review(input));
  });
}
