import type { JsonObject } from '@reverse/contracts';
import { diffPrograms } from '@reverse/binary-diff';
import { DynamicAnalysisEngine, type DynamicAnalysisRequest } from '@reverse/dynamic-analysis';
import type { ProgramIr } from '@reverse/program-ir';
import { SymbolicExecutionEngine, type SymbolicAnalysisRequest } from '@reverse/symbolic-execution';
import type { Experiment, ExperimentOutcome, ExperimentRunner } from './types.js';

function requiredString(input: JsonObject, key: string): string {
  const value = input[key];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} is required`);
  return value;
}

function optionalStringArray(input: JsonObject, key: string): string[] | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error(`${key} must be a string array`);
  return value as string[];
}

function summary(value: unknown): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Analyzer result must be an object');
  return value as JsonObject;
}

function outputText(event: { data?: unknown }): string {
  const data = event.data as { text?: unknown } | undefined;
  return typeof data?.text === 'string' ? data.text : '';
}

export class DynamicTraceRunner implements ExperimentRunner {
  readonly kind = 'dynamic:trace' as const;
  readonly name = '@reverse/dynamic-analysis';
  readonly version = '0.0.9';
  constructor(private readonly engine: DynamicAnalysisEngine) {}

  async run(experiment: Experiment, context: { signal: AbortSignal }): Promise<ExperimentOutcome> {
    const args = optionalStringArray(experiment.input, 'args');
    const breakpoints = optionalStringArray(experiment.input, 'breakpoints');
    const request: DynamicAnalysisRequest = {
      binaryPath: requiredString(experiment.input, 'binaryPath'),
      cwd: requiredString(experiment.input, 'cwd'),
      authorized: true,
      timeoutMs: experiment.budget.timeoutMs,
      maxOutputBytes: experiment.budget.maxOutputBytes,
      ...(args !== undefined ? { args } : {}),
      ...(breakpoints !== undefined ? { breakpoints } : {}),
    };
    const result = await this.engine.analyze(request, { signal: context.signal });
    const stdout = result.events.filter(event => event.type === 'output').map(outputText).join('').slice(0, 4096);
    return {
      rawOutput: JSON.stringify(result),
      result: summary({ status: result.status, eventCount: result.events.length, threadCount: result.threads.length, moduleCount: result.modules.length, outputBytes: result.outputBytes, truncated: result.truncated, stdout, limitations: result.limitations, provenance: result.provenance }),
      ...(result.provenance.binarySha256 ? { inputSha256: result.provenance.binarySha256 } : {}),
      ...(result.status !== 'completed' ? { incompleteReason: result.error ?? `Dynamic analysis ended with status ${result.status}` } : {}),
    };
  }
}

export class SymbolicSolveRunner implements ExperimentRunner {
  readonly kind = 'symbolic:solve' as const;
  readonly name = '@reverse/symbolic-execution';
  readonly version = '0.0.9';
  constructor(private readonly engine: SymbolicExecutionEngine) {}

  async run(experiment: Experiment, context: { signal: AbortSignal }): Promise<ExperimentOutcome> {
    const target = experiment.input.target;
    const input = experiment.input.input;
    if (!target || typeof target !== 'object' || Array.isArray(target)) throw new Error('target is required');
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('input is required');
    const request: SymbolicAnalysisRequest = {
      binaryPath: requiredString(experiment.input, 'binaryPath'),
      target: target as SymbolicAnalysisRequest['target'],
      input: input as SymbolicAnalysisRequest['input'],
      authorized: true,
      timeoutMs: experiment.budget.timeoutMs,
      ...(typeof experiment.input.maxPaths === 'number' ? { maxPaths: experiment.input.maxPaths } : {}),
      ...(typeof experiment.input.maxStates === 'number' ? { maxStates: experiment.input.maxStates } : {}),
    };
    const result = await this.engine.analyze(request, context.signal);
    return {
      rawOutput: JSON.stringify(result),
      result: summary({ status: result.status, partialReasons: result.partialReasons ?? [], paths: result.paths.length, solvedInputs: result.solvedInputs.length, witnesses: result.solvedInputs.slice(0, 32).map(input => ({ pathId: input.pathId, inputHex: input.inputHex, verified: input.execution.verified, stdout: input.execution.stdout.slice(0, 4096), stderr: input.execution.stderr.slice(0, 4096), exitCode: input.execution.exitCode })), stats: result.stats, limitations: result.limitations, provenance: result.provenance }),
      ...(result.provenance.binarySha256 && result.provenance.binarySha256 !== '0'.repeat(64) ? { inputSha256: result.provenance.binarySha256 } : {}),
      ...(result.status !== 'completed' ? { incompleteReason: result.error ?? `Symbolic analysis ended with status ${result.status}` } : {}),
    };
  }
}

export class BinaryDiffCompareRunner implements ExperimentRunner {
  readonly kind = 'binary-diff:compare' as const;
  readonly name = '@reverse/binary-diff';
  readonly version = '0.0.9';

  async run(experiment: Experiment): Promise<ExperimentOutcome> {
    const before = experiment.input.before as unknown as ProgramIr | undefined;
    const after = experiment.input.after as unknown as ProgramIr | undefined;
    if (!before || !after) throw new Error('before and after Program IR objects are required');
    const result = diffPrograms({ before, after });
    return {
      rawOutput: JSON.stringify(result),
      result: summary({ status: result.status, matchedFunctions: result.matchedFunctions, summary: result.summary, limitations: result.limitations }),
    };
  }
}
