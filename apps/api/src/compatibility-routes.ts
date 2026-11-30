import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { AppError, validateCompatibilityMatrix, type CompatibilityMatrix } from '@reverse/contracts';

export async function loadCompatibilityMatrix(resourceDir: string): Promise<CompatibilityMatrix> {
  const file = path.join(resourceDir, 'docs', 'api', 'compatibility-v0.0.10.json');
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as unknown;
    const errors = validateCompatibilityMatrix(value);
    if (errors.length) throw new Error(errors.join('; '));
    const matrix = value as CompatibilityMatrix;
    const evidenceRoot = path.join(resourceDir, 'artifacts', 'compatibility');
    for (const item of matrix.cases) for (const ref of [...item.checks.flatMap(check => check.evidence), ...(item.signature?.evidence ?? [])]) {
      const target = path.resolve(evidenceRoot, ref.path); const relative = path.relative(evidenceRoot, target);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`${item.id}: evidence path escapes root`);
      const info = await lstat(target);
      if (!info.isFile() || info.isSymbolicLink() || path.resolve(await realpath(target)) !== target) throw new Error(`${item.id}: evidence is not a regular file inside root`);
      const actual = createHash('sha256').update(await readFile(target)).digest('hex');
      if (actual !== ref.sha256) throw new Error(`${item.id}: evidence hash mismatch`);
    }
    return matrix;
  } catch (error) { throw new AppError('ADAPTER_UNAVAILABLE', `Compatibility matrix is unavailable or invalid: ${error instanceof Error ? error.message : 'read failed'}`, 409); }
}

export async function compatibilitySummary(resourceDir: string) {
  const matrix = await loadCompatibilityMatrix(resourceDir);
  return { schemaVersion: matrix.schemaVersion, commit: matrix.commit, summary: matrix.summary, signatures: matrix.signatures };
}

export function registerCompatibilityRoutes(app: FastifyInstance, options: { resourceDir: string }): void {
  app.get('/api/compatibility', async () => loadCompatibilityMatrix(options.resourceDir));
}
