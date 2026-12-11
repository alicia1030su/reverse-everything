import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CASE_PLATFORM, PLATFORM_CASE, REQUIRED_CASES, bundleDirectory, bundleRelativePath,
  buildManifest, isSafeRelative, sha256, validateAuthorization, validateReport, verifyBundle,
} from '../../scripts/lib/candidate-evidence.mjs';
import { assertCaseForPlatform } from '../../scripts/collect-candidate-evidence.mjs';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const COMMIT = 'a'.repeat(40);
const RUN = 'run-123';
const UBU = 'platform-ubuntu-x64';
const WIN = 'desktop-windows-x64';

async function fixture(caseId = UBU) {
  const root = await mkdtemp(path.join(os.tmpdir(), 're-candidate-evidence-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bundle = bundleDirectory(root, COMMIT, RUN, caseId);
  await mkdir(bundle, { recursive: true });
  return { root, bundle };
}

function report(caseId = UBU) {
  const ids = ['build', 'typecheck', 'lint', 'test', 'docs', 'package', 'subject-artifact', 'platform-smoke'];
  if (caseId !== UBU) ids.push('desktop-runtime', 'signature-status');
  return {
    schemaVersion: 1,
    commit: COMMIT,
    runId: RUN,
    caseId,
    platform: CASE_PLATFORM[caseId],
    arch: caseId === 'platform-macos-arm64' ? 'arm64' : 'x64',
    runner: 'test-runner',
    nodeVersion: 'v22.0.0',
    startedAt: '2026-12-11T00:00:00.000Z',
    finishedAt: '2026-12-11T00:10:00.000Z',
    checks: ids.map(id => ({
      id, required: true, result: 'PASSED', steps: [`run ${id}`],
      evidence: [{ path: `${id}.log`, sha256: sha256(Buffer.from(`${id} ok`)), kind: id === 'test' ? 'test-result' : 'log' }],
      exitCode: 0, durationMs: 1,
    })),
    subject: { path: 'subject/subject.tgz', sha256: sha256(Buffer.from('subject bytes')), size: 13 },
    allPassed: true,
    collectionStatus: 'COMPLETED',
    platformAcceptance: 'PASSED',
    releaseGate: 'NOT_EVALUATED',
    limitations: ['collection is not the release gate'],
  };
}

async function completeBundle(caseId = UBU) {
  const context = await fixture(caseId);
  const value = report(caseId);
  await mkdir(path.join(context.bundle, 'subject'), { recursive: true });
  for (const check of value.checks) {
    const ref = check.evidence[0]!;
    await writeFile(path.join(context.bundle, ref.path), `${check.id} ok`);
  }
  await writeFile(path.join(context.bundle, value.subject.path), 'subject bytes');
  await writeFile(path.join(context.bundle, 'candidate-report.json'), `${JSON.stringify(value, null, 2)}\n`);
  const manifest = await buildManifest(context.bundle, { commit: COMMIT, runId: RUN, caseId });
  await writeFile(path.join(context.bundle, 'evidence-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const manifestHash = sha256(await readFile(path.join(context.bundle, 'evidence-manifest.json')));
  const lines = [...manifest.files.map(file => `${file.sha256}  ${file.path}`), `${manifestHash}  evidence-manifest.json`].sort();
  await writeFile(path.join(context.bundle, 'SHA256SUMS.txt'), `${lines.join('\n')}\n`);
  return { ...context, value, manifest };
}

describe('candidate evidence layout', () => {
  it('isolates platforms, runs and commits so identical filenames cannot collide', () => {
    const ubuntu = bundleDirectory('evidence', COMMIT, RUN, UBU);
    const windows = bundleDirectory('evidence', COMMIT, RUN, WIN);
    const otherRun = bundleDirectory('evidence', COMMIT, 'run-456', UBU);
    const otherCommit = bundleDirectory('evidence', 'b'.repeat(40), RUN, UBU);
    expect(ubuntu).not.toBe(windows);
    expect(ubuntu).not.toBe(otherRun);
    expect(ubuntu).not.toBe(otherCommit);
    expect(path.basename(ubuntu)).toBe(UBU);
    expect(path.basename(windows)).toBe(WIN);
  });

  it('maps every required platform case to exactly one runner platform', () => {
    expect(Object.keys(PLATFORM_CASE).sort()).toEqual(['darwin', 'linux', 'win32']);
    expect([...REQUIRED_CASES].sort()).toEqual([UBU, WIN, 'platform-macos-arm64'].sort());
    for (const [platform, caseId] of Object.entries(PLATFORM_CASE)) expect(CASE_PLATFORM[caseId]).toBe(platform);
  });

  it('accepts the case produced by each runner platform and rejects a mismatched case', () => {
    for (const [platform, caseId] of Object.entries(PLATFORM_CASE)) expect(() => assertCaseForPlatform(platform, caseId)).not.toThrow();
    expect(() => assertCaseForPlatform('linux', WIN)).toThrow(/cannot collect evidence/i);
    expect(() => assertCaseForPlatform('win32', UBU)).toThrow(/cannot collect evidence/i);
  });

  it('rejects unsafe relative evidence paths', () => {
    expect(isSafeRelative('subject/file.tgz')).toBe(true);
    expect(isSafeRelative('../escape')).toBe(false);
    expect(isSafeRelative('/absolute')).toBe(false);
    expect(isSafeRelative('a\\b')).toBe(false);
    expect(isSafeRelative('a//b')).toBe(false);
  });

  it('prefixes matrix evidence paths with the full bundle identity', () => {
    expect(bundleRelativePath(COMMIT, RUN, UBU, 'build.log'))
      .toBe(`candidate-${COMMIT}/run-${RUN}/${UBU}/build.log`);
  });
});

describe('candidate evidence verification', () => {
  it('verifies a complete bundle and is idempotent', async () => {
    const { bundle, value } = await completeBundle();
    const first = await verifyBundle(bundle, { commit: COMMIT, runId: RUN, caseId: UBU });
    const second = await verifyBundle(bundle, { commit: COMMIT, runId: RUN, caseId: UBU });
    expect(first.report.allPassed).toBe(true);
    expect(second.files).toEqual(first.files);
    // The exact subject artifact must be covered by both the manifest and SHA256SUMS.
    expect(first.files).toContain('subject/subject.tgz');
    const sums = await readFile(path.join(bundle, 'SHA256SUMS.txt'), 'utf8');
    expect(sums).toContain(value.subject.sha256 + '  subject/subject.tgz');
  });

  it('rejects a missing evidence file', async () => {
    const { bundle } = await completeBundle();
    await rm(path.join(bundle, 'build.log'));
    await expect(verifyBundle(bundle, { commit: COMMIT, runId: RUN, caseId: UBU })).rejects.toThrow(/missing|not covered/i);
  });

  it('rejects a hash mismatch', async () => {
    const { bundle } = await completeBundle();
    await writeFile(path.join(bundle, 'build.log'), 'tampered');
    await expect(verifyBundle(bundle, { commit: COMMIT, runId: RUN, caseId: UBU })).rejects.toThrow(/hash mismatch/i);
  });

  it('rejects evidence from the wrong platform', async () => {
    const { bundle } = await completeBundle();
    await expect(verifyBundle(bundle, { commit: COMMIT, runId: RUN, caseId: WIN })).rejects.toThrow(/caseId|platform/i);
  });

  it('rejects evidence from the wrong commit', async () => {
    const { bundle } = await completeBundle();
    await expect(verifyBundle(bundle, { commit: 'b'.repeat(40), runId: RUN, caseId: UBU })).rejects.toThrow(/commit/i);
  });

  it('rejects evidence from the wrong run', async () => {
    const { bundle } = await completeBundle();
    await expect(verifyBundle(bundle, { commit: COMMIT, runId: 'run-other', caseId: UBU })).rejects.toThrow(/runId/i);
  });

  it('rejects an incomplete report instead of inferring a missing result', async () => {
    const { bundle, value } = await completeBundle();
    const incomplete = { ...value, checks: value.checks.filter(check => check.id !== 'test') };
    await writeFile(path.join(bundle, 'candidate-report.json'), `${JSON.stringify(incomplete)}\n`);
    await expect(verifyBundle(bundle, { commit: COMMIT, runId: RUN, caseId: UBU })).rejects.toThrow(/missing required check test|Invalid candidate report/i);
  });

  it('rejects a manifest that omits a file', async () => {
    const { bundle, manifest } = await completeBundle();
    manifest.files = manifest.files.filter(file => file.path !== 'build.log');
    await writeFile(path.join(bundle, 'evidence-manifest.json'), `${JSON.stringify(manifest)}\n`);
    await expect(verifyBundle(bundle, { commit: COMMIT, runId: RUN, caseId: UBU })).rejects.toThrow(/not covered|missing/i);
  });

  it('rejects duplicate manifest paths', async () => {
    const { bundle, manifest } = await completeBundle();
    manifest.files.push(manifest.files[0]);
    await writeFile(path.join(bundle, 'evidence-manifest.json'), `${JSON.stringify(manifest)}\n`);
    await expect(verifyBundle(bundle, { commit: COMMIT, runId: RUN, caseId: UBU })).rejects.toThrow(/duplicate/i);
  });

  it('keeps same-named files from two platforms independent', async () => {
    const ubuntu = await completeBundle(UBU);
    const windows = await completeBundle(WIN);
    await writeFile(path.join(windows.bundle, 'build.log'), 'windows build ok');
    const windowsReport = report(WIN);
    windowsReport.checks[0]!.evidence[0]!.sha256 = sha256(Buffer.from('windows build ok'));
    await writeFile(path.join(windows.bundle, 'candidate-report.json'), `${JSON.stringify(windowsReport)}\n`);
    const windowsManifest = await buildManifest(windows.bundle, { commit: COMMIT, runId: RUN, caseId: WIN });
    await writeFile(path.join(windows.bundle, 'evidence-manifest.json'), `${JSON.stringify(windowsManifest)}\n`);
    const manifestHash = sha256(await readFile(path.join(windows.bundle, 'evidence-manifest.json')));
    await writeFile(path.join(windows.bundle, 'SHA256SUMS.txt'), `${[...windowsManifest.files.map(file => `${file.sha256}  ${file.path}`), `${manifestHash}  evidence-manifest.json`].sort().join('\n')}\n`);
    await expect(verifyBundle(ubuntu.bundle, { commit: COMMIT, runId: RUN, caseId: UBU })).resolves.toBeTruthy();
    await expect(verifyBundle(windows.bundle, { commit: COMMIT, runId: RUN, caseId: WIN })).resolves.toBeTruthy();
    expect(await readFile(path.join(ubuntu.bundle, 'build.log'), 'utf8')).toBe('build ok');
    expect(await readFile(path.join(windows.bundle, 'build.log'), 'utf8')).toBe('windows build ok');
  });
});

describe('release authorization validation', () => {
  const valid = () => ({
    id: '710e42f1-2d45-4ccf-914f-e758405bdd08',
    target: 'owned-build-artifact:reverse-everything/v0.0.10',
    scope: ['owned-build-artifact'],
    allowedOperations: ['read-target', 'execute-analyzer'],
    expiresAt: '2027-12-06T00:00:00.000Z',
    revokedAt: null,
    provenance: { source: 'user-message', identityVerification: 'not-performed', signature: null },
  });

  it('accepts the real owner authorization record', async () => {
    const record = JSON.parse(await readFile('docs/api/authorizations/v0.0.10.json', 'utf8'));
    expect(validateAuthorization(record)).toEqual([]);
  });

  it('rejects a pending id, expired grant, revocation or forged signature', () => {
    expect(validateAuthorization({ ...valid(), id: 'pending-release-evidence' }).join(' ')).toMatch(/UUID/);
    expect(validateAuthorization({ ...valid(), expiresAt: '2000-01-01T00:00:00.000Z' }).join(' ')).toMatch(/future/);
    expect(validateAuthorization({ ...valid(), revokedAt: new Date().toISOString() }).join(' ')).toMatch(/revoked/);
    expect(validateAuthorization({ ...valid(), provenance: { source: 'user-message', identityVerification: 'not-performed', signature: 'fake' } }).join(' ')).toMatch(/signature/);
  });
});

describe('candidate report validation', () => {
  it('rejects a PASSED check without evidence', () => {
    const value = report();
    value.checks[0]!.evidence = [];
    expect(validateReport(value, { commit: COMMIT, runId: RUN, caseId: UBU }).join(' ')).toMatch(/without evidence/i);
  });

  it('rejects allPassed when a required check failed', () => {
    const value = report();
    value.checks[0]!.result = 'FAILED';
    expect(validateReport(value, { commit: COMMIT, runId: RUN, caseId: UBU }).join(' ')).toMatch(/disagrees/i);
  });

  it('rejects a placeholder subject hash', () => {
    const value = report();
    value.subject.sha256 = '0'.repeat(64);
    expect(validateReport(value, { commit: COMMIT, runId: RUN, caseId: UBU }).join(' ')).toMatch(/subject/i);
  });

  it('rejects a report that conflates collection, platform acceptance and the release gate', () => {
    const value = report();
    value.platformAcceptance = 'FAILED';
    expect(validateReport(value, { commit: COMMIT, runId: RUN, caseId: UBU }).join(' ')).toMatch(/platformAcceptance disagrees/i);
    value.platformAcceptance = 'PASSED';
    value.releaseGate = 'PASSED';
    expect(validateReport(value, { commit: COMMIT, runId: RUN, caseId: UBU }).join(' ')).toMatch(/release gate/i);
  });

  it('rejects the wrong architecture for a platform case', () => {
    const value = report('platform-macos-arm64');
    value.arch = 'x64';
    expect(validateReport(value, { commit: COMMIT, runId: RUN, caseId: 'platform-macos-arm64' }).join(' ')).toMatch(/arch/i);
  });

  it('requires the platform-specific smoke check', () => {
    const value = report();
    value.checks = value.checks.filter(check => check.id !== 'platform-smoke');
    expect(validateReport(value, { commit: COMMIT, runId: RUN, caseId: UBU }).join(' ')).toMatch(/missing required check platform-smoke/i);
  });

  it('verifies an additional accepted artifact when one is declared', async () => {
    const { bundle, value } = await completeBundle(WIN);
    value.additionalArtifacts = [{ path: 'additional-artifacts/portable.zip', sha256: sha256(Buffer.from('portable')), size: 8, role: 'windows-portable' }];
    await mkdir(path.join(bundle, 'additional-artifacts'), { recursive: true });
    await writeFile(path.join(bundle, 'additional-artifacts/portable.zip'), 'portable');
    await writeFile(path.join(bundle, 'candidate-report.json'), `${JSON.stringify(value)}\n`);
    const manifest = await buildManifest(bundle, { commit: COMMIT, runId: RUN, caseId: WIN });
    await writeFile(path.join(bundle, 'evidence-manifest.json'), `${JSON.stringify(manifest)}\n`);
    const manifestHash = sha256(await readFile(path.join(bundle, 'evidence-manifest.json')));
    const lines = [...manifest.files.map(file => `${file.sha256}  ${file.path}`), `${manifestHash}  evidence-manifest.json`].sort();
    await writeFile(path.join(bundle, 'SHA256SUMS.txt'), `${lines.join('\n')}\n`);
    await expect(verifyBundle(bundle, { commit: COMMIT, runId: RUN, caseId: WIN })).resolves.toBeTruthy();
    await writeFile(path.join(bundle, 'additional-artifacts/portable.zip'), 'tampered');
    await expect(verifyBundle(bundle, { commit: COMMIT, runId: RUN, caseId: WIN })).rejects.toThrow(/hash mismatch/i);
  });

  it('validates notarization evidence and requires its matching check', () => {
    const mac = 'platform-macos-arm64';
    const value = report(mac);
    const evidence = [{ path: 'notarization-assessment.log', sha256: sha256(Buffer.from('accepted')), kind: 'notarization-output' }];
    value.notarization = { status: 'VERIFIED', assessment: 'ACCEPTED', stapled: false, ticketId: null, evidence };
    value.checks.push({ id: 'notarization-status', required: true, result: 'PASSED', steps: ['assess'], evidence, exitCode: 0, durationMs: 1 });
    expect(validateReport(value, { commit: COMMIT, runId: RUN, caseId: mac })).toEqual([]);
    const missing = structuredClone(value);
    missing.checks = missing.checks.filter(check => check.id !== 'notarization-status');
    expect(validateReport(missing, { commit: COMMIT, runId: RUN, caseId: mac }).join(' ')).toMatch(/missing required check notarization-status/);
    const wrongKind = structuredClone(value);
    wrongKind.notarization!.evidence[0]!.kind = 'log';
    expect(validateReport(wrongKind, { commit: COMMIT, runId: RUN, caseId: mac }).join(' ')).toMatch(/report\.notarization\.evidence contains an invalid reference/);
  });
});
