import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ghidraMetadataToProgram, type GhidraProgramInput } from '@reverse/program-ir';
import {
  BinaryDiffCompareRunner, ExperimentEngine, ExperimentStore,
  type ExperimentKind, type ExperimentOutcome, type ExperimentRunner,
} from '@reverse/experiments';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function fakeRunner(kind: ExperimentKind, outcome: ExperimentOutcome): ExperimentRunner {
  return { kind, name: `fake:${kind}`, version: '1.0.0', run: async () => outcome };
}

function setup(runners: ExperimentRunner[], budget: { maxExperiments?: number; maxDurationMs?: number; maxOutputBytes?: number } = {}) {
  const store = new ExperimentStore(':memory:');
  cleanups.push(async () => store.close());
  const engine = new ExperimentEngine({ store, runners, now: () => new Date('2026-11-30T00:00:00.000Z') });
  const hypothesis = engine.propose({
    projectId: 'project-1', programId: 'program-1', programVersion: '1.0.0',
    statement: 'The function preserves the observed input/output relation.',
    originalEvidenceIds: ['ev:static-1'], openQuestions: ['Does empty input return zero bytes?'],
    authorization: { confirmed: true, scope: 'owned-fixture', targetSha256: 'a'.repeat(64) },
    budget: { maxExperiments: budget.maxExperiments ?? 2, maxDurationMs: budget.maxDurationMs ?? 60_000, maxOutputBytes: budget.maxOutputBytes ?? 1024 },
  });
  return { store, engine, hypothesis };
}

function plan(engine: ExperimentEngine, hypothesisId: string, kind: ExperimentKind = 'dynamic:trace', sandbox: { status: 'enclosed' | 'not-required' | 'missing'; mechanism?: string } = { status: 'enclosed', mechanism: 'bubblewrap' }) {
  return engine.plan({
    hypothesisId, kind, programIrSha256: 'b'.repeat(64), inputSampleSha256: 'c'.repeat(64),
    input: { binaryPath: '/tmp/owned-fixture', cwd: '/tmp/owned-fixture-work' },
    environment: { platform: 'linux', arch: 'x64' }, budget: { timeoutMs: 1000, maxOutputBytes: 1024 }, sandbox,
  });
}

