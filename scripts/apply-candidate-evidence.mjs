#!/usr/bin/env node
/**
 * Apply collected evidence to the compatibility matrix.
 *
 * Only a check that actually passed and carries hash-verifiable evidence is promoted to PASSED,
 * and a case becomes VERIFIED only when every required check passed. A case whose platform is not
 * this runner stays exactly as it was — the gate must be able to tell "not run here" from
 * "verified here", and a script that promoted an unrun check would defeat the gate entirely.
 */
import { createHash } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** Map this runner's platform onto the matrix case ids the gate requires. */
const PLATFORM_CASE = { win32: 'desktop-windows-x64', linux: 'platform-ubuntu-x64', darwin: 'platform-macos-arm64' };

async function exists(target) {
  try { const info = await stat(target); return info.isFile(); } catch { return false; }
}

async function main() {
  const [matrixFile, reportFile, caseId] = process.argv.slice(2);
  if (!matrixFile || !reportFile) {
    console.error('Usage: node scripts/apply-candidate-evidence.mjs <matrix.json> <candidate-report.json> [case-id]');
    process.exitCode = 1;
    return;
  }
  const matrix = JSON.parse(await readFile(path.resolve(root, matrixFile), 'utf8'));
  const report = JSON.parse(await readFile(path.resolve(root, reportFile), 'utf8'));
  if (report.commit !== matrix.commit) {
    throw new Error(`Evidence was collected for ${report.commit} but the matrix is bound to ${matrix.commit}`);
  }
  const evidenceRoot = path.join(root, 'artifacts', 'compatibility');
  // The evidence must come from the runner that matches the case, never from another platform.
  const expectedCase = PLATFORM_CASE[report.platform];
  const targetId = caseId ?? expectedCase;
  if (caseId !== undefined && caseId !== expectedCase) {
    throw new Error(`This runner is ${report.platform}; it cannot produce evidence for ${caseId}`);
  }
  const item = matrix.cases.find(entry => entry.id === targetId);
  if (!item) throw new Error(`Matrix has no case ${targetId}`);

  // Every evidence file must exist and match the hash recorded in the report.
  const checks = [];
  for (const check of report.checks) {
    const evidence = [];
    for (const ref of check.evidence) {
      const file = path.join(evidenceRoot, ref.path);
      if (!await exists(file)) throw new Error(`Evidence file is missing: ${ref.path}`);
      const actual = sha256(await readFile(file));
      if (actual !== ref.sha256) throw new Error(`Evidence hash mismatch for ${ref.path}`);
      evidence.push({ path: ref.path, sha256: actual, kind: ref.kind });
    }
    checks.push({ id: check.id, required: check.required, result: check.result, steps: check.steps, evidence });
  }

  item.checks = checks;
  const requiredPassed = checks.filter(check => check.required).every(check => check.result === 'PASSED' && check.evidence.length > 0);
  item.status = requiredPassed ? 'VERIFIED' : 'UNVERIFIED';
  item.limitations = requiredPassed
    ? []
    : [...new Set([...(item.limitations ?? []), ...checks.filter(check => check.result !== 'PASSED').map(check => `Check ${check.id} did not pass on this candidate run`)])];
  item.provenance = {
    productVersion: matrix.productVersion,
    commit: matrix.commit,
    runId: report.runId ?? `local-${report.commit.slice(0, 12)}`,
    runner: report.runner,
    startedAt: report.startedAt,
    finishedAt: report.finishedAt,
  };

  // Recount the summary from the cases so the matrix cannot claim a total it does not have.
  const summary = { VERIFIED: 0, PARTIAL: 0, UNVERIFIED: 0, BLOCKED: 0, UNSUPPORTED: 0 };
  for (const entry of matrix.cases) if (entry.status in summary) summary[entry.status] += 1;
  matrix.summary = summary;

  await writeFile(path.resolve(root, matrixFile), `${JSON.stringify(matrix, null, 2)}\n`);
  console.log(JSON.stringify({ ok: requiredPassed, case: targetId, status: item.status, summary }, null, 2));
  if (!requiredPassed) process.exitCode = 1;
}

main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
