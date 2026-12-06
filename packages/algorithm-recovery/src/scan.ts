import { CONSTANT_SIGNATURES, matchConfidence, type ConstantSignature } from './constants.js';
import type { AlgorithmFinding, ChecksumResult } from './types.js';

/**
 * Find every occurrence of a constant signature in the input.
 *
 * The scan is a plain substring search over the whole bounded input. A constant table is not
 * endian-ambiguous when it is a byte sequence from a specification, so only the literal order is
 * searched; `endianAgnostic` signatures additionally search the reversed byte order.
 */
export function scanConstants(bytes: Buffer, options: { maxFindings: number; maxScanBytes: number }): AlgorithmFinding[] {
  const findings: AlgorithmFinding[] = [];
  const limit = Math.min(bytes.length, options.maxScanBytes);
  const seen = new Set<string>();
  for (const signature of CONSTANT_SIGNATURES) {
    if (findings.length >= options.maxFindings) break;
    const variants: Buffer[] = [signature.bytes];
    if (signature.endianAgnostic) variants.push(Buffer.from(signature.bytes).reverse());
    for (const needle of variants) {
      let offset = bytes.indexOf(needle, 0);
      while (offset >= 0 && offset < limit) {
        // One finding per signature and offset; the same table at the same place is one fact.
        const key = `${signature.algorithm}\u0000${signature.variant ?? ''}\u0000${offset}`;
        if (!seen.has(key)) {
          seen.add(key);
          findings.push(toFinding(signature, offset, needle.length, offset === bytes.indexOf(signature.bytes, 0)));
        }
        if (findings.length >= options.maxFindings) break;
        offset = bytes.indexOf(needle, offset + 1);
      }
      if (findings.length >= options.maxFindings) break;
    }
  }
  return findings.sort((left, right) => left.locator.offset - right.locator.offset || left.algorithm.localeCompare(right.algorithm));
}

function toFinding(signature: ConstantSignature, offset: number, length: number, primary: boolean): AlgorithmFinding {
  return {
    id: `${signature.algorithm}:${signature.variant ?? 'default'}:${offset}`,
    algorithm: signature.algorithm,
    variant: signature.variant,
    confidence: matchConfidence(signature),
    basis: signature.basis,
    locator: { offset, length },
    rationale: signature.rationale,
    limitations: [...signature.limitations, ...(primary ? [] : ['A later occurrence of the same constant; only the first is reported as the primary location'])],
    details: { ...(signature.details ?? {}), matchLength: length, ...(primary ? {} : { primary: false }) },
  };
}

/** CRC-32 (reflected, polynomial 0xedb88320) over a byte range. */
export function crc32(bytes: Buffer, start = 0, end = bytes.length): number {
  let crc = 0xffffffff;
  for (let index = start; index < end; index++) {
    crc ^= bytes[index]!;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** CRC-32C (Castagnoli, reflected, polynomial 0x82f63b78) over a byte range. */
export function crc32c(bytes: Buffer, start = 0, end = bytes.length): number {
  let crc = 0xffffffff;
  for (let index = start; index < end; index++) {
    crc ^= bytes[index]!;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0x82f63b78 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Adler-32 (RFC 1950) over a byte range. */
export function adler32(bytes: Buffer, start = 0, end = bytes.length): number {
  let a = 1;
  let b = 0;
  for (let index = start; index < end; index++) {
    a = (a + bytes[index]!) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** CRC-16/ARC (reflected, polynomial 0xa001) over a byte range. */
export function crc16Arc(bytes: Buffer, start = 0, end = bytes.length): number {
  let crc = 0;
  for (let index = start; index < end; index++) {
    crc ^= bytes[index]!;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xa001 : 0);
  }
  return crc & 0xffff;
}

export interface ChecksumProbe {
  algorithm: string;
  compute: (bytes: Buffer, start: number, end: number) => number;
  width: 1 | 2 | 4;
  /** True when the stored value is little-endian. */
  littleEndian: boolean;
  rationale: string;
}

export const CHECKSUM_PROBES: readonly ChecksumProbe[] = Object.freeze([
  { algorithm: 'crc32', compute: crc32, width: 4, littleEndian: true, rationale: 'CRC-32 with reflected polynomial 0xedb88320, the zlib/PNG/Ethernet variant' },
  { algorithm: 'crc32c', compute: crc32c, width: 4, littleEndian: true, rationale: 'CRC-32C with reflected polynomial 0x82f63b78, the Castagnoli variant' },
  { algorithm: 'adler32', compute: adler32, width: 4, littleEndian: true, rationale: 'Adler-32 as defined in RFC 1950' },
  { algorithm: 'crc16-arc', compute: crc16Arc, width: 2, littleEndian: true, rationale: 'CRC-16/ARC with reflected polynomial 0xa001' },
]);

function readStored(bytes: Buffer, offset: number, width: 1 | 2 | 4, littleEndian: boolean): number | null {
  if (offset < 0 || offset + width > bytes.length) return null;
  if (width === 1) return bytes[offset]!;
  if (width === 2) return littleEndian ? bytes.readUInt16LE(offset) : bytes.readUInt16BE(offset);
  return littleEndian ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset);
}

/**
 * Verify a stored checksum against a recomputed one.
 *
 * A match is reported as VERIFIED because the value was actually recomputed. A mismatch is
 * reported as a fact about the bytes — it does NOT mean the algorithm is wrong, only that this
 * region does not produce this stored value.
 */
export function verifyChecksum(bytes: Buffer, probe: ChecksumProbe, coveredOffset: number, coveredLength: number, storedOffset: number): ChecksumResult | null {
  const end = coveredOffset + coveredLength;
  if (coveredOffset < 0 || coveredLength < 0 || end > bytes.length) return null;
  const stored = readStored(bytes, storedOffset, probe.width, probe.littleEndian);
  if (stored === null) return null;
  const computed = probe.compute(bytes, coveredOffset, end);
  const verified = computed === stored;
  const hex = (value: number): string => `0x${value.toString(16).padStart(probe.width * 2, '0')}`;
  return {
    id: `${probe.algorithm}:${storedOffset}:${coveredOffset}`,
    algorithm: probe.algorithm,
    coveredOffset, coveredLength, storedOffset,
    storedValue: hex(stored),
    computedValue: hex(computed),
    verified,
    confidence: verified ? 'VERIFIED' : 'EVIDENCE',
    rationale: verified
      ? `The ${probe.algorithm} of bytes [${coveredOffset}, ${end}) was recomputed and equals the stored value at ${storedOffset}`
      : `The ${probe.algorithm} of bytes [${coveredOffset}, ${end}) does not equal the stored value at ${storedOffset}`,
    limitations: verified
      ? ['A verified checksum proves the covered bytes produce this value; it does not prove the bytes are authentic or unmodified by an adversary']
      : ['A mismatch means this region does not produce this stored value; the region boundary, the variant or the byte order may differ'],
  };
}
