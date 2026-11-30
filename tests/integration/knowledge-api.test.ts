import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonical } from '@reverse/evidence';
import { Database } from '@reverse/workflow';
import { buildServer } from '../../apps/api/src/server.js';

const token = 'knowledge-api-token';
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

describe('knowledge REST API', () => {
  it('creates, searches, revokes and isolates evidence-bound knowledge', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 're-knowledge-api-'));
    const db = new Database(':memory:');
    const built = await buildServer({ dataDir, db, token, backgroundResources: false });
    cleanups.push(async () => { await built.app.close(); if (db.raw.isOpen) db.close(); await rm(dataDir, { recursive: true, force: true }); });
    const projectResponse = await built.app.inject({ method: 'POST', url: '/api/projects', headers, payload: JSON.stringify({ name: 'Knowledge API', kind: 'software', target: 'owned-target', authorizationConfirmed: true }) });
    const otherResponse = await built.app.inject({ method: 'POST', url: '/api/projects', headers, payload: JSON.stringify({ name: 'Other', kind: 'software', target: 'owned-target', authorizationConfirmed: true }) });
    const projectId = projectResponse.json().id as string; const otherProjectId = otherResponse.json().id as string;
    const task = db.createTask(projectId, 'file', { adapter: 'file' }, 'a'.repeat(64));
    const evidenceId = 'evidence-1'; const evidenceSha = 'b'.repeat(64);
    db.raw.prepare('INSERT INTO evidence (id,task_id,kind,title,source,locator,content_json,sha256,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(evidenceId, task.id, 'EVIDENCE', 'fixture', 'test', 'locator', '{"value":1}', evidenceSha, new Date().toISOString());
    const authResponse = await built.app.inject({ method: 'POST', url: `/api/projects/${projectId}/authorizations`, headers, payload: JSON.stringify({
      target: 'owned-target', scope: ['owned-target'], allowedInterfaces: ['file'], allowedOperations: ['knowledge-write'], dataAccess: ['UNKNOWN'],
    }) });
    expect(authResponse.statusCode, authResponse.body).toBe(200);
    const authId = authResponse.json().id as string;
    const evidenceSha256 = createHash('sha256').update(canonical([{ id: evidenceId, sha256: evidenceSha }])).digest('hex');
    const created = await built.app.inject({ method: 'POST', url: '/api/knowledge', headers, payload: JSON.stringify({
      projectId, sourceTaskId: task.id, authorizationId: authId, kind: 'function-semantic', title: 'API semantic',
      content: 'Searchable evidence-bound fact', tags: ['api'], evidenceIds: [evidenceId], evidenceSha256, kindEvidence: 'EVIDENCE',
    }) });
    expect(created.statusCode, created.body).toBe(201);
    const record = created.json() as { id: string; revision: number };
    const found = await built.app.inject({ method: 'GET', url: `/api/knowledge?projectId=${projectId}&q=Searchable`, headers });
    expect(found.statusCode, found.body).toBe(200);
    expect(found.json().items).toEqual([expect.objectContaining({ id: record.id, title: 'API semantic' })]);
    const readOnlyAuth = await built.app.inject({ method: 'POST', url: `/api/projects/${projectId}/authorizations`, headers, payload: JSON.stringify({
      target: 'owned-target', scope: ['owned-target'], allowedInterfaces: ['file'], allowedOperations: ['read-target'], dataAccess: ['UNKNOWN'],
    }) });
    const denied = await built.app.inject({ method: 'POST', url: '/api/knowledge', headers, payload: JSON.stringify({
      projectId, sourceTaskId: task.id, authorizationId: readOnlyAuth.json().id, kind: 'function-semantic', title: 'Denied',
      content: 'No write permission', tags: [], evidenceIds: [evidenceId], evidenceSha256, kindEvidence: 'EVIDENCE',
    }) });
    expect(denied.statusCode).toBe(403);
    const forbidden = await built.app.inject({ method: 'GET', url: `/api/knowledge/${record.id}?projectId=${otherProjectId}`, headers });
    expect(forbidden.statusCode).toBe(404);
    const revoked = await built.app.inject({ method: 'POST', url: `/api/knowledge/${record.id}/revoke`, headers, payload: JSON.stringify({ projectId, expectedRevision: record.revision }) });
    expect(revoked.statusCode, revoked.body).toBe(200);
    const after = await built.app.inject({ method: 'GET', url: `/api/knowledge?projectId=${projectId}&q=Searchable`, headers });
    expect(after.json().items).toEqual([]);
  });
});
