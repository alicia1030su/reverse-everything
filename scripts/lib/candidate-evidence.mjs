/**
 * Shared, dependency-free helpers for candidate evidence.
 *
 * The bundle layout is deliberately namespaced by candidate commit, run id and platform:
 *
 *   artifacts/compatibility/candidate-<commit>/run-<runId>/<caseId>/
 *     candidate-report.json
 *     build.log
 *     typecheck.log
 *     lint.log
 *     docs.log
 *     test.log
 *     signature-output.txt          (when the platform has a signature verifier)
 *     subject/<filename>            (the exact artifact the case verifies)
 *     evidence-manifest.json
 *     SHA256SUMS.txt
 *
 * Two runs can never overwrite each other, and two platforms can never collide on `build.log`.
 */
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

export const PLATFORM_CASE = Object.freeze({
  linux: 'platform-ubuntu-x64',
  win32: 'desktop-windows-x64',
  darwin: 'platform-macos-arm64',
});

export const CASE_PLATFORM = Object.freeze({
  'platform-ubuntu-x64': 'linux',
  'desktop-windows-x64': 'win32',
  'platform-macos-arm64': 'darwin',
});

export const REQUIRED_CASES = Object.freeze(Object.keys(PLATFORM_CASE).map(platform => PLATFORM_CASE[platform]));

export const CASE_ARCH = Object.freeze({
  'platform-ubuntu-x64': 'x64',
  'desktop-windows-x64': 'x64',
  'platform-macos-arm64': 'arm64',
});

/** Every platform bundle must contain these checks; a missing check is never inferred as passed. */
export const REQUIRED_CHECK_IDS = Object.freeze([
  'build', 'typecheck', 'lint', 'test', 'docs', 'package', 'subject-artifact', 'platform-smoke',
]);

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function isCommit(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value);
}

export function isSafeRelative(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024
    && !value.includes('\\') && !value.startsWith('/')
    && !value.split('/').some(part => part === '..' || part === '');
}

export function bundleDirectory(evidenceRoot, commit, runId, caseId) {
  if (!isCommit(commit)) throw new Error(`Invalid candidate commit: ${commit}`);
  if (typeof runId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(runId)) throw new Error(`Invalid run id: ${runId}`);
  if (!REQUIRED_CASES.includes(caseId)) throw new Error(`Unknown platform case: ${caseId}`);
  return path.join(evidenceRoot, `candidate-${commit.toLowerCase()}`, `run-${runId}`, caseId);
}

export function bundleRelativePath(commit, runId, caseId, filePath) {
  return path.posix.join(`candidate-${commit.toLowerCase()}`, `run-${runId}`, caseId, filePath);
}

export async function fileDigest(file) {
  const info = await stat(file);
  if (!info.isFile()) throw new Error(`Not a regular file: ${file}`);
  return { sha256: sha256(await readFile(file)), size: info.size };
}

/**
 * Verify a report's identity and shape. This intentionally rejects incomplete reports instead of
 * treating a missing check as "not run": a release gate must never infer a result that is absent.
 */
