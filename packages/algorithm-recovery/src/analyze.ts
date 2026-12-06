import { createHash } from 'node:crypto';
import { parseStructures } from './formats.js';
import { CHECKSUM_PROBES, scanConstants, verifyChecksum } from './scan.js';
import {
  DEFAULT_RECOVERY_LIMITS, RecoveryError,
  type ChecksumResult, type RecoveryLimits, type RecoveryReport,
} from './types.js';

export interface AnalyzeOptions {
  limits?: Partial<RecoveryLimits>;
  /** Explicit checksum regions to verify. Without them no checksum is claimed. */
  checksumRegions?: Array<{ algorithm?: string; coveredOffset: number; coveredLength: number; storedOffset: number }>;
}

/**
 * Recover algorithms, checksums and structures from a binary.
 *
 * Nothing is executed, decompressed or decrypted. A cryptographic primitive is reported only when
 * a constant specific to it is present, and a checksum is only VERIFIED when it was recomputed
 * and matched the stored value.
 */
export function analyzeRecovery(bytes: Buffer, options: AnalyzeOptions = {}): RecoveryReport {
  const limits: RecoveryLimits = { ...DEFAULT_RECOVERY_LIMITS, ...options.limits };
  if (bytes.length === 0) throw new RecoveryError('Input is empty', 'EMPTY_INPUT');
  if (bytes.length > limits.maxBytes) throw new RecoveryError(`Input of ${bytes.length} bytes exceeds the ${limits.maxBytes}-byte limit`, 'INPUT_TOO_LARGE');
  const limitations: string[] = [];
  let truncated = false;

  const algorithms = scanConstants(bytes, { maxFindings: limits.maxFindings, maxScanBytes: limits.maxScanBytes });
  if (algorithms.length >= limits.maxFindings) { truncated = true; limitations.push(`Algorithm findings were capped at ${limits.maxFindings}`); }
  if (bytes.length > limits.maxScanBytes) limitations.push(`Constant scanning was limited to the first ${limits.maxScanBytes} bytes`);

  const checksums: ChecksumResult[] = [];
  for (const region of options.checksumRegions ?? []) {
    const probes = region.algorithm === undefined
      ? CHECKSUM_PROBES
      : CHECKSUM_PROBES.filter(probe => probe.algorithm === region.algorithm);
    if (probes.length === 0) {
      limitations.push(`Unknown checksum algorithm ${JSON.stringify(region.algorithm)} was requested and not verified`);
      continue;
    }
    for (const probe of probes) {
      const result = verifyChecksum(bytes, probe, region.coveredOffset, region.coveredLength, region.storedOffset);
      if (result) checksums.push(result);
      else limitations.push(`Checksum region [${region.coveredOffset}, ${region.coveredOffset + region.coveredLength}) lies outside the input`);
    }
  }
  if (!options.checksumRegions?.length) limitations.push('No checksum region was supplied, so no checksum was verified');

  const structures = parseStructures(bytes, {
    maxStructures: limits.maxStructures, maxFields: limits.maxFields, maxDepth: limits.maxDepth, maxScanBytes: limits.maxScanBytes,
  });
  if (structures.length >= limits.maxStructures) { truncated = true; limitations.push(`Structures were capped at ${limits.maxStructures}`); }

  limitations.push('Nothing was executed, decompressed or decrypted; compressed and encrypted content remains unread');
  limitations.push('A constant table match proves the table is present, not that the algorithm is used on this input');
  if (algorithms.length === 0) limitations.push('No known algorithm constant was observed; absence is not evidence that no algorithm is used');
  if (structures.length === 0) limitations.push('No known structure signature was observed');

  return {
    schemaVersion: 1,
    inputSha256: createHash('sha256').update(bytes).digest('hex'),
    inputSize: bytes.length,
    algorithms, checksums, structures,
    limitations: [...new Set(limitations)],
    truncated,
  };
}
