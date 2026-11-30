import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ExperimentEngine, ExperimentStore, type ExperimentRunner } from '@reverse/experiments';
import { createDefaultToolRegistry } from '../../packages/autopilot/src/index.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const runner: ExperimentRunner = {
  kind: 'dynamic:trace', name: 'fake:dynamic', version: '1.0.0',
  run: async () => ({ rawOutput: '{"status":"completed","events":1}', result: { status: 'completed', eventCount: 1 } }),
};

describe('Autopilot experiment tools', () => {
  it('runs the hypothesis to experiment to verdict workflow through the central registry', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 're-autopilot-experiments-'));
    cleanups.push(async () => rm(directory, { recursive: true, force: true }));
    const work = path.join(directory, 'work'); await mkdir(work, { recursive: true });
    const store = new ExperimentStore(':memory:');
    cleanups.push(async () => store.close());
    const engine = new ExperimentEngine({ store, runners: [runner] });
    const registry = createDefaultToolRegistry({ experiments: engine });
    for (const name of ['hypothesis:create', 'experiment:plan', 'dynamic:trace', 'symbolic:solve', 'binary-diff:compare', 'hypothesis:update', 'experiment:status']) expect(registry.has(name)).toBe(true);
    const context = {
      permissions: ['read-task-artifacts', 'write-task-artifacts', 'execute-experiment'],
      budget: { timeoutMs: 10_000, maxDiskMB: 10 }, cwd: work, workspaceRoot: directory, taskId: 'task-1', projectId: 'project-1',
    };
    const created = await registry.invoke('hypothesis:create', {
      projectId: 'project-1', programId: 'program-1', programVersion: '1.0.0', statement: 'The fixture returns a completed trace.',
      originalEvidenceIds: ['ev:1'], authorization: { confirmed: true, scope: 'owned-fixture', targetSha256: 'a'.repeat(64) },
    }, context);
    const hypothesisId = (created.hypothesis as { id: string }).id;
    const planned = await registry.invoke('experiment:plan', {
      hypothesisId, kind: 'dynamic:trace', programIrSha256: 'b'.repeat(64), inputSampleSha256: 'c'.repeat(64),
      input: { binaryPath: '/tmp/owned', cwd: '/tmp/owned' }, environment: { platform: 'linux', arch: 'x64' },
      budget: { timeoutMs: 1000, maxOutputBytes: 1024 }, sandbox: { status: 'enclosed', mechanism: 'bubblewrap' },
    }, context);
    const experimentId = (planned.experiment as { id: string }).id;
    const executed = await registry.invoke('dynamic:trace', { experimentId }, context);
    expect(executed.experiment).toMatchObject({ status: 'COMPLETED' });
    const reviewed = await registry.invoke('hypothesis:update', {
      hypothesisId, expectedRevision: 2, verdict: 'SUPPORTED', rationale: 'The completed trace matches the hypothesis.', evidenceIds: [`experiment:${experimentId}`], confidence: 0.8,
    }, context);
    expect(reviewed.hypothesis).toMatchObject({ status: 'SUPPORTED', revision: 3 });
    await expect(registry.invoke('hypothesis:update', {
      hypothesisId, expectedRevision: 3, verdict: 'VERIFIED', rationale: 'invalid promotion', evidenceIds: ['ev:x'], confidence: 1,
    }, context)).rejects.toThrow();
  });
});