export function validateReport(report, { commit, runId, caseId } = {}) {
  const errors = [];
  if (!report || typeof report !== 'object' || Array.isArray(report)) return ['candidate-report.json must be an object'];
  if (report.schemaVersion !== 1) errors.push('unsupported report schemaVersion');
  if (!isCommit(report.commit)) errors.push('report.commit is invalid');
  else if (commit && report.commit.toLowerCase() !== commit.toLowerCase()) errors.push(`report commit ${report.commit} does not match ${commit}`);
  if (typeof report.runId !== 'string' || !report.runId) errors.push('report.runId is missing');
  else if (runId && report.runId !== runId) errors.push(`report runId ${report.runId} does not match ${runId}`);
  if (report.caseId !== caseId) errors.push(`report caseId ${report.caseId} does not match ${caseId}`);
  if (!(report.platform in PLATFORM_CASE)) errors.push('report.platform is invalid');
  else if (PLATFORM_CASE[report.platform] !== caseId) errors.push(`report platform ${report.platform} does not match case ${caseId}`);
  if (typeof report.arch !== 'string' || !report.arch) errors.push('report.arch is missing');
  else if (CASE_ARCH[caseId] && report.arch !== CASE_ARCH[caseId]) errors.push(`report arch ${report.arch} does not match case ${caseId} (${CASE_ARCH[caseId]})`);
  if (typeof report.runner !== 'string' || !report.runner) errors.push('report.runner is missing');
  if (typeof report.nodeVersion !== 'string' || !report.nodeVersion) errors.push('report.nodeVersion is missing');
  if (!Number.isFinite(Date.parse(report.startedAt)) || !Number.isFinite(Date.parse(report.finishedAt)) || Date.parse(report.finishedAt) < Date.parse(report.startedAt)) errors.push('report timestamps are invalid');
  if (!Array.isArray(report.checks) || report.checks.length === 0) errors.push('report.checks is empty');
  else {
    const ids = new Set();
    for (const [index, check] of report.checks.entries()) {
      const label = `checks[${index}]`;
      if (!check || typeof check !== 'object') { errors.push(`${label} is invalid`); continue; }
      if (typeof check.id !== 'string' || !check.id || ids.has(check.id)) errors.push(`${label}.id is invalid or duplicated`); else ids.add(check.id);
      if (typeof check.required !== 'boolean') errors.push(`${label}.required is invalid`);
      if (!['PASSED', 'FAILED', 'BLOCKED', 'NOT_RUN'].includes(check.result)) errors.push(`${label}.result is invalid`);
      if (!Array.isArray(check.steps) || check.steps.length === 0 || check.steps.some(step => typeof step !== 'string' || !step)) errors.push(`${label}.steps is invalid`);
      if (!Array.isArray(check.evidence)) errors.push(`${label}.evidence is invalid`);
      else {
        for (const ref of check.evidence) {
          if (!ref || !isSafeRelative(ref.path) || typeof ref.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(ref.sha256) || !['log', 'test-result', 'report', 'signature-output', 'notarization-output'].includes(ref.kind)) errors.push(`${label}.evidence contains an invalid reference`);
        }
        if (check.result === 'PASSED' && check.evidence.length === 0) errors.push(`${label} is PASSED without evidence`);
      }
    }
  }
  if (report.signature !== undefined) {
    const signature = report.signature;
    if (!signature || typeof signature !== 'object' || Array.isArray(signature)) errors.push('report.signature is invalid');
    else {
      if (signature.status !== null && !['SIGNED_AND_VALID', 'UNSIGNED', 'INVALID'].includes(signature.status)) errors.push('report.signature.status is invalid');
      if (!['VERIFIED', 'UNVERIFIED', 'BLOCKED'].includes(signature.verificationStatus)) errors.push('report.signature.verificationStatus is invalid');
      if (!Array.isArray(signature.evidence)) errors.push('report.signature.evidence is invalid');
      else {
        for (const ref of signature.evidence) {
          if (!ref || !isSafeRelative(ref.path) || typeof ref.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(ref.sha256) || ref.kind !== 'signature-output') errors.push('report.signature.evidence contains an invalid reference');
        }
        if (signature.status !== null && signature.verificationStatus === 'VERIFIED' && signature.evidence.length === 0) errors.push('verified report.signature requires evidence');
      }
    }
  }
  if (report.notarization !== undefined) {
    const notarization = report.notarization;
    if (!notarization || typeof notarization !== 'object' || Array.isArray(notarization)) errors.push('report.notarization is invalid');
    else {
      if (!['VERIFIED', 'UNVERIFIED', 'BLOCKED'].includes(notarization.status)) errors.push('report.notarization.status is invalid');
      if (!['ACCEPTED', 'REJECTED', 'NOT_RUN', 'UNKNOWN'].includes(notarization.assessment)) errors.push('report.notarization.assessment is invalid');
      if (typeof notarization.stapled !== 'boolean') errors.push('report.notarization.stapled is invalid');
      if (notarization.ticketId !== null && (typeof notarization.ticketId !== 'string' || !notarization.ticketId || notarization.ticketId.length > 200)) errors.push('report.notarization.ticketId is invalid');
      if (notarization.status !== 'VERIFIED' && (typeof notarization.reasonCode !== 'string' || !notarization.reasonCode)) errors.push('non-VERIFIED report.notarization requires reasonCode');
      if (!Array.isArray(notarization.evidence)) errors.push('report.notarization.evidence is invalid');
      else {
        for (const ref of notarization.evidence) {
          if (!ref || !isSafeRelative(ref.path) || typeof ref.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(ref.sha256) || ref.kind !== 'notarization-output') errors.push('report.notarization.evidence contains an invalid reference');
        }
        if (notarization.status === 'VERIFIED' && (notarization.assessment !== 'ACCEPTED' || notarization.evidence.length === 0)) errors.push('VERIFIED report.notarization requires an accepted assessment and evidence');
      }
    }
  }
  const requiredIds = [...REQUIRED_CHECK_IDS];
  if (caseId !== 'platform-ubuntu-x64') {
    requiredIds.push('desktop-runtime', 'signature-status');
  }
  const presentIds = new Set(Array.isArray(report.checks) ? report.checks.map(check => check?.id).filter(Boolean) : []);
  for (const id of requiredIds) if (!presentIds.has(id)) errors.push(`report is missing required check ${id}`);
  if (report.notarization !== undefined && !presentIds.has('notarization-status')) errors.push('report is missing required check notarization-status');

  const checksPassed = Array.isArray(report.checks) && report.checks.every(check => check?.result === 'PASSED');
  if (typeof report.allPassed !== 'boolean') errors.push('report.allPassed is invalid');
  else if (report.allPassed !== checksPassed) errors.push('report.allPassed disagrees with its checks');
  if (report.collectionStatus !== 'COMPLETED') errors.push('report.collectionStatus must be COMPLETED');
  else if (Array.isArray(report.checks) && report.checks.some(check => check?.result === 'NOT_RUN')) errors.push('a COMPLETED report must not contain NOT_RUN checks');
  if (typeof report.platformAcceptance !== 'string' || !['PASSED', 'FAILED'].includes(report.platformAcceptance)) errors.push('report.platformAcceptance is invalid');
  else if (report.platformAcceptance !== (checksPassed ? 'PASSED' : 'FAILED')) errors.push('report.platformAcceptance disagrees with its checks');
  if (report.releaseGate !== 'NOT_EVALUATED') errors.push('collection must not claim to have evaluated the release gate');
  if (!report.subject || typeof report.subject !== 'object' || !isSafeRelative(report.subject.path) || typeof report.subject.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(report.subject.sha256) || /^0{64}$/i.test(report.subject.sha256) || !Number.isSafeInteger(report.subject.size) || report.subject.size < 0) errors.push('report.subject is invalid or uses a placeholder hash');
  if (report.additionalArtifacts !== undefined) {
    if (!Array.isArray(report.additionalArtifacts)) errors.push('report.additionalArtifacts is invalid');
    else {
      const paths = new Set();
      for (const [index, artifact] of report.additionalArtifacts.entries()) {
        if (!artifact || !isSafeRelative(artifact.path) || paths.has(artifact.path) || typeof artifact.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(artifact.sha256) || /^0{64}$/i.test(artifact.sha256) || !Number.isSafeInteger(artifact.size) || artifact.size < 0 || typeof artifact.role !== 'string' || !artifact.role) errors.push(`report.additionalArtifacts[${index}] is invalid`);
        else paths.add(artifact.path);
      }
    }
  }
  return errors;
}

