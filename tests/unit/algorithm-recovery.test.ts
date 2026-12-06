import { describe, expect, it } from 'vitest';
import {
  CONSTANT_SIGNATURES, MINIMUM_SIGNATURE_BYTES, RecoveryError, adler32, analyzeRecovery, crc16Arc,
  crc32, crc32c, parseStructures, scanConstants, verifyChecksum, CHECKSUM_PROBES,
} from '@reverse/algorithm-recovery';

const pad = (value: Buffer, length = 64): Buffer => Buffer.concat([Buffer.alloc(16), value, Buffer.alloc(Math.max(0, length - value.length))]);

describe('constant signature table', () => {
  it('never contains a signature short enough to match by chance', () => {
    // A signature below the floor would fire on essentially every binary and carry no information.
    for (const signature of CONSTANT_SIGNATURES) {
      expect(signature.bytes.length, `${signature.algorithm}:${signature.variant ?? '-'}`).toBeGreaterThanOrEqual(MINIMUM_SIGNATURE_BYTES);
    }
  });

  it('declares a rationale and limitations for every signature', () => {
    for (const signature of CONSTANT_SIGNATURES) {
      expect(signature.rationale.length).toBeGreaterThan(10);
      expect(signature.limitations.length).toBeGreaterThan(0);
      // A table match must never be described as proof of use: every signature has to say what
      // it does NOT establish.
      const text = signature.limitations.join(' ');
      expect(text, `${signature.algorithm}:${signature.variant ?? '-'}`).toMatch(/not that|does not|not distinguished|not conclusive|not reveal|not which|supporting evidence/);
    }
  });

  it('keeps the AES and ARIA substitution boxes distinguishable', () => {
    const aes = CONSTANT_SIGNATURES.find(item => item.algorithm === 'aes' && item.variant === 'sbox');
    const aria = CONSTANT_SIGNATURES.find(item => item.algorithm === 'aria');
    expect(aes).toBeDefined();
    expect(aria).toBeDefined();
    // ARIA S1 shares a prefix with the AES S-box, so the ARIA signature must not be a prefix of it.
    expect(aes!.bytes.subarray(0, aria!.bytes.length).equals(aria!.bytes)).toBe(false);
    expect(aria!.bytes.indexOf(aes!.bytes)).toBe(-1);
  });
});

describe('constant scanning', () => {
  it('finds an AES S-box at its exact offset', () => {
    const sbox = Buffer.from('637c777bf26b6fc53001672bfed7ab76', 'hex');
    const bytes = pad(sbox);
    const findings = scanConstants(bytes, { maxFindings: 10, maxScanBytes: 1024 });
    const aes = findings.find(item => item.algorithm === 'aes');
    expect(aes).toBeDefined();
    expect(aes!.locator.offset).toBe(16);
    expect(aes!.locator.length).toBe(16);
    expect(aes!.confidence).toBe('EVIDENCE');
    expect(aes!.basis).toBe('constant-table');
  });

  it('finds the ChaCha20 sigma constant and reports the Salsa20 ambiguity', () => {
    const bytes = pad(Buffer.from('expand 32-byte k', 'latin1'));
    const finding = scanConstants(bytes, { maxFindings: 10, maxScanBytes: 1024 }).find(item => item.algorithm === 'chacha20');
    expect(finding).toBeDefined();
    expect(finding!.limitations.join(' ')).toMatch(/Salsa20/);
  });

  it('finds a SHA-256 IV in both byte orders', () => {
    const big = Buffer.from('6a09e667bb67ae853c6ef372a54ff53a510e527f9b05688c1f83d9ab5be0cd19', 'hex');
    const little = Buffer.from('67e6096a85ae67bb72f36e3c3af54fa5f520e8689b05688c1f83d9ab5be0cd19', 'hex');
    expect(scanConstants(pad(big), { maxFindings: 10, maxScanBytes: 1024 }).some(item => item.algorithm === 'sha256')).toBe(true);
    expect(scanConstants(pad(little), { maxFindings: 10, maxScanBytes: 1024 }).some(item => item.algorithm === 'sha256')).toBe(true);
  });

  it('reports nothing for random data', () => {
    // Deterministic pseudo-random bytes must not produce a finding.
    const bytes = Buffer.alloc(4096);
    for (let index = 0; index < bytes.length; index++) bytes[index] = (index * 7919 + 13) & 0xff;
    expect(scanConstants(bytes, { maxFindings: 100, maxScanBytes: 4096 })).toEqual([]);
  });

  it('does not report a 3-byte RSA exponent or a 4-byte TEA delta', () => {
    const bytes = pad(Buffer.concat([Buffer.from('010001', 'hex'), Buffer.from('9e3779b9', 'hex')]));
    const algorithms = scanConstants(bytes, { maxFindings: 50, maxScanBytes: 1024 }).map(item => item.algorithm);
    expect(algorithms).not.toContain('rsa');
    expect(algorithms).not.toContain('tea');
  });

  it('respects the finding cap and reports every occurrence offset', () => {
    const sbox = Buffer.from('637c777bf26b6fc53001672bfed7ab76', 'hex');
    const bytes = Buffer.concat([Buffer.alloc(8), sbox, Buffer.alloc(8), sbox, Buffer.alloc(8), sbox]);
    const findings = scanConstants(bytes, { maxFindings: 10, maxScanBytes: 1024 }).filter(item => item.algorithm === 'aes');
    expect(findings.map(item => item.locator.offset)).toEqual([8, 32, 56]);
    expect(scanConstants(bytes, { maxFindings: 1, maxScanBytes: 1024 })).toHaveLength(1);
  });
});

