import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CompiledTypeCheck } from './types.js';

function run(command: string, args: string[], timeoutMs: number): Promise<{ status: number | null; stdout: string; stderr: string; error?: string }> {
  return new Promise(resolve => {
    const child = spawn(command, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = ''; let settled = false;
    const finish = (value: { status: number | null; stdout: string; stderr: string; error?: string }) => { if (!settled) { settled = true; resolve(value); } };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } finish({ status: null, stdout, stderr, error: 'compiler timed out' }); }, timeoutMs);
    child.stdout.on('data', chunk => { if (stdout.length < 8192) stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { if (stderr.length < 16384) stderr += chunk.toString(); });
    child.on('error', error => { clearTimeout(timer); finish({ status: null, stdout, stderr, error: error.message }); });
    child.on('close', code => { clearTimeout(timer); finish({ status: code, stdout, stderr }); });
  });
}

const KNOWN_COMPILERS = /(?:clang|gcc|g\+\+|cc|tcc|msvc|Microsoft|Apple)/i;

/** A compiler must reject a known-bad program: a shim that always exits 0 is not a compiler. */
async function validateCompiler(command: string, directory: string): Promise<{ ok: boolean; detail: string }> {
  const version = await run(command, ['--version'], 10_000);
  if (version.status !== 0) return { ok: false, detail: `--version exited ${version.status}` };
  if (!KNOWN_COMPILERS.test(version.stdout)) return { ok: false, detail: 'version output is not a known C compiler' };
  await writeFile(path.join(directory, 'sentinel_ok.c'), 'int re_sentinel_ok;\n', 'utf8');
  await writeFile(path.join(directory, 'sentinel_bad.c'), '#error "re_sentinel_must_fail"\n', 'utf8');
  const good = await run(command, ['-std=c11', '-fsyntax-only', path.join(directory, 'sentinel_ok.c')], 15_000);
  if (good.status !== 0) return { ok: false, detail: 'compiler rejected a valid sentinel translation unit' };
  const bad = await run(command, ['-std=c11', '-fsyntax-only', path.join(directory, 'sentinel_bad.c')], 15_000);
  if (bad.status === 0) return { ok: false, detail: 'compiler accepted a translation unit that must fail' };
  return { ok: true, detail: version.stdout.split('\n')[0]?.trim() ?? '' };
}

/**
 * Compile the recovered header plus a translation unit that includes it. This proves the
 * declarations are valid C and that every offset/size assertion holds; it does NOT prove the
 * layout matches the original binary, which still needs sample data.
 */
export async function compileHeader(header: string, options: { timeoutMs?: number; compiler?: string } = {}): Promise<CompiledTypeCheck> {
  const candidates = options.compiler ? [options.compiler] : [process.env.CC, 'cc', 'clang', 'gcc'].filter((item): item is string => Boolean(item));
  const directory = await mkdtemp(path.join(os.tmpdir(), 're-types-'));
  try {
    // Only the fixed guard and the assertion macro may appear: any other directive could redefine
    // the assertions or pull in local files.
    const ALLOWED_DIRECTIVES = new Set([
      '#ifndef RE_RECOVERED_TYPES_H',
      '#define RE_RECOVERED_TYPES_H',
      '#define RE_STATIC_ASSERT(cond, msg) typedef char re_assert_##msg[(cond) ? 1 : -1]',
      '#endif',
    ]);
    const unexpected = header.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('#') && !ALLOWED_DIRECTIVES.has(line));
    if (unexpected.length) return { header: 'recovered.h', compiler: candidates.join('|'), status: 'FAILED', diagnostics: [`generated header contains unexpected preprocessor directives: ${unexpected.slice(0, 3).join(' | ').slice(0, 200)}`] };
    await writeFile(path.join(directory, 'recovered.h'), header, 'utf8');
    await writeFile(path.join(directory, 'check.c'), '#include "recovered.h"\nint re_type_check_translation_unit;\n', 'utf8');
    let compiler = ''; let version = '';
    const failures: string[] = [];
    for (const candidate of candidates) {
      const validation = await validateCompiler(candidate, directory);
      if (validation.ok) { compiler = candidate; version = validation.detail; break; }
      failures.push(`${candidate}: ${validation.detail}`);
    }
    if (!compiler) return { header: 'recovered.h', compiler: candidates.join('|'), status: 'BLOCKED', diagnostics: [`No usable C compiler (${failures.join('; ')})`] };
    const result = await run(compiler, ['-std=c11', '-fsyntax-only', '-Wall', '-Wextra', '-Werror', path.join(directory, 'check.c')], options.timeoutMs ?? 60_000);
    if (result.status === null) return { header: 'recovered.h', compiler: `${compiler} ${version}`.trim(), status: 'BLOCKED', diagnostics: [result.error ?? 'compiler did not complete'] };
    const diagnostics = `${result.stdout}${result.stderr}`.split(/\r?\n/).filter(Boolean).slice(0, 20).map(line => line.replace(directory, '[tmp]').slice(0, 300));
    return { header: 'recovered.h', compiler: `${compiler} ${version}`.trim(), status: result.status === 0 ? 'PASSED' : 'FAILED', diagnostics };
  } catch (error) {
    return { header: 'recovered.h', compiler: candidates.join('|'), status: 'BLOCKED', diagnostics: [error instanceof Error ? error.message : String(error)] };
  } finally { await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
}