/**
 * Validate the owner authorization record used by the release gate.
 *
 * The record must be a resolved UUID, must not be pending/revoked/expired, must permit the two
 * operations compatibility testing needs, and must honestly state that no identity verification
 * or cryptographic signature was performed.
 */
export function validateAuthorization(value) {
  const errors = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ['authorization must be an object'];
  if (typeof value.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.id) || /^(pending|not-provided)/i.test(value.id)) errors.push('authorization.id must be a resolved UUID');
  if (typeof value.target !== 'string' || !value.target) errors.push('authorization.target is missing');
  if (!Array.isArray(value.scope) || !value.scope.includes('owned-build-artifact')) errors.push('authorization.scope must include owned-build-artifact');
  if (!Array.isArray(value.allowedOperations) || !value.allowedOperations.includes('read-target') || !value.allowedOperations.includes('execute-analyzer')) errors.push('authorization.allowedOperations must permit read-target and execute-analyzer');
  if (!Number.isFinite(Date.parse(value.expiresAt)) || Date.parse(value.expiresAt) <= Date.now()) errors.push('authorization.expiresAt must be in the future');
  if (value.revokedAt) errors.push('authorization is revoked');
  if (!value.provenance || value.provenance.source !== 'user-message') errors.push('authorization.provenance.source must be user-message');
  if (value.provenance?.identityVerification !== 'not-performed') errors.push('authorization must state that no identity verification was performed');
  if (value.provenance?.signature !== null && value.provenance?.signature !== undefined) errors.push('authorization must not claim a signature');
  return errors;
}

