#!/usr/bin/env node
/**
 * Collect candidate-bound compatibility evidence for one platform.
 *
 * The command writes a self-contained, hash-verified bundle:
 *
 *   artifacts/compatibility/candidate-<commit>/run-<runId>/<caseId>/
 *
 * It records four distinct facts and never conflates them:
 *   collectionStatus   - did every requested check run to completion?
 *   check results      - did each individual command exit zero?
 *   platformAcceptance - did every required check pass on this runner?
 *   releaseGate        - always NOT_EVALUATED here; the release workflow evaluates it later.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, readdir, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CASE_PLATFORM, PLATFORM_CASE, bundleDirectory, buildManifest, sha256, verifyBundle,
} from './lib/candidate-evidence.mjs';
import { classifyCodesign, classifyNotarization } from './lib/macos-signature.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Resolve npm without a shell so Windows `.cmd` shims cannot re-parse arguments. */
async function resolveNpm() {
  const dir = path.dirname(process.execPath);
  for (const candidate of [
    path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(dir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]) {
    try { await readFile(candidate); return { command: process.execPath, prefix: [candidate] }; } catch { /* try next */ }
  }
  return { command: 'npm', prefix: [] };
}

const NPM = await resolveNpm();

function run(command, args, options = {}) {
  return new Promise(resolve => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? root,
      env: { ...process.env, ...(options.env ?? {}) },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    let output = '';
    const collect = chunk => { output = (output + chunk.toString()).slice(-4 * 1024 * 1024); };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      resolve({ code: null, output: `${output}\n[timed out after ${options.timeoutMs ?? 1_800_000} ms]` });
    }, options.timeoutMs ?? 1_800_000);
    timer.unref();
    child.once('error', error => { clearTimeout(timer); resolve({ code: null, output: `${output}\n[spawn failed: ${error.message}]` }); });
    child.once('close', code => { clearTimeout(timer); resolve({ code, output }); });
  });
}

function stepsForPlatform(platform) {
  const steps = [
    { id: 'build', args: ['run', 'build'], kind: 'log' },
    { id: 'typecheck', args: ['run', 'typecheck'], kind: 'log' },
    { id: 'lint', args: ['run', 'lint', '--', '--quiet'], kind: 'log' },
    { id: 'docs', args: ['run', 'docs:check'], kind: 'log' },
  ];
  // The full suite contains Linux/Windows-specific backup, worker and process-group cases that
  // are not applicable on macOS. Run the same macOS compatibility smoke subset as ci.yml and
  // state the scope explicitly instead of claiming a full-suite pass.
  const testArgs = platform === 'darwin'
    ? ['test', 'tests/unit/compatibility-matrix.test.ts', 'tests/integration/compatibility-api.test.ts', 'tests/unit/program-ir.test.ts', 'tests/unit/candidate-evidence.test.ts']
    : ['test'];
  steps.splice(3, 0, { id: 'test', args: testArgs, kind: 'test-result' });
  return steps;
}

async function findFiles(dir, predicate, limit = 1000) {
  const results = [];
  async function walk(current, depth = 0) {
    if (depth > 8 || results.length >= limit) return;
    let entries;
    try { entries = await readdir(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (results.length >= limit) return;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile() && predicate(full, entry.name)) results.push(full);
    }
  }
  await walk(dir);
  return results.sort();
}

