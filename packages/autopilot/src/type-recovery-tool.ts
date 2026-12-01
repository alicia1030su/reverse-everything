import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { JsonObject } from '@reverse/contracts';
import { assertProgramIr, upgradeProgramIrToV3, type ProgramIr } from '@reverse/program-ir';
import { compileHeader, recoverTypes, type TypeRecoveryReport } from '@reverse/type-recovery';
import { AutopilotError, type ToolDefinition } from './types.js';
import { relativeParts, runSecureFs } from './secure-fs.js';
import type { ToolRegistry } from './tools.js';

const MAX_PROGRAM_IR_BYTES = 64 * 1024 * 1024;
const MAX_REPORT_BYTES = 8 * 1024 * 1024;

function objectSchema(properties: JsonObject, required: string[]): JsonObject { return { type: 'object', properties, required, additionalProperties: false }; }

async function loadProgramIr(cwd: string, workspaceRoot: string, inputPath: string, signal?: AbortSignal): Promise<{ program: ProgramIr; sha256: string; relativePath: string }> {
  if (typeof inputPath !== 'string' || !inputPath.trim() || inputPath.includes('\0')) throw new AutopilotError('programIrPath 必须是非空路径', 'TOOL_INPUT_INVALID', 400);
  const directoryParts = relativeParts(workspaceRoot, cwd);
  const candidate = path.resolve(cwd, inputPath);
  const fileParts = relativeParts(cwd, candidate);
  const loaded = await runSecureFs({ operation: 'read', root: workspaceRoot, directoryParts, fileParts, maxBytes: MAX_PROGRAM_IR_BYTES }, { signal });
  if (loaded.operation !== 'read') throw new AutopilotError('安全文件读取响应类型无效', 'TOOL_PROTOCOL', 502);
  const bytes = Buffer.from(loaded.contentBase64, 'base64');
  let program: ProgramIr;
  try {
    program = JSON.parse(bytes.toString('utf8')) as ProgramIr;
    assertProgramIr(program, { allowPartial: true });
    if (!program.provenance) throw new Error('Program provenance is required for type recovery');
  } catch (error) { throw new AutopilotError(`Program IR 校验失败: ${error instanceof Error ? error.message : String(error)}`, 'TOOL_INPUT_INVALID', 422); }
  return { program: program.schemaVersion === 3 ? program : upgradeProgramIrToV3(program), sha256: loaded.sha256, relativePath: fileParts.join('/') };
}

async function writeReport(cwd: string, workspaceRoot: string, serialized: string, signal?: AbortSignal): Promise<string> {
  const directoryParts = relativeParts(workspaceRoot, cwd);
  const result = await runSecureFs({ operation: 'write', root: workspaceRoot, directoryParts, subdirectory: 'reports', fileName: `type-recovery-${randomUUID()}.json`, contentBase64: Buffer.from(serialized, 'utf8').toString('base64'), maxBytes: MAX_REPORT_BYTES }, { signal });
  if (result.operation !== 'write') throw new AutopilotError('安全文件写入响应类型无效', 'TOOL_PROTOCOL', 502);
  return result.path;
}

/**
 * Autopilot surface for Wave 12. Recovery is read-only; layout validity and compiler status are
 * reported as separate fields so a caller can never mistake compilation for layout equivalence.
 */
export function registerTypeRecoveryTool(registry: ToolRegistry): void {
  const definition: ToolDefinition = {
    name: 'types:recover',
    description: 'Recover a unified, evidence-bound C type table with validated struct layouts and a compilable header from a validated Program IR artifact',
    inputSchema: objectSchema({
      programIrPath: { type: 'string', minLength: 1, maxLength: 4096 },
      expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
      compile: { type: 'boolean' },
    }, ['programIrPath']),
    outputSchema: objectSchema({
      programIrSha256: { type: 'string' }, types: { type: 'number' }, layouts: { type: 'number' },
      invalidLayouts: { type: 'number' }, inconsistencies: { type: 'number' }, compileStatus: { type: 'string' },
      reportPath: { type: 'string' }, outputRefs: { type: 'array', items: { type: 'string' } },
      limitations: { type: 'array', items: { type: 'string' } },
    }, ['programIrSha256', 'types', 'layouts', 'invalidLayouts', 'inconsistencies', 'compileStatus', 'reportPath', 'outputRefs', 'limitations']),
    platforms: ['Web', 'Windows', 'macOS', 'Linux'], formats: ['JSON'], permissions: ['read-task-artifacts', 'write-task-artifacts'],
    environment: 'isolated-local', budget: { timeoutMs: 90_000, maxDiskMB: 128 }, version: '1.0.0',
    available: true, verification: 'VERIFIED', source: '@reverse/autopilot/type-recovery',
  };
  registry.register(definition, async (input, context) => {
    const loaded = await loadProgramIr(context.cwd, context.workspaceRoot, String(input.programIrPath), context.signal);
    if (typeof input.expectedSha256 === 'string' && input.expectedSha256 !== loaded.sha256) throw new AutopilotError('Program IR SHA-256 与上游工件不匹配', 'TOOL_ARTIFACT_MISMATCH', 422);
    let report: TypeRecoveryReport;
    try { report = recoverTypes({ programIr: loaded.program, programIrArtifactSha256: loaded.sha256 }); }
    catch (error) { throw new AutopilotError(`类型恢复失败: ${error instanceof Error ? error.message : String(error)}`, 'TOOL_INPUT_INVALID', 422); }
    if (input.compile === true) report = { ...report, compile: await compileHeader(report.header, { timeoutMs: 60_000 }) };
    const serialized = `${JSON.stringify({ schemaVersion: 1, taskId: context.taskId, projectId: context.projectId, programIrPath: loaded.relativePath, programIrSha256: loaded.sha256, report }, null, 2)}\n`;
    if (Buffer.byteLength(serialized) > MAX_REPORT_BYTES) throw new AutopilotError(`类型恢复报告超过 ${MAX_REPORT_BYTES} 字节限额`, 'TOOL_OUTPUT_TOO_LARGE', 413);
    const reportPath = await writeReport(context.cwd, context.workspaceRoot, serialized, context.signal);
    return {
      programIrSha256: loaded.sha256, types: report.types.length, layouts: report.layouts.length,
      invalidLayouts: report.layouts.filter(item => !item.layoutValid).length, inconsistencies: report.inconsistencies.length,
      compileStatus: report.compile?.status ?? 'NOT_RUN', reportPath, outputRefs: [reportPath], limitations: report.limitations,
    };
  });
}
