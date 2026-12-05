import { ByteReader } from './bytes.js';
import { LanguageMatrixError, type LanguageFact, type LanguageFinding } from './types.js';

export interface JvmMethodSummary {
  name: string;
  descriptor: string;
  accessFlags: number;
  codeLength: number | null;
  /** True when the method carries a Code attribute; abstract/native methods do not. */
  hasCode: boolean;
}

export interface JvmProfile {
  isJvmClass: boolean;
  minorVersion: number;
  majorVersion: number;
  /** Java SE class file version, e.g. `17` for major 61. */
  javaVersion: number | null;
  accessFlags: number;
  thisClass: string;
  superClass: string | null;
  interfaces: string[];
  constantPoolCount: number;
  constantPoolKinds: Record<string, number>;
  fields: Array<{ name: string; descriptor: string; accessFlags: number }>;
  methods: JvmMethodSummary[];
  /** True when the class carries a `kotlin.Metadata` annotation. */
  kotlinMetadata: boolean;
  kotlinMetadataVersion: string | null;
  sourceFile: string | null;
  facts: LanguageFact[];
  findings: LanguageFinding[];
  limitations: string[];
  truncated: boolean;
}

const CONSTANT_KINDS: Readonly<Record<number, string>> = Object.freeze({
  1: 'utf8', 3: 'integer', 4: 'float', 5: 'long', 6: 'double', 7: 'class', 8: 'string',
  9: 'fieldref', 10: 'methodref', 11: 'interface-methodref', 12: 'name-and-type',
  15: 'method-handle', 16: 'method-type', 17: 'dynamic', 18: 'invoke-dynamic',
  19: 'module', 20: 'package',
});
const ACC_FINAL = 0x0010; const ACC_INTERFACE = 0x0200;
const ACC_ABSTRACT = 0x0400; const ACC_SYNTHETIC = 0x1000; const ACC_ANNOTATION = 0x2000;
const ACC_ENUM = 0x4000; const ACC_MODULE = 0x8000;
const ACC_NATIVE = 0x0100;

/** Java SE release that introduced each class file major version. */
function javaVersionFor(major: number): number | null {
  if (major >= 45 && major <= 55) return major - 44;
  if (major >= 56 && major <= 65) return major - 44;
  return null;
}

interface ConstantPool {
  count: number;
  kinds: Record<string, number>;
  utf8: Map<number, string>;
  classNames: Map<number, string>;
  nameAndType: Map<number, { name: string; descriptor: string }>;
}

/** Read the constant pool. Two-slot entries (long/double) consume the following index. */
function readConstantPool(reader: ByteReader, count: number): ConstantPool {
  const kinds: Record<string, number> = {};
  const utf8 = new Map<number, string>();
  const classNames = new Map<number, string>();
  const nameAndType = new Map<number, { name: string; descriptor: string }>();
  const classNameIndex = new Map<number, number>();
  const natIndex = new Map<number, number>();
  for (let index = 1; index < count; index++) {
    const tag = reader.u8();
    const kind = CONSTANT_KINDS[tag];
    if (!kind) throw new LanguageMatrixError(`Unknown constant pool tag ${tag} at index ${index}`, 'MALFORMED');
    kinds[kind] = (kinds[kind] ?? 0) + 1;
    switch (tag) {
      case 1: utf8.set(index, reader.take(reader.u16()).toString('utf8')); break;
      case 3: case 4: reader.take(4); break;
      case 5: case 6: reader.take(8); index++; break;
      case 7: classNameIndex.set(index, reader.u16()); break;
      case 8: reader.take(2); break;
      case 9: case 10: case 11: reader.take(4); break;
      case 12: natIndex.set(index, reader.u16() << 16 | reader.u16()); break;
      case 15: reader.take(3); break;
      case 16: reader.take(2); break;
      case 17: case 18: reader.take(4); break;
      case 19: case 20: reader.take(2); break;
      default: throw new LanguageMatrixError(`Unhandled constant pool tag ${tag}`, 'MALFORMED');
    }
  }
  // Resolve after the whole pool is read: a class entry may point forward.
  for (const [index, nameIndex] of classNameIndex) {
    const name = utf8.get(nameIndex);
    if (name !== undefined) classNames.set(index, name);
  }
  for (const [index, packed] of natIndex) {
    const name = utf8.get(packed >>> 16);
    const descriptor = utf8.get(packed & 0xffff);
    if (name !== undefined && descriptor !== undefined) nameAndType.set(index, { name, descriptor });
  }
  return { count, kinds, utf8, classNames, nameAndType };
}

/** Read an attribute list, returning raw attribute bytes keyed by name. */
function readAttributes(reader: ByteReader, pool: ConstantPool, maxAttributes: number): Map<string, Buffer> {
  const attributes = new Map<string, Buffer>();
  const count = reader.u16();
  for (let index = 0; index < count; index++) {
    const nameIndex = reader.u16();
    const length = reader.u32();
    const name = pool.utf8.get(nameIndex) ?? `attribute-${nameIndex}`;
    const body = reader.take(length);
    if (!attributes.has(name) && attributes.size < maxAttributes) attributes.set(name, body);
  }
  return attributes;
}