describe('hypothesis-driven experiments', () => {
  it('requires authorization and an enclosed sandbox before planning dynamic work', () => {
    const { engine, hypothesis } = setup([fakeRunner('dynamic:trace', { rawOutput: '{}', result: {} })]);
    expect(() => engine.propose({
      projectId: 'p', programId: 'x', programVersion: '1', statement: 'unsafe',
      originalEvidenceIds: ['ev:1'], authorization: { confirmed: false as never, scope: 'none', targetSha256: 'a'.repeat(64) },
    })).toThrow(/authorization/i);
    expect(() => plan(engine, hypothesis.id, 'dynamic:trace', { status: 'missing' })).toThrow(/enclosed operating-system sandbox/i);
  });

  it('binds raw output to a digest and updates a hypothesis only through evaluation', async () => {
    const { engine, hypothesis } = setup([fakeRunner('dynamic:trace', { rawOutput: '{"status":"completed","events":2}', result: { status: 'completed', eventCount: 2 } })]);
    const experiment = plan(engine, hypothesis.id);
    expect(engine.getHypothesis(hypothesis.id)?.status).toBe('EXPERIMENT_PENDING');
    const completed = await engine.run(experiment.id, (_hypothesis, observed) => ({
      verdict: 'SUPPORTED', rationale: 'Two independent runs matched the predicted transition.', evidenceIds: [`experiment:${observed.id}`], confidence: 0.82,
    }));
    expect(completed.status).toBe('COMPLETED');
    expect(completed.outputSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(completed.rawOutput).toContain('"events":2');
    expect(engine.getHypothesis(hypothesis.id)).toMatchObject({ status: 'SUPPORTED', confidence: 0.82, revision: 3 });
    expect(engine.getHypothesis(hypothesis.id)?.supportingEvidenceIds).toEqual([`experiment:${experiment.id}`]);
  });

  it('records refutation and rejects stale reviewer revisions', async () => {
    const { engine, hypothesis } = setup([fakeRunner('symbolic:solve', { rawOutput: '{"counterexample":true}', result: { counterexample: true } })]);
    const experiment = plan(engine, hypothesis.id, 'symbolic:solve');
    await engine.run(experiment.id, () => ({ verdict: 'REFUTED', rationale: 'A concrete counterexample violated the predicted boundary.', evidenceIds: ['ev:counterexample-1'], confidence: 0.95 }));
    expect(engine.getHypothesis(hypothesis.id)).toMatchObject({ status: 'REFUTED', refutingEvidenceIds: ['ev:counterexample-1'] });
    expect(() => engine.review({ hypothesisId: hypothesis.id, expectedRevision: 1, verdict: 'SUPPORTED', rationale: 'late', evidenceIds: ['ev:late'], confidence: 0.5 })).toThrow(/revision conflict/i);
  });

  it('rejects a runner result bound to a different input sample', async () => {
    const { engine, hypothesis } = setup([fakeRunner('dynamic:trace', { rawOutput: '{}', result: {}, inputSha256: 'd'.repeat(64) })]);
    const experiment = plan(engine, hypothesis.id);
    const failed = await engine.run(experiment.id);
    expect(failed.status).toBe('FAILED');
    expect(failed.error).toMatch(/input sample digest/);
  });

  it('keeps completed tool evidence when a semantic evaluator fails', async () => {
    const { engine, hypothesis } = setup([fakeRunner('dynamic:trace', { rawOutput: '{}', result: {} })]);
    const experiment = plan(engine, hypothesis.id);
    const completed = await engine.run(experiment.id, () => { throw new Error('invalid evaluation'); });
    expect(completed.status).toBe('COMPLETED');
    expect(engine.getHypothesis(hypothesis.id)?.status).toBe('INCONCLUSIVE');
  });

  it('fails closed on output budget exhaustion and preserves an inconclusive history', async () => {
    const { engine, hypothesis } = setup([fakeRunner('dynamic:trace', { rawOutput: 'x'.repeat(2048), result: {} })]);
    const experiment = plan(engine, hypothesis.id);
    const failed = await engine.run(experiment.id);
    expect(failed.status).toBe('FAILED');
    expect(failed.error).toMatch(/maxOutputBytes/);
    expect(engine.getHypothesis(hypothesis.id)?.status).toBe('INCONCLUSIVE');
  });

  it('persists hypotheses and experiments across store reopen', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 're-experiments-'));
    cleanups.push(async () => rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'experiments.sqlite');
    const first = new ExperimentStore(file);
    const firstEngine = new ExperimentEngine({ store: first, runners: [fakeRunner('binary-diff:compare', { rawOutput: '{}', result: {} })] });
    const hypothesis = firstEngine.propose({ projectId: 'p', programId: 'x', programVersion: '1', statement: 'persist me', originalEvidenceIds: ['ev:1'], authorization: { confirmed: true, scope: 'owned', targetSha256: 'a'.repeat(64) } });
    const experiment = plan(firstEngine, hypothesis.id, 'binary-diff:compare', { status: 'not-required' });
    first.close();
    const second = new ExperimentStore(file);
    cleanups.push(async () => second.close());
    expect(second.getHypothesis(hypothesis.id)?.statement).toBe('persist me');
    expect(second.getExperiment(experiment.id)?.hypothesisId).toBe(hypothesis.id);
  });

  it('uses the real Binary Diff runner to falsify a no-change hypothesis', async () => {
    const metadata = JSON.parse(await readFile('tests/fixtures/program-ir/ghidra-metadata.json', 'utf8')) as GhidraProgramInput;
    const before = ghidraMetadataToProgram(metadata, 'before');
    const changed = structuredClone(metadata);
    changed.functions[0]!.blocks![0]!.instructions![0]!.bytes = 'ffffff';
    const after = ghidraMetadataToProgram(changed, 'after');
    const { engine, hypothesis } = setup([new BinaryDiffCompareRunner()], { maxOutputBytes: 1024 * 1024 });
    const experiment = engine.plan({
      hypothesisId: hypothesis.id, kind: 'binary-diff:compare', programIrSha256: 'b'.repeat(64), inputSampleSha256: 'c'.repeat(64),
      input: { before: before as unknown as Record<string, unknown>, after: after as unknown as Record<string, unknown> },
      environment: { platform: process.platform, arch: process.arch }, budget: { timeoutMs: 1000, maxOutputBytes: 1024 * 1024 }, sandbox: { status: 'not-required' },
    });
    const completed = await engine.run(experiment.id, (_hypothesis, observed) => {
      const result = observed.result as { summary?: { modifiedFunctions?: number } };
      return (result.summary?.modifiedFunctions ?? 0) > 0
        ? { verdict: 'REFUTED', rationale: 'Binary Diff found a modified function.', evidenceIds: [`experiment:${observed.id}`], confidence: 0.9 }
        : { verdict: 'INCONCLUSIVE', rationale: 'No modification was observed.', evidenceIds: [], confidence: 0.5 };
    });
    expect(completed.status).toBe('COMPLETED');
    expect(engine.getHypothesis(hypothesis.id)?.status).toBe('REFUTED');
  });
});
