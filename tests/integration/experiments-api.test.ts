import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Database } from '@reverse/workflow';
import { ghidraMetadataToProgram, type GhidraProgramInput } from '@reverse/program-ir';
import { buildServer } from '../../apps/api/src/server.js';

const token = 'experiments-api-token';
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

describe('experiment REST API', () => {
  it('creates, plans, runs and reviews a real Binary Diff experiment with project isolation', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 're-experiments-api-'));
    const db = new Database(':memory:');
    const built = await buildServer({ dataDir, db, token, backgroundResources: false });
    cleanups.push(async () => { await built.app.close(); if (db.raw.isOpen) db.close(); await rm(dataDir, { recursive: true, force: true }); });
    const projectResponse = await built.app.inject({ method: 'POST', url: '/api/projects', headers, payload: JSON.stringify({ name: 'Experiment project', kind: 'software', authorizationConfirmed: true }) });
    const otherResponse = await built.app.inject({ method: 'POST', url: '/api/projects', headers, payload: JSON.stringify({ name: 'Other project', kind: 'software', authorizationConfirmed: true }) });
    const projectId = projectResponse.json().id as string;
    const otherProjectId = otherResponse.json().id as string;
    const hypothesisResponse = await built.app.inject({ method: 'POST', url: '/api/experiments/hypotheses', headers, payload: JSON.stringify({
      projectId, programId: 'program-1', programVersion: '1.0.0', statement: 'The two Program IR snapshots have no function changes.',
      originalEvidenceIds: ['ev:static-1'], authorization: { confirmed: true, scope: 'owned-fixture', targetSha256: 'a'.repeat(64) },
    }) });
    expect(hypothesisResponse.statusCode, hypothesisResponse.body).toBe(201);
    const hypothesis = hypothesisResponse.json() as { id: string; revision: number };
    const metadata = JSON.parse(await readFile('tests/fixtures/program-ir/ghidra-metadata.json', 'utf8')) as GhidraProgramInput;
    const program = ghidraMetadataToProgram(metadata, 'same');
    const planResponse = await built.app.inject({ method: 'POST', url: '/api/experiments/plans', headers, payload: JSON.stringify({
      projectId, hypothesisId: hypothesis.id, kind: 'binary-diff:compare', programIrSha256: 'b'.repeat(64), inputSampleSha256: 'c'.repeat(64),
      input: { before: program, after: program }, environment: { platform: process.platform, arch: process.arch }, sandbox: { status: 'not-required' },
    }) });
    expect(planResponse.statusCode, planResponse.body).toBe(201);
    const experiment = planResponse.json() as { id: string };
    const runResponse = await built.app.inject({ method: 'POST', url: `/api/experiments/${experiment.id}/run`, headers, payload: JSON.stringify({ projectId }) });
    expect(runResponse.statusCode, runResponse.body).toBe(200);
    expect(runResponse.json()).toMatchObject({ status: 'COMPLETED' });
    const reviewResponse = await built.app.inject({ method: 'POST', url: `/api/experiments/hypotheses/${hypothesis.id}/review`, headers, payload: JSON.stringify({
      projectId, expectedRevision: 2, verdict: 'SUPPORTED', rationale: 'Binary Diff reported zero modified functions.', evidenceIds: [`experiment:${experiment.id}`], confidence: 0.9,
    }) });
    expect(reviewResponse.statusCode, reviewResponse.body).toBe(200);
    expect(reviewResponse.json()).toMatchObject({ status: 'SUPPORTED', revision: 3 });
    const forbidden = await built.app.inject({ method: 'GET', url: `/api/experiments/hypotheses/${hypothesis.id}?projectId=${otherProjectId}`, headers });
    expect(forbidden.statusCode).toBe(404);
  });
});
