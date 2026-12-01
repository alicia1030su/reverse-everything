import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ghidraAdapter, type GhidraAnalysis } from '@reverse/core';
import type { ProgramIr } from '@reverse/program-ir';
import { SymbolicExecutionEngine, type SymbolicAnalysisRequest } from '@reverse/symbolic-execution';
import type { TaskContext } from '@reverse/workflow';
import { DecompilerRegistry } from './registry.js';
import type { DecompilerBackend, EngineRunRequest } from './types.js';

async function ghidraVersion(): Promise<string | undefined> {
  const configured = process.env.RE_GHIDRA_INSTALL_DIR; const launcher = process.env.RE_GHIDRA_HEADLESS;
  const derived = launcher && !/\.(?:mjs|cjs|js)$/i.test(launcher) ? path.dirname(path.dirname(path.resolve(launcher))) : undefined;
  if (configured && derived && path.resolve(configured) !== derived) throw new Error('RE_GHIDRA_INSTALL_DIR and RE_GHIDRA_HEADLESS refer to different installations');
  const root = configured ?? derived; if (!root) return undefined;
  try { const text = await readFile(path.join(root, 'Ghidra', 'application.properties'), 'utf8'); return /^application\.version\s*=\s*(.+)$/m.exec(text)?.[1]?.trim(); } catch { return undefined; }
}

async function hashFile(file: string): Promise<string> { const hash = createHash('sha256'); for await (const chunk of (await open(file)).createReadStream()) hash.update(chunk); return hash.digest('hex'); }

/**
 * Symbolic exploration stops at explicit resource limits. These reasons are resource bounds, not
 * missing or failed evidence, so a run that ends here can still be verified as a bounded result.
 * Anything else (native-verification, evidence-truncated, output-budget) must stay unverified.
 */
const BOUNDED_SYMBOLIC_REASONS = new Set(['state-budget', 'path-budget']);

export class GhidraBackend implements DecompilerBackend {
  readonly descriptor = {
    id: 'ghidra', name: 'Ghidra Headless', kind: 'decompiler' as const, license: 'Apache-2.0',
    capabilities: { formats: ['ELF', 'PE', 'Mach-O', 'unknown'], architectures: ['x86', 'x86-64', 'ARM', 'AArch64', 'unknown'], intermediateRepresentations: ['P-Code', 'CFG'], outputFormats: ['C-pseudocode', 'program-ir'], executesTarget: false, networkRequired: false, commercial: false, approximateMemoryMB: 2048 },
  };

  async probe(): Promise<{ available: boolean; version?: string; detail: string }> {
    try {
      const capability = await ghidraAdapter.available(); const version = await ghidraVersion();
      if (capability.available && !version) return { available: false, detail: 'Ghidra launch is available but application.properties version could not be verified' };
      return { available: capability.available, ...(version ? { version } : {}), detail: capability.detail };
    } catch (error) { return { available: false, detail: error instanceof Error ? error.message : String(error) }; }
  }

  async run(request: EngineRunRequest): Promise<{ status: 'completed' | 'partial'; inputSha256: string; payload: unknown; limitations: string[] }> {
    if (request.kind !== 'ghidra') throw new Error('Ghidra backend requires a Ghidra request');
    const context = request.context as TaskContext;
    if (context?.project?.authorizationConfirmed !== true) throw new Error('Ghidra requires explicit target authorization');
    if (!context.upload || !context.dataDir) throw new Error('Ghidra request is missing upload or data directory');
    const inputPath = context.inputSnapshotPath ?? path.join(context.dataDir, 'uploads', context.project.id, context.upload.storedName);
    const inputSha256 = await hashFile(inputPath);
    if (context.upload.sha256 !== inputSha256) throw new Error('Ghidra input hash does not match the analyzed file');
    const analysis = (context.stageOutputs.ANALYZE as GhidraAnalysis | undefined) ?? await ghidraAdapter.analyze(context) as GhidraAnalysis;
    context.stageOutputs.ANALYZE = analysis;
    const validation = await ghidraAdapter.validate(context) as { passed: boolean; limitations: string[] };
    const programIr = analysis.programIr as ProgramIr;
    return { status: validation.passed && !analysis.metadata.truncated ? 'completed' : 'partial', inputSha256, payload: { analysis, programIr }, limitations: [...new Set([...analysis.limitations, ...validation.limitations])] };
  }
}

function probePython(code: string, python = process.platform === 'win32' ? 'python' : 'python3'): Promise<{ ok: boolean; output: string }> {
  return new Promise(resolve => {
    const child = spawn(python, ['-c', code], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); let output = '';
    const timer = setTimeout(() => { child.kill(); resolve({ ok: false, output: 'probe timed out' }); }, 15_000);
    child.stdout.on('data', chunk => { output += chunk.toString(); }); child.stderr.on('data', chunk => { output += chunk.toString(); });
    child.on('error', () => { clearTimeout(timer); resolve({ ok: false, output: 'python executable unavailable' }); });
    child.on('close', code => { clearTimeout(timer); resolve({ ok: code === 0, output: output.trim() }); });
  });
}

export class AngrBackend implements DecompilerBackend {
  readonly descriptor = {
    id: 'angr', name: 'angr symbolic execution', kind: 'symbolic-execution' as const, license: 'BSD-2-Clause',
    capabilities: { formats: ['ELF', 'PE'], architectures: ['x86', 'x86-64'], intermediateRepresentations: ['VEX'], outputFormats: ['symbolic-paths', 'solved-inputs'], executesTarget: true, networkRequired: false, commercial: false, approximateMemoryMB: 1024 },
  };
  private readonly engine = new SymbolicExecutionEngine();

  async probe(): Promise<{ available: boolean; version?: string; detail: string }> {
    const result = await probePython('import angr,z3; print(angr.__version__); print(z3.get_version_string())');
    const version = /(?:^|\n)(\d+\.\d+(?:\.\d+)?)(?:\r?\n|$)/.exec(result.output)?.[1];
    return { available: result.ok, ...(version ? { version } : {}), detail: result.ok ? `angr ${version}; symbolic execution only, not a decompiler` : `angr unavailable: ${result.output.slice(0, 300)}` };
  }

  async run(request: EngineRunRequest): Promise<{ status: 'completed' | 'partial' | 'error' | 'blocked'; inputSha256: string; payload: unknown; limitations: string[]; boundedReasons?: string[] }> {
    if (request.kind !== 'angr') throw new Error('angr backend requires an angr request');
    const analysis = request.analysis as SymbolicAnalysisRequest;
    if (analysis.authorized !== true) return { status: 'blocked', inputSha256: 'UNKNOWN', payload: null, limitations: ['Target authorization was not granted'] };
    const result = await this.engine.analyze(analysis);
    const boundedReasons = (result as { partialReasons?: string[] }).partialReasons?.filter(reason => BOUNDED_SYMBOLIC_REASONS.has(reason));
    return { status: result.status === 'completed' ? 'completed' : result.status === 'partial' || result.status === 'timeout' ? 'partial' : 'error', inputSha256: result.provenance.binarySha256, payload: result, ...(boundedReasons?.length ? { boundedReasons } : {}), limitations: [...result.limitations, 'angr performs symbolic execution; it does not produce decompiled C source'] };
  }
}

export function createDefaultRegistry(): DecompilerRegistry {
  const registry = new DecompilerRegistry(); registry.register(new GhidraBackend()); registry.register(new AngrBackend()); return registry;
}
