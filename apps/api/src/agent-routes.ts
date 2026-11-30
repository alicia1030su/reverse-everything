import type { FastifyInstance } from 'fastify';
import { AppError, type ErrorCode } from '@reverse/contracts';
import { AgentRuntime, AgentRuntimeError, ModelProviderError, type CreateAgentSessionInput } from '@reverse/autopilot';
import type { Database } from '@reverse/workflow';

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('BAD_REQUEST', 'A JSON object body is required', 400);
  return value as Record<string, unknown>;
}
function project(db: Database, id: unknown): string {
  if (typeof id !== 'string' || !db.getProject(id)) throw new AppError('NOT_FOUND', 'Project not found', 404);
  return id;
}
function call<T>(operation: () => T): T {
  try { return operation(); }
  catch (error) {
    if (error instanceof AgentRuntimeError) throw new AppError(error.code as ErrorCode, error.message, error.status);
    throw error;
  }
}
async function callAsync<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) {
    if (error instanceof AgentRuntimeError) throw new AppError(error.code as ErrorCode, error.message, error.status);
    if (error instanceof ModelProviderError) throw new AppError('ADAPTER_UNAVAILABLE', error.message, error.code === 'NO_PROVIDER' ? 409 : 502);
    throw error;
  }
}

export function registerAgentRoutes(app: FastifyInstance, options: { db: Database; runtime: AgentRuntime }): void {
  const { db, runtime } = options;
  app.post('/api/agents/sessions', async (req, reply) => {
    const body = object(req.body); project(db, body.projectId);
    const session = call(() => runtime.create(body as unknown as CreateAgentSessionInput));
    return reply.code(201).send(session);
  });
  app.get('/api/agents/sessions', async req => {
    const projectId = project(db, (req.query as Record<string, unknown>).projectId);
    const limit = Number((req.query as Record<string, unknown>).limit ?? 100);
    return { items: call(() => runtime.list(projectId, limit)) };
  });
  app.get<{ Params: { id: string } }>('/api/agents/sessions/:id', async req => {
    const projectId = project(db, (req.query as Record<string, unknown>).projectId);
    return call(() => runtime.get(req.params.id, projectId));
  });
  app.get<{ Params: { id: string } }>('/api/agents/sessions/:id/runs', async req => {
    const projectId = project(db, (req.query as Record<string, unknown>).projectId);
    return { items: call(() => runtime.runs(req.params.id, projectId)) };
  });
  app.get<{ Params: { id: string } }>('/api/agents/sessions/:id/reviews', async req => {
    const projectId = project(db, (req.query as Record<string, unknown>).projectId);
    return { items: call(() => runtime.reviews(req.params.id, projectId)) };
  });
  app.get<{ Params: { id: string } }>('/api/agents/sessions/:id/tool-calls', async req => {
    const projectId = project(db, (req.query as Record<string, unknown>).projectId);
    return { items: call(() => runtime.toolCalls(req.params.id, projectId)) };
  });
  app.post<{ Params: { id: string } }>('/api/agents/sessions/:id/run', async req => {
    const body = object(req.body); const projectId = project(db, body.projectId);
    return callAsync(() => runtime.run(req.params.id, projectId));
  });
}
