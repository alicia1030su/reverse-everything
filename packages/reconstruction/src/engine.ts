import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { assertCandidateSource, assertContract, assertHiddenTests, buildEvidence, MAX_SOURCE_BYTES, normalizeSource, publicContract, sha256 } from './contract.js';
import { DRIVER_SOURCE, encodeVector } from './harness.js';
import { buildPrompt } from './prompt.js';
import { compileInSandbox, isSandboxAvailable, runCandidate, runReference, runTrusted, sanitizeCompilerDiagnostics } from './sandbox.js';
import type { ReconstructionAttempt, ReconstructionOptions, ReconstructionReport } from './types.js';

async function fileSha(file: string): Promise<string> { return sha256(await readFile(file)); }

async function compileCandidate(directory: string, source: string, contract: ReconstructionOptions['contract'], adapter: string, timeoutMs: number): Promise<string> {
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'candidate.c'), source);
  await writeFile(path.join(directory, 'abi_check.c'), `#include "candidate.c"\n${contract.cSignature};\n`);
  const diagnostics = await compileInSandbox(directory, timeoutMs);
  await runTrusted(process.env.CC ?? 'cc', ['-shared', '-fPIC', '-O2', path.join(directory, 'candidate.o'), adapter, '-o', path.join(directory, 'candidate.so')], timeoutMs);
  return diagnostics;
}