async function platformPackage(platform) {
  if (platform === 'linux') {
    return { label: 'npm run package:server', command: NPM.command, args: [...NPM.prefix, 'run', 'package:server'] };
  }
  if (platform === 'win32') {
    return { label: 'npm run dist -w @reverse/desktop', command: NPM.command, args: [...NPM.prefix, 'run', 'dist', '-w', '@reverse/desktop'] };
  }
  if (platform === 'darwin') {
    // The runner is x64 and node_modules/electron/dist is therefore x64. Download the exact
    // arm64 Electron artifact, verify it against the installed checksums, and point electron-builder
    // at it so the accepted zip really contains an arm64 executable.
    const desktopPackage = JSON.parse(await readFile(path.join(root, 'apps', 'desktop', 'package.json'), 'utf8'));
    const electronVersion = desktopPackage.devDependencies?.electron;
    if (typeof electronVersion !== 'string') throw new Error('Electron version is missing from apps/desktop/package.json');
    const electronDist = path.join(root, 'dist', 'electron-arm64');
    const marker = path.join(electronDist, 'Electron.app', 'Contents', 'MacOS', 'Electron');
    if (!existsSync(marker)) {
      const zip = path.join(root, 'dist', `electron-v${electronVersion}-darwin-arm64.zip`);
      const url = `https://github.com/electron/electron/releases/download/v${electronVersion}/electron-v${electronVersion}-darwin-arm64.zip`;
      const download = await run('curl', ['-L', '--fail', '-o', zip, url], { timeoutMs: 600_000 });
      if (download.code !== 0) throw new Error(`arm64 Electron download failed: ${download.output.slice(-500)}`);
      const checksums = JSON.parse(await readFile(path.join(root, 'node_modules', 'electron', 'checksums.json'), 'utf8'));
      const expected = checksums[`electron-v${electronVersion}-darwin-arm64.zip`];
      const actual = sha256(await readFile(zip));
      if (typeof expected !== 'string' || actual !== expected) throw new Error('arm64 Electron checksum mismatch');
      const extract = await run('unzip', ['-q', zip, '-d', electronDist], { timeoutMs: 600_000 });
      if (extract.code !== 0 || !existsSync(marker)) throw new Error('arm64 Electron extraction failed');
    }
    if (process.env.RE_MACOS_SIGN === 'true') {
      return {
        label: 'scripts/package-macos-signed.mjs (Developer ID signing and notarization, arm64 Electron)',
        command: process.execPath,
        args: [path.join(root, 'scripts', 'package-macos-signed.mjs')],
        cwd: root,
      };
    }
    return {
      label: 'electron-builder --mac --arm64 --zip (unsigned, arm64 Electron)',
      command: process.execPath,
      args: [path.join(root, 'node_modules', 'electron-builder', 'cli.js'), '--mac', 'zip', '--arm64', '--publish', 'never', `--config.electronDist=${electronDist}`],
      cwd: path.join(root, 'apps', 'desktop'),
    };
  }
  throw new Error(`No packaging command for ${platform}`);
}

async function findSubject(platform) {
  if (platform === 'linux') {
    const files = await findFiles(path.join(root, 'dist', 'release'), file => file.endsWith('.tar.gz') && /server/i.test(path.basename(file)));
    return files[0];
  }
  if (platform === 'win32') {
    const files = await findFiles(path.join(root, 'dist', 'desktop'), file => file.endsWith('.exe'));
    return files.find(file => /setup/i.test(path.basename(file))) ?? files[0];
  }
  if (platform === 'darwin') {
    const files = await findFiles(path.join(root, 'dist'), file => file.endsWith('.zip') && /reverse/i.test(path.basename(file)));
    return files[0];
  }
  return undefined;
}

function powershellQuote(value) {
  return `'${value.replace(/'/g, "''")}'`;
}

