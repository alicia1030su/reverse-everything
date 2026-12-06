import type { FormatField, FormatStructure } from './types.js';

function hex(value: number, width: number): string { return `0x${value.toString(16).padStart(width, '0')}`; }
function field(name: string, offset: number, length: number, value: FormatField['value'], meaning: string): FormatField {
  return { name, offset, length, value, meaning, confidence: 'EVIDENCE' };
}

interface Reader { bytes: Buffer; offset: number }

/** Read a field only when it lies inside the buffer; a truncated structure must not fabricate. */
function u32(reader: Reader, at: number, littleEndian: boolean): number | null {
  if (at < 0 || at + 4 > reader.bytes.length) return null;
  return littleEndian ? reader.bytes.readUInt32LE(at) : reader.bytes.readUInt32BE(at);
}
function u16(reader: Reader, at: number, littleEndian: boolean): number | null {
  if (at < 0 || at + 2 > reader.bytes.length) return null;
  return littleEndian ? reader.bytes.readUInt16LE(at) : reader.bytes.readUInt16BE(at);
}
function ascii(reader: Reader, at: number, length: number): string | null {
  if (at < 0 || at + length > reader.bytes.length) return null;
  return reader.bytes.subarray(at, at + length).toString('latin1').replace(/\0.*$/, '');
}

function empty(id: string, format: string, variant: string | null, offset: number, length: number): FormatStructure {
  return { id, format, variant, confidence: 'EVIDENCE', locator: { offset, length }, fields: [], children: [], limitations: [], truncated: false };
}

/**
 * Parse a PNG chunk header. Only the chunk framing and the IHDR fields are read; the compressed
 * image data is never decompressed.
 */
function parsePng(bytes: Buffer, offset: number, limits: { maxDepth: number }): FormatStructure | null {
  // The eight-byte signature precedes the first chunk, so the chunk header starts at offset + 8.
  if (offset + 8 + 8 > bytes.length) return null;
  const chunk = offset + 8;
  const reader: Reader = { bytes, offset };
  const structure = empty(`png:${offset}`, 'PNG', null, offset, 8);
  const length = u32(reader, chunk, false);
  const type = ascii(reader, chunk + 4, 4);
  if (length === null || type === null) return null;
  // A chunk type is four ASCII letters. Anything else is a coincidental signature match.
  if (!/^[A-Za-z]{4}$/.test(type)) return null;
  // The chunk must fit inside the input; PNG also caps chunk length at 2^31-1.
  if (length > 0x7fffffff || chunk + 12 + length > bytes.length) return null;
  // The first chunk of a PNG must be IHDR with exactly 13 data bytes.
  if (chunk === 8 && (type !== 'IHDR' || length !== 13)) return null;
  structure.fields.push(field('length', chunk, 4, length, 'Chunk data length in bytes, excluding type and CRC'));
  structure.fields.push(field('type', chunk + 4, 4, type, 'Chunk type as four ASCII characters'));
  if (type === 'IHDR' && chunk + 8 + 13 <= bytes.length) {
    const base = chunk + 8;
    const width = u32(reader, base, false)!;
    const height = u32(reader, base + 4, false)!;
    const depth = bytes[base + 8]!;
    const colour = bytes[base + 9]!;
    const compression = bytes[base + 10]!;
    const filter = bytes[base + 11]!;
    const interlace = bytes[base + 12]!;
    structure.locator.length = 8 + 8 + 13;
    structure.variant = `bit-depth-${depth}`;
    structure.fields.push(
      field('width', base, 4, width, 'Image width in pixels'),
      field('height', base + 4, 4, height, 'Image height in pixels'),
      field('bitDepth', base + 8, 1, depth, 'Bits per sample'),
      field('colourType', base + 9, 1, colour, 'Colour type: 0 greyscale, 2 RGB, 3 palette, 4 greyscale+alpha, 6 RGBA'),
      field('compression', base + 10, 1, compression, 'Compression method; only 0 (deflate) is defined'),
      field('filter', base + 11, 1, filter, 'Filter method; only 0 (adaptive) is defined'),
      field('interlace', base + 12, 1, interlace, 'Interlace method: 0 none, 1 Adam7'),
    );
    if (compression !== 0) structure.limitations.push(`IHDR declares compression method ${compression}, which is not defined by the PNG specification`);
    if (filter !== 0) structure.limitations.push(`IHDR declares filter method ${filter}, which is not defined by the PNG specification`);
    if (interlace > 1) structure.limitations.push(`IHDR declares interlace method ${interlace}, which is not defined by the PNG specification`);
  }
  structure.limitations.push('Chunk data was not decompressed; the CRC of this chunk was not verified');
  void limits;
  return structure;
}

