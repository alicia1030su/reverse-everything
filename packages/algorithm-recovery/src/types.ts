/**
 * Wave 15 — algorithm and format recovery.
 *
 * Every result states how it was obtained. A cryptographic primitive is recognised only when the
 * bytes contain a constant that is specific to that primitive; a checksum is only reported as
 * verified when it was recomputed and matched. Nothing is executed, decompressed or decrypted.
 */

export type RecoveryConfidence = 'VERIFIED' | 'EVIDENCE' | 'INFERENCE' | 'UNKNOWN';

/** How a fact was established. */
export type RecoveryBasis =
  | 'constant-table'   // a byte sequence that only this algorithm emits
  | 'structure'        // a container field the format defines
  | 'recomputed'       // a value that was recomputed and matched
  | 'heuristic';       // a shape that suggests, but does not prove

export interface RecoveryLocator { offset: number; length: number }

export interface AlgorithmFinding {
  id: string;
  /** Stable identifier of the algorithm, e.g. `aes`, `sha256`, `crc32`. */
  algorithm: string;
  /** Variant or mode when the constants distinguish it. */
  variant: string | null;
  confidence: RecoveryConfidence;
  basis: RecoveryBasis;
  locator: RecoveryLocator;
  /** Why this classification was chosen, in terms of what the bytes contain. */
  rationale: string;
  /** What was NOT established, so a reader cannot over-read the finding. */
  limitations: string[];
  details: Record<string, string | number | boolean | null>;
}

export interface ChecksumResult {
  id: string;
  algorithm: string;
  /** Offset of the region the checksum covers. */
  coveredOffset: number;
  coveredLength: number;
  /** Offset of the stored checksum value. */
  storedOffset: number;
  storedValue: string;
  computedValue: string;
  /** True only when the recomputed value equals the stored one. */
  verified: boolean;
  confidence: RecoveryConfidence;
  rationale: string;
  limitations: string[];
}

export interface FormatField {
  name: string;
  offset: number;
  length: number;
  value: string | number | boolean | null;
  /** What the field means according to the format definition. */
  meaning: string;
  confidence: RecoveryConfidence;
}

export interface FormatStructure {
  id: string;
  format: string;
  variant: string | null;
  confidence: RecoveryConfidence;
  locator: RecoveryLocator;
  fields: FormatField[];
  /** Nested structures, bounded by depth. */
  children: FormatStructure[];
  limitations: string[];
  truncated: boolean;
}

export interface RecoveryReport {
  schemaVersion: 1;
  inputSha256: string;
  inputSize: number;
  algorithms: AlgorithmFinding[];
  checksums: ChecksumResult[];
  structures: FormatStructure[];
  /** Facts that could not be established, stated explicitly. */
  limitations: string[];
  truncated: boolean;
}

export interface RecoveryLimits {
  maxBytes: number;
  maxFindings: number;
  maxStructures: number;
  maxFields: number;
  maxDepth: number;
  maxScanBytes: number;
}

export const DEFAULT_RECOVERY_LIMITS: RecoveryLimits = Object.freeze({
  maxBytes: 512 * 1024 * 1024,
  maxFindings: 500,
  maxStructures: 200,
  maxFields: 400,
  maxDepth: 4,
  maxScanBytes: 64 * 1024 * 1024,
});

export class RecoveryError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = 'RecoveryError';
  }
}

/**
 * Algorithms this engine can recognise from constants. Recognition is deliberately limited to
 * primitives with published, unambiguous constant tables.
 */
export const KNOWN_ALGORITHMS: readonly string[] = Object.freeze([
  'aes', 'sha1', 'sha256', 'sha512', 'md5', 'sha3', 'blake2', 'crc32', 'crc32c', 'adler32',
  'chacha20', 'salsa20', 'tea', 'xtea', 'blowfish', 'twofish', 'serpent', 'camellia', 'seed',
  'sm4', 'aria', 'cast5', 'des', 'rc4', 'rsa', 'ecdsa', 'curve25519', 'secp256k1', 'base64', 'zlib',
]);