export async function reconstructFunction(options: ReconstructionOptions): Promise<ReconstructionReport> {
  const startedAt = new Date().toISOString();
  const outputDir = path.resolve(options.outputDir);
  const report: ReconstructionReport = { schemaVersion: 1, status: 'FAILED', contractSha256: '', programIrSha256: '', originalSha256: '', hiddenTestsSha256: '', sourceExposedToAgent: false, attempts: [], startedAt, completedAt: '', exportDirectory: outputDir };
  await mkdir(path.dirname(outputDir), { recursive: true });
  await mkdir(outputDir);
  let work: string | undefined;
  try {
    assertContract(options.contract); assertHiddenTests(options.hiddenTests);
    if (!isSandboxAvailable()) { report.status = 'BLOCKED'; throw new Error('SANDBOX_UNAVAILABLE: isolated candidate compilation requires Linux bubblewrap'); }
    const evidence = buildEvidence(options.programIr, options.contract);
    const publicContractValue = publicContract(options.contract);
    report.contractSha256 = sha256(JSON.stringify(options.contract)); report.programIrSha256 = sha256(JSON.stringify(options.programIr));
    report.originalSha256 = await fileSha(options.originalPath); report.hiddenTestsSha256 = sha256(JSON.stringify(options.hiddenTests));
    const maxAttempts = options.maxAttempts ?? 4;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 8) throw new Error('BUDGET_EXCEEDED: maxAttempts outside 1..8');
    work = await mkdtemp(path.join(os.tmpdir(), 're-reconstruction-'));
    const trusted = path.join(work, 'trusted'); const candidateBuild = path.join(work, 'candidate-build');
    await mkdir(trusted); await mkdir(candidateBuild);
    await writeFile(path.join(trusted, 'driver.c'), DRIVER_SOURCE);
    await writeFile(path.join(trusted, 'adapter.c'), options.contract.adapterSource);
    await copyFile(path.resolve(options.originalPath), path.join(trusted, 'original.so'));
    await runTrusted(process.env.CC ?? 'cc', ['-O2', '-Wall', '-Wextra', path.join(trusted, 'driver.c'), '-ldl', '-o', path.join(trusted, 'runner')], options.timeoutMs ?? 120_000);
    await runTrusted(process.env.CC ?? 'cc', ['-shared', '-fPIC', '-O2', '-Wall', '-Wextra', path.join(trusted, 'adapter.c'), '-L' + trusted, '-l:original.so', '-Wl,-rpath,/', '-o', path.join(trusted, 'reference.so')], options.timeoutMs ?? 120_000);
    const stream = Buffer.concat(options.hiddenTests.map(vector => encodeVector(Buffer.from(vector.inputHex, 'hex'), options.contract.outputCapacity)));
    const reference = await runReference(path.join(trusted, 'runner'), path.join(trusted, 'reference.so'), path.join(trusted, 'original.so'), options.timeoutMs ?? 120_000, stream);
    let offset = 0;
    for (const vector of options.hiddenTests) {
      const expected = Buffer.from(vector.outputHex, 'hex');
      if (offset + 8 > reference.length || reference.readBigUInt64LE(offset) !== BigInt(expected.length) || !reference.subarray(offset + 8, offset + 8 + expected.length).equals(expected)) throw new Error('PROTOCOL_FAILED: reference implementation disagrees with the independent verifier');
      offset += 8 + expected.length;
    }
    if (offset !== reference.length) throw new Error('PROTOCOL_FAILED: reference returned an unexpected frame count');
    let previousSource: string | undefined; let compilerDiagnostics: string | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const directory = path.join(outputDir, `attempt-${String(attempt).padStart(4, '0')}`); await mkdir(directory);
      const record: ReconstructionAttempt = { attempt, status: 'FAILED', sourceSha256: '', sourcePath: path.relative(outputDir, path.join(directory, 'candidate.c')), buildPassed: false, vectorsPassed: 0, vectorCount: options.hiddenTests.length, notes: [] };
      report.attempts.push(record);
      let candidate;
      try { candidate = await options.generate({ contract: publicContractValue, evidence, attempt, previousSource, compilerDiagnostics }); }
      catch (error) { record.failure = 'MODEL_ERROR'; throw error; }
      const source = normalizeSource(candidate.source);
      if (!source || Buffer.byteLength(source) > MAX_SOURCE_BYTES) { record.failure = 'INVALID_CONTRACT'; throw new Error('INVALID_CONTRACT: candidate source is empty or exceeds 1 MiB'); }
      if (candidate.generationMode === 'model' && (!candidate.requestId || !candidate.responseSha256 || !candidate.rawResponse || !candidate.providerId || !candidate.model || !candidate.finishReason || !candidate.usage)) { record.failure = 'MODEL_ERROR'; throw new Error('MODEL_ERROR: incomplete provider response evidence'); }
      if (candidate.rawResponse !== undefined && candidate.responseSha256 !== undefined && sha256(candidate.rawResponse) !== candidate.responseSha256) { record.failure = 'MODEL_ERROR'; throw new Error('MODEL_ERROR: raw response hash does not match provider evidence'); }
      try { assertCandidateSource(source); } catch (error) { record.failure = 'INVALID_CONTRACT'; throw error; }
      record.sourceSha256 = sha256(source); record.notes = candidate.notes.slice(0, 128);
      for (const key of ['requestId', 'responseSha256', 'usage', 'providerId', 'model', 'finishReason', 'refusal', 'generationMode'] as const) if (candidate[key] !== undefined) Object.assign(record, { [key]: candidate[key] });
      await writeFile(path.join(directory, 'candidate.c'), source);
      await writeFile(path.join(directory, 'prompt.txt'), buildPrompt({ contract: publicContractValue, evidence, attempt, previousSource, compilerDiagnostics }));
      await writeFile(path.join(directory, 'model-response.json'), JSON.stringify({ requestId: candidate.requestId, responseSha256: candidate.responseSha256, usage: candidate.usage, providerId: candidate.providerId, model: candidate.model, finishReason: candidate.finishReason, refusal: candidate.refusal, generationMode: candidate.generationMode, rawResponse: candidate.rawResponse ?? null }, null, 2));
      try { await compileCandidate(candidateBuild, source, options.contract, path.join(trusted, 'adapter.c'), options.timeoutMs ?? 120_000); }
      catch (error) {
        const raw = String(error instanceof Error ? error.message : error);
        record.failure = /namespace|bwrap|prlimit|timed out|sandbox/i.test(raw) ? 'SANDBOX_UNAVAILABLE' : 'BUILD_FAILED';
        compilerDiagnostics = record.failure === 'BUILD_FAILED' ? sanitizeCompilerDiagnostics(raw) : 'Sandbox unavailable; no compiler diagnostics were returned.';
        record.compilerDiagnostics = compilerDiagnostics;
        await writeFile(path.join(directory, 'build.log'), compilerDiagnostics);
        if (record.failure !== 'BUILD_FAILED' || attempt === maxAttempts) throw error;
        previousSource = source; continue;
      }
      record.buildPassed = true; await copyFile(path.join(candidateBuild, 'candidate.so'), path.join(directory, 'candidate.so')); record.candidateSha256 = await fileSha(path.join(directory, 'candidate.so'));
      let mismatch = false;
      try {
        const actual = await runCandidate(path.join(trusted, 'runner'), path.join(candidateBuild, 'candidate.so'), options.timeoutMs ?? 120_000, stream);
        if (!actual.equals(reference)) mismatch = true; else record.vectorsPassed = options.hiddenTests.length;
      } catch (error) {
        if (/namespace|bwrap|prlimit|timed out|sandbox/i.test(String(error))) { record.failure = 'SANDBOX_UNAVAILABLE'; throw error; }
        mismatch = true;
      }
      if (mismatch) {
        record.failure = 'BEHAVIOR_MISMATCH'; previousSource = source; compilerDiagnostics = undefined;
        if (attempt === maxAttempts) throw new Error('BEHAVIOR_MISMATCH: independent hidden vectors did not match');
        continue;
      }
      record.status = 'PASSED'; report.status = 'SAMPLE_EQUIVALENT';
      await writeFile(path.join(directory, 'validation.json'), JSON.stringify({ status: 'SAMPLE_EQUIVALENT', vectorsPassed: record.vectorsPassed, vectorCount: record.vectorCount, completeEquivalenceProven: false }, null, 2));
      break;
    }
    await exportProject(outputDir, options.contract, options.hiddenTests, report, reference, stream, path.join(trusted, 'runner'));
  } catch (error) {
    if (report.status === 'SAMPLE_EQUIVALENT') report.status = 'FAILED';
    report.error = error instanceof Error ? error.message : String(error);
  } finally {
    report.completedAt = new Date().toISOString();
    await writeFile(path.join(outputDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    if (work) await rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
  return report;
}

async function exportProject(outputDir: string, contract: ReconstructionOptions['contract'], tests: ReconstructionOptions['hiddenTests'], report: ReconstructionReport, reference: Buffer, stream: Buffer, runner: string): Promise<void> {
  const project = path.join(outputDir, 'source-project'); await mkdir(path.join(project, 'tests'), { recursive: true });
  const passed = report.attempts.find(item => item.status === 'PASSED'); if (!passed) return;
  await copyFile(path.join(outputDir, passed.sourcePath), path.join(project, 'candidate.c'));
  await writeFile(path.join(project, 'adapter.c'), contract.adapterSource);
  await writeFile(path.join(project, 'CMakeLists.txt'), `cmake_minimum_required(VERSION 3.16)\nproject(reconstructed_function C)\nadd_library(reconstructed SHARED candidate.c adapter.c)\ntarget_compile_features(reconstructed PRIVATE c_std_11)\n`);
  await writeFile(path.join(project, 'tests', 'vectors.json'), `${JSON.stringify(tests, null, 2)}\n`);
  await writeFile(path.join(project, 'README.md'), `# Independent reconstructed function\n\nExports \`${contract.cSignature}\`.\n\nThis project passed ${passed.vectorsPassed}/${passed.vectorCount} independent hidden vectors. This is finite-sample equivalence, not a proof of complete behavioral equivalence.\n\nBuild: \`cmake -S . -B build && cmake --build build\`\n`);
  const build = path.join(project, 'build');
  await runTrusted('cmake', ['-S', project, '-B', build], 120_000);
  await runTrusted('cmake', ['--build', build], 120_000);
  const exportedLibrary = path.join(build, 'libreconstructed.so');
  const actual = await runCandidate(runner, exportedLibrary, 120_000, stream);
  const valid = actual.equals(reference);
  await writeFile(path.join(project, 'export-validation.json'), JSON.stringify({ status: valid ? 'SAMPLE_EQUIVALENT' : 'FAILED', cleanBuildPassed: true, vectorsPassed: valid ? tests.length : 0, vectorCount: tests.length, librarySha256: await fileSha(exportedLibrary) }, null, 2));
  if (!valid) throw new Error('PROTOCOL_FAILED: clean exported build failed behavioral revalidation');
}
