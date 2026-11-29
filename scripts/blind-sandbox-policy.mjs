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
