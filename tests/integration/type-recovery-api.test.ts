import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '@reverse/contracts';
import { ghidraMetadataToProgram, upgradeProgramIrToV3, type GhidraProgramInput } from '@reverse/program-ir';
import { registerTypeRecoveryRoutes } from '../../apps/api/src/type-recovery-routes.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup(options: { corrupted?: boolean; status?: string } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 're-type-recovery-'));
  const metadata = JSON.parse(await readFile('tests/fixtures/program-ir/ghidra-metadata.json', 'utf8')) as GhidraProgramInput;
  const program = upgradeProgramIrToV3(ghidraMetadataToProgram(metadata, 'type-task'));
  const content = `${JSON.stringify(program, null, 2)}\n`;
  const file = path.join(dir, 'program-ir.json');
  await writeFile(file, content);
  const manifest = { name: 'program-ir.json', size: Buffer.byteLength(content), sha256: options.corrupted ? 'd'.repeat(64) : createHash('sha256').update(content).digest('hex') };
  const db = {
    getTask: (id: string) => id === 'task-1' ? { id, status: options.status ?? 'COMPLETED', projectId: 'project-1' } : undefined,
    artifacts: (id: string) => id === 'task-1' ? [manifest] : [],
    artifactPath: (id: string, name: string) => id === 'task-1' && name === manifest.name ? file : undefined,
  };
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _req, reply) => {
    const status = error instanceof AppError ? error.status : Number((error as { statusCode?: number }).statusCode ?? 500);
    return reply.code(status).send({ error: { code: error instanceof AppError ? error.code : 'ERROR', message: error.message } });
  });
  registerTypeRecoveryRoutes(app, { db: db as never, compile: true });
  cleanups.push(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  return { app };
}

describe('type recovery API', () => {
  it('returns a unified type table and a compilable header', async () => {
    const { app } = await setup();
    const response = await app.inject({ method: 'POST', url: '/api/tasks/task-1/type-recovery', payload: { compile: true } });
    expect(response.statusCode, response.body).toBe(200);
    const report = response.json().report as { types: Array<{ type: { spelling: string } }>; header: string; compile?: { status: string } };
    expect(report.types.map(item => item.type.spelling)).toEqual(expect.arrayContaining(['uint8_t', 'uint32_t']));
    expect(report.header).toContain('RE_RECOVERED_TYPES_H');
    expect(['PASSED', 'BLOCKED']).toContain(report.compile?.status);
  });

  it('rejects an artifact whose digest does not match the manifest', async () => {
    const { app } = await setup({ corrupted: true });
    const response = await app.inject({ method: 'POST', url: '/api/tasks/task-1/type-recovery', payload: {} });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error.message).toMatch(/SHA-256/);
  });

  it('requires a completed task and reports safe artifact names', async () => {
    const pending = await setup({ status: 'RUNNING' });
    expect((await pending.app.inject({ method: 'POST', url: '/api/tasks/task-1/type-recovery', payload: {} })).statusCode).toBe(409);
    const ready = await setup();
    expect((await ready.app.inject({ method: 'POST', url: '/api/tasks/missing/type-recovery', payload: {} })).statusCode).toBe(404);
    // A traversal-looking name is normalized to a safe base name, so it cannot escape the directory.
    expect((await ready.app.inject({ method: 'POST', url: '/api/tasks/task-1/type-recovery', payload: { artifact: '../escape.json' } })).statusCode).toBe(404);
  });

  it('applies IO samples and surfaces contradictions instead of hiding them', async () => {
    const { app } = await setup();
    const response = await app.inject({ method: 'POST', url: '/api/tasks/task-1/type-recovery', payload: { ioSamples: [{ typeKey: 'uint8_t', observedBytes: 8, note: 'wide read' }] } });
    expect(response.statusCode, response.body).toBe(200);
    const report = response.json().report as { types: Array<{ type: { spelling: string }; conflicts: string[] }> };
    expect(report.types.find(item => item.type.spelling === 'uint8_t')!.conflicts.join(' ')).toMatch(/observed 64 bits/);
  });
});
