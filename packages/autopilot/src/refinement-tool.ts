import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { JsonObject } from '@reverse/contracts';
import { assertProgramIr, upgradeProgramIrToV3, type ProgramIr } from '@reverse/program-ir';
import { refineProgram, type RefinementReport } from '@reverse/refinement';
import { AutopilotError, type ToolDefinition } from './types.js';
import { relativeParts, runSecureFs } from './secure-fs.js';
import type { ToolRegistry } from './tools.js';

const MAX_PROGRAM_IR_BYTES = 64 * 1024 * 1024;
const MAX_REPORT_BYTES = 8 * 1024 * 1024;

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: 'object', properties, required, additionalProperties: false };
}

async function loadProgramIr(cwd: string, workspaceRoot: string, inputPath: string, signal?: AbortSignal): Promise<{ program: ProgramIr; sha256: string; relativePath: string }> {
  if (typeof inputPath !== 'string' || !inputPath.trim() || inputPath.includes('\0')) throw new AutopilotError('programIrPath 必须是非空路径', 'TOOL_INPUT_INVALID', 400);
  const directoryParts = relativeParts(workspaceRoot, cwd);
  const candidate = path.resolve(cwd, inputPath);
  const fileParts = relativeParts(cwd, candidate);
  const loaded = await runSecureFs({ operation: 'read', root: workspaceRoot, directoryParts, fileParts, maxBytes: MAX_PROGRAM_IR_BYTES }, { signal });
  if (loaded.operation !== 'read') throw new AutopilotError('安全文件读取响应类型无效', 'TOOL_PROTOCOL', 502);
  const bytes = Buffer.from(loaded.contentBase64, 'base64');
  if (bytes.length > MAX_PROGRAM_IR_BYTES) throw new AutopilotError('Program IR 读取超过限额', 'TOOL_INPUT_TOO_LARGE', 413);
  let program: ProgramIr;
  try {
    program = JSON.parse(bytes.toString('utf8')) as ProgramIr;
    assertProgramIr(program, { allowPartial: true });
    if (!program.provenance) throw new Error('Program provenance is required for semantic refinement');
  } catch (error) { throw new AutopilotError(`Program IR 校验失败: ${error instanceof Error ? error.message : String(error)}`, 'TOOL_INPUT_INVALID', 422); }
  return { program: program.schemaVersion === 3 ? program : upgradeProgramIrToV3(program), sha256: loaded.sha256, relativePath: fileParts.join('/') };
}

async function writeReport(cwd: string, workspaceRoot: string, serialized: string, signal?: AbortSignal): Promise<string> {
  const directoryParts = relativeParts(workspaceRoot, cwd);
  const result = await runSecureFs({
    operation: 'write', root: workspaceRoot, directoryParts, subdirectory: 'reports',
    fileName: `refinement-${randomUUID()}.json`, contentBase64: Buffer.from(serialized, 'utf8').toString('base64'), maxBytes: MAX_REPORT_BYTES,
  }, { signal });
  if (result.operation !== 'write') throw new AutopilotError('安全文件写入响应类型无效', 'TOOL_PROTOCOL', 502);
  return result.path;
}

/**
 * Autopilot surface for Wave 11. The tool only reads a validated Program IR inside the task
 * workspace and returns recovered names plus the before/after pseudocode; it never rewrites source.
 */
export function registerRefinementTool(registry: ToolRegistry): void {
  const definition: ToolDefinition = {
    name: 'code:refine',
    description: 'Produce evidence-bound semantic names, bilingual comments and preserved before/after pseudocode for functions in a validated Program IR artifact',
    inputSchema: objectSchema({
      programIrPath: { type: 'string', minLength: 1, maxLength: 4096 },
      expectedSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
      reservedNames: { type: 'array', items: { type: 'string' }, maxItems: 200 },
    }, ['programIrPath']),
    outputSchema: objectSchema({
      programIrSha256: { type: 'string' }, functions: { type: 'number' }, appliedRenames: { type: 'number' },
      skippedRenames: { type: 'number' }, reportPath: { type: 'string' }, outputRefs: { type: 'array', items: { type: 'string' } },
      limitations: { type: 'array', items: { type: 'string' } },
    }, ['programIrSha256', 'functions', 'appliedRenames', 'skippedRenames', 'reportPath', 'outputRefs', 'limitations']),
    platforms: ['Web', 'Windows', 'macOS', 'Linux'], formats: ['JSON'], permissions: ['read-task-artifacts', 'write-task-artifacts'],
    environment: 'isolated-local', budget: { timeoutMs: 60_000, maxDiskMB: 128 }, version: '1.0.0',
    available: true, verification: 'VERIFIED', source: '@reverse/autopilot/refinement',
  };
  registry.register(definition, async (input, context) => {
    const loaded = await loadProgramIr(context.cwd, context.workspaceRoot, String(input.programIrPath), context.signal);
    if (typeof input.expectedSha256 === 'string' && input.expectedSha256 !== loaded.sha256) throw new AutopilotError('Program IR SHA-256 与上游工件不匹配', 'TOOL_ARTIFACT_MISMATCH', 422);
    const reserved = Array.isArray(input.reservedNames) ? input.reservedNames.filter((item): item is string => typeof item === 'string').slice(0, 200) : [];
    let report: RefinementReport;
    try { report = await refineProgram({ programIr: loaded.program, programIrArtifactSha256: loaded.sha256, reservedNames: reserved, modelTaskId: context.taskId }); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/REFINEMENT_SAFETY/.test(message)) throw new AutopilotError('精炼会改变程序结构，已拒绝', 'TOOL_OUTPUT_REJECTED', 409);
      if (/REFINEMENT_LIMIT/.test(message)) throw new AutopilotError('Program IR 超过精炼预算', 'TOOL_INPUT_TOO_LARGE', 413);
      throw new AutopilotError(`语义精炼失败: ${message}`, 'TOOL_INPUT_INVALID', 422);
    }
    const serialized = `${JSON.stringify({ schemaVersion: 1, taskId: context.taskId, projectId: context.projectId, programIrPath: loaded.relativePath, programIrSha256: loaded.sha256, report }, null, 2)}\n`;
    if (Buffer.byteLength(serialized) > MAX_REPORT_BYTES) throw new AutopilotError(`语义精炼报告超过 ${MAX_REPORT_BYTES} 字节限额`, 'TOOL_OUTPUT_TOO_LARGE', 413);
    const reportPath = await writeReport(context.cwd, context.workspaceRoot, serialized, context.signal);
    return {
      programIrSha256: loaded.sha256, functions: report.functions.length,
      appliedRenames: report.appliedRenames.length, skippedRenames: report.skippedRenames.length,
      reportPath, outputRefs: [reportPath], limitations: report.limitations,
    };
  });
}