/** Build a manifest that covers every regular file in the bundle, recursively, except the manifest and checksums themselves. */
export async function buildManifest(bundleDir, { commit, runId, caseId } = {}) {
  const names = (await listFilesRecursive(bundleDir)).filter(name => name !== 'evidence-manifest.json' && name !== 'SHA256SUMS.txt').sort();
  const files = [];
  for (const name of names) {
    const digest = await fileDigest(path.join(bundleDir, name));
    files.push({ path: name, ...digest });
  }
  return { schemaVersion: 1, commit, runId, caseId, files };
}

async function listFilesRecursive(dir, prefix = '') {
  const { readdir } = await import('node:fs/promises');
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await listFilesRecursive(path.join(dir, entry.name), relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files;
}

/** Verify manifest + SHA256SUMS + every manifest entry. Returns the verified file list. */
export async function verifyBundle(bundleDir, { commit, runId, caseId } = {}) {
  const report = JSON.parse(await readFile(path.join(bundleDir, 'candidate-report.json'), 'utf8'));
  const errors = validateReport(report, { commit, runId, caseId });
  if (errors.length) throw new Error(`Invalid candidate report:\n- ${errors.join('\n- ')}`);

  const manifest = JSON.parse(await readFile(path.join(bundleDir, 'evidence-manifest.json'), 'utf8'));
  if (manifest.schemaVersion !== 1 || manifest.commit !== report.commit || manifest.runId !== report.runId || manifest.caseId !== report.caseId) throw new Error('Evidence manifest identity does not match the report');
  const manifestPaths = new Set();
  const actualFiles = new Set((await listFilesRecursive(bundleDir)).filter(name => name !== 'evidence-manifest.json' && name !== 'SHA256SUMS.txt'));
  for (const entry of manifest.files) {
    if (!isSafeRelative(entry.path) || manifestPaths.has(entry.path)) throw new Error(`Invalid or duplicate manifest path: ${entry.path}`);
    manifestPaths.add(entry.path);
    if (!actualFiles.has(entry.path)) throw new Error(`Manifest references a missing file: ${entry.path}`);
    const actual = await fileDigest(path.join(bundleDir, entry.path));
    if (actual.sha256 !== entry.sha256 || actual.size !== entry.size) throw new Error(`Manifest hash mismatch: ${entry.path}`);
  }
  for (const name of actualFiles) if (!manifestPaths.has(name)) throw new Error(`File is not covered by the manifest: ${name}`);
  for (const name of manifestPaths) if (!actualFiles.has(name)) throw new Error(`Manifest references a missing file: ${name}`);

  const sums = (await readFile(path.join(bundleDir, 'SHA256SUMS.txt'), 'utf8')).trim().split(/\r?\n/);
  const sumPaths = new Set();
  for (const line of sums) {
    const match = line.match(/^([0-9a-f]{64})  (.+)$/i);
    if (!match || !isSafeRelative(match[2]) || sumPaths.has(match[2])) throw new Error(`Invalid SHA256SUMS line: ${line}`);
    sumPaths.add(match[2]);
    const actual = await fileDigest(path.join(bundleDir, match[2]));
    if (actual.sha256 !== match[1].toLowerCase()) throw new Error(`SHA256SUMS mismatch: ${match[2]}`);
  }
  for (const name of [...actualFiles, 'evidence-manifest.json']) if (!sumPaths.has(name)) throw new Error(`SHA256SUMS does not cover ${name}`);

  for (const check of report.checks) {
    for (const ref of check.evidence) {
      const actual = await fileDigest(path.join(bundleDir, ref.path));
      if (actual.sha256 !== ref.sha256) throw new Error(`Report evidence hash mismatch: ${ref.path}`);
    }
  }
  for (const ref of [...(report.signature?.evidence ?? []), ...(report.notarization?.evidence ?? [])]) {
    const actual = await fileDigest(path.join(bundleDir, ref.path));
    if (actual.sha256 !== ref.sha256) throw new Error(`Signature evidence hash mismatch: ${ref.path}`);
  }
  const subject = await fileDigest(path.join(bundleDir, report.subject.path));
  if (subject.sha256 !== report.subject.sha256 || subject.size !== report.subject.size) throw new Error('Subject artifact hash does not match the report');
  for (const artifact of report.additionalArtifacts ?? []) {
    const actual = await fileDigest(path.join(bundleDir, artifact.path));
    if (actual.sha256 !== artifact.sha256 || actual.size !== artifact.size) throw new Error(`Additional artifact hash does not match the report: ${artifact.path}`);
  }

  return { report, manifest, files: [...manifestPaths].sort() };
}