/**
 * Parse a JVM class file. The constant pool, class hierarchy, field/method inventory and
 * bytecode lengths are all read from the file. Instructions are not disassembled: that needs a
 * bytecode decompiler, and inventing bodies would be fabrication.
 */
/**
 * Parse a JVM class file. A truncated or malformed file yields a partial profile with the reason
 * recorded in `limitations`; only a buffer that is not a class file at all returns `isJvmClass:
 * false`. Never throw on a container that merely ends early.
 */
export function analyzeJvmClass(bytes: Buffer, limits: { maxMethods: number; maxFields: number }): JvmProfile {
  const facts: LanguageFact[] = [];
  const findings: LanguageFinding[] = [];
  const limitations: string[] = [];
  const base: JvmProfile = {
    isJvmClass: false, minorVersion: 0, majorVersion: 0, javaVersion: null, accessFlags: 0,
    thisClass: '', superClass: null, interfaces: [], constantPoolCount: 0, constantPoolKinds: {},
    fields: [], methods: [], kotlinMetadata: false, kotlinMetadataVersion: null, sourceFile: null,
    facts, findings, limitations, truncated: false,
  };
  try {
    return parseJvmClass(bytes, limits, base);
  } catch (error) {
    if (error instanceof LanguageMatrixError) {
      return { ...base, truncated: true, limitations: [...limitations, `Class file could not be fully parsed: ${error.message}`] };
    }
    throw error;
  }
}

