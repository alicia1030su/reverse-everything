import { spawn } from 'node:child_process';

const LIMITS = { memory: 1_073_741_824, cpu: 30, processes: 64, file: 67_108_864, files: 128 };
const CANDIDATE_DEFINES = ['-D__attribute__(...)=', '-D__asm__(...)=', '-D__asm(...)=', '-Dasm(...)='];

function limitArgs(memory = LIMITS.memory): string[] {
  return ['/usr/bin/prlimit', `--as=${memory}`, `--cpu=${LIMITS.cpu}`, `--nproc=${LIMITS.processes}`, `--fsize=${LIMITS.file}`, `--nofile=${LIMITS.files}`];
}

function sandboxBase(): string[] {
  return ['bwrap', '--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];
}

export function isSandboxAvailable(): boolean { return process.platform === 'linux'; }

export async function compileInSandbox(buildDir: string, timeoutMs: number): Promise<string> {
  const args = [...sandboxBase(), '--bind', buildDir, '/work', '--chdir', '/work', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'HOME', '/tmp', ...limitArgs(), '/usr/bin/gcc', ...CANDIDATE_DEFINES, '-c', '-fPIC', '-O2', '-Wall', '-Wextra', 'candidate.c', '-o', 'candidate.o'];
  const compile = Buffer.from(await run('bwrap', args, timeoutMs)).toString('utf8');
  const abi = [...sandboxBase(), '--bind', buildDir, '/work', '--chdir', '/work', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'HOME', '/tmp', ...limitArgs(), '/usr/bin/gcc', ...CANDIDATE_DEFINES, '-fsyntax-only', 'abi_check.c'];
  const check = Buffer.from(await run('bwrap', abi, timeoutMs)).toString('utf8');
  return `${compile}${check}`;
}

export function runCandidate(runner: string, wrapper: string, timeoutMs: number, input: Uint8Array): Promise<Buffer> {
  const args = [...sandboxBase(), '--ro-bind', runner, '/runner', '--ro-bind', wrapper, '/wrapper.so', '--chdir', '/tmp', ...limitArgs(268_435_456), '/runner', '/wrapper.so'];
  return run('bwrap', args, timeoutMs, input);
}

export function runReference(runner: string, reference: string, original: string, timeoutMs: number, input: Uint8Array): Promise<Buffer> {
  const args = [...sandboxBase(), '--ro-bind', runner, '/runner', '--ro-bind', reference, '/reference.so', '--ro-bind', original, '/original.so', '--chdir', '/tmp', ...limitArgs(268_435_456), '/runner', '/reference.so'];
  return run('bwrap', args, timeoutMs, input);
}

export function runTrusted(command: string, args: string[], timeoutMs: number, input?: Uint8Array): Promise<Buffer> {
  return run(command, args, timeoutMs, input);
}

/** Only structured candidate.c diagnostics cross back to the model; source snippets and included files do not. */
export function sanitizeCompilerDiagnostics(stderr: string): string {
  const lines = stderr.split(/\r?\n/).map(line => /(?:candidate|abi_check)\.c:(\d+):(\d+):\s+(fatal error|error):\s+(.+)/.exec(line)).filter((match): match is RegExpExecArray => Boolean(match));
  return lines.slice(0, 40).map(match => {
    const message = match[4]!.replace(/(?:\/work|\/etc|\/usr)\/[^\s:]+/g, '[path]').replace(/adapter\.c/g, '[adapter]').slice(0, 500);
    return `candidate.c:${match[1]}:${match[2]}: ${match[3]}: ${message}`;
  }).join('\n') || 'candidate.c: compilation failed without structured diagnostics';
}

export function run(command: string, args: string[], timeoutMs: number, input?: Uint8Array): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = []; const stderr: Buffer[] = []; let bytes = 0; let stderrBytes = 0; let failure: Error | undefined;
    const killTree = () => { try { if (process.platform === 'win32') child.kill(); else process.kill(-child.pid!, 'SIGKILL'); } catch { /* already exited */ } };
    const fail = (error: Error) => { if (failure) return; failure = error; killTree(); child.stdin.destroy(); };
    const timer = setTimeout(() => fail(new Error('Process timed out')), timeoutMs);
    child.stdin.on('error', () => { if (failure) child.stdin.destroy(); });
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 2_000_000) fail(new Error('Process output exceeded budget')); else stdout.push(chunk);
    });
    child.stderr.on('data', chunk => { if (stderrBytes < 131_072) { stderr.push(chunk); stderrBytes += chunk.length; } });
    child.on('error', error => fail(error));
    child.on('close', code => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(Buffer.concat(stderr).toString('utf8') || `${command} exited ${code}`));
      else resolve(Buffer.concat(stdout));
    });
    child.stdin.end(input);
  });
}