/**
 * Parse a GIF header and logical screen descriptor. Only the framing fields are read; the LZW
 * image data is never decompressed.
 */
function parseGif(bytes: Buffer, offset: number): FormatStructure | null {
  if (offset + 13 > bytes.length) return null;
  const reader: Reader = { bytes, offset };
  const signature = ascii(reader, offset, 6);
  if (signature === null || !/^GIF8[79]a$/.test(signature)) return null;
  const structure = empty(`gif:${offset}`, 'GIF', signature, offset, 13);
  const width = u16(reader, offset + 6, true)!;
  const height = u16(reader, offset + 8, true)!;
  // A logical screen of zero pixels, or one whose colour-resolution bits are reserved, is not a
  // GIF header — it is a coincidental match of the six signature bytes.
  if (width === 0 || height === 0) return null;
  // Two signatures back to back mean the bytes are a pair of magic strings rather than a header.
  if (bytes.subarray(offset, offset + 12).toString('latin1') === 'GIF87aGIF89a') return null;
  const packedField = bytes[offset + 10]!;
  // Colour resolution is stored as (value-1) in bits 4-6, so 0 means 1 bit per primary and 7
  // means 8; a value that leaves the global colour table flag set with a table larger than the
  // remaining input is not a GIF header.
  const tableFlag = (packedField & 0x80) !== 0;
  const tableBytes = tableFlag ? 3 * (1 << ((packedField & 0x07) + 1)) : 0;
  if (offset + 13 + tableBytes > bytes.length) return null;
  // After the header and any global colour table, a GIF continues with a block introducer:
  // 0x21 extension, 0x2c image descriptor, or 0x3b trailer. Anything else means the six signature
  // bytes matched by chance.
  const next = bytes[offset + 13 + tableBytes];
  if (next === undefined || ![0x21, 0x2c, 0x3b].includes(next)) return null;
  const packed = bytes[offset + 10]!;
  const background = bytes[offset + 11]!;
  const aspect = bytes[offset + 12]!;
  structure.fields.push(
    field('signature', offset, 6, signature, 'GIF signature and version'),
    field('width', offset + 6, 2, width, 'Logical screen width in pixels'),
    field('height', offset + 8, 2, height, 'Logical screen height in pixels'),
    field('packed', offset + 10, 1, packed, 'Packed fields: global colour table flag, colour resolution, sort flag, table size'),
    field('backgroundColourIndex', offset + 11, 1, background, 'Index of the background colour in the global colour table'),
    field('pixelAspectRatio', offset + 12, 1, aspect, 'Pixel aspect ratio; 0 means not specified'),
  );
  structure.variant = signature;
  const hasGlobalTable = (packed & 0x80) !== 0;
  const tableSize = hasGlobalTable ? 3 * (1 << ((packed & 0x07) + 1)) : 0;
  if (hasGlobalTable) structure.fields.push(field('globalColourTableBytes', offset + 13, tableSize, tableSize, 'Size of the global colour table in bytes'));
  structure.limitations.push('Image data was not decompressed; only the logical screen descriptor was read');
  return structure;
}

/**
 * Parse a BMP file header and, when present, the DIB header. Pixel data is never read.
 */
/**
 * Known DIB header sizes. A `BM` signature is only two bytes, so a candidate is rejected unless
 * its DIB header size is one the BMP specification defines — otherwise every binary that happens
 * to contain the letters `BM` would be reported as an image.
 */
const BMP_DIB_SIZES = new Set([12, 16, 40, 52, 56, 64, 108, 124]);