describe('checksum verification', () => {
  const payload = Buffer.from('the quick brown fox jumps over the lazy dog', 'latin1');

  it('computes the published check values', () => {
    // Reference values for this string, cross-checked against zlib and an independent CRC-32C.
    expect(crc32(payload)).toBe(0xce0c5114);
    expect(adler32(payload)).toBe(0x613c0ffa);
    expect(crc32c(payload)).toBe(0x3c18f4d6);
    expect(crc16Arc(payload)).toBe(0x4481);
  });

  it('verifies a stored checksum and marks it VERIFIED', () => {
    const value = crc32(payload);
    const bytes = Buffer.concat([payload, Buffer.alloc(4)]);
    bytes.writeUInt32LE(value, payload.length);
    const probe = CHECKSUM_PROBES.find(item => item.algorithm === 'crc32')!;
    const result = verifyChecksum(bytes, probe, 0, payload.length, payload.length);
    expect(result).not.toBeNull();
    expect(result!.verified).toBe(true);
    expect(result!.confidence).toBe('VERIFIED');
    expect(result!.storedValue).toBe(result!.computedValue);
  });

  it('reports a mismatch as a fact without claiming the algorithm is wrong', () => {
    const bytes = Buffer.concat([payload, Buffer.alloc(4)]);
    bytes.writeUInt32LE(0xdeadbeef, payload.length);
    const result = verifyChecksum(bytes, CHECKSUM_PROBES[0]!, 0, payload.length, payload.length);
    expect(result!.verified).toBe(false);
    expect(result!.confidence).toBe('EVIDENCE');
    expect(result!.limitations.join(' ')).toMatch(/may differ/);
  });

  it('refuses a region or stored offset outside the input', () => {
    const bytes = Buffer.alloc(16);
    const probe = CHECKSUM_PROBES[0]!;
    expect(verifyChecksum(bytes, probe, 0, 32, 0)).toBeNull();
    expect(verifyChecksum(bytes, probe, 0, 8, 14)).toBeNull();
    expect(verifyChecksum(bytes, probe, -1, 4, 0)).toBeNull();
  });

  it('verifies every probe against its own computed value', () => {
    for (const probe of CHECKSUM_PROBES) {
      const value = probe.compute(payload, 0, payload.length);
      const bytes = Buffer.concat([payload, Buffer.alloc(probe.width)]);
      if (probe.width === 4) bytes.writeUInt32LE(value, payload.length);
      else bytes.writeUInt16LE(value, payload.length);
      const result = verifyChecksum(bytes, probe, 0, payload.length, payload.length);
      expect(result!.verified, probe.algorithm).toBe(true);
    }
  });
});

