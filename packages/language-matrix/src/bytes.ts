import { createHash } from 'node:crypto';
import { LanguageMatrixError } from './types.js';

/**
 * Bounds-checked reader over an immutable buffer. Every accessor fails closed on an
 * out-of-range read so a truncated or hostile container can never produce a fabricated fact.
 */
export class ByteReader {
  private cursor = 0;

  constructor(readonly bytes: Buffer, readonly littleEndian = true) {}

  get size(): number { return this.bytes.length; }
  get offset(): number { return this.cursor; }

  seek(offset: number): void {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.bytes.length) throw new LanguageMatrixError(`Offset ${offset} is outside the ${this.bytes.length}-byte input`, 'OUT_OF_RANGE');
    this.cursor = offset;
  }

  remaining(): number { return this.bytes.length - this.cursor; }

  private require(length: number): number {
    if (!Number.isSafeInteger(length) || length < 0) throw new LanguageMatrixError(`Invalid read length ${length}`, 'OUT_OF_RANGE');
    if (this.cursor + length > this.bytes.length) throw new LanguageMatrixError(`Read of ${length} bytes at ${this.cursor} exceeds the ${this.bytes.length}-byte input`, 'OUT_OF_RANGE');
    const start = this.cursor;
    this.cursor += length;
    return start;
  }

  u8(): number { return this.bytes[this.require(1)]!; }
  u16(): number { const s = this.require(2); return this.littleEndian ? this.bytes.readUInt16LE(s) : this.bytes.readUInt16BE(s); }
  u32(): number { const s = this.require(4); return this.littleEndian ? this.bytes.readUInt32LE(s) : this.bytes.readUInt32BE(s); }
  i32(): number { const s = this.require(4); return this.littleEndian ? this.bytes.readInt32LE(s) : this.bytes.readInt32BE(s); }
  u64(): bigint { const s = this.require(8); return this.littleEndian ? this.bytes.readBigUInt64LE(s) : this.bytes.readBigUInt64BE(s); }
  /** LEB128 unsigned, bounded to `maxBytes` so a malicious varint cannot loop forever. */
  varuint(maxBytes = 5): number {
    let result = 0; let shift = 0;
    for (let index = 0; index < maxBytes; index++) {
      const byte = this.u8();
      result += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7;
    }
    throw new LanguageMatrixError(`Varint exceeded ${maxBytes} bytes`, 'MALFORMED');
  }
  /** Signed LEB128, bounded to `maxBytes`. */
  varint(maxBytes = 5): number {
    let result = 0; let shift = 0; let byte = 0;
    for (let index = 0; index < maxBytes; index++) {
      byte = this.u8();
      result |= (byte & 0x7f) << shift;
      shift += 7;
      if ((byte & 0x80) === 0) {
        if (shift < 32 && (byte & 0x40) !== 0) result |= -(1 << shift);
        return result;
      }
    }
    throw new LanguageMatrixError(`Varint exceeded ${maxBytes} bytes`, 'MALFORMED');
  }
  take(length: number): Buffer { const s = this.require(length); return this.bytes.subarray(s, s + length); }
  peek(length: number): Buffer {
    if (this.cursor + length > this.bytes.length) return this.bytes.subarray(this.cursor);
    return this.bytes.subarray(this.cursor, this.cursor + length);
  }
  /** Fixed-width, NUL-terminated string field. Non-printable bytes are reported, not hidden. */
  fixedString(length: number): string { return this.take(length).toString('latin1').replace(/\0.*$/, ''); }
  /** Length-prefixed UTF-8 string; refuses lengths beyond the input. */
  prefixedString(): string { const length = this.u32(); return this.take(length).toString('utf8'); }
  slice(offset: number, length: number): Buffer {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > this.bytes.length) throw new LanguageMatrixError(`Slice ${offset}+${length} exceeds the ${this.bytes.length}-byte input`, 'OUT_OF_RANGE');
    return this.bytes.subarray(offset, offset + length);
  }
}

/** Read a little-endian unsigned value of 1/2/4/8 bytes at an absolute offset. */
export function readUInt(bytes: Buffer, offset: number, width: 1 | 2 | 4 | 8, littleEndian = true): number {
  if (offset < 0 || offset + width > bytes.length) throw new LanguageMatrixError(`Read of ${width} bytes at ${offset} exceeds the ${bytes.length}-byte input`, 'OUT_OF_RANGE');
  if (width === 1) return bytes[offset]!;
  if (width === 2) return littleEndian ? bytes.readUInt16LE(offset) : bytes.readUInt16BE(offset);
  if (width === 4) return littleEndian ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset);
  const value = littleEndian ? bytes.readBigUInt64LE(offset) : bytes.readBigUInt64BE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new LanguageMatrixError(`64-bit value at ${offset} exceeds the safe integer range`, 'OUT_OF_RANGE');
  return Number(value);
}

/** Bounded scan for printable ASCII runs. Offsets are absolute so every hit can be located. */
export function scanStrings(bytes: Buffer, options: { maxStrings: number; minLength?: number; start?: number; end?: number }): Array<{ offset: number; value: string }> {
  const minLength = options.minLength ?? 4;
  const start = Math.max(0, options.start ?? 0);
  const end = Math.min(bytes.length, options.end ?? bytes.length);
  const results: Array<{ offset: number; value: string }> = [];
  let runStart = -1;
  for (let index = start; index <= end; index++) {
    const byte = index < end ? bytes[index]! : 0;
    const printable = byte >= 0x20 && byte <= 0x7e;
    if (printable) { if (runStart < 0) runStart = index; continue; }
    if (runStart >= 0 && index - runStart >= minLength) {
      results.push({ offset: runStart, value: bytes.subarray(runStart, index).toString('latin1') });
      if (results.length >= options.maxStrings) return results;
    }
    runStart = -1;
  }
  return results;
}

export function sha256Hex(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }

/** Keep an identifier safe for reports and paths: bounded, no separators, no control bytes. */
export function safeToken(value: string, maxLength = 120): string {
  const cleaned = value.replace(/[^A-Za-z0-9._+\-]/g, '_').slice(0, maxLength);
  return cleaned || 'unnamed';
}

export function isPrintableAscii(value: string): boolean { return /^[\x20-\x7e]*$/.test(value); }
