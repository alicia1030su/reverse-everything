import { describe, expect, it } from 'vitest';
import {
  BLIND_COMPILE_SANDBOX_LIMITS,
  BLIND_RUNTIME_SANDBOX_LIMITS,
  buildBlindCompileArgs,
  buildBlindRuntimeArgs,
  prlimitArgs,
} from '../../scripts/blind-sandbox-policy.mjs';

describe('blind sandbox resource policy', () => {
  it('keeps compilation within the original resource envelope', () => {
    expect(BLIND_COMPILE_SANDBOX_LIMITS).toEqual({
      memoryBytes: 1_073_741_824,
      cpuSeconds: 30,
      maxProcesses: 64,
      maxFileBytes: 67_108_864,
      maxOpenFiles: 128,
    });
  });

  it('uses a runner-compatible runtime process limit without weakening other limits', () => {
    expect(BLIND_RUNTIME_SANDBOX_LIMITS).toEqual({
      memoryBytes: 268_435_456,
      cpuSeconds: 60,
      maxProcesses: 128,
      maxFileBytes: 8_388_608,
      maxOpenFiles: 64,
    });
    expect(prlimitArgs(BLIND_RUNTIME_SANDBOX_LIMITS)).toContain('--nproc=128');
  });

  it('creates the compile namespace before applying process limits', () => {
    const args = buildBlindCompileArgs('/tmp/blind-build');
    const namespaceIndex = args.indexOf('--unshare-all');
    const prlimitIndex = args.indexOf('/usr/bin/prlimit');
    expect(args[0]).toBe('bwrap');
    expect(namespaceIndex).toBeGreaterThan(0);
    expect(prlimitIndex).toBeGreaterThan(namespaceIndex);
    expect(args.slice(prlimitIndex)).toContain('--nproc=64');
    expect(args).toContain('/usr/bin/gcc');
    expect(args).toContain('/etc');
    expect(args.at(-1)).toBe('candidate.so');
  });

  it('creates the runtime namespace before applying process limits', () => {
    const args = buildBlindRuntimeArgs({ worker: '/tmp/worker', candidate: '/tmp/candidate.so' });
    const namespaceIndex = args.indexOf('--unshare-all');
    const prlimitIndex = args.indexOf('/usr/bin/prlimit');
    expect(args[0]).toBe('bwrap');
    expect(namespaceIndex).toBeGreaterThan(0);
    expect(prlimitIndex).toBeGreaterThan(namespaceIndex);
    expect(args.slice(prlimitIndex)).toContain('--nproc=128');
    expect(args.at(-2)).toBe('/worker');
    expect(args.at(-1)).toBe('/candidate.so');
  });
});
