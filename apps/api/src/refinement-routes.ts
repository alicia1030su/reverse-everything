import type { FastifyInstance } from 'fastify';
import { AppError } from '@reverse/contracts';
import { readVerifiedFile, safeArtifactName } from '@reverse/evidence';
import { assertProgramIr, upgradeProgramIrToV3, type ProgramIr } from '@reverse/program-ir';
import { refineProgram, type ModelNamingResponse, type RefinementReport } from '@reverse/refinement';
import type { Database } from '@reverse/workflow';

export interface RefinementModelPort {
  propose(request: { functionId: string; signature: string; taskId?: string; facts: string[]; existingNames: string[] }): Promise<ModelNamingResponse>;
  /** Must resolve whether remote AI is allowed for this task's project; false refuses the request. */
  authorize(taskId: string): Promise<boolean>;
}

interface RefinementRouteOptions {
  db: Database;
  model?: RefinementModelPort;
}

const MAX_IR_BYTES = 64 * 1024 * 1024;
const MAX_REPORT_BYTES = 24 * 1024 * 1024;
const REFINABLE_STATUSES = ['COMPLETED', 'PARTIAL_SUCCESS'];

async function loadProgramIr(db: Database, taskId: string, artifactName: string): Promise<{ program: ProgramIr; sha256: string }> {
  const task = db.getTask(taskId);
  if (!task) throw new AppError('NOT_FOUND', 'Task not found', 404);
  if (!REFINABLE_STATUSES.includes(task.status)) throw new AppError('CONFLICT', 'Task must be completed before semantic refinement', 409);
  let name: string;
  try { name = safeArtifactName(artifactName); } catch { throw new AppError('BAD_REQUEST', 'Invalid Program IR artifact name', 400); }
  const artifact = db.artifacts(taskId).find(item => item.name === name);
  const file = db.artifactPath(taskId, name);
  if (!artifact || !file) throw new AppError('NOT_FOUND', 'Program IR artifact not found', 404);
  if (artifact.size > MAX_IR_BYTES) throw new AppError('PAYLOAD_TOO_LARGE', 'Program IR artifact exceeds the 64 MiB refinement limit', 413);
  let bytes: Buffer;
  try { bytes = await readVerifiedFile(file, artifact.size, artifact.sha256); } catch { throw new AppError('CONFLICT', 'Program IR artifact failed size or SHA-256 verification', 409); }
  let program: ProgramIr;
  try { program = JSON.parse(bytes.toString('utf8')) as ProgramIr; assertProgramIr(program, { allowPartial: true }); } catch (error) { throw new AppError('BAD_REQUEST', `Invalid Program IR artifact: ${error instanceof Error ? error.message : String(error)}`, 400); }
  return { program: program.schemaVersion === 3 ? program : upgradeProgramIrToV3(program), sha256: artifact.sha256 };
}

/**
 * Read-only refinement over an existing task artifact. The stored Program IR is never mutated:
 * both the original and the refined pseudocode are returned so a reviewer can diff them.
 */
export function registerRefinementRoutes(app: FastifyInstance, options: RefinementRouteOptions): void {
  app.post<{ Params: { id: string }; Body: { artifact?: string; useModel?: boolean; reservedNames?: string[] } }>('/api/tasks/:id/refinement', async req => {
    const body = (req.body ?? {}) as { artifact?: unknown; useModel?: unknown; reservedNames?: unknown };
    const artifactName = body.artifact === undefined ? 'program-ir.json' : body.artifact;
    if (typeof artifactName !== 'string') throw new AppError('BAD_REQUEST', 'artifact must be a string', 400);
    if (body.useModel === true) {
      if (!options.model) throw new AppError('ADAPTER_UNAVAILABLE', 'No model is configured for semantic naming', 409);
      // Sending binary-derived facts to a remote model needs the same project consent as other AI calls.
      if (!await options.model.authorize(req.params.id)) throw new AppError('FORBIDDEN', 'Remote AI is not allowed for this project', 403);
    }
    const reserved = Array.isArray(body.reservedNames) ? body.reservedNames.filter((item): item is string => typeof item === 'string').slice(0, 200) : [];
    const { program, sha256 } = await loadProgramIr(options.db, req.params.id, artifactName);
    let report: RefinementReport;
    try {
      report = await refineProgram({ programIr: program, programIrArtifactSha256: sha256, reservedNames: reserved, ...(body.useModel === true && options.model ? { model: options.model, modelTaskId: req.params.id } : {}) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/REFINEMENT_SAFETY/.test(message)) throw new AppError('CONFLICT', 'Refinement would change program structure and was rejected', 409);
      if (/REFINEMENT_LIMIT/.test(message)) throw new AppError('PAYLOAD_TOO_LARGE', 'Program IR exceeds the refinement budget', 413);
      throw new AppError('BAD_REQUEST', 'Refinement could not be produced for this Program IR', 400);
    }
    if (Buffer.byteLength(JSON.stringify(report)) > MAX_REPORT_BYTES) throw new AppError('PAYLOAD_TOO_LARGE', 'Refinement report exceeds the response budget', 413);
    return { taskId: req.params.id, artifact: artifactName, report };
  });
}

