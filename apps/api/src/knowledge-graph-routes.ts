import type { FastifyInstance } from 'fastify';
import { AppError } from '@reverse/contracts';
import { readVerifiedFile, safeArtifactName } from '@reverse/evidence';
import {
  KnowledgeGraphError, KnowledgeGraphStore, extractGraph,
  type GraphEdgeKind, type GraphNodeKind, type GraphEvidenceKind,
} from '@reverse/knowledge';
import { assertProgramIr, upgradeProgramIrToV3, type ProgramIr } from '@reverse/program-ir';
import type { Database } from '@reverse/workflow';
import { redactAbsolutePaths } from './security.js';

const MAX_IR_BYTES = 64 * 1024 * 1024;
const MAX_GRAPH_BYTES = 32 * 1024 * 1024;
const INGESTABLE_STATUSES = ['COMPLETED', 'PARTIAL_SUCCESS'];

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('BAD_REQUEST', 'A JSON object body is required', 400);
  return value as Record<string, unknown>;
}

function project(db: Database, id: unknown): string {
  if (typeof id !== 'string' || !id) throw new AppError('BAD_REQUEST', 'projectId is required', 400);
  if (!db.getProject(id)) throw new AppError('NOT_FOUND', 'Project not found', 404);
  return id;
}

function graphCall<T>(operation: () => T): T {
  try { return operation(); }
  catch (error) {
    if (error instanceof KnowledgeGraphError) {
      const code = error.code === 'GRAPH_NOT_FOUND' ? 'NOT_FOUND' : error.code === 'GRAPH_FORBIDDEN' ? 'FORBIDDEN' : error.code === 'GRAPH_CONFLICT' ? 'CONFLICT' : 'BAD_REQUEST';
      throw new AppError(code, error.message, error.status);
    }
    throw error;
  }
}

function stringList<T extends string>(value: unknown, label: string, allowed: readonly T[]): T[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !allowed.includes(item as T))) {
    throw new AppError('BAD_REQUEST', `${label} contains an unsupported value`, 400);
  }
  return value as T[];
}

const NODE_KINDS: readonly GraphNodeKind[] = ['program', 'module', 'function', 'type', 'signature', 'variable', 'data', 'evidence', 'artifact'];
const EDGE_KINDS: readonly GraphEdgeKind[] = ['contains', 'calls', 'has-signature', 'returns', 'accepts', 'references-type', 'uses-variable', 'reads-data', 'writes-data', 'supported-by', 'derived-from', 'depends-on'];
const EVIDENCE_KINDS: readonly GraphEvidenceKind[] = ['VERIFIED', 'EVIDENCE', 'INFERENCE', 'UNKNOWN'];

/** Node names come from the IR, but a path in a name would still leak the host layout. */
function redactNode<T extends { name: string; attributes: Record<string, unknown> }>(node: T): T {
  const attributes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node.attributes)) {
    attributes[key] = typeof value === 'string' ? redactAbsolutePaths(value) : value;
  }
  return { ...node, name: redactAbsolutePaths(node.name), attributes: attributes as T['attributes'] };
}

async function loadProgramIr(db: Database, taskId: string, artifactName: string): Promise<{ program: ProgramIr; sha256: string }> {
  const task = db.getTask(taskId);
  if (!task) throw new AppError('NOT_FOUND', 'Task not found', 404);
  if (!INGESTABLE_STATUSES.includes(task.status)) throw new AppError('CONFLICT', 'Task must be completed before its Program IR can be graphed', 409);
  let name: string;
  try { name = safeArtifactName(artifactName); } catch { throw new AppError('BAD_REQUEST', 'Invalid Program IR artifact name', 400); }
  const artifact = db.artifacts(taskId).find(item => item.name === name);
  const file = db.artifactPath(taskId, name);
  if (!artifact || !file) throw new AppError('NOT_FOUND', 'Program IR artifact not found', 404);
  if (artifact.size > MAX_IR_BYTES) throw new AppError('PAYLOAD_TOO_LARGE', 'Program IR artifact exceeds the 64 MiB limit', 413);
  let bytes: Buffer;
  try { bytes = await readVerifiedFile(file, artifact.size, artifact.sha256); }
  catch { throw new AppError('CONFLICT', 'Program IR artifact failed size or SHA-256 verification', 409); }
  let program: ProgramIr;
  try {
    program = JSON.parse(bytes.toString('utf8')) as ProgramIr;
    assertProgramIr(program, { allowPartial: true });
  } catch (error) {
    throw new AppError('BAD_REQUEST', `Invalid Program IR artifact: ${error instanceof Error ? error.message : String(error)}`, 400);
  }
  return { program: program.schemaVersion === 3 ? program : upgradeProgramIrToV3(program), sha256: artifact.sha256 };
}

/**
 * Knowledge graph endpoints.
 *
 * A graph is never accepted from the client: the request names a verified Program IR artifact and
 * the graph is derived from it, so a caller cannot inject a relationship the binary does not have.
 */
