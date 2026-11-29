import { describe, expect, it } from 'vitest';
import {
  BLIND_COMPILE_SANDBOX_LIMITS,
  BLIND_RUNTIME_SANDBOX_LIMITS,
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
});