describe('structure parsing', () => {
  it('parses a PNG IHDR and rejects an invalid compression method', () => {
    // A chunk is length(4) + type(4) + data(13) + CRC(4).
    const ihdr = Buffer.alloc(25);
    ihdr.writeUInt32BE(13, 0);
    ihdr.write('IHDR', 4, 'latin1');
    ihdr.writeUInt32BE(64, 8);
    ihdr.writeUInt32BE(32, 12);
    ihdr[16] = 8; ihdr[17] = 6; ihdr[18] = 0; ihdr[19] = 0; ihdr[20] = 0;
    ihdr.writeUInt32BE(0, 21);
    const bytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr]);
    const [structure] = parseStructures(bytes, { maxStructures: 5, maxFields: 20, maxDepth: 2, maxScanBytes: 1024 });
    expect(structure.format).toBe('PNG');
    expect(structure.variant).toBe('bit-depth-8');
    const fields = Object.fromEntries(structure.fields.map(item => [item.name, item.value]));
    expect(fields.width).toBe(64);
    expect(fields.height).toBe(32);
    expect(fields.colourType).toBe(6);

    // The IHDR data starts 8 bytes after the chunk header, which itself follows the 8-byte
    // signature, so the compression-method byte is at 8 + 8 + 10.
    const bad = Buffer.from(bytes);
    bad[8 + 8 + 10] = 9;
    const parsed = parseStructures(bad, { maxStructures: 5, maxFields: 20, maxDepth: 2, maxScanBytes: 1024 })[0]!;
    expect(parsed.limitations.join(' ')).toMatch(/compression method 9/);
  });

  it('rejects a PNG-like buffer whose chunk type is not four letters', () => {
    const fake = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([0, 0, 0, 13, 0x00, 0x01, 0x02, 0x03])]);
    expect(parseStructures(fake, { maxStructures: 5, maxFields: 20, maxDepth: 2, maxScanBytes: 1024 })).toEqual([]);
  });

  it('parses a BMP only when its DIB header size is one the format defines', () => {
    const build = (dibSize: number): Buffer => {
      const bytes = Buffer.alloc(64);
      bytes.write('BM', 0, 'latin1');
      bytes.writeUInt32LE(64, 2);
      bytes.writeUInt32LE(54, 10);
      bytes.writeUInt32LE(dibSize, 14);
      bytes.writeInt32LE(8, 18);
      bytes.writeInt32LE(8, 22);
      bytes.writeUInt16LE(1, 26);
      bytes.writeUInt16LE(24, 28);
      return bytes;
    };
    expect(parseStructures(build(40), { maxStructures: 5, maxFields: 20, maxDepth: 2, maxScanBytes: 1024 })[0]?.format).toBe('BMP');
    // A bogus DIB size is how a coincidental `BM` in machine code looks.
    expect(parseStructures(build(1224736700), { maxStructures: 5, maxFields: 20, maxDepth: 2, maxScanBytes: 1024 })).toEqual([]);
  });

  it('parses a ZIP local header only when its fields are self-consistent', () => {
    const build = (method: number, name: string, compressed: number, uncompressed: number): Buffer => {
      const nameBytes = Buffer.from(name, 'latin1');
      const bytes = Buffer.alloc(30 + nameBytes.length + 64);
      bytes.writeUInt32LE(0x04034b50, 0);
      bytes.writeUInt16LE(20, 4);
      bytes.writeUInt16LE(0, 6);
      bytes.writeUInt16LE(method, 8);
      bytes.writeUInt32LE(compressed, 18);
      bytes.writeUInt32LE(uncompressed, 22);
      bytes.writeUInt16LE(nameBytes.length, 26);
      bytes.writeUInt16LE(0, 28);
      nameBytes.copy(bytes, 30);
      return bytes;
    };
    const good = parseStructures(build(8, 'a.txt', 10, 100), { maxStructures: 5, maxFields: 20, maxDepth: 2, maxScanBytes: 1024 })[0];
    expect(good?.format).toBe('ZIP');
    expect(good?.fields.find(item => item.name === 'fileName')?.value).toBe('a.txt');
    // An undefined compression method means the signature matched by chance.
    expect(parseStructures(build(9292, 'a.txt', 10, 100), { maxStructures: 5, maxFields: 20, maxDepth: 2, maxScanBytes: 1024 })).toEqual([]);
    // A stored entry must declare equal sizes.
    expect(parseStructures(build(0, 'a.txt', 10, 100), { maxStructures: 5, maxFields: 20, maxDepth: 2, maxScanBytes: 1024 })).toEqual([]);
    // A non-printable name is not an entry name.
    expect(parseStructures(build(8, 'a\u0001b', 10, 100), { maxStructures: 5, maxFields: 20, maxDepth: 2, maxScanBytes: 1024 })).toEqual([]);
  });

  it('rejects two adjacent GIF signatures', () => {
    // `GIF87aGIF89a` is a pair of magic strings, not a header.
    const bytes = Buffer.concat([Buffer.from('GIF87aGIF89a', 'latin1'), Buffer.alloc(16)]);
    expect(parseStructures(bytes, { maxStructures: 5, maxFields: 20, maxDepth: 2, maxScanBytes: 1024 })).toEqual([]);
  });

  it('parses a GIF whose block introducer is valid', () => {
    const bytes = Buffer.alloc(32);
    bytes.write('GIF89a', 0, 'latin1');
    bytes.writeUInt16LE(4, 6);
    bytes.writeUInt16LE(4, 8);
    bytes[10] = 0x00; // no global colour table
    bytes[13] = 0x2c; // image descriptor
    const structure = parseStructures(bytes, { maxStructures: 5, maxFields: 20, maxDepth: 2, maxScanBytes: 1024 })[0];
    expect(structure?.format).toBe('GIF');
    expect(structure?.fields.find(item => item.name === 'width')?.value).toBe(4);
  });

  it('parses a PE header and refuses an out-of-range PE offset', () => {
    const bytes = Buffer.alloc(256);
    bytes.writeUInt16LE(0x5a4d, 0);
    bytes.writeUInt32LE(0x80, 0x3c);
    bytes.writeUInt32LE(0x00004550, 0x80);
    bytes.writeUInt16LE(0x8664, 0x84);
    bytes.writeUInt16LE(3, 0x86);
    bytes.writeUInt16LE(0xf0, 0x94);
    const structure = parseStructures(bytes, { maxStructures: 5, maxFields: 20, maxDepth: 2, maxScanBytes: 1024 })[0];
    expect(structure?.format).toBe('PE');
    expect(structure?.fields.find(item => item.name === 'numberOfSections')?.value).toBe(3);

    const hostile = Buffer.from(bytes);
    hostile.writeUInt32LE(0x7fffffff, 0x3c);
    expect(parseStructures(hostile, { maxStructures: 5, maxFields: 20, maxDepth: 2, maxScanBytes: 1024 })).toEqual([]);
  });

  it('parses a SQLite header', () => {
    const bytes = Buffer.alloc(128);
    bytes.write('SQLite format 3\0', 0, 'latin1');
    bytes.writeUInt16LE(4096, 16);
    bytes.writeUInt32LE(12, 28);
    bytes.writeUInt32LE(4, 44);
    bytes.writeUInt32LE(1, 56);
    const structure = parseStructures(bytes, { maxStructures: 5, maxFields: 20, maxDepth: 2, maxScanBytes: 1024 })[0];
    expect(structure?.format).toBe('SQLite');
    expect(structure?.fields.find(item => item.name === 'pageSize')?.value).toBe(4096);
    expect(structure?.limitations.join(' ')).toMatch(/never opened or queried/);
  });
});