export function registerKnowledgeGraphRoutes(app: FastifyInstance, options: { db: Database; store?: KnowledgeGraphStore }): void {
  const { db } = options;
  const store = options.store ?? new KnowledgeGraphStore(db.raw);

  app.post('/api/knowledge/graphs', async (req, reply) => {
    const body = object(req.body);
    const projectId = project(db, body.projectId);
    if (typeof body.sourceTaskId !== 'string' || !body.sourceTaskId) throw new AppError('BAD_REQUEST', 'sourceTaskId is required', 400);
    if (typeof body.authorizationId !== 'string' || !body.authorizationId) throw new AppError('BAD_REQUEST', 'authorizationId is required', 400);
    const artifactName = body.artifact === undefined ? 'program-ir.json' : body.artifact;
    if (typeof artifactName !== 'string') throw new AppError('BAD_REQUEST', 'artifact must be a string', 400);
    const { program, sha256 } = await loadProgramIr(db, body.sourceTaskId, artifactName);
    const extracted = extractGraph(program);
    const result = graphCall(() => store.ingest({
      projectId, sourceTaskId: body.sourceTaskId as string, authorizationId: body.authorizationId as string,
      artifactName, programIrSha256: sha256, nodes: extracted.nodes, edges: extracted.edges,
      ...(typeof body.expiresAt === 'string' ? { expiresAt: body.expiresAt } : {}),
    }));
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_GRAPH_BYTES) throw new AppError('PAYLOAD_TOO_LARGE', 'Graph response exceeds the response budget', 413);
    return reply.code(201).send({
      graph: result.graph,
      counts: extracted.counts,
      limitations: extracted.limitations,
      nodes: result.nodes.map(redactNode),
      edges: result.edges,
    });
  });

  app.get('/api/knowledge/graphs', async req => {
    const query = req.query as Record<string, unknown>;
    const projectId = project(db, query.projectId);
    const limit = query.limit === undefined ? 50 : Number(query.limit);
    return { items: graphCall(() => store.list(projectId, limit)) };
  });

  app.get<{ Params: { id: string } }>('/api/knowledge/graphs/:id', async req => {
    const query = req.query as Record<string, unknown>;
    const projectId = project(db, query.projectId);
    return graphCall(() => store.get(req.params.id, projectId));
  });

  app.get<{ Params: { id: string } }>('/api/knowledge/graphs/:id/neighborhood', async req => {
    const query = req.query as Record<string, unknown>;
    const projectId = project(db, query.projectId);
    if (typeof query.node !== 'string' || !query.node) throw new AppError('BAD_REQUEST', 'node is required', 400);
    const depth = query.depth === undefined ? 1 : Number(query.depth);
    const limit = query.limit === undefined ? 100 : Number(query.limit);
    // Query-string arrays arrive as a single string when one value is supplied, so normalise first.
    const edgeKinds = stringList(query.edgeKinds, 'edgeKinds', EDGE_KINDS);
    const nodeKinds = stringList(query.nodeKinds, 'nodeKinds', NODE_KINDS);
    const result = graphCall(() => store.neighborhood({
      projectId, graphId: req.params.id, nodeIrId: query.node as string, depth, limit,
      ...(edgeKinds ? { edgeKinds } : {}),
      ...(nodeKinds ? { nodeKinds } : {}),
    }));
    return { ...result, nodes: result.nodes.map(redactNode) };
  });

  app.get<{ Params: { id: string } }>('/api/knowledge/graphs/:id/path', async req => {
    const query = req.query as Record<string, unknown>;
    const projectId = project(db, query.projectId);
    if (typeof query.from !== 'string' || !query.from) throw new AppError('BAD_REQUEST', 'from is required', 400);
    if (typeof query.to !== 'string' || !query.to) throw new AppError('BAD_REQUEST', 'to is required', 400);
    const maxDepth = query.maxDepth === undefined ? undefined : Number(query.maxDepth);
    const limit = query.limit === undefined ? undefined : Number(query.limit);
    const edgeKinds = stringList(query.edgeKinds, 'edgeKinds', EDGE_KINDS);
    const result = graphCall(() => store.path({
      projectId, graphId: req.params.id, fromIrId: query.from as string, toIrId: query.to as string,
      ...(maxDepth !== undefined ? { maxDepth } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(edgeKinds ? { edgeKinds } : {}),
    }));
    return { ...result, nodes: result.nodes.map(redactNode) };
  });

  app.get('/api/knowledge/graphs/nodes/search', async req => {
    const query = req.query as Record<string, unknown>;
    const projectId = project(db, query.projectId);
    if (typeof query.q !== 'string') throw new AppError('BAD_REQUEST', 'q is required', 400);
    const limit = query.limit === undefined ? 20 : Number(query.limit);
    const nodeKinds = stringList(query.nodeKinds, 'nodeKinds', NODE_KINDS);
    const minEvidence = query.minEvidence === undefined ? undefined : query.minEvidence;
    if (minEvidence !== undefined && !EVIDENCE_KINDS.includes(minEvidence as GraphEvidenceKind)) throw new AppError('BAD_REQUEST', 'Invalid minEvidence', 400);
    const result = graphCall(() => store.search({
      projectId, query: query.q as string, limit,
      ...(typeof query.graphId === 'string' ? { graphId: query.graphId } : {}),
      ...(nodeKinds ? { nodeKinds } : {}),
      ...(minEvidence !== undefined ? { minEvidence: minEvidence as GraphEvidenceKind } : {}),
    }));
    return { ...result, items: result.items.map(item => ({ ...item, node: redactNode(item.node) })) };
  });

  app.post<{ Params: { id: string } }>('/api/knowledge/graphs/:id/revoke', async req => {
    const body = object(req.body);
    const projectId = project(db, body.projectId);
    return graphCall(() => store.revoke(req.params.id, projectId, Number(body.expectedRevision)));
  });

  app.delete<{ Params: { id: string } }>('/api/knowledge/graphs/:id', async req => {
    const body = object(req.body);
    const projectId = project(db, body.projectId);
    return graphCall(() => store.delete(req.params.id, projectId, Number(body.expectedRevision)));
  });
}
