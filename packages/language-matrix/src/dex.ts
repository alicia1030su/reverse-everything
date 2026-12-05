import { ByteReader, readUInt } from './bytes.js';
import { LanguageMatrixError, type LanguageFact, type LanguageFinding } from './types.js';

export interface DexClassSummary {
  descriptor: string;
  accessFlags: number;
  superclassDescriptor: string | null;
  methodCount: number;
  fieldCount: number;
}

export interface DexProfile {
  isDex: boolean;
  version: string;
  fileSize: number;
  headerSize: number;
  endianTag: number;
  /** True when the declared endian tag is the only supported value. */
  littleEndian: boolean;
  stringIds: { count: number; values: string[]; truncated: boolean };
  typeIds: { count: number; values: string[]; truncated: boolean };
  protoIds: number;
  fieldIds: number;
  methodIds: { count: number; values: Array<{ class: string; name: string; returnType: string }>; truncated: boolean };
  classDefs: { count: number; values: DexClassSummary[]; truncated: boolean };
  /** True when the file declares a map list and the offset is inside the input. */
  mapListOffset: number;
  facts: LanguageFact[];
  findings: LanguageFinding[];
  limitations: string[];
  truncated: boolean;
}

const DEX_MAGIC = Buffer.from([0x64, 0x65, 0x78, 0x0a]); // "dex\n"
const ENDIAN_CONSTANT = 0x12345678;
const HEADER_SIZE = 0x70;
const TYPE_DESCRIPTOR_LIMIT = 512;

function readUleb128(reader: ByteReader, maxBytes = 5): number {
  let result = 0; let shift = 0;
  for (let index = 0; index < maxBytes; index++) {
    const byte = reader.u8();
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return result;
    shift += 7;
  }
  throw new LanguageMatrixError('ULEB128 value exceeds 5 bytes', 'MALFORMED');
}

/**
 * Parse a Dalvik executable header and its id tables. Only structure the header declares is
 * read; nothing is inferred from a truncated or self-inconsistent table.
 */