async function signatureProbe(platform, subject, bundle) {
  if (platform === 'win32') {
    const script = `$s=Get-AuthenticodeSignature -FilePath ${powershellQuote(subject)};[pscustomobject]@{status=[string]$s.Status;message=[string]$s.StatusMessage;signer=[string]$s.SignerCertificate.Subject}|ConvertTo-Json -Compress`;
    const result = await run('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Import-Module Microsoft.PowerShell.Security; ' + script], { timeoutMs: 120_000 });
    const file = 'signature-output.txt';
    const body = `# exit: ${result.code}\n${result.output}\n`;
    await writeFile(path.join(bundle, file), body);
    let parsed;
    try { parsed = JSON.parse(result.output.trim()); } catch { parsed = undefined; }
    const status = String(parsed?.status ?? '').toLowerCase();
    const signatureStatus = status === 'valid' ? 'SIGNED_AND_VALID' : ['notsigned', 'unknown'].includes(status) ? 'UNSIGNED' : 'INVALID';
    return {
      signature: {
        status: signatureStatus,
        verificationStatus: result.code === 0 && signatureStatus !== 'INVALID' ? 'VERIFIED' : 'BLOCKED',
        ...(parsed?.signer ? { signer: String(parsed.signer) } : {}),
        evidence: [{ path: file, sha256: sha256(Buffer.from(body)), kind: 'signature-output' }],
        limitations: signatureStatus === 'SIGNED_AND_VALID' ? [] : [`Authenticode status is ${status || 'unknown'}; the artifact is not treated as signed`],
      },
      notarization: undefined,
    };
  }
  if (platform === 'darwin') {
    // electron-builder removes the unpacked .app after producing the zip, so extract the exact
    // subject archive into a temporary directory and verify that app rather than a rebuild.
    const temporary = await mkdtemp(path.join(os.tmpdir(), 're-v010-sign-'));
    try {
      const extracted = await run('/usr/bin/ditto', ['-x', '-k', subject, temporary], { timeoutMs: 120_000 });
      if (extracted.code !== 0) throw new Error(`Could not extract the macOS subject archive: ${extracted.output.slice(-500)}`);
      const entries = await readdir(temporary, { withFileTypes: true });
      const appEntry = entries.find(entry => entry.isDirectory() && entry.name.endsWith('.app') && /reverse/i.test(entry.name));
      const app = appEntry ? path.join(temporary, appEntry.name) : undefined;
      if (!app) throw new Error('macOS .app bundle was not found in the subject archive');
      const result = await run('/usr/bin/codesign', ['-dv', '--verbose=4', app], { timeoutMs: 120_000 });
      const file = 'signature-output.txt';
      const body = `# exit: ${result.code}\n${result.output}\n`;
      await writeFile(path.join(bundle, file), body);
      const displayStatus = classifyCodesign(result.output, result.code);
      if (displayStatus === 'UNSIGNED') {
        return {
          signature: {
            status: 'UNSIGNED', verificationStatus: 'VERIFIED',
            evidence: [{ path: file, sha256: sha256(Buffer.from(body)), kind: 'signature-output' }],
            limitations: ['codesign reports the app as unsigned; it is not notarized and Gatekeeper may block it'],
          },
          notarization: undefined,
        };
      }
      if (displayStatus === 'INVALID') {
        return {
          signature: {
            status: 'INVALID', verificationStatus: 'BLOCKED',
            evidence: [{ path: file, sha256: sha256(Buffer.from(body)), kind: 'signature-output' }],
            limitations: ['codesign could not read a valid signature status'],
          },
          notarization: undefined,
        };
      }
      const verify = await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { timeoutMs: 120_000 });
      const verifyBody = `# codesign --verify\n# exit: ${verify.code}\n\n${verify.output}\n`;
      await writeFile(path.join(bundle, 'signature-verify.log'), verifyBody);
      const verified = verify.code === 0;
      const authority = result.output.split(/\r?\n/).find(line => /^Authority=/i.test(line))?.slice('Authority='.length);
      const signature = {
        status: verified ? 'SIGNED_AND_VALID' : 'INVALID',
        verificationStatus: verified ? 'VERIFIED' : 'BLOCKED',
        ...(verified ? { signer: authority || 'not-captured (codesign verified)' } : {}),
        evidence: [
          { path: file, sha256: sha256(Buffer.from(body)), kind: 'signature-output' },
          { path: 'signature-verify.log', sha256: sha256(Buffer.from(verifyBody)), kind: 'signature-output' },
        ],
        limitations: verified ? [] : ['codesign signature verification failed'],
      };
      if (!verified) return { signature, notarization: undefined };

      const assessment = await run('/usr/bin/spctl', ['--assess', '--type', 'execution', '--verbose=4', app], { timeoutMs: 120_000 });
      const assessmentBody = `# spctl --assess --type execution\n# exit: ${assessment.code}\n\n${assessment.output}\n`;
      await writeFile(path.join(bundle, 'notarization-assessment.log'), assessmentBody);
      const staple = await run('/usr/bin/xcrun', ['stapler', 'validate', app], { timeoutMs: 120_000 });
      const stapleBody = `# xcrun stapler validate\n# exit: ${staple.code}\n\n${staple.output}\n`;
      await writeFile(path.join(bundle, 'notarization-staple.log'), stapleBody);
      const classification = classifyNotarization(assessment.output, assessment.code);
      const notarization = {
        status: classification.status,
        assessment: classification.assessment,
        stapled: staple.code === 0,
        ticketId: null,
        ...(classification.reasonCode ? { reasonCode: classification.reasonCode } : {}),
        evidence: [
          { path: 'notarization-assessment.log', sha256: sha256(Buffer.from(assessmentBody)), kind: 'notarization-output' },
          { path: 'notarization-staple.log', sha256: sha256(Buffer.from(stapleBody)), kind: 'notarization-output' },
        ],
      };
      const notarizationLimitations = classification.status === 'VERIFIED'
        ? ['Gatekeeper accepted the signed app; ticket stapling status is recorded separately']
        : [`macOS notarization is ${classification.status.toLowerCase()} (${classification.reasonCode ?? classification.assessment})`];
      return { signature: { ...signature, limitations: notarizationLimitations }, notarization };
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
  return undefined;
}

