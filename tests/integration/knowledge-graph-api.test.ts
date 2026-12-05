import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '@reverse/contracts';
import { ghidraMetadataToProgram, upgradeProgramIrToV3, type ProgramIr } from '@reverse/program-ir';
import { Database } from '@reverse/workflow';
import { registerKnowledgeGraphRoutes } from '../../apps/api/src/knowledge-graph-routes.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

interface SetupOptions { corrupted?: boolean; status?: string; operations?: string[]; revokeAuthorization?: boolean }

async function setup(options: SetupOptions = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 're-knowledge-graph-'));
  const metadata = JSON.parse(await (await import('node:fs/promises')).readFile('tests/fixtures/program-ir/ghidra-metadata.json', 'utf8'));
  const program = upgradeProgramIrToV3(ghidraMetadataToProgram(metadata, 'graph-task'));
  const content = `${JSON.stringify(program, null, 2)}\n`;
  const file = path.join(dir, 'program-ir.json');
  await writeFile(file, content);

  const db = new Database(':memory:');
  cleanups.push(() => { if (db.raw.isOpen) db.close(); });
  const project = db.project({ name: 'Graph API project', kind: 'software', target: 'owned-target', authorizationConfirmed: true });
  const task = db.createTask(project.id, 'file', { adapter: 'file' }, 'a'.repeat(64));
  db.raw.prepare("UPDATE tasks SET status=? WHERE id=?").run(options.status ?? 'COMPLETED', task.id);
  const now = new Date().toISOString();
  db.raw.prepare('INSERT INTO evidence (id,task_id,kind,title,source,locator,content_json,sha256,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('evidence-1', task.id, 'EVIDENCE', 'fixture', 'test', 'locator', '{}', 'a'.repeat(64), now);
  const authId = 'auth-1';
  db.raw.prepare(`INSERT INTO authorization_scopes
    (id,project_id,target,scope_json,allowed_interfaces_json,allowed_operations_json,data_access_json,remote_ai_allowed,expires_at,created_at,revoked_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(authId, project.id, project.target, '{}', '[]', JSON.stringify(options.operations ?? ['knowledge-write']), '{}', 0, null, now, options.revokeAuthorization ? now : null);
  const sha256 = createHash('sha256').update(content).digest('hex');
  db.raw.prepare('INSERT INTO artifacts (id,task_id,name,stored_path,size,sha256,mime,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('artifact-1', task.id, 'program-ir.json', file, Buffer.byteLength(content), options.corrupted ? 'd'.repeat(64) : sha256, 'application/json', now);

  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _req, reply) => {
    const status = error instanceof AppError ? error.status : Number((error as { statusCode?: number }).statusCode ?? 500);
    return reply.code(status).send({ error: { code: error instanceof AppError ? error.code : 'ERROR', message: error.message } });
  });
  registerKnowledgeGraphRoutes(app, { db });
  cleanups.push(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const ingest = (overrides: Record<string, unknown> = {}) => app.inject({
    method: 'POST', url: '/api/knowledge/graphs',
    payload: { projectId: project.id, sourceTaskId: task.id, authorizationId: authId, ...overrides },
  });
  return { app, db, project, task, authId, ingest };
}

describe('knowledge graph API', () => {
  it('derives a graph from a verified Program IR artifact', async () => {
    const { app, project, ingest } = await setup();
    const response = await ingest();
    expect(response.statusCode, response.body).toBe(201);
    const body = response.json() as { graph: { id: string; nodeCount: number; edgeCount: number; programIrSha256: string }; counts: { nodes: number }; limitations: string[]; nodes: Array<{ kind: string; irId: string }> };
    expect(body.graph.nodeCount).toBeGreaterThan(0);
    expect(body.graph.edgeCount).toBeGreaterThan(0);
    expect(body.counts.nodes).toBe(body.graph.nodeCount);
    expect(body.graph.programIrSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(body.nodes.some(item => item.kind === 'function')).toBe(true);
    expect(body.limitations.length).toBeGreaterThan(0);

    const listed = await app.inject({ method: 'GET', url: `/api/knowledge/graphs?projectId=${project.id}` });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items).toHaveLength(1);
  });

  it('never accepts a client-supplied node or edge', async () => {
    const { ingest } = await setup();
    // Nodes and edges in the body are ignored: only the artifact can produce a graph.
    const response = await ingest({ nodes: [{ kind: 'function', irId: 'function:injected', name: 'injected', evidenceKind: 'VERIFIED', evidenceIds: [] }], edges: [] });
    expect(response.statusCode).toBe(201);
    const body = response.json() as { nodes: Array<{ irId: string }> };
    expect(body.nodes.some(item => item.irId === 'function:injected')).toBe(false);
  });

  it('rejects a corrupted artifact, an unfinished task and a missing artifact', async () => {
    const corrupted = await setup({ corrupted: true });
    expect((await corrupted.ingest()).statusCode).toBe(409);
    const unfinished = await setup({ status: 'RUNNING' });
    expect((await unfinished.ingest()).statusCode).toBe(409);
    const missing = await setup();
    expect((await missing.ingest({ artifact: 'absent.json' })).statusCode).toBe(404);
  });

  it('rejects ingest without authorization and after revocation', async () => {
    const noAuth = await setup({ operations: ['read'] });
    expect((await noAuth.ingest()).statusCode).toBe(403);
    const revoked = await setup({ revokeAuthorization: true });
    expect((await revoked.ingest()).statusCode).toBe(403);
  });

  it('rejects an unknown project and a malformed body', async () => {
    const { app, ingest } = await setup();
    expect((await ingest({ projectId: 'unknown' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/knowledge/graphs', payload: [] })).statusCode).toBe(400);
  });

  it('serves neighbourhood, path and node search', async () => {
    const { app, project, ingest } = await setup();
    const created = (await ingest()).json() as { graph: { id: string }; nodes: Array<{ irId: string; kind: string }> };
    const graphId = created.graph.id;
    const fn = created.nodes.find(item => item.kind === 'function');
    expect(fn).toBeDefined();

    const neighborhood = await app.inject({ method: 'GET', url: `/api/knowledge/graphs/${graphId}/neighborhood?projectId=${project.id}&node=${encodeURIComponent(fn!.irId)}&depth=1` });
    expect(neighborhood.statusCode, neighborhood.body).toBe(200);
    expect(neighborhood.json().root.irId).toBe(fn!.irId);

    const searched = await app.inject({ method: 'GET', url: `/api/knowledge/graphs/nodes/search?projectId=${project.id}&q=${encodeURIComponent(fn!.irId)}` });
    expect(searched.statusCode, searched.body).toBe(200);
    expect(searched.json().items.length).toBeGreaterThan(0);

    const program = created.nodes.find(item => item.kind === 'program')!;
    const pathResponse = await app.inject({ method: 'GET', url: `/api/knowledge/graphs/${graphId}/path?projectId=${project.id}&from=${encodeURIComponent(program.irId)}&to=${encodeURIComponent(fn!.irId)}` });
    expect(pathResponse.statusCode, pathResponse.body).toBe(200);
    expect(pathResponse.json().found).toBe(true);
  });

  it('rejects an unsupported filter value and a missing required parameter', async () => {
    const { app, project, ingest } = await setup();
    const created = (await ingest()).json() as { graph: { id: string } };
    const graphId = created.graph.id;
    const badKind = await app.inject({ method: 'GET', url: `/api/knowledge/graphs/${graphId}/neighborhood?projectId=${project.id}&node=program:1&nodeKinds=not-a-kind` });
    expect(badKind.statusCode).toBe(400);
    const missingNode = await app.inject({ method: 'GET', url: `/api/knowledge/graphs/${graphId}/neighborhood?projectId=${project.id}` });
    expect(missingNode.statusCode).toBe(400);
    const missingQuery = await app.inject({ method: 'GET', url: `/api/knowledge/graphs/nodes/search?projectId=${project.id}` });
    expect(missingQuery.statusCode).toBe(400);
  });

  it('revokes and deletes a graph with compare-and-swap', async () => {
    const { app, project, ingest } = await setup();
    const created = (await ingest()).json() as { graph: { id: string } };
    const graphId = created.graph.id;
    const stale = await app.inject({ method: 'POST', url: `/api/knowledge/graphs/${graphId}/revoke`, payload: { projectId: project.id, expectedRevision: 99 } });
    expect(stale.statusCode).toBe(409);
    const revoked = await app.inject({ method: 'POST', url: `/api/knowledge/graphs/${graphId}/revoke`, payload: { projectId: project.id, expectedRevision: 1 } });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().revision).toBe(2);
    // A revoked graph disappears from every read path.
    expect((await app.inject({ method: 'GET', url: `/api/knowledge/graphs/${graphId}?projectId=${project.id}` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/knowledge/graphs?projectId=${project.id}` })).json().items).toEqual([]);
  });

  it('never serves a graph to another project', async () => {
    const { app, ingest } = await setup();
    const created = (await ingest()).json() as { graph: { id: string } };
    const other = await app.inject({ method: 'GET', url: `/api/knowledge/graphs/${created.graph.id}?projectId=another-project` });
    expect(other.statusCode).toBe(404);
  });

  it('redacts absolute paths from node names and attributes', async () => {
    const { app, db, project, task, authId, ingest } = await setup();
    // Build a Program IR whose module name embeds a host path, then confirm the response hides it.
    const metadata = JSON.parse(await (await import('node:fs/promises')).readFile('tests/fixtures/program-ir/ghidra-metadata.json', 'utf8'));
    const program: ProgramIr = upgradeProgramIrToV3(ghidraMetadataToProgram(metadata, 'redaction-task'));
    program.modules[0]!.name = '/home/analyst/secret/module.bin';
    const content = `${JSON.stringify(program, null, 2)}\n`;
    const file = path.join(path.dirname(db.artifactPath(task.id, 'program-ir.json')!), 'redacted.json');
    await writeFile(file, content);
    db.raw.prepare('INSERT INTO artifacts (id,task_id,name,stored_path,size,sha256,mime,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run('artifact-2', task.id, 'redacted.json', file, Buffer.byteLength(content), createHash('sha256').update(content).digest('hex'), 'application/json', new Date().toISOString());
    const response = await ingest({ artifact: 'redacted.json' });
    expect(response.statusCode, response.body).toBe(201);
    const body = response.json() as { nodes: Array<{ name: string }> };
    const moduleNode = body.nodes.find(item => item.name.includes('secret'));
    expect(moduleNode?.name ?? '').not.toContain('/home/analyst');
    void authId; void project;
  });
});