export function analyzeDex(bytes: Buffer, limits: { maxStrings: number; maxTypes: number; maxMethods: number; maxClasses: number }): DexProfile {
  const facts: LanguageFact[] = [];
  const findings: LanguageFinding[] = [];
  const limitations: string[] = [];
  const empty = { count: 0, values: [] as string[], truncated: false };
  const base: DexProfile = {
    isDex: false, version: '', fileSize: 0, headerSize: 0, endianTag: 0, littleEndian: true,
    stringIds: { ...empty }, typeIds: { ...empty }, protoIds: 0, fieldIds: 0,
    methodIds: { count: 0, values: [], truncated: false },
    classDefs: { count: 0, values: [], truncated: false },
    mapListOffset: 0, facts, findings, limitations, truncated: false,
  };
  if (bytes.length < 8 || !bytes.subarray(0, 4).equals(DEX_MAGIC)) return { ...base, limitations: ['Input is not a Dalvik executable'] };
  const version = bytes.subarray(4, 7).toString('latin1');
  if (!/^\d{3}$/.test(version)) return { ...base, limitations: [`DEX version field ${JSON.stringify(version)} is not a three-digit version`] };
  if (bytes[7] !== 0) return { ...base, limitations: ['DEX magic is not NUL-terminated'] };
  if (bytes.length < HEADER_SIZE) return { ...base, limitations: [`DEX header needs ${HEADER_SIZE} bytes; input has ${bytes.length}`] };

  const reader = new ByteReader(bytes);
  reader.seek(8);
  const checksum = reader.u32();
  reader.take(20); // SHA-1 signature; not recomputed here
  const fileSize = reader.u32();
  const headerSize = reader.u32();
  const endianTag = reader.u32();
  if (endianTag !== ENDIAN_CONSTANT) {
    return { ...base, limitations: [`DEX endian tag 0x${endianTag.toString(16)} is not the supported constant 0x12345678`] };
  }
  const linkSize = reader.u32(); const linkOffset = reader.u32();
  const mapListOffset = reader.u32();
  const stringIdsSize = reader.u32(); const stringIdsOffset = reader.u32();
  const typeIdsSize = reader.u32(); const typeIdsOffset = reader.u32();
  const protoIdsSize = reader.u32(); const protoIdsOffset = reader.u32();
  const fieldIdsSize = reader.u32(); reader.u32(); // field_ids_off is not needed to inventory ids
  const methodIdsSize = reader.u32(); const methodIdsOffset = reader.u32();
  const classDefsSize = reader.u32(); const classDefsOffset = reader.u32();
  const dataSize = reader.u32(); const dataOffset = reader.u32();

  base.isDex = true; base.version = version; base.fileSize = fileSize; base.headerSize = headerSize;
  base.endianTag = endianTag; base.littleEndian = true; base.mapListOffset = mapListOffset;
  base.protoIds = protoIdsSize; base.fieldIds = fieldIdsSize;
  facts.push({ key: 'dex.version', value: version, confidence: 'EVIDENCE', locator: { offset: 4, length: 3 }, rationale: 'DEX magic version field' });
  facts.push({ key: 'dex.fileSize', value: String(fileSize), confidence: 'EVIDENCE', locator: { offset: 0x20, length: 4 }, rationale: 'DEX header file_size field' });
  facts.push({ key: 'dex.headerSize', value: String(headerSize), confidence: 'EVIDENCE', locator: { offset: 0x24, length: 4 }, rationale: 'DEX header header_size field' });
  facts.push({ key: 'dex.checksum', value: `0x${checksum.toString(16).padStart(8, '0')}`, confidence: 'EVIDENCE', locator: { offset: 8, length: 4 }, rationale: 'DEX header adler32 checksum field; not recomputed' });
  if (fileSize !== bytes.length) limitations.push(`DEX header declares ${fileSize} bytes but the input has ${bytes.length}`);
  if (headerSize !== HEADER_SIZE) limitations.push(`DEX header declares header_size ${headerSize}, not the documented ${HEADER_SIZE}`);
  if (linkSize > 0) limitations.push(`DEX declares a ${linkSize}-byte link section at offset ${linkOffset}; it was not interpreted`);
  if (dataOffset + dataSize > bytes.length) limitations.push('DEX data section extends past the input');

  // String ids: each is a 4-byte offset to a MUTF-8 string prefixed by its ULEB128 length.
  const strings: string[] = [];
  let stringsTruncated = false;
  for (let index = 0; index < stringIdsSize; index++) {
    if (strings.length >= limits.maxStrings) { stringsTruncated = true; break; }
    const idOffset = stringIdsOffset + index * 4;
    if (idOffset + 4 > bytes.length) { limitations.push('String id table extends past the input'); stringsTruncated = true; break; }
    const dataOffsetValue = readUInt(bytes, idOffset, 4);
    if (dataOffsetValue >= bytes.length) { limitations.push(`String id ${index} points outside the input`); stringsTruncated = true; break; }
    try {
      const stringReader = new ByteReader(bytes);
      stringReader.seek(dataOffsetValue);
      const length = readUleb128(stringReader);
      if (length > bytes.length - stringReader.offset) { limitations.push(`String id ${index} declares ${length} bytes beyond the input`); stringsTruncated = true; break; }
      strings.push(stringReader.take(length).toString('utf8'));
    } catch (error) {
      limitations.push(`String id ${index} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      stringsTruncated = true;
      break;
    }
  }
  base.stringIds = { count: stringIdsSize, values: strings, truncated: stringsTruncated || stringIdsSize > strings.length };

  // Type ids are indices into the string table.
  const types: string[] = [];
  let typesTruncated = false;
  for (let index = 0; index < typeIdsSize; index++) {
    if (types.length >= limits.maxTypes) { typesTruncated = true; break; }
    const idOffset = typeIdsOffset + index * 4;
    if (idOffset + 4 > bytes.length) { limitations.push('Type id table extends past the input'); typesTruncated = true; break; }
    const stringIndex = readUInt(bytes, idOffset, 4);
    const value = strings[stringIndex];
    if (value === undefined) { limitations.push(`Type id ${index} references string ${stringIndex}, which was not read`); typesTruncated = true; break; }
    types.push(value.slice(0, TYPE_DESCRIPTOR_LIMIT));
  }
  base.typeIds = { count: typeIdsSize, values: types, truncated: typesTruncated || typeIdsSize > types.length };

  // Method ids: class (u16 type index), proto (u16), name (u32 string index).
  const methods: Array<{ class: string; name: string; returnType: string }> = [];
  let methodsTruncated = false;
  for (let index = 0; index < methodIdsSize; index++) {
    if (methods.length >= limits.maxMethods) { methodsTruncated = true; break; }
    const idOffset = methodIdsOffset + index * 8;
    if (idOffset + 8 > bytes.length) { limitations.push('Method id table extends past the input'); methodsTruncated = true; break; }
    const classIndex = readUInt(bytes, idOffset, 2);
    const protoIndex = readUInt(bytes, idOffset + 2, 2);
    const nameIndex = readUInt(bytes, idOffset + 4, 4);
    const className = types[classIndex];
    const name = strings[nameIndex];
    if (className === undefined || name === undefined) { limitations.push(`Method id ${index} references unread type or string entries`); methodsTruncated = true; break; }
    let returnType = `proto-${protoIndex}`;
    const protoOffset = protoIdsOffset + protoIndex * 12;
    if (protoOffset + 12 <= bytes.length) {
      const returnTypeIndex = readUInt(bytes, protoOffset + 4, 4);
      const resolved = types[returnTypeIndex];
      if (resolved !== undefined) returnType = resolved;
      else limitations.push(`Proto id ${protoIndex} references unread type ${returnTypeIndex}`);
    } else limitations.push(`Proto id ${protoIndex} lies outside the input`);
    methods.push({ class: className, name, returnType });
  }
  base.methodIds = { count: methodIdsSize, values: methods, truncated: methodsTruncated || methodIdsSize > methods.length };

  // Class defs: class_idx, access_flags, superclass_idx, interfaces_off, source_file_idx, ...
  const classes: DexClassSummary[] = [];
  let classesTruncated = false;
  for (let index = 0; index < classDefsSize; index++) {
    if (classes.length >= limits.maxClasses) { classesTruncated = true; break; }
    const defOffset = classDefsOffset + index * 32;
    if (defOffset + 32 > bytes.length) { limitations.push('Class definition table extends past the input'); classesTruncated = true; break; }
    const classIndex = readUInt(bytes, defOffset, 4);
    const accessFlags = readUInt(bytes, defOffset + 4, 4);
    const superclassIndex = readUInt(bytes, defOffset + 8, 4);
    const classDataOffset = readUInt(bytes, defOffset + 24, 4);
    const descriptor = types[classIndex];
    if (descriptor === undefined) { limitations.push(`Class def ${index} references unread type ${classIndex}`); classesTruncated = true; break; }
    let methodCount = 0; let fieldCount = 0;
    if (classDataOffset > 0 && classDataOffset < bytes.length) {
      try {
        const dataReader = new ByteReader(bytes);
        dataReader.seek(classDataOffset);
        const staticFields = readUleb128(dataReader);
        const instanceFields = readUleb128(dataReader);
        const directMethods = readUleb128(dataReader);
        const virtualMethods = readUleb128(dataReader);
        fieldCount = staticFields + instanceFields;
        methodCount = directMethods + virtualMethods;
      } catch (error) {
        limitations.push(`Class def ${index} class_data could not be read: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    classes.push({
      descriptor, accessFlags,
      superclassDescriptor: superclassIndex === 0xffffffff ? null : types[superclassIndex] ?? null,
      methodCount, fieldCount,
    });
  }
  base.classDefs = { count: classDefsSize, values: classes, truncated: classesTruncated || classDefsSize > classes.length };

  facts.push({ key: 'dex.strings', value: String(stringIdsSize), confidence: 'EVIDENCE', locator: { offset: 0x38, length: 4 }, rationale: 'DEX header string_ids_size field' });
  facts.push({ key: 'dex.types', value: String(typeIdsSize), confidence: 'EVIDENCE', locator: { offset: 0x40, length: 4 }, rationale: 'DEX header type_ids_size field' });
  facts.push({ key: 'dex.methods', value: String(methodIdsSize), confidence: 'EVIDENCE', locator: { offset: 0x58, length: 4 }, rationale: 'DEX header method_ids_size field' });
  facts.push({ key: 'dex.classes', value: String(classDefsSize), confidence: 'EVIDENCE', locator: { offset: 0x60, length: 4 }, rationale: 'DEX header class_defs_size field' });
  if (mapListOffset === 0 || mapListOffset >= bytes.length) limitations.push('DEX map list offset is zero or outside the input; the map was not read');
  if (version === '035') facts.push({ key: 'dex.legacyFormat', value: '035', confidence: 'EVIDENCE', rationale: 'DEX version 035 is the original Dalvik format' });
  limitations.push('Dalvik instructions are not disassembled; a DEX decompiler is required for readable source');
  limitations.push('The DEX checksum and SHA-1 signature were read but not recomputed');
  return base;
}