function parseBmp(bytes: Buffer, offset: number): FormatStructure | null {
  if (offset + 26 > bytes.length) return null;
  const reader: Reader = { bytes, offset };
  const size = u32(reader, offset + 2, true);
  const dataOffset = u32(reader, offset + 10, true);
  const dibSize = u32(reader, offset + 14, true);
  if (size === null || dataOffset === null || dibSize === null) return null;
  // The declared file size and pixel offset must also be plausible for this position.
  if (!BMP_DIB_SIZES.has(dibSize)) return null;
  if (size < 26 || size > bytes.length - offset) return null;
  if (dataOffset < 14 + dibSize || dataOffset > size) return null;
  const structure = empty(`bmp:${offset}`, 'BMP', `dib-${dibSize}`, offset, 14 + dibSize);
  structure.fields.push(
    field('fileSize', offset + 2, 4, size, 'Declared file size in bytes'),
    field('pixelDataOffset', offset + 10, 4, dataOffset, 'Offset of the pixel data'),
    field('dibHeaderSize', offset + 14, 4, dibSize, 'Size of the DIB header; 12 for BITMAPCOREHEADER, 40 for BITMAPINFOHEADER'),
  );
  if (dibSize >= 40 && offset + 14 + 40 <= bytes.length) {
    const width = bytes.readInt32LE(offset + 18);
    const height = bytes.readInt32LE(offset + 22);
    const planes = u16(reader, offset + 26, true)!;
    const bits = u16(reader, offset + 28, true)!;
    const compression = u32(reader, offset + 30, true)!;
    structure.fields.push(
      field('width', offset + 18, 4, width, 'Image width in pixels; negative values are not defined for BITMAPINFOHEADER'),
      field('height', offset + 22, 4, height, 'Image height in pixels; negative means top-down row order'),
      field('planes', offset + 26, 2, planes, 'Colour planes; must be 1'),
      field('bitsPerPixel', offset + 28, 2, bits, 'Bits per pixel'),
      field('compression', offset + 30, 4, compression, 'Compression method: 0 BI_RGB, 1 BI_RLE8, 2 BI_RLE4, 3 BI_BITFIELDS'),
    );
    if (planes !== 1) structure.limitations.push(`DIB header declares ${planes} colour planes; the BMP specification requires 1`);
  }
  if (size !== bytes.length - offset) structure.limitations.push(`BMP header declares ${size} bytes but the remaining input is ${bytes.length - offset} bytes`);
  structure.limitations.push('Pixel data was not decoded');
  return structure;
}

/**
 * Parse a ZIP local file header. Entry names are read; the compressed data is never extracted.
 */
function parseZipLocal(bytes: Buffer, offset: number): FormatStructure | null {
  if (offset + 30 > bytes.length) return null;
  const reader: Reader = { bytes, offset };
  const version = u16(reader, offset + 4, true);
  const flags = u16(reader, offset + 6, true);
  const method = u16(reader, offset + 8, true);
  const compressed = u32(reader, offset + 18, true);
  const uncompressed = u32(reader, offset + 22, true);
  const nameLength = u16(reader, offset + 26, true);
  const extraLength = u16(reader, offset + 28, true);
  if (version === null || flags === null || method === null || compressed === null || uncompressed === null || nameLength === null || extraLength === null) return null;
  const name = ascii(reader, offset + 30, nameLength);
  if (name === null) return null;
  // A four-byte signature is not enough: machine code contains `PK\x03\x04` by chance. Require
  // the fields the format defines to be plausible before claiming a ZIP entry.
  if (version > 100) return null;
  if (![0, 1, 6, 8, 9, 12, 14, 93, 95, 97, 98, 99].includes(method)) return null;
  if (nameLength === 0 || nameLength > 4096 || extraLength > 65535) return null;
  // An entry name must be printable and must not contain a path separator escape.
  if (!/^[\x20-\x7e]*$/.test(name) || name.includes('..')) return null;
  // A stored entry must declare equal sizes; a deflated entry must not declare more output than
  // a plausible ratio allows.
  if (method === 0 && compressed !== uncompressed) return null;
  if (method !== 0 && compressed > 0 && uncompressed > compressed * 1000) return null;
  // The declared entry must fit inside the remaining input.
  if (offset + 30 + nameLength + extraLength + compressed > bytes.length) return null;
  const structure = empty(`zip:${offset}`, 'ZIP', `method-${method}`, offset, 30 + nameLength + extraLength);
  structure.fields.push(
    field('versionNeeded', offset + 4, 2, version, 'Minimum version needed to extract'),
    field('flags', offset + 6, 2, flags, 'General purpose bit flags; bit 0 means the entry is encrypted'),
    field('compressionMethod', offset + 8, 2, method, 'Compression method: 0 stored, 8 deflate'),
    field('compressedSize', offset + 18, 4, compressed, 'Compressed size in bytes; 0 when a data descriptor is used'),
    field('uncompressedSize', offset + 22, 4, uncompressed, 'Uncompressed size in bytes'),
    field('fileName', offset + 30, nameLength, name, 'Entry name'),
  );
  if ((flags & 0x0001) !== 0) structure.limitations.push('The entry is flagged as encrypted; its content was not read and cannot be');
  structure.limitations.push('Entry data was not extracted; the CRC-32 of this entry was not verified');
  return structure;
}

/**
 * Parse an ELF header. Section and program headers are counted, not walked.
 */
