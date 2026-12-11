#!/usr/bin/env node
/**
 * Assemble the final release compatibility matrix from independent evidence bundles.
 *
 * This script never mutates the frozen source tree. It reads:
 *   - one evidence bundle per required platform, bound to the same commit and run id;
 *   - a real owner authorization record;
 *   - a development matrix used only as the template for non-platform cases.
 *
 * It writes a new matrix artifact whose platform cases point at the exact evidence files and
 * whose subject hashes come from the exact platform artifacts copied into those bundles.
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateCompatibilityMatrix } from '../packages/contracts/dist/index.js';
import {
  PLATFORM_CASE, REQUIRED_CASES, bundleDirectory, bundleRelativePath, isCommit, validateAuthorization, verifyBundle,
} from './lib/candidate-evidence.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function options(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    if (!key.startsWith('--') || !argv[index + 1]) throw new Error(`Missing value for ${key}`);
    result[key.slice(2)] = argv[index + 1];
  }
  return result;
}

function prefixEvidence(refs, commit, runId, caseId) {
  return refs.map(ref => ({ ...ref, path: bundleRelativePath(commit, runId, caseId, ref.path) }));
}

export async function assembleMatrix(input) {
  const { commit, runId, evidenceRoot, authorizationFile, templateFile, outputFile } = input;
  if (!isCommit(commit)) throw new Error('--commit must be a full 40-hex SHA');
  const authorization = JSON.parse(await readFile(path.resolve(root, authorizationFile), 'utf8'));
  const authErrors = validateAuthorization(authorization);
  if (authErrors.length) throw new Error(`Invalid authorization record:\n- ${authErrors.join('\n- ')}`);
  const template = JSON.parse(await readFile(path.resolve(root, templateFile), 'utf8'));
  const generatedAt = new Date().toISOString();
  const cases = [];

  for (const [platform, caseId] of Object.entries(PLATFORM_CASE)) {
    const bundle = bundleDirectory(path.resolve(root, evidenceRoot), commit, runId, caseId);
    let verified;
    try {
      verified = await verifyBundle(bundle, { commit, runId, caseId });
    } catch (error) {
      const reasonCode = 'EVIDENCE_BUNDLE_INVALID';
      const limitations = [error instanceof Error ? error.message : String(error)];
      const templateCase = template.cases.find(item => item.id === caseId);
      cases.push({
        ...templateCase,
        id: caseId,
        subject: { ...templateCase.subject, commit, sha256: null },
        authorization: { id: authorization.id, scope: 'owned-build-artifact', expiresAt: authorization.expiresAt },
        status: 'BLOCKED',
        reasonCode,
        limitations,
        checks: [],
        provenance: { productVersion: template.productVersion, commit, runId, runner: platform, startedAt: generatedAt, finishedAt: generatedAt },
      });
      continue;
    }
    const { report } = verified;
    const templateCase = template.cases.find(item => item.id === caseId);
    if (!templateCase) throw new Error(`Template has no case ${caseId}`);
    const checks = report.checks.map(check => ({
      id: check.id,
      required: check.required,
      result: check.result,
      steps: check.steps,
      evidence: prefixEvidence(check.evidence, commit, runId, caseId),
    }));
    const requiredPassed = checks.filter(check => check.required).every(check => check.result === 'PASSED');
    const blocked = checks.some(check => check.result === 'BLOCKED');
    const status = requiredPassed ? 'VERIFIED' : blocked ? 'BLOCKED' : 'UNVERIFIED';
    const limitations = [...new Set([...(report.limitations ?? []), ...(report.signature?.limitations ?? [])])];
    cases.push({
      id: caseId,
      category: templateCase.category,
      subject: { kind: 'product', name: templateCase.subject.name, version: template.productVersion, commit, sha256: report.subject.sha256 },
      scope: templateCase.scope,
      authorization: { id: authorization.id, scope: 'owned-build-artifact', expiresAt: authorization.expiresAt },
      status,
      ...(status === 'BLOCKED' ? { reasonCode: 'PLATFORM_CHECK_BLOCKED' } : {}),
      // Limitations are retained even for VERIFIED cases: an unsigned or cross-built artifact
      // can be verified as "this is what the bytes are" without claiming it is signed or native.
      limitations,
      checks,
      ...(report.signature ? { signature: { ...report.signature, evidence: prefixEvidence(report.signature.evidence, commit, runId, caseId) } } : {}),
      ...(report.notarization ? { notarization: { ...report.notarization, evidence: prefixEvidence(report.notarization.evidence, commit, runId, caseId) } } : {}),
      provenance: {
        productVersion: template.productVersion,
        commit,
        runId: report.runId,
        runner: report.runner,
        startedAt: report.startedAt,
        finishedAt: report.finishedAt,
      },
    });
  }

  // Non-platform cases are carried from the development template, but their provenance is
  // explicitly marked as not run for this candidate instead of inheriting a stale commit.
  for (const templateCase of template.cases) {
    if (REQUIRED_CASES.includes(templateCase.id)) continue;
    cases.push({
      ...templateCase,
      subject: { ...templateCase.subject, commit, sha256: null },
      authorization: { id: authorization.id, scope: 'owned-build-artifact', expiresAt: authorization.expiresAt },
      limitations: [...new Set([...(templateCase.limitations ?? []), 'Subject digest is null because this case was not run for this candidate.'])],
      provenance: {
        productVersion: template.productVersion,
        commit,
        runId: `not-run-${commit.slice(0, 12)}`,
        runner: 'not-run',
        startedAt: generatedAt,
        finishedAt: generatedAt,
      },
    });
  }

  const summary = { VERIFIED: 0, PARTIAL: 0, UNVERIFIED: 0, BLOCKED: 0, UNSUPPORTED: 0 };
  const signatures = { SIGNED_AND_VALID: 0, UNSIGNED: 0, INVALID: 0 };
  for (const item of cases) {
    summary[item.status] += 1;
    if (item.signature) signatures[item.signature.status] += 1;
  }
  const matrix = {
    schemaVersion: 1,
    productVersion: template.productVersion,
    commit,
    cases,
    summary,
    signatures,
  };
  const errors = validateCompatibilityMatrix(matrix);
  if (errors.length) throw new Error(`Assembled matrix is invalid:\n- ${errors.join('\n- ')}`);
  const output = path.resolve(root, outputFile);
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(matrix, null, 2)}\n`);
  return { matrix, output };
}

export async function main() {
  const input = options(process.argv.slice(2));
  for (const key of ['commit', 'run-id', 'evidence-root', 'authorization', 'template', 'output']) {
    if (!input[key]) throw new Error(`Missing --${key}`);
  }
  const result = await assembleMatrix({
    commit: input.commit,
    runId: input['run-id'],
    evidenceRoot: input['evidence-root'],
    authorizationFile: input.authorization,
    templateFile: input.template,
    outputFile: input.output,
  });
  console.log(JSON.stringify({ ok: true, output: result.output, commit: result.matrix.commit, summary: result.matrix.summary, signatures: result.matrix.signatures }, null, 2));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