function parseJvmClass(bytes: Buffer, limits: { maxMethods: number; maxFields: number }, base: JvmProfile): JvmProfile {
  const { facts, findings, limitations } = base;
  if (bytes.length < 10 || readUInt32BE(bytes, 0) !== 0xcafebabe) return { ...base, limitations: ['Input is not a JVM class file'] };
  const reader = new ByteReader(bytes, false);
  reader.seek(4);
  const minorVersion = reader.u16();
  const majorVersion = reader.u16();
  // The constant pool count follows the version. A class file that cannot even declare its pool
  // is not a class file, and must be reported rather than crashing the analyser.
  if (reader.remaining() < 2) return { ...base, limitations: ['Class file header is truncated before the constant pool count'] };
  const javaVersion = javaVersionFor(majorVersion);
  base.isJvmClass = true; base.minorVersion = minorVersion; base.majorVersion = majorVersion; base.javaVersion = javaVersion;
  facts.push({ key: 'class.version', value: `${majorVersion}.${minorVersion}`, confidence: 'EVIDENCE', locator: { offset: 4, length: 4 }, rationale: 'Class file minor/major version fields' });
  if (javaVersion !== null) facts.push({ key: 'class.javaVersion', value: String(javaVersion), confidence: 'EVIDENCE', locator: { offset: 6, length: 2 }, rationale: 'Class file major version maps to a Java SE release' });
  else limitations.push(`Class file major version ${majorVersion} does not map to a known Java SE release`);

  const pool = readConstantPool(reader, reader.u16());
  base.constantPoolCount = pool.count; base.constantPoolKinds = pool.kinds;
  const accessFlags = reader.u16();
  const thisClassIndex = reader.u16();
  const superClassIndex = reader.u16();
  base.accessFlags = accessFlags;
  base.thisClass = pool.classNames.get(thisClassIndex) ?? `#${thisClassIndex}`;
  base.superClass = superClassIndex === 0 ? null : pool.classNames.get(superClassIndex) ?? `#${superClassIndex}`;
  facts.push({ key: 'class.name', value: base.thisClass, confidence: 'EVIDENCE', locator: { offset: 8, length: 2 }, rationale: 'this_class constant pool index' });
  if (base.superClass) facts.push({ key: 'class.superName', value: base.superClass, confidence: 'EVIDENCE', rationale: 'super_class constant pool index' });
  const interfaceCount = reader.u16();
  for (let index = 0; index < interfaceCount; index++) {
    const name = pool.classNames.get(reader.u16());
    if (name !== undefined) base.interfaces.push(name);
  }
  if ((accessFlags & ACC_MODULE) !== 0) findings.push({ id: 'jvm.module', severity: 'INFO', title: 'Module descriptor', detail: 'ACC_MODULE is set; this file declares a module rather than a class', confidence: 'EVIDENCE' });
  if ((accessFlags & ACC_INTERFACE) !== 0) findings.push({ id: 'jvm.interface', severity: 'INFO', title: 'Interface', detail: 'ACC_INTERFACE is set', confidence: 'EVIDENCE' });
  if ((accessFlags & ACC_ANNOTATION) !== 0) findings.push({ id: 'jvm.annotation', severity: 'INFO', title: 'Annotation type', detail: 'ACC_ANNOTATION is set', confidence: 'EVIDENCE' });
  if ((accessFlags & ACC_ENUM) !== 0) findings.push({ id: 'jvm.enum', severity: 'INFO', title: 'Enum', detail: 'ACC_ENUM is set', confidence: 'EVIDENCE' });
  if ((accessFlags & ACC_SYNTHETIC) !== 0) findings.push({ id: 'jvm.synthetic', severity: 'INFO', title: 'Synthetic class', detail: 'ACC_SYNTHETIC is set; the class was generated by a compiler', confidence: 'EVIDENCE' });

  const fieldCount = reader.u16();
  for (let index = 0; index < fieldCount; index++) {
    const flags = reader.u16();
    const nameIndex = reader.u16();
    const descriptorIndex = reader.u16();
    readAttributes(reader, pool, 64);
    if (base.fields.length < limits.maxFields) {
      base.fields.push({ name: pool.utf8.get(nameIndex) ?? `#${nameIndex}`, descriptor: pool.utf8.get(descriptorIndex) ?? `#${descriptorIndex}`, accessFlags: flags });
    } else base.truncated = true;
  }

  const methodCount = reader.u16();
  for (let index = 0; index < methodCount; index++) {
    const flags = reader.u16();
    const nameIndex = reader.u16();
    const descriptorIndex = reader.u16();
    const attributes = readAttributes(reader, pool, 64);
    const code = attributes.get('Code');
    let codeLength: number | null = null;
    if (code && code.length >= 8) codeLength = code.readUInt32BE(4);
    if (base.methods.length < limits.maxMethods) {
      base.methods.push({
        name: pool.utf8.get(nameIndex) ?? `#${nameIndex}`,
        descriptor: pool.utf8.get(descriptorIndex) ?? `#${descriptorIndex}`,
        accessFlags: flags, codeLength, hasCode: code !== undefined,
      });
    } else base.truncated = true;
    if ((flags & ACC_NATIVE) !== 0) findings.push({ id: 'jvm.native-method', severity: 'MEDIUM', title: 'Native method', detail: `Method ${pool.utf8.get(nameIndex) ?? nameIndex} is declared native; its body lives in a shared library`, confidence: 'EVIDENCE' });
    if ((flags & ACC_ABSTRACT) !== 0 && code !== undefined) limitations.push(`Abstract method ${pool.utf8.get(nameIndex) ?? nameIndex} unexpectedly carries a Code attribute`);
  }
  const classAttributes = readAttributes(reader, pool, 64);
  const sourceFile = classAttributes.get('SourceFile');
  if (sourceFile && sourceFile.length >= 2) {
    const name = pool.utf8.get(sourceFile.readUInt16BE(0));
    if (name) { base.sourceFile = name; facts.push({ key: 'class.sourceFile', value: name, confidence: 'EVIDENCE', locator: { offset: 8, length: 2 }, rationale: 'SourceFile attribute constant pool index' }); }
  }

  // Kotlin writes a `Lkotlin/Metadata;` annotation. Its presence is the only sound basis for
  // calling a class Kotlin; the metadata payload itself is protobuf and is not decoded here.
  for (const name of pool.utf8.values()) {
    if (name === 'Lkotlin/Metadata;') { base.kotlinMetadata = true; break; }
  }
  if (base.kotlinMetadata) {
    const version = [...pool.utf8.values()].find(value => /^\d+\.\d+\.\d+$/.test(value) && value.startsWith('2.') || /^1\.\d+\.\d+$/.test(value));
    base.kotlinMetadataVersion = version ?? null;
    facts.push({ key: 'kotlin.metadata', value: 'present', confidence: 'EVIDENCE', rationale: 'kotlin.Metadata annotation type is present in the constant pool' });
    if (version) facts.push({ key: 'kotlin.metadataVersion', value: version, confidence: 'INFERENCE', rationale: 'Version-shaped constant pool string near the Kotlin metadata; not decoded from the protobuf payload' });
  }

  const nativeMethods = base.methods.filter(method => (method.accessFlags & ACC_NATIVE) !== 0).length;
  facts.push({ key: 'class.methods', value: String(base.methods.length), confidence: 'EVIDENCE', rationale: 'methods_count field' });
  facts.push({ key: 'class.fields', value: String(base.fields.length), confidence: 'EVIDENCE', rationale: 'fields_count field' });
  facts.push({ key: 'class.constantPool', value: String(pool.count), confidence: 'EVIDENCE', locator: { offset: 8, length: 2 }, rationale: 'constant_pool_count field' });
  if (nativeMethods > 0) limitations.push(`${nativeMethods} native method(s) have no bytecode in this file; their implementations live in a shared library`);
  if ((accessFlags & ACC_FINAL) !== 0 && (accessFlags & ACC_INTERFACE) !== 0) limitations.push('Class declares both ACC_FINAL and ACC_INTERFACE, which the JVM specification forbids');
  limitations.push('Bytecode instructions are not disassembled; a Java decompiler is required for readable source');
  limitations.push('A JVM class file does not record whether its source was Java, Kotlin, Scala or another JVM language');
  return base;
}

function readUInt32BE(bytes: Buffer, offset: number): number {
  if (offset + 4 > bytes.length) return 0;
  return bytes.readUInt32BE(offset);
}