describe('recovery report', () => {
  it('reports algorithms, structures and explicit limitations', () => {
    const bytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      (() => { const ihdr = Buffer.alloc(25); ihdr.writeUInt32BE(13, 0); ihdr.write('IHDR', 4, 'latin1'); ihdr.writeUInt32BE(1, 8); ihdr.writeUInt32BE(1, 12); ihdr[16] = 8; ihdr[17] = 0; ihdr.writeUInt32BE(0, 21); return ihdr; })(),
      Buffer.from('637c777bf26b6fc53001672bfed7ab76', 'hex'),
    ]);
    const report = analyzeRecovery(bytes);
    expect(report.schemaVersion).toBe(1);
    expect(report.inputSize).toBe(bytes.length);
    expect(report.inputSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(report.algorithms.some(item => item.algorithm === 'aes')).toBe(true);
    expect(report.structures.some(item => item.format === 'PNG')).toBe(true);
    expect(report.limitations.join(' ')).toMatch(/Nothing was executed, decompressed or decrypted/);
    expect(report.limitations.join(' ')).toMatch(/No checksum region was supplied/);
  });

  it('verifies a checksum when a region is supplied', () => {
    const payload = Buffer.from('payload bytes', 'latin1');
    const bytes = Buffer.concat([payload, Buffer.alloc(4)]);
    bytes.writeUInt32LE(crc32(payload), payload.length);
    const report = analyzeRecovery(bytes, { checksumRegions: [{ algorithm: 'crc32', coveredOffset: 0, coveredLength: payload.length, storedOffset: payload.length }] });
    expect(report.checksums).toHaveLength(1);
    expect(report.checksums[0]!.verified).toBe(true);
    expect(report.checksums[0]!.confidence).toBe('VERIFIED');
  });

  it('reports an unknown checksum algorithm instead of guessing', () => {
    const report = analyzeRecovery(Buffer.alloc(32), { checksumRegions: [{ algorithm: 'sha9000', coveredOffset: 0, coveredLength: 16, storedOffset: 16 }] });
    expect(report.checksums).toEqual([]);
    expect(report.limitations.join(' ')).toMatch(/Unknown checksum algorithm/);
  });

  it('rejects an empty and an oversized input', () => {
    expect(() => analyzeRecovery(Buffer.alloc(0))).toThrow(RecoveryError);
    expect(() => analyzeRecovery(Buffer.alloc(16), { limits: { maxBytes: 8 } })).toThrow(/exceeds/);
  });

  it('states that absence of a constant is not evidence of absence', () => {
    const report = analyzeRecovery(Buffer.from('plain text with no constants at all'));
    expect(report.algorithms).toEqual([]);
    expect(report.limitations.join(' ')).toMatch(/absence is not evidence/);
    expect(report.limitations.join(' ')).toMatch(/No known structure signature/);
  });
});
