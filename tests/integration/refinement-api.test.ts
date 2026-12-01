import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '@reverse/contracts';
import { ghidraMetadataToProgram, upgradeProgramIrToV3, type GhidraProgramInput } from '@reverse/program-ir';
import { registerRefinementRoutes } from '../../apps/api/src/refinement-routes.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup(options: { corrupted?: boolean; model?: boolean; allowRemote?: boolean } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 're-refinement-api-'));
  const metadata = JSON.parse(await readFile('tests/fixtures/program-ir/ghidra-metadata.json', 'utf8')) as GhidraProgramInput;
  const program = upgradeProgramIrToV3(ghidraMetadataToProgram(metadata, 'refinement-task'));
  const file = path.join(dir, 'program-ir.json'); const content = `${JSON.stringify(program, null, 2)}\n`;
  await writeFile(file, content);
  const manifest = { name: 'program-ir.json', size: Buffer.byteLength(content), sha256: options.corrupted ? 'c'.repeat(64) : createHash('sha256').update(content).digest('hex') };
  const db = {
    getTask: (id: string) => id === 'task-1' ? { id, status: 'COMPLETED', projectId: 'project-1' } : undefined,
    artifacts: (id: string) => id === 'task-1' ? [manifest] : [],
    artifactPath: (id: string, name: string) => id === 'task-1' && name === manifest.name ? file : undefined,
  };
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _req, reply) => {
    const status = error instanceof AppError ? error.status : Number((error as { statusCode?: number }).statusCode ?? 500);
    return reply.code(status).send({ error: { code: error instanceof AppError ? error.code : 'ERROR', message: error.message } });
  });
  const model = options.model === false ? undefined : {
    authorize: async () => options.allowRemote === true,
    propose: async () => ({ functionName: 'sumArray', summaryEn: 'sums bytes' }),
  };
  registerRefinementRoutes(app, { db: db as never, ...(model ? { model } : {}) });
  cleanups.push(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  return { app };
}

describe('semantic refinement API', () => {
  it('refines a verified Program IR artifact without mutating it', async () => {
    const { app } = await setup();
    const response = await app.inject({ method: 'POST', url: '/api/tasks/task-1/refinement', payload: {} });
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json() as { report: { functions: Array<{ originalName: string; pseudocodeBefore?: string; pseudocodeAfter?: string }>; appliedRenames: unknown[] } };
    const sum = body.report.functions.find(item => item.originalName === 'sum_bytes')!;
    expect(sum.pseudocodeBefore).toBeTruthy(); expect(sum.pseudocodeAfter).toBeTruthy();
    expect(sum.pseudocodeAfter).toContain('inputData');
    expect(body.report.appliedRenames.length).toBeGreaterThan(0);
  });

  it('rejects artifacts whose digest does not match the manifest', async () => {
    const { app } = await setup({ corrupted: true });
    const response = await app.inject({ method: 'POST', url: '/api/tasks/task-1/refinement', payload: {} });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error.message).toMatch(/SHA-256/);
  });

  it('reports missing tasks and unknown artifacts as not found', async () => {
    const { app } = await setup();
    expect((await app.inject({ method: 'POST', url: '/api/tasks/missing/refinement', payload: {} })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/tasks/task-1/refinement', payload: { artifact: 'nope.json' } })).statusCode).toBe(404);
    // `../escape.json` is normalized to a safe base name, so it can never escape the artifact directory.
    expect((await app.inject({ method: 'POST', url: '/api/tasks/task-1/refinement', payload: { artifact: '../escape.json' } })).statusCode).toBe(404);
  });

  it('refuses model naming when no provider is configured', async () => {
    const { app } = await setup({ model: false });
    const response = await app.inject({ method: 'POST', url: '/api/tasks/task-1/refinement', payload: { useModel: true } });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error.code).toBe('ADAPTER_UNAVAILABLE');
  });

  it('requires project consent before sending facts to a remote model', async () => {
    const { app } = await setup({ allowRemote: false });
    const response = await app.inject({ method: 'POST', url: '/api/tasks/task-1/refinement', payload: { useModel: true } });
    expect(response.statusCode, response.body).toBe(403);
    const allowed = await setup({ allowRemote: true });
    const ok = await allowed.app.inject({ method: 'POST', url: '/api/tasks/task-1/refinement', payload: { useModel: true } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().report.functions.find((item: { originalName: string }) => item.originalName === 'sum_bytes').refinedName.name).toBe('sumArray');
  });
});
