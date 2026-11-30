import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DynamicAnalysisEngine } from '@reverse/dynamic-analysis';
import { BinaryDiffCompareRunner, DynamicTraceRunner, ExperimentEngine, ExperimentStore, SymbolicSolveRunner } from '@reverse/experiments';
import { SymbolicExecutionEngine } from '@reverse/symbolic-execution';

const outputIndex = process.argv.indexOf('--output');
const output = path.resolve(outputIndex >= 0 ? process.argv[outputIndex + 1] : 'artifacts/experiment-engine.json');
const sandboxMechanism = process.env.RE_EXPERIMENT_SANDBOX;
if (!sandboxMechanism) throw new Error('RE_EXPERIMENT_SANDBOX must identify the enclosing operating-system sandbox');
const work = await mkdtemp(path.join(os.tmpdir(), 're-experiment-real-'));
const sha256 = value => createHash('sha256').update(value).digest('hex');
const fileSha256 = async file => sha256(await readFile(file));
let store;
try {
  const constantSource = path.join(work, 'constant.c');
  const incrementSource = path.join(work, 'increment.c');
  const constantBinary = path.join(work, 'constant');
  const incrementBinary = path.join(work, 'increment');
  await writeFile(constantSource, '#include <stdio.h>\nint main(void) { puts("10"); return 0; }\n');
  await writeFile(incrementSource, '#include <stdio.h>\nint increment(int c) { return c + 1; }\nint main(void) { int c = getchar(); if (c == EOF) return 2; putchar(increment(c)); return 0; }\n');
  for (const [source, binary] of [[constantSource, constantBinary], [incrementSource, incrementBinary]]) {
    const compiled = spawnSync('gcc', ['-O0', '-g', source, '-o', binary], { encoding: 'utf8', shell: false, windowsHide: true });
    if (compiled.error || compiled.status !== 0) throw new Error(`Fixture compilation failed: ${compiled.error?.message ?? compiled.stderr}`);
  }
  const isolationRoot = path.join(work, 'isolation');
  const dynamicCwd = path.join(isolationRoot, 'cwd');
  await mkdir(dynamicCwd, { recursive: true });
  store = new ExperimentStore(path.join(work, 'experiments.sqlite'));
  const engine = new ExperimentEngine({
    store,
    runners: [
      new DynamicTraceRunner(new DynamicAnalysisEngine({ isolationRoot, networkIsolation: 'external-required' })),
      new SymbolicSolveRunner(new SymbolicExecutionEngine()),
      new BinaryDiffCompareRunner(),
    ],
  });
  const environment = { platform: process.platform, arch: process.arch, isolationRoot };
  const constantIr = { schemaVersion: 2, id: 'constant-fixture', format: 'ELF', architecture: 'x86:LE:64:default', compilerSpec: 'gcc', imageBase: '0x0', modules: [], functions: [], blocks: [], instructions: [], variables: [], calls: [], data: [], xrefs: [], evidence: [], hypotheses: [], dataflow: [], summaries: [], limitations: ['Integration fixture Program IR identity only'] };
  const incrementIr = { ...constantIr, id: 'increment-fixture' };
  const makeHypothesis = (programId, statement) => engine.propose({
    projectId: 'experiment-integration', programId, programVersion: '1.0.0', statement,
    originalEvidenceIds: ['ev:fixture-source'], authorization: { confirmed: true, scope: 'owned integration fixture', targetSha256: 'a'.repeat(64) },
    budget: { maxExperiments: 4, maxDurationMs: 120_000, maxOutputBytes: 8 * 1024 * 1024 },
  });
  const constantHypothesis = makeHypothesis('constant', 'The constant fixture writes 10 to stdout.');
  const constantExperiment = engine.plan({
    hypothesisId: constantHypothesis.id, kind: 'dynamic:trace', programIrSha256: sha256(JSON.stringify(constantIr)), inputSampleSha256: await fileSha256(constantBinary),
    input: { binaryPath: constantBinary, cwd: dynamicCwd }, environment, budget: { timeoutMs: 30_000, maxOutputBytes: 8 * 1024 * 1024 },
    sandbox: { status: 'enclosed', mechanism: sandboxMechanism },
  });
  const constantResult = await engine.run(constantExperiment.id, (_hypothesis, experiment) => {
    const trace = JSON.parse(experiment.rawOutput ?? '{}');
    const stdout = (trace.events ?? []).filter(event => event.type === 'output').map(event => event.data?.text ?? '').join('');
    return stdout.includes('10')
      ? { verdict: 'SUPPORTED', rationale: 'GDB observed the predicted stdout.', evidenceIds: [`experiment:${experiment.id}`], confidence: 0.9 }
      : { verdict: 'REFUTED', rationale: 'GDB did not observe the predicted stdout.', evidenceIds: [`experiment:${experiment.id}`], confidence: 0.9 };
  });
  const falseHypothesis = makeHypothesis('constant', 'The constant fixture writes 11 to stdout.');
  const falseExperiment = engine.plan({
    hypothesisId: falseHypothesis.id, kind: 'dynamic:trace', programIrSha256: sha256(JSON.stringify(constantIr)), inputSampleSha256: await fileSha256(constantBinary),
    input: { binaryPath: constantBinary, cwd: dynamicCwd }, environment, budget: { timeoutMs: 30_000, maxOutputBytes: 8 * 1024 * 1024 },
    sandbox: { status: 'enclosed', mechanism: sandboxMechanism },
  });
  const falseResult = await engine.run(falseExperiment.id, (_hypothesis, experiment) => {
    const trace = JSON.parse(experiment.rawOutput ?? '{}');
    const stdout = (trace.events ?? []).filter(event => event.type === 'output').map(event => event.data?.text ?? '').join('');
    return stdout.includes('10')
      ? { verdict: 'REFUTED', rationale: 'Observed stdout contradicts the predicted value.', evidenceIds: [`experiment:${experiment.id}`], confidence: 0.99 }
      : { verdict: 'INCONCLUSIVE', rationale: 'No decisive stdout observation.', evidenceIds: [], confidence: 0.2 };
  });
  const incrementHypothesis = makeHypothesis('increment', 'The increment fixture maps input byte 0x04 to output byte 0x05.');
  const incrementExperiment = engine.plan({
    hypothesisId: incrementHypothesis.id, kind: 'symbolic:solve', programIrSha256: sha256(JSON.stringify(incrementIr)), inputSampleSha256: await fileSha256(incrementBinary),
    input: { binaryPath: incrementBinary, target: { function: 'increment', expectedOutput: '5' }, input: { source: 'stdin', sizeBytes: 1, inputBytes: '04' }, maxPaths: 8, maxStates: 2000 },
    environment, budget: { timeoutMs: 60_000, maxOutputBytes: 8 * 1024 * 1024 }, sandbox: { status: 'enclosed', mechanism: sandboxMechanism },
  });
  const incrementResult = await engine.run(incrementExperiment.id, (_hypothesis, experiment) => {
    const symbolic = JSON.parse(experiment.rawOutput ?? '{}');
    const verified = (symbolic.solvedInputs ?? []).some(input => input.execution?.verified === true && input.execution?.stdout?.includes('5'));
    return verified
      ? { verdict: 'SUPPORTED', rationale: 'angr/Z3 produced a natively verified input/output witness.', evidenceIds: [`experiment:${experiment.id}`], confidence: 0.92 }
      : { verdict: 'INCONCLUSIVE', rationale: 'No natively verified symbolic witness was produced.', evidenceIds: [], confidence: 0.3 };
  });
  const report = {
    schemaVersion: 1,
    status: 'PASSED',
    realTools: { dynamic: 'GDB/MI', symbolic: 'angr/Z3', binaryDiff: '@reverse/binary-diff' },
    cases: {
      constantSupported: { experimentStatus: constantResult.status, hypothesisStatus: engine.getHypothesis(constantHypothesis.id)?.status, outputSha256: constantResult.outputSha256, incompleteReason: constantResult.incompleteReason, error: constantResult.error, result: constantResult.result },
      constantRefuted: { experimentStatus: falseResult.status, hypothesisStatus: engine.getHypothesis(falseHypothesis.id)?.status, outputSha256: falseResult.outputSha256, incompleteReason: falseResult.incompleteReason, error: falseResult.error, result: falseResult.result },
      incrementSymbolic: { experimentStatus: incrementResult.status, hypothesisStatus: engine.getHypothesis(incrementHypothesis.id)?.status, outputSha256: incrementResult.outputSha256, incompleteReason: incrementResult.incompleteReason, error: incrementResult.error, result: incrementResult.result },
    },
  };
  if (report.cases.constantSupported.hypothesisStatus !== 'SUPPORTED' || report.cases.constantRefuted.hypothesisStatus !== 'REFUTED' || report.cases.incrementSymbolic.hypothesisStatus !== 'SUPPORTED') report.status = 'FAILED';
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
  if (report.status !== 'PASSED') throw new Error(`Real experiment verification failed: ${output}`);
  console.log(`Real experiment verification passed: ${output}`);
} finally {
  store?.close();
  await rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