async function runPlatformSmoke(platform, artifact, bundle) {
  if (platform === 'linux') {
    const release = path.join(root, 'dist', 'release');
    const cli = (await findFiles(release, file => file.endsWith('.tgz') && /reverse-everything-cli/i.test(path.basename(file))))[0];
    const server = (await findFiles(release, file => file.endsWith('.tar.gz') && /server/i.test(path.basename(file))))[0];
    const skill = (await findFiles(release, file => file.endsWith('.zip') && /reverse-everything-skill/i.test(path.basename(file))))[0];
    if (!cli || !server || !skill) throw new Error('Linux smoke packages are incomplete');
    const result = await run('bash', [path.join(root, 'scripts', 'smoke-linux-candidate.sh'), cli, server, skill], { timeoutMs: 1_800_000 });
    const file = 'platform-smoke.log';
    const body = `# platform-smoke\n# command: clean CLI/server/Skill install\n# exit: ${result.code}\n\n${result.output}\n`;
    await writeFile(path.join(bundle, file), body);
    return { result, evidence: [{ path: file, sha256: sha256(Buffer.from(body)), kind: 'log' }] };
  }
  if (platform === 'win32') {
    const desktop = path.join(root, 'dist', 'desktop');
    const setup = (await findFiles(desktop, file => file.endsWith('.exe') && /setup/i.test(path.basename(file))))[0];
    const zip = (await findFiles(desktop, file => file.endsWith('.zip')))[0];
    if (!setup || !zip) throw new Error('Windows setup/portable artifacts are incomplete');
    const version = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version;
    const script = path.join(root, 'scripts', 'smoke-windows-desktop.ps1');
    const result = await run('pwsh.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Installer', setup, '-PortableZip', zip, '-Version', version, '-OutputDir', bundle], { timeoutMs: 1_800_000 });
    const file = 'platform-smoke.log';
    const body = `# platform-smoke\n# command: windows install and portable smoke\n# exit: ${result.code}\n\n${result.output}\n`;
    await writeFile(path.join(bundle, file), body);
    const evidence = [{ path: file, sha256: sha256(Buffer.from(body)), kind: 'log' }];
    for (const name of ['windows-install-smoke.json', 'windows-portable-smoke.json']) {
      const output = path.join(bundle, name);
      try {
        const bytes = await readFile(output);
        evidence.push({ path: name, sha256: sha256(bytes), kind: 'report' });
      } catch { /* reported as missing by bundle verification */ }
    }
    return { result, evidence };
  }
  if (platform === 'darwin') {
    const result = await run('bash', [path.join(root, 'scripts', 'smoke-macos-candidate.sh'), artifact], { timeoutMs: 600_000 });
    const file = 'platform-smoke.log';
    const body = `# platform-smoke\n# command: macOS archive/app/arm64 smoke\n# exit: ${result.code}\n\n${result.output}\n`;
    await writeFile(path.join(bundle, file), body);
    return { result, evidence: [{ path: file, sha256: sha256(Buffer.from(body)), kind: 'log' }] };
  }
  throw new Error(`No platform smoke for ${platform}`);
}

export function assertCaseForPlatform(platform, caseId) {
  if (!(caseId in CASE_PLATFORM) || CASE_PLATFORM[caseId] !== platform) {
    throw new Error(`This runner is ${platform}; it cannot collect evidence for ${caseId}`);
  }
}

