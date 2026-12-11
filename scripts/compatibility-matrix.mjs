import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateCompatibilityMatrix } from '../packages/contracts/dist/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function verifyEvidence(matrix, evidenceRoot) {
  const errors = [];
  const base = path.resolve(evidenceRoot);
  for (const item of matrix.cases) {
    const refs = [...(item.checks ?? []).flatMap(check => check.evidence), ...(item.signature?.evidence ?? []), ...(item.notarization?.evidence ?? [])];
    for (const ref of refs) {
      const target = path.resolve(base, ref.path);
      const relative = path.relative(base, target);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) { errors.push(`${item.id}: evidence escapes root: ${ref.path}`); continue; }
      try {
        const info = await lstat(target);
        if (!info.isFile() || info.isSymbolicLink()) { errors.push(`${item.id}: evidence is not a regular file: ${ref.path}`); continue; }
        if (path.resolve(await realpath(target)) !== target) { errors.push(`${item.id}: evidence resolves outside root: ${ref.path}`); continue; }
        const actual = sha256(await readFile(target));
        if (actual !== ref.sha256) errors.push(`${item.id}: evidence hash mismatch: ${ref.path}`);
      } catch (error) { errors.push(`${item.id}: evidence unreadable: ${ref.path} (${error instanceof Error ? error.code ?? error.message : error})`); }
    }
  }
  return errors;
}

async function load(file) {
  const value = JSON.parse(await readFile(file, 'utf8'));
  const errors = validateCompatibilityMatrix(value);
  if (errors.length) throw new Error(errors.join('\n'));
  return value;
}

async function main() {
  const [command, file, ...args] = process.argv.slice(2);
  if (!['verify', 'summarize', 'check-release'].includes(command) || !file) throw new Error('Usage: node scripts/compatibility-matrix.mjs <verify|summarize|check-release> <matrix.json> [--evidence-root <dir>] [--commit <sha>]');
  const option = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
  const matrix = await load(path.resolve(file));
  const evidenceRoot = option('--evidence-root') ?? path.join(root, 'artifacts', 'compatibility');
  const errors = await verifyEvidence(matrix, evidenceRoot);
  const commit = option('--commit');
  if (command === 'check-release' && !commit) errors.push('check-release requires --commit');
  if (commit && matrix.commit !== commit) errors.push(`Matrix commit ${matrix.commit} does not match candidate ${commit}`);
  if (command === 'check-release') {
    if (matrix.cases.some(item => item.signature?.status === 'INVALID')) errors.push('INVALID signature blocks release');
    for (const id of ['desktop-windows-x64','platform-ubuntu-x64','platform-macos-arm64']) {
      const item = matrix.cases.find(entry => entry.id === id);
      if (!item || item.status !== 'VERIFIED') errors.push(`Release requires VERIFIED compatibility case: ${id}`);
    }
  }
  if (errors.length) throw new Error(errors.join('\n'));
  if (command === 'summarize') console.log(JSON.stringify({ schemaVersion: matrix.schemaVersion, commit: matrix.commit, summary: matrix.summary, signatures: matrix.signatures }, null, 2));
  else console.log(JSON.stringify({ ok: true, command, cases: matrix.cases.length, summary: matrix.summary, signatures: matrix.signatures }, null, 2));
}

main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
