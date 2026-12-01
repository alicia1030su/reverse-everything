#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDefaultRegistry } from '../packages/decompiler/dist/index.js';

const engine = process.argv[2];
assert.ok(engine === 'ghidra' || engine === 'angr', 'usage: node scripts/verify-decompiler-registry.mjs <ghidra|angr>');
const root = process.cwd(); const output = path.resolve(process.env.DECOMPILER_REGISTRY_OUTPUT_DIR ?? path.join(root, 'artifacts', `decompiler-registry-${engine}`));
await mkdir(output, { recursive: true }); const work = await mkdtemp(path.join(os.tmpdir(), 're-registry-'));
const sha = async file => { const hash = createHash('sha256'); for await (const chunk of (await open(file)).createReadStream()) hash.update(chunk); return hash.digest('hex'); };
try {
  const registry = createDefaultRegistry(); const probes = await registry.probe(engine); const probe = probes[0];
  assert.equal(probe.descriptor.availability, 'AVAILABLE', probe.descriptor.detail);
  let result;
  if (engine === 'ghidra') {
    const binary = path.join(work, 'libsample.so');
    const compile = spawnSync(process.env.CC ?? 'cc', ['-shared', '-fPIC', '-O0', '-fno-builtin', path.join(root, 'tests/fixtures/ghidra/sample.c'), '-o', binary], { encoding: 'utf8' });
    assert.equal(compile.status, 0, compile.stderr);
    const buffer = await readFile(binary); const projectId = 'registry-ghidra'; const uploadDir = path.join(work, 'uploads', projectId); await mkdir(uploadDir, { recursive: true }); const stored = path.join(uploadDir, 'sample.so'); await writeFile(stored, buffer);
    const context = { taskId: 'registry', project: { id: projectId, name: 'registry', kind: 'software', target: 'locally compiled authorized fixture', authorizationConfirmed: true, createdAt: new Date(0).toISOString() }, upload: { id: 'fixture', projectId, name: 'sample.so', storedName: 'sample.so', mime: 'application/octet-stream', size: buffer.length, sha256: createHash('sha256').update(buffer).digest('hex'), createdAt: new Date(0).toISOString() }, options: { ghidraTimeoutMs: 600_000, ghidraMaxOutputBytes: 8_000_000, ghidraMaxMetadataBytes: 16_000_000, maxDiskMB: 1024 }, stageOutputs: {}, dataDir: work, signal: new AbortController().signal, log: async () => {}, evidence: async () => 'evidence', finding: async () => 'finding', writeArtifact: async () => {}, readArtifact: async () => Buffer.alloc(0) };
    result = await registry.run('ghidra', { kind: 'ghidra', context });
    assert.equal(result.status, 'completed'); assert.ok(result.payload.programIr.functions.length > 0);
  } else {
    const binary = path.join(work, 'sample');
    const compile = spawnSync('gcc', ['-std=c11', '-O0', '-fno-inline', '-fno-builtin', '-no-pie', '-g', path.join(root, 'tests/fixtures/symbolic/sample.c'), '-o', binary], { encoding: 'utf8' });
    assert.equal(compile.status, 0, compile.stderr);
    const symbols = spawnSync('nm', [binary], { encoding: 'utf8' }); assert.equal(symbols.status, 0, symbols.stderr);
    const line = symbols.stdout.split(/\r?\n/).find(item => /\s[tT]\smark_target$/.test(item)); assert.ok(line);
    const address = `0x${BigInt(`0x${line.trim().split(/\s+/)[0]}`).toString(16)}`;
    result = await registry.run('angr', { kind: 'angr', analysis: { binaryPath: binary, target: { function: 'mark_target', address, expectedOutput: 'TARGET:0x1337\n' }, input: { source: 'stdin', sizeBytes: 8 }, timeoutMs: 120_000, maxPaths: 12, maxStates: 50_000, authorized: true } });
    // angr stops at an explicit state budget on this fixture; that is a bounded result, not a failure.
    // Only a bounded partial run may be verified, and the reason must be a declared resource bound.
    assert.ok(result.status === 'completed' || result.status === 'partial', `unexpected angr status: ${result.status}`);
    if (result.status === 'partial') assert.deepEqual(result.boundedReasons, ['state-budget']);
    assert.ok(result.payload.paths.some(item => item.reachedTarget));
    assert.ok(result.payload.solvedInputs.length > 0); assert.ok(result.payload.solvedInputs.every(item => item.execution.verified === true));
    assert.match(result.payload.solver.name, /Z3/); assert.equal(result.payload.provenance.workerSha256, await sha(path.join(root, 'scripts/symbolic_execute.py')));
    assert.equal(probe.descriptor.kind, 'symbolic-execution'); assert.ok(result.limitations.some(item => /does not produce decompiled C/.test(item)));
  }
  assert.equal(result.inputSha256, await sha(engine === 'ghidra' ? path.join(work, 'libsample.so') : path.join(work, 'sample')));
  const evidence = { schemaVersion: 1, status: 'PASSED', engine, probe, result };
  const evidenceText = `${JSON.stringify(evidence, null, 2)}\n`;
  const descriptor = registry.verifyEvidence(engine, evidenceText);
  await writeFile(path.join(output, 'evidence.json'), evidenceText);
  await writeFile(path.join(output, 'verification.json'), `${JSON.stringify({ engine, verification: descriptor.verification, evidenceSha256: descriptor.verificationEvidenceSha256, ...(descriptor.verificationBound ? { verificationBound: descriptor.verificationBound } : {}) }, null, 2)}\n`);
  console.log(`Verified registry engine ${engine}: ${probe.descriptor.version}${descriptor.verificationBound ? ` (bounded: ${descriptor.verificationBound.join(',')})` : ''}`);
} finally { await rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
