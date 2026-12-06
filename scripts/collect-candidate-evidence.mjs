#!/usr/bin/env node
/**
 * Collect candidate-bound compatibility evidence for a frozen release commit.
 *
 * This script only records what it actually observed. A check is marked PASSED only when its
 * command exited zero, and every PASSED check must carry a log the gate can hash-verify. A check
 * that cannot run on this host stays BLOCKED with the reason recorded — it is never reported as
 * passed, because the release gate would then accept a claim the evidence does not support.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Resolve how to invoke npm.
 *
 * On Windows `npm` is a `.cmd` shim, and Node refuses to spawn a batch file without a shell
 * (`EINVAL`); enabling a shell would let arguments be re-parsed by the command processor. So npm
 * is invoked through its JavaScript entry point with the current Node binary, which needs no
 * shim and no shell on any platform.
 */
function resolveNpm() {
  const dir = path.dirname(process.execPath);
  const candidates = [
    path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(dir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const candidate of candidates) if (existsSync(candidate)) return { command: process.execPath, prefix: [candidate] };
  // Fall back to PATH resolution; this works on POSIX runners.
  return { command: 'npm', prefix: [] };
}

const NPM = resolveNpm();

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** Run a command, capturing combined output. Never throws on a non-zero exit. */
function run(command, args, options = {}) {
  return new Promise(resolve => {
    const child = spawn(command, args, { cwd: options.cwd ?? root, env: { ...process.env, ...(options.env ?? {}) }, shell: false });
    let output = '';
    child.stdout?.on('data', chunk => { output += chunk.toString(); });
    child.stderr?.on('data', chunk => { output += chunk.toString(); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve({ code: null, output: `${output}\n[timed out after ${options.timeoutMs ?? 600_000} ms]` }); }, options.timeoutMs ?? 600_000);
    child.on('error', error => { clearTimeout(timer); resolve({ code: null, output: `${output}\n[spawn failed: ${error.message}]` }); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, output }); });
  });
}

/**
 * Each step is a real command. `evidenceKind` must be one the compatibility contract accepts.
 * A step that is unavailable on this host is listed with `blockedReason` and never runs.
 */
const STEPS = [
  { id: 'build', args: ['run', 'build'], evidenceKind: 'log' },
  { id: 'typecheck', args: ['run', 'typecheck'], evidenceKind: 'log' },
  { id: 'lint', args: ['run', 'lint', '--', '--quiet'], evidenceKind: 'log' },
  { id: 'unit-and-integration', args: ['test'], evidenceKind: 'test-result' },
  { id: 'docs', args: ['run', 'docs:check'], evidenceKind: 'log' },
];

async function main() {
  const commit = process.argv[2];
  if (!commit || !/^[0-9a-f]{40}$/.test(commit)) {
    console.error('Usage: node scripts/collect-candidate-evidence.mjs <40-hex-commit-sha>');
    process.exitCode = 1;
    return;
  }
  const evidenceRoot = path.join(root, 'artifacts', 'compatibility');
  await mkdir(evidenceRoot, { recursive: true });
  const startedAt = new Date().toISOString();
  const results = [];
  for (const step of STEPS) {
    const began = Date.now();
    const { code, output } = await run(NPM.command, [...NPM.prefix, ...step.args], { timeoutMs: 1_800_000 });
    const passed = code === 0;
    const file = `${step.id}.log`;
    const body = `# ${step.id}\n# command: npm ${step.args.join(' ')}\n# commit: ${commit}\n# exit: ${code}\n# durationMs: ${Date.now() - began}\n\n${output}\n`;
    await writeFile(path.join(evidenceRoot, file), body);
    results.push({
      id: step.id,
      required: true,
      result: passed ? 'PASSED' : 'FAILED',
      steps: [`npm ${step.args.join(' ')}`],
      evidence: [{ path: file, sha256: sha256(Buffer.from(body)), kind: step.evidenceKind }],
      exitCode: code,
      durationMs: Date.now() - began,
    });
    console.error(`${step.id}: ${passed ? 'PASSED' : `FAILED (exit ${code})`}`);
  }
  const report = {
    schemaVersion: 1,
    commit,
    platform: process.platform,
    arch: process.arch,
    runner: `${os.type()} ${os.release()}`,
    nodeVersion: process.version,
    startedAt,
    finishedAt: new Date().toISOString(),
    checks: results,
    allPassed: results.every(item => item.result === 'PASSED'),
  };
  await writeFile(path.join(evidenceRoot, 'candidate-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ ok: report.allPassed, commit, checks: results.map(item => `${item.id}:${item.result}`) }, null, 2));
  if (!report.allPassed) process.exitCode = 1;
}

main().catch(error => { console.error(error instanceof Error ? error.stack : String(error)); process.exitCode = 1; });
