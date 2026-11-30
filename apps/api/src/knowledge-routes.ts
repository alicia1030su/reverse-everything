import type { FastifyInstance } from 'fastify';
import { AppError } from '@reverse/contracts';
import { KnowledgeStore, KnowledgeStoreError, type KnowledgeInput, KnowledgeKind } from '@reverse/knowledge';
import type { Database } from '@reverse/workflow';
import { redactAbsolutePaths } from './security.js';

const KINDS = new Set<KnowledgeKind>(['function-semantic', 'protocol-fact', 'tool-recipe', 'failure-mode', 'compatibility-result']);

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
    if (error instanceof KnowledgeStoreError) throw new AppError(error.code === 'KNOWLEDGE_NOT_FOUND' ? 'NOT_FOUND' : error.code === 'KNOWLEDGE_FORBIDDEN' ? 'FORBIDDEN' : error.code === 'KNOWLEDGE_CONFLICT' ? 'CONFLICT' : 'BAD_REQUEST', error.message, error.status);
    throw error;
  }
}

function publicRecord<T extends { title: string; content: string; tags: string[] }>(record: T): T {
  return { ...record, title: redactAbsolutePaths(record.title), content: redactAbsolutePaths(record.content), tags: record.tags.map(redactAbsolutePaths) };
}

export function registerKnowledgeRoutes(app: FastifyInstance, options: { db: Database; store?: KnowledgeStore }): void {
  const { db } = options;
  const store = options.store ?? new KnowledgeStore(db.raw);

  app.post('/api/knowledge', async (req, reply) => {
    const body = object(req.body);
    project(db, body.projectId);
    if (body.kind !== undefined && !KINDS.has(body.kind as KnowledgeKind)) throw new AppError('BAD_REQUEST', 'Invalid knowledge kind', 400);
    const created = call(() => store.create(body as unknown as KnowledgeInput));
    return reply.code(201).send(publicRecord(created));
  });

  app.get('/api/knowledge', async req => {
    const query = req.query as Record<string, unknown>;
    project(db, query.projectId);
    if (typeof query.q !== 'string') throw new AppError('BAD_REQUEST', 'q is required', 400);
    const limit = query.limit === undefined ? 10 : Number(query.limit);
    const result = call(() => store.search({ projectId: String(query.projectId), query: query.q as string, limit, ...(query.kind !== undefined ? { kind: query.kind as KnowledgeKind } : {}) }));
    return { ...result, items: result.items.map(publicRecord) };
  });

  app.get<{ Params: { id: string } }>('/api/knowledge/:id', async req => {
    const query = req.query as Record<string, unknown>;
    project(db, query.projectId);
    return publicRecord(call(() => store.get(req.params.id, String(query.projectId))));
  });

  app.post<{ Params: { id: string } }>('/api/knowledge/:id/revoke', async req => {
    const body = object(req.body);
    const projectId = project(db, body.projectId);
    const expectedRevision = Number(body.expectedRevision);
    return publicRecord(call(() => store.revoke(req.params.id, projectId, expectedRevision)));
  });

  app.delete<{ Params: { id: string } }>('/api/knowledge/:id', async req => {
    const body = object(req.body);
    const projectId = project(db, body.projectId);
    const expectedRevision = Number(body.expectedRevision);
    return publicRecord(call(() => store.delete(req.params.id, projectId, expectedRevision)));
  });
}