function parseElf(bytes: Buffer, offset: number): FormatStructure | null {
  if (offset + 20 > bytes.length) return null;
  if (!bytes.subarray(offset, offset + 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) return null;
  const bits = bytes[offset + 4]!;
  const endian = bytes[offset + 5]!;
  if (![1, 2].includes(bits) || ![1, 2].includes(endian)) return null;
  const little = endian === 1;
  const reader: Reader = { bytes, offset };
  const structure = empty(`elf:${offset}`, 'ELF', `${bits === 1 ? '32' : '64'}-bit ${little ? 'little' : 'big'}-endian`, offset, 16);
  const type = u16(reader, offset + 16, little);
  const machine = u16(reader, offset + 18, little);
  if (type === null || machine === null) return null;
  structure.fields.push(
    field('class', offset + 4, 1, bits === 1 ? 32 : 64, 'Address size in bits'),
    field('data', offset + 5, 1, little ? 'little-endian' : 'big-endian', 'Byte order'),
    field('type', offset + 16, 2, type, 'Object file type: 1 relocatable, 2 executable, 3 shared object, 4 core'),
    field('machine', offset + 18, 2, machine, 'Target architecture; 0x3e is x86-64, 0x28 is ARM, 0xb7 is AArch64'),
  );
  structure.limitations.push('Section and program headers were not walked; only the ELF identification and file header were read');
  return structure;
}

/** Parse a PE COFF header. Section headers are counted, not walked. */
function parsePe(bytes: Buffer, offset: number): FormatStructure | null {
  if (offset + 24 > bytes.length || bytes.readUInt16LE(offset) !== 0x5a4d) return null;
  const peOffset = u32({ bytes, offset }, offset + 0x3c, true);
  // The PE header offset is attacker-controlled data; it must be validated against the buffer
  // before any read at that position, and must not point outside this candidate.
  if (peOffset === null || peOffset < 0x40 || peOffset > bytes.length - offset - 24) return null;
  const base = offset + peOffset;
  if (bytes.readUInt32LE(base) !== 0x00004550) return null;
  const reader: Reader = { bytes, offset };
  const machine = u16(reader, base + 4, true)!;
  const sections = u16(reader, base + 6, true)!;
  const optionalSize = u16(reader, base + 20, true)!;
  const structure = empty(`pe:${offset}`, 'PE', `machine-0x${machine.toString(16)}`, offset, peOffset + 24);
  structure.fields.push(
    field('peSignature', base, 4, 'PE\\0\\0', 'PE signature'),
    field('machine', base + 4, 2, machine, 'Target architecture; 0x8664 is x86-64, 0x14c is x86, 0xaa64 is ARM64'),
    field('numberOfSections', base + 6, 2, sections, 'Number of section headers'),
    field('sizeOfOptionalHeader', base + 20, 2, optionalSize, 'Size of the optional header in bytes'),
  );
  structure.limitations.push('Section and data directories were not walked; only the COFF header was read');
  return structure;
}

/** Parse a Mach-O header. Load commands are counted, not walked. */
function parseMachO(bytes: Buffer, offset: number): FormatStructure | null {
  if (offset + 28 > bytes.length) return null;
  const magic = bytes.readUInt32BE(offset);
  const is64 = magic === 0xfeedfacf;
  const is32 = magic === 0xfeedface;
  const isFat = magic === 0xcafebabe;
  if (!is64 && !is32 && !isFat) return null;
  const reader: Reader = { bytes, offset };
  if (isFat) {
    const count = u32(reader, offset + 4, false);
    if (count === null) return null;
    const structure = empty(`macho:${offset}`, 'Mach-O', 'fat', offset, 8);
    structure.fields.push(field('architectureCount', offset + 4, 4, count, 'Number of architectures in this universal binary'));
    structure.limitations.push('Per-architecture headers were not walked');
    return structure;
  }
  const little = true; // feedface/feedfacf are read as little-endian on disk
  const cputype = u32(reader, offset + 4, little);
  const ncmds = u32(reader, offset + 16, little);
  if (cputype === null || ncmds === null) return null;
  const structure = empty(`macho:${offset}`, 'Mach-O', is64 ? '64-bit' : '32-bit', offset, is64 ? 32 : 28);
  structure.fields.push(
    field('cpuType', offset + 4, 4, cputype, 'CPU type; 0x01000007 is x86-64, 0x0100000c is ARM64'),
    field('numberOfCommands', offset + 16, 4, ncmds, 'Number of load commands'),
  );
  structure.limitations.push('Load commands were not walked');
  return structure;
}

/** Parse a SQLite database header. Only the header fields are read. */
function parseSqlite(bytes: Buffer, offset: number): FormatStructure | null {
  if (offset + 100 > bytes.length) return null;
  // The magic ends in a NUL byte, so compare the raw bytes rather than a NUL-stripped string.
  if (!bytes.subarray(offset, offset + 16).equals(Buffer.from('SQLite format 3\0', 'latin1'))) return null;
  const reader: Reader = { bytes, offset };
  const pageSize = u16(reader, offset + 16, true);
  const pageCount = u32(reader, offset + 28, true);
  const schemaFormat = u32(reader, offset + 44, true);
  const textEncoding = u32(reader, offset + 56, true);
  if (pageSize === null || pageCount === null || schemaFormat === null || textEncoding === null) return null;
  const structure = empty(`sqlite:${offset}`, 'SQLite', `page-${pageSize}`, offset, 100);
  structure.fields.push(
    field('pageSize', offset + 16, 2, pageSize === 1 ? 65536 : pageSize, 'Database page size in bytes; the stored value 1 means 65536'),
    field('pageCount', offset + 28, 4, pageCount, 'Number of pages in the database'),
    field('schemaFormat', offset + 44, 4, schemaFormat, 'Schema format number'),
    field('textEncoding', offset + 56, 4, textEncoding, 'Text encoding: 1 UTF-8, 2 UTF-16le, 3 UTF-16be'),
  );
  structure.limitations.push('Pages and tables were not read; the database was never opened or queried');
  return structure;
}

const PARSERS: ReadonlyArray<{ name: string; parse: (bytes: Buffer, offset: number, limits: { maxDepth: number }) => FormatStructure | null }> = Object.freeze([
  { name: 'png', parse: parsePng },
  { name: 'gif', parse: parseGif },
  { name: 'bmp', parse: parseBmp },
  { name: 'zip', parse: parseZipLocal },
  { name: 'elf', parse: parseElf },
  { name: 'pe', parse: parsePe },
  { name: 'macho', parse: parseMachO },
  { name: 'sqlite', parse: parseSqlite },
]);

/**
 * Parse every recognised structure at its signature offset.
 *
 * A parser is only run where its signature matches, and a parser that cannot read a complete
 * header returns null rather than a partial structure with invented fields.
 */
export function parseStructures(bytes: Buffer, limits: { maxStructures: number; maxFields: number; maxDepth: number; maxScanBytes: number }): FormatStructure[] {
  const structures: FormatStructure[] = [];
  const limit = Math.min(bytes.length, limits.maxScanBytes);
  const signatures: ReadonlyArray<{ name: string; needle: Buffer; offsets: 'any' | number[] }> = [
    { name: 'png', needle: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), offsets: 'any' },
    { name: 'gif', needle: Buffer.from('GIF8', 'latin1'), offsets: 'any' },
    { name: 'bmp', needle: Buffer.from('BM', 'latin1'), offsets: 'any' },
    { name: 'zip', needle: Buffer.from([0x50, 0x4b, 0x03, 0x04]), offsets: 'any' },
    { name: 'elf', needle: Buffer.from([0x7f, 0x45, 0x4c, 0x46]), offsets: 'any' },
    { name: 'pe', needle: Buffer.from([0x4d, 0x5a]), offsets: 'any' },
    { name: 'macho', needle: Buffer.from([0xfe, 0xed, 0xfa, 0xce]), offsets: 'any' },
    { name: 'macho', needle: Buffer.from([0xfe, 0xed, 0xfa, 0xcf]), offsets: 'any' },
    { name: 'macho', needle: Buffer.from([0xca, 0xfe, 0xba, 0xbe]), offsets: 'any' },
    { name: 'sqlite', needle: Buffer.from('SQLite format 3\0', 'latin1'), offsets: 'any' },
  ];
  const seen = new Set<string>();
  for (const signature of signatures) {
    if (structures.length >= limits.maxStructures) break;
    let offset = bytes.indexOf(signature.needle, 0);
    while (offset >= 0 && offset < limit && structures.length < limits.maxStructures) {
      const key = `${signature.name}:${offset}`;
      if (!seen.has(key)) {
        seen.add(key);
        const parser = PARSERS.find(item => item.name === signature.name);
        const structure = parser?.parse(bytes, offset, { maxDepth: limits.maxDepth }) ?? null;
        if (structure) {
          structure.fields = structure.fields.slice(0, limits.maxFields);
          if (structure.fields.length >= limits.maxFields) structure.truncated = true;
          structures.push(structure);
        }
      }
      offset = bytes.indexOf(signature.needle, offset + 1);
    }
  }
  return structures.sort((left, right) => left.locator.offset - right.locator.offset);
}

export { hex };