export async function main() {
  const [commit, runIdInput, caseIdInput] = process.argv.slice(2);
  if (!commit || !/^[0-9a-f]{40}$/i.test(commit)) {
    console.error('Usage: node scripts/collect-candidate-evidence.mjs <commit> [run-id] [case-id]');
    process.exitCode = 1;
    return;
  }
  const platform = process.platform;
  const caseId = caseIdInput ?? PLATFORM_CASE[platform];
  try {
    assertCaseForPlatform(platform, caseId);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  const runId = runIdInput || process.env.GITHUB_RUN_ID || `local-${Date.now()}`;
  const bundle = bundleDirectory(path.join(root, 'artifacts', 'compatibility'), commit, runId, caseId);
  await mkdir(bundle, { recursive: true });

  const startedAt = new Date().toISOString();
  const checks = [];
  const limitations = [
    'Evidence collection success, individual check results, platform acceptance and the release gate are distinct facts.',
    'A passing build or test does not by itself prove compatibility, authenticity or release readiness.',
  ];
  const subjectArch = platform === 'darwin' ? 'arm64' : process.arch;
  if (platform === 'darwin') {
    limitations.push('macOS ran the compatibility/Program IR smoke subset used by ci.yml; the full Linux/Windows-specific suite is not claimed on macOS.');
    if (process.arch !== 'arm64') limitations.push('The macOS arm64 artifact was cross-built on an x64 runner; native arm64 execution was not performed.');
  }
  const addCheck = (id, label, result, output, kind = 'log', extra = {}) => {
    const file = `${id}.log`;
    const body = `# ${id}\n# command: ${label}\n# commit: ${commit}\n# runId: ${runId}\n# exit: ${result.code ?? 'n/a'}\n\n${output}\n`;
    return { id, required: true, result, steps: [label], evidence: [{ path: file, sha256: sha256(Buffer.from(body)), kind }], exitCode: result.code ?? null, ...extra };
  };

  for (const step of stepsForPlatform(platform)) {
    const began = Date.now();
    const result = await run(NPM.command, [...NPM.prefix, ...step.args], { timeoutMs: 1_800_000 });
    const check = addCheck(step.id, `npm ${step.args.join(' ')}`, result.code === 0 ? 'PASSED' : 'FAILED', result.output, step.kind, { durationMs: Date.now() - began });
    const body = `# ${step.id}\n# command: npm ${step.args.join(' ')}\n# commit: ${commit}\n# runId: ${runId}\n# exit: ${result.code}\n# durationMs: ${check.durationMs}\n\n${result.output}\n`;
    await writeFile(path.join(bundle, `${step.id}.log`), body);
    check.evidence[0].sha256 = sha256(Buffer.from(body));
    checks.push(check);
    console.error(`${step.id}: ${check.result}`);
  }

  // Build the exact platform artifact that the case verifies. Its bytes are copied into the
  // bundle so the matrix subject hash can never refer to a different local rebuild.
  if (platform !== 'linux') {
    const runtimeResult = await run(process.execPath, [path.join(root, 'scripts', 'package-runtime.mjs')], { timeoutMs: 1_800_000 });
    const runtimeBody = `# desktop-runtime\n# command: node scripts/package-runtime.mjs\n# commit: ${commit}\n# runId: ${runId}\n# exit: ${runtimeResult.code}\n\n${runtimeResult.output}\n`;
    await writeFile(path.join(bundle, 'desktop-runtime.log'), runtimeBody);
    checks.push({
      id: 'desktop-runtime', required: true, result: runtimeResult.code === 0 ? 'PASSED' : 'FAILED',
      steps: ['node scripts/package-runtime.mjs'], evidence: [{ path: 'desktop-runtime.log', sha256: sha256(Buffer.from(runtimeBody)), kind: 'log' }],
      exitCode: runtimeResult.code, durationMs: 0,
    });
    console.error(`desktop-runtime: ${runtimeResult.code === 0 ? 'PASSED' : `FAILED (exit ${runtimeResult.code})`}`);
  }
  const pkg = await platformPackage(platform);
  const packageResult = await run(pkg.command, pkg.args, { timeoutMs: 1_800_000, ...(pkg.cwd ? { cwd: pkg.cwd } : {}) });
  const packageBody = `# package\n# command: ${pkg.label}\n# commit: ${commit}\n# runId: ${runId}\n# exit: ${packageResult.code}\n\n${packageResult.output}\n`;
  await writeFile(path.join(bundle, 'package.log'), packageBody);
  checks.push({
    id: 'package', required: true, result: packageResult.code === 0 ? 'PASSED' : 'FAILED',
    steps: [pkg.label], evidence: [{ path: 'package.log', sha256: sha256(Buffer.from(packageBody)), kind: 'log' }],
    exitCode: packageResult.code, durationMs: 0,
  });
  console.error(`package: ${packageResult.code === 0 ? 'PASSED' : `FAILED (exit ${packageResult.code})`}`);

  // The Linux clean-install smoke exercises the exact CLI, server and Skill packages, not the
  // source tree. A package that cannot be installed and started is not an accepted subject.
  if (platform === 'linux') {
    for (const [id, script] of [['package-cli', 'package:cli'], ['package-skill', 'package:skill']]) {
      const extra = await run(NPM.command, [...NPM.prefix, 'run', script], { timeoutMs: 1_800_000 });
      const file = `${id}.log`;
      const body = `# ${id}\n# command: npm run ${script}\n# commit: ${commit}\n# runId: ${runId}\n# exit: ${extra.code}\n\n${extra.output}\n`;
      await writeFile(path.join(bundle, file), body);
      checks.push({
        id, required: true, result: extra.code === 0 ? 'PASSED' : 'FAILED',
        steps: [`npm run ${script}`], evidence: [{ path: file, sha256: sha256(Buffer.from(body)), kind: 'log' }],
        exitCode: extra.code, durationMs: 0,
      });
      console.error(`${id}: ${extra.code === 0 ? 'PASSED' : `FAILED (exit ${extra.code})`}`);
    }
  }

  let subject;
  let signature;
  let notarization;
  const additionalArtifacts = [];
  const artifact = await findSubject(platform);
  if (!artifact) {
    checks.push({ id: 'subject-artifact', required: true, result: 'FAILED', steps: ['Build the platform subject artifact'], evidence: [], exitCode: null, durationMs: 0 });
    checks.push({ id: 'platform-smoke', required: true, result: 'BLOCKED', steps: ['Run the platform-specific smoke against the exact subject'], evidence: [], exitCode: null, durationMs: 0 });
    limitations.push('No platform subject artifact was produced; the subject hash and platform smoke cannot be established.');
  } else {
    const subjectDir = path.join(bundle, 'subject');
    await mkdir(subjectDir, { recursive: true });
    const subjectFile = path.join(subjectDir, path.basename(artifact));
    await cp(artifact, subjectFile);
    const bytes = await readFile(subjectFile);
    subject = { path: `subject/${path.basename(artifact)}`, sha256: sha256(bytes), size: bytes.length };
    checks.push({ id: 'subject-artifact', required: true, result: 'PASSED', steps: ['Build and hash the platform subject artifact'], evidence: [{ path: subject.path, sha256: subject.sha256, kind: 'report' }], exitCode: 0, durationMs: 0 });
    if (platform === 'win32') {
      const portable = (await findFiles(path.join(root, 'dist', 'desktop'), file => file.endsWith('.zip')))[0];
      if (!portable) throw new Error('Windows portable artifact was not produced');
      const extraDir = path.join(bundle, 'additional-artifacts');
      await mkdir(extraDir, { recursive: true });
      const extraFile = path.join(extraDir, path.basename(portable));
      await cp(portable, extraFile);
      const extraBytes = await readFile(extraFile);
      additionalArtifacts.push({ path: `additional-artifacts/${path.basename(portable)}`, sha256: sha256(extraBytes), size: extraBytes.length, role: 'windows-portable' });
    }
    try {
      const probe = await signatureProbe(platform, artifact, bundle);
      signature = probe?.signature;
      notarization = probe?.notarization;
      if (signature) {
        checks.push({
          id: 'signature-status', required: true, result: signature.verificationStatus === 'VERIFIED' ? 'PASSED' : 'FAILED',
          steps: ['Run the platform signature verifier and record the exact status'],
          evidence: signature.evidence, exitCode: 0, durationMs: 0,
        });
        limitations.push(...signature.limitations);
      }
      if (notarization) {
        checks.push({
          id: 'notarization-status', required: true,
          result: notarization.status === 'VERIFIED' ? 'PASSED' : notarization.status === 'BLOCKED' ? 'BLOCKED' : 'FAILED',
          steps: ['Assess the signed app with Gatekeeper and record ticket stapling separately'],
          evidence: notarization.evidence, exitCode: 0, durationMs: 0,
        });
        limitations.push(...(notarization.reasonCode ? [`Notarization reason: ${notarization.reasonCode}`] : []));
      }
    } catch (error) {
      checks.push({ id: 'signature-status', required: true, result: 'BLOCKED', steps: ['Run the platform signature verifier'], evidence: [], exitCode: null, durationMs: 0 });
      limitations.push(`Signature verification is blocked: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (artifact) {
    try {
      const smoke = await runPlatformSmoke(platform, artifact, bundle);
      checks.push({
        id: 'platform-smoke', required: true, result: smoke.result.code === 0 ? 'PASSED' : 'FAILED',
        steps: ['Run the platform-specific clean install/archive smoke against the exact subject'],
        evidence: smoke.evidence, exitCode: smoke.result.code, durationMs: 0,
      });
      console.error(`platform-smoke: ${smoke.result.code === 0 ? 'PASSED' : `FAILED (exit ${smoke.result.code})`}`);
    } catch (error) {
      const file = 'platform-smoke.log';
      const body = `# platform-smoke\n# exit: blocked\n\n${error instanceof Error ? error.stack : String(error)}\n`;
      await writeFile(path.join(bundle, file), body);
      checks.push({
        id: 'platform-smoke', required: true, result: 'BLOCKED', steps: ['Run the platform-specific smoke'],
        evidence: [{ path: file, sha256: sha256(Buffer.from(body)), kind: 'log' }], exitCode: null, durationMs: 0,
      });
      limitations.push(`Platform smoke is blocked: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const finishedAt = new Date().toISOString();
  const allPassed = checks.every(check => check.result === 'PASSED');
  const report = {
    schemaVersion: 1,
    commit,
    runId,
    caseId,
    platform,
    arch: subjectArch,
    runner: process.env.RE_RUNNER || `${os.type()} ${os.release()}`,
    nodeVersion: process.version,
    startedAt,
    finishedAt,
    checks,
    subject,
    ...(additionalArtifacts.length ? { additionalArtifacts } : {}),
    ...(signature ? { signature } : {}),
    ...(notarization ? { notarization } : {}),
    allPassed,
    collectionStatus: 'COMPLETED',
    platformAcceptance: allPassed ? 'PASSED' : 'FAILED',
    releaseGate: 'NOT_EVALUATED',
    limitations: [...new Set(limitations)],
  };
  await writeFile(path.join(bundle, 'candidate-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  const manifest = await buildManifest(bundle, { commit, runId, caseId });
  await writeFile(path.join(bundle, 'evidence-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  const manifestHash = sha256(await readFile(path.join(bundle, 'evidence-manifest.json')));
  const sumLines = [...manifest.files.map(file => `${file.sha256}  ${file.path}`), `${manifestHash}  evidence-manifest.json`].sort();
  await writeFile(path.join(bundle, 'SHA256SUMS.txt'), `${sumLines.join('\n')}\n`);

  // Self-verify before uploading. A bundle that cannot verify locally must not leave the runner.
  await verifyBundle(bundle, { commit, runId, caseId });
  console.log(JSON.stringify({
    ok: allPassed,
    commit,
    runId,
    caseId,
    collectionStatus: report.collectionStatus,
    platformAcceptance: report.platformAcceptance,
    releaseGate: report.releaseGate,
    subject: report.subject,
    checks: checks.map(check => `${check.id}:${check.result}`),
  }, null, 2));
  if (!allPassed) process.exitCode = 1;
}

// Keep the module importable by tests without running collection.
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(error instanceof Error ? error.stack : String(error)); process.exitCode = 1; });
}
