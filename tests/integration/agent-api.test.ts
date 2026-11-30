import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Database } from '@reverse/workflow';
import { buildServer } from '../../apps/api/src/server.js';

const token = 'agent-api-token';
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

describe('agent collaboration REST API', () => {
  it('creates an isolated session and blocks cleanly when no model provider is configured', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 're-agent-api-'));
    const db = new Database(':memory:');
    const built = await buildServer({ dataDir, db, token, backgroundResources: false });
    cleanups.push(async () => { await built.app.close(); if (db.raw.isOpen) db.close(); await rm(dataDir, { recursive: true, force: true }); });
    const project = await built.app.inject({ method: 'POST', url: '/api/projects', headers, payload: JSON.stringify({ name: 'Agent API', kind: 'software', target: 'owned-target', authorizationConfirmed: true }) });
    const other = await built.app.inject({ method: 'POST', url: '/api/projects', headers, payload: JSON.stringify({ name: 'Other', kind: 'software', target: 'owned-target', authorizationConfirmed: true }) });
    const projectId = project.json().id as string; const otherProjectId = other.json().id as string;
    const auth = await built.app.inject({ method: 'POST', url: `/api/projects/${projectId}/authorizations`, headers, payload: JSON.stringify({ target: 'owned-target', scope: ['owned-target'], allowedInterfaces: ['file'], allowedOperations: ['execute-analyzer'], dataAccess: ['UNKNOWN'] }) });
    expect(auth.statusCode, auth.body).toBe(200);
    const created = await built.app.inject({ method: 'POST', url: '/api/agents/sessions', headers, payload: JSON.stringify({ projectId, goal: 'Analyze fixture', authorizationId: auth.json().id }) });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id as string;
    const forbidden = await built.app.inject({ method: 'GET', url: `/api/agents/sessions/${id}?projectId=${otherProjectId}`, headers });
    expect(forbidden.statusCode).toBe(404);
    const run = await built.app.inject({ method: 'POST', url: `/api/agents/sessions/${id}/run`, headers, payload: JSON.stringify({ projectId }) });
    expect(run.statusCode).toBe(409);
    expect(run.json().error.message).toMatch(/No enabled provider/);
    const stored = await built.app.inject({ method: 'GET', url: `/api/agents/sessions/${id}?projectId=${projectId}`, headers });
    expect(stored.json().status).toBe('FAILED');
  });
});
