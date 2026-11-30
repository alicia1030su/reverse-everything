import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Database } from '@reverse/workflow';
import { buildServer } from '../../apps/api/src/server.js';

const token = 'compatibility-api-token';
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

describe('compatibility API', () => {
  it('serves the authenticated matrix and a consistent capabilities summary', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 're-compatibility-api-'));
    const db = new Database(':memory:');
    const built = await buildServer({ dataDir, db, token, backgroundResources: false });
    cleanups.push(async () => { await built.app.close(); if (db.raw.isOpen) db.close(); await rm(dataDir, { recursive: true, force: true }); });
    const headers = { authorization: `Bearer ${token}` };
    const unauthorized = await built.app.inject({ method: 'GET', url: '/api/compatibility' });
    expect(unauthorized.statusCode).toBe(401);
    const response = await built.app.inject({ method: 'GET', url: '/api/compatibility', headers });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().summary.VERIFIED).toBe(0);
    const capabilities = await built.app.inject({ method: 'GET', url: '/api/capabilities', headers });
    expect(capabilities.json().compatibility.summary).toEqual(response.json().summary);
    expect(capabilities.json().platforms).toEqual(['ubuntu','windows','macos']);
  });
});
