import type { FastifyInstance } from 'fastify';
import { AppError } from '@reverse/contracts';
import { readVerifiedFile, safeArtifactName } from '@reverse/evidence';
import { assertProgramIr, upgradeProgramIrToV3, type ProgramIr } from '@reverse/program-ir';
import { compileHeader, recoverTypes, type TypeRecoveryReport } from '@reverse/type-recovery';
import type { Database } from '@reverse/workflow';

interface TypeRecoveryRouteOptions {
  db: Database;
  /** Compilation is optional so the API still works on hosts without a C toolchain. */
  compile?: boolean;
}

const MAX_IR_BYTES = 64 * 1024 * 1024;
const MAX_REPORT_BYTES = 24 * 1024 * 1024;
const RECOVERABLE_STATUSES = ['COMPLETED', 'PARTIAL_SUCCESS'];

async function loadProgramIr(db: Database, taskId: string, artifactName: string): Promise<{ program: ProgramIr; sha256: string }> {
  const task = db.getTask(taskId);
  if (!task) throw new AppError('NOT_FOUND', 'Task not found', 404);
  if (!RECOVERABLE_STATUSES.includes(task.status)) throw new AppError('CONFLICT', 'Task must be completed before type recovery', 409);
  let name: string;
  try { name = safeArtifactName(artifactName); } catch { throw new AppError('BAD_REQUEST', 'Invalid Program IR artifact name', 400); }
  const artifact = db.artifacts(taskId).find(item => item.name === name);
  const file = db.artifactPath(taskId, name);
  if (!artifact || !file) throw new AppError('NOT_FOUND', 'Program IR artifact not found', 404);
  if (artifact.size > MAX_IR_BYTES) throw new AppError('PAYLOAD_TOO_LARGE', 'Program IR artifact exceeds the 64 MiB limit', 413);
  let bytes: Buffer;
  try { bytes = await readVerifiedFile(file, artifact.size, artifact.sha256); } catch { throw new AppError('CONFLICT', 'Program IR artifact failed size or SHA-256 verification', 409); }
  let program: ProgramIr;
  try { program = JSON.parse(bytes.toString('utf8')) as ProgramIr; assertProgramIr(program, { allowPartial: true }); } catch (error) { throw new AppError('BAD_REQUEST', `Invalid Program IR artifact: ${error instanceof Error ? error.message : String(error)}`, 400); }
  return { program: program.schemaVersion === 3 ? program : upgradeProgramIrToV3(program), sha256: artifact.sha256 };
}

/**
 * Recover a unified type table from a verified Program IR artifact. Read-only: the artifact is
 * never rewritten, and compilation is reported separately from recovery success.
 */
export function registerTypeRecoveryRoutes(app: FastifyInstance, options: TypeRecoveryRouteOptions): void {
  app.post<{ Params: { id: string }; Body: { artifact?: string; compile?: boolean; ioSamples?: Array<{ typeKey: string; observedBytes: number; note?: string }> } }>('/api/tasks/:id/type-recovery', async req => {
    const body = (req.body ?? {}) as { artifact?: unknown; compile?: unknown; ioSamples?: unknown };
    const artifactName = body.artifact === undefined ? 'program-ir.json' : body.artifact;
    if (typeof artifactName !== 'string') throw new AppError('BAD_REQUEST', 'artifact must be a string', 400);
    const samples = Array.isArray(body.ioSamples)
      ? body.ioSamples.filter((item): item is { typeKey: string; observedBytes: number; note?: string } => Boolean(item) && typeof item === 'object' && typeof (item as { typeKey?: unknown }).typeKey === 'string' && Number.isInteger((item as { observedBytes?: unknown }).observedBytes)).slice(0, 200)
      : [];
    const { program, sha256 } = await loadProgramIr(options.db, req.params.id, artifactName);
    let report: TypeRecoveryReport;
    try { report = recoverTypes({ programIr: program, programIrArtifactSha256: sha256, ...(samples.length ? { ioSamples: samples } : {}) }); }
    catch (error) { throw new AppError('BAD_REQUEST', `Type recovery failed: ${error instanceof Error ? error.message : String(error)}`, 400); }
    if (body.compile === true && options.compile !== false) report = { ...report, compile: await compileHeader(report.header) };
    if (Buffer.byteLength(JSON.stringify(report)) > MAX_REPORT_BYTES) throw new AppError('PAYLOAD_TOO_LARGE', 'Type recovery report exceeds the response budget', 413);
    return { taskId: req.params.id, artifact: artifactName, report };
  });
}
