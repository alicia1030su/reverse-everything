export const BLIND_COMPILE_SANDBOX_LIMITS = Object.freeze({
  memoryBytes: 1_073_741_824,
  cpuSeconds: 30,
  maxProcesses: 64,
  maxFileBytes: 67_108_864,
  maxOpenFiles: 128,
});

export const BLIND_RUNTIME_SANDBOX_LIMITS = Object.freeze({
  memoryBytes: 268_435_456,
  cpuSeconds: 60,
  maxProcesses: 128,
  maxFileBytes: 8_388_608,
  maxOpenFiles: 64,
});

export function prlimitArgs(limits) {
  return [
    `--as=${limits.memoryBytes}`,
    `--cpu=${limits.cpuSeconds}`,
    `--nproc=${limits.maxProcesses}`,
    `--fsize=${limits.maxFileBytes}`,
    `--nofile=${limits.maxOpenFiles}`,
  ];
}

// Resource limits must be applied after bubblewrap creates its namespaces.
// Applying RLIMIT_NPROC to bwrap itself can make clone(CLONE_NEWUSER) fail with
// EAGAIN on hosted runners before the sandbox has a chance to start.
export function buildBlindCompileArgs(buildDir) {
  return [
    'bwrap', '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64', '--ro-bind', '/etc', '/etc',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--bind', buildDir, '/work',
    '--chdir', '/work', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'HOME', '/tmp',
    '/usr/bin/prlimit', ...prlimitArgs(BLIND_COMPILE_SANDBOX_LIMITS),
    '/usr/bin/gcc', '-shared', '-fPIC', '-O2', '-Wl,--build-id=none', 'candidate.c', '-o', 'candidate.so',
  ];
}

export function buildBlindRuntimeArgs({ worker, candidate }) {
  return [
    'bwrap', '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--bind', candidate, '/candidate.so', '--ro-bind', worker, '/worker', '--chdir', '/tmp',
    '/usr/bin/prlimit', ...prlimitArgs(BLIND_RUNTIME_SANDBOX_LIMITS), '/worker', '/candidate.so',
  ];
}
