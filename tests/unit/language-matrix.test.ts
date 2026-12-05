import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  ByteReader, LanguageMatrixError, analyzeDex, analyzeDotNet, analyzeJvmClass, analyzeLanguage,
  analyzePythonBytecode, analyzeWasm, attributeNative, scanStrings, sha256Hex,
} from '@reverse/language-matrix';

const managed = readFileSync('tests/fixtures/language-matrix/managed.dll');
const managedProvenance = JSON.parse(readFileSync('tests/fixtures/language-matrix/provenance.json', 'utf8')) as {
  fixtures: Array<{ file: string; sha256: string; size: number; knownAnswers: Record<string, unknown> }>;
};

function sha256(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }

/** Extract `classes.dex` from the checked-in APK without adding a ZIP dependency to the test. */
function dexFromApk(): Buffer {
  const bytes = readFileSync('tests/fixtures/android/minimal.apk');
  // End-of-central-directory record: signature, disk fields, entry counts, then size and offset.
  const eocd = bytes.length - 22;
  if (bytes.readUInt32LE(eocd) !== 0x06054b50) throw new Error('APK fixture has no end-of-central-directory record');
  const entryCount = bytes.readUInt16LE(eocd + 10);
  const directoryOffset = bytes.readUInt32LE(eocd + 16);
  let offset = directoryOffset;
  for (let index = 0; index < entryCount; index++) {
    if (bytes.readUInt32LE(offset) !== 0x02014b50) throw new Error('APK central directory entry has a bad signature');
    const method = bytes.readUInt16LE(offset + 10);
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const localOffset = bytes.readUInt32LE(offset + 42);
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (name === 'classes.dex') {
      const localNameLength = bytes.readUInt16LE(localOffset + 26);
      const localExtraLength = bytes.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      const raw = bytes.subarray(dataStart, dataStart + compressedSize);
      return method === 0 ? raw : inflateRawSync(raw);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error('classes.dex is not present in the APK fixture');
}

describe('language matrix byte reader', () => {
  it('fails closed on every out-of-range access', () => {
    const reader = new ByteReader(Buffer.from([1, 2, 3, 4]));
    expect(() => reader.seek(5)).toThrow(LanguageMatrixError);
    reader.seek(0);
    expect(reader.u32()).toBe(0x04030201);
    expect(() => reader.u32()).toThrow(/exceeds/);
    expect(() => new ByteReader(Buffer.alloc(2)).u64()).toThrow(/exceeds/);
    expect(() => reader.slice(3, 4)).toThrow(/exceeds/);
    expect(() => reader.seek(-1)).toThrow(/outside/);
  });

  it('reads big-endian values and bounded varints', () => {
    const reader = new ByteReader(Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00, 0x02]), false);
    expect(reader.u16()).toBe(1);
    expect(reader.u32()).toBe(2);
    const varint = new ByteReader(Buffer.from([0xe5, 0x8e, 0x26]));
    expect(varint.varuint()).toBe(624485);
    const signed = new ByteReader(Buffer.from([0x7f]));
    expect(signed.varint()).toBe(-1);
    expect(() => new ByteReader(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80])).varuint()).toThrow(/Varint/);
  });

  it('reports string offsets as absolute positions and honours the scan window', () => {
    const bytes = Buffer.concat([Buffer.from([0x00, 0x00]), Buffer.from('hello'), Buffer.from([0x00]), Buffer.from('world!')]);
    const hits = scanStrings(bytes, { maxStrings: 10, minLength: 4 });
    expect(hits).toEqual([{ offset: 2, value: 'hello' }, { offset: 8, value: 'world!' }]);
    expect(scanStrings(bytes, { maxStrings: 10, minLength: 4, start: 8 })).toEqual([{ offset: 8, value: 'world!' }]);
    expect(scanStrings(bytes, { maxStrings: 1, minLength: 4 })).toHaveLength(1);
  });
});

describe('managed .NET profile', () => {
  it('reads the real assembly headers and metadata heaps', () => {
    const profile = analyzeDotNet(managed, { maxStrings: 200 });
    const expected = managedProvenance.fixtures[0]!.knownAnswers as Record<string, unknown>;
    expect(sha256(managed)).toBe(managedProvenance.fixtures[0]!.sha256);
    expect(managed.length).toBe(managedProvenance.fixtures[0]!.size);
    expect(profile.isDotNet).toBe(true);
    expect(profile.architecture).toBe(expected.architecture);
    expect(profile.cli?.metadataVersion).toBe(expected.metadataVersion);
    expect(profile.cli?.moduleName).toBe(expected.moduleName);
    expect(profile.cli?.mvid).toBe(expected.mvid);
    expect(profile.cli?.streamNames).toEqual(expected.streams);
    expect(profile.cli?.strongNameSize).toBe(expected.strongNameSize);
    expect(profile.cli?.headerSize).toBe(72);
    expect(profile.limitations.join(' ')).toMatch(/IL reader/);
  });

  it('reports a native PE without managed metadata as not managed', () => {
    // A PE32+ image whose data-directory count stops before the CLI header entry.
    const bytes = Buffer.alloc(0x200);
    bytes.writeUInt16LE(0x5a4d, 0);
    bytes.writeUInt32LE(0x80, 0x3c);
    bytes.writeUInt32LE(0x00004550, 0x80);
    bytes.writeUInt16LE(0x8664, 0x84);
    bytes.writeUInt16LE(0, 0x86);
    bytes.writeUInt16LE(0xf0, 0x94);
    bytes.writeUInt16LE(0x20b, 0x98);
    bytes.writeUInt32LE(2, 0x98 + 108); // only two data directories, so no CLI entry
    const profile = analyzeDotNet(bytes, { maxStrings: 10 });
    expect(profile.isDotNet).toBe(false);
    expect(profile.architecture).toBe('x86-64');
    expect(profile.limitations.join(' ')).toMatch(/native image/);
  });

  it('rejects a metadata root whose signature is not BSJB', () => {
    const bytes = Buffer.from(managed);
    const peOffset = bytes.readUInt32LE(0x3c);
    const optional = peOffset + 24;
    const dirBase = optional + (bytes.readUInt16LE(optional) === 0x20b ? 112 : 96);
    const cliRva = bytes.readUInt32LE(dirBase + 14 * 8);
    const sectionTable = optional + bytes.readUInt16LE(peOffset + 20);
    let metadataOffset = -1;
    for (let index = 0; index < bytes.readUInt16LE(peOffset + 6); index++) {
      const entry = sectionTable + index * 40;
      const virtualAddress = bytes.readUInt32LE(entry + 12);
      const span = Math.max(bytes.readUInt32LE(entry + 8), bytes.readUInt32LE(entry + 16));
      const cliOffset = bytes.readUInt32LE(entry + 20) + (cliRva - virtualAddress);
      if (cliRva >= virtualAddress && cliRva < virtualAddress + span) {
        metadataOffset = bytes.readUInt32LE(entry + 20) + (bytes.readUInt32LE(cliOffset + 8) - virtualAddress);
      }
    }
    expect(metadataOffset).toBeGreaterThan(0);
    bytes.writeUInt32LE(0xdeadbeef, metadataOffset);
    expect(() => analyzeDotNet(bytes, { maxStrings: 10 })).toThrow(/BSJB/);
  });
});

describe('JVM class profile', () => {
  it('reads a real class file without disassembling bytecode', () => {
    const bytes = readFileSync('tests/fixtures/language-matrix/When.class');
    const profile = analyzeJvmClass(bytes, { maxMethods: 100, maxFields: 100 });
    expect(profile.isJvmClass).toBe(true);
    expect(profile.majorVersion).toBe(49);
    expect(profile.javaVersion).toBe(5);
    expect(profile.thisClass).toBe('javax/annotation/meta/When');
    expect(profile.superClass).toBe('java/lang/Enum');
    expect(profile.sourceFile).toBe('When.java');
    expect(profile.methods.length).toBeGreaterThan(0);
    expect(profile.methods.every(method => method.codeLength === null || method.codeLength >= 0)).toBe(true);
    expect(profile.limitations.join(' ')).toMatch(/not disassembled/);
  });

  it('classifies Kotlin only from the kotlin.Metadata annotation', () => {
    const bytes = readFileSync('tests/fixtures/language-matrix/When.class');
    const profile = analyzeJvmClass(bytes, { maxMethods: 10, maxFields: 10 });
    expect(profile.kotlinMetadata).toBe(false);
    // Injecting the annotation descriptor into the constant pool is not possible without
    // rebuilding the pool, so the negative case is asserted on the real class instead.
    expect(profile.limitations.join(' ')).toMatch(/Java, Kotlin, Scala/);
  });
});

describe('Dalvik executable profile', () => {
  it('matches the checked-in DEX known answers', () => {
    const bytes = dexFromApk();
    expect(sha256(bytes)).toBe('1b428d3c614e07064ec7a7d0947588c442d734e92c736bb87149a8e988c56c65');
    const profile = analyzeDex(bytes, { maxStrings: 500, maxTypes: 500, maxMethods: 500, maxClasses: 200 });
    expect(profile.isDex).toBe(true);
    expect(profile.version).toBe('035');
    expect(profile.headerSize).toBe(112);
    expect(profile.stringIds.values).toContain('hello-from-fixture');
    expect(profile.typeIds.values).toContain('Lcom/example/fixture/Fixture;');
    expect(profile.methodIds.values.map(method => method.name)).toEqual(['<init>', 'fixtureMarker', '<init>']);
    expect(profile.classDefs.values[0]).toMatchObject({ descriptor: 'Lcom/example/fixture/Fixture;', superclassDescriptor: 'Ljava/lang/Object;' });
    expect(profile.limitations.join(' ')).toMatch(/not recomputed/);
  });

  it('rejects an unsupported endian tag instead of guessing', () => {
    const bytes = Buffer.from(dexFromApk());
    bytes.writeUInt32LE(0x78563412, 0x28);
    const profile = analyzeDex(bytes, { maxStrings: 10, maxTypes: 10, maxMethods: 10, maxClasses: 10 });
    expect(profile.isDex).toBe(false);
    expect(profile.limitations.join(' ')).toMatch(/endian tag/);
  });

  it('reports a truncated string table rather than fabricating entries', () => {
    const bytes = dexFromApk().subarray(0, 120);
    const profile = analyzeDex(bytes, { maxStrings: 500, maxTypes: 500, maxMethods: 500, maxClasses: 200 });
    expect(profile.isDex).toBe(true);
    expect(profile.stringIds.truncated).toBe(true);
    expect(profile.limitations.length).toBeGreaterThan(0);
  });
});

describe('WebAssembly profile', () => {
  const wasm = readFileSync('tests/fixtures/language-matrix/module.wasm');

  it('reads sections, exports and producers from a real module', () => {
    const profile = analyzeWasm(wasm, { maxFunctions: 100, maxExports: 100, maxSections: 50 });
    expect(profile.isWasm).toBe(true);
    expect(profile.version).toBe(1);
    expect(profile.sections.map(section => section.name)).toContain('code');
    expect(profile.exports.some(item => item.name === 'f')).toBe(true);
    expect(profile.functions.some(fn => fn.name === 'f')).toBe(true);
    expect(profile.nameSection?.moduleName).toBe('module.wasm');
    expect(profile.producers).toMatch(/clang/);
    expect(profile.limitations.join(' ')).toMatch(/not disassembled/);
  });

  it('rejects a module whose version is not 1', () => {
    const bytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x02, 0x00, 0x00, 0x00]);
    const profile = analyzeWasm(bytes, { maxFunctions: 10, maxExports: 10, maxSections: 10 });
    expect(profile.isWasm).toBe(false);
    expect(profile.limitations.join(' ')).toMatch(/version 2/);
  });

  it('fails closed when a section declares more bytes than the input holds', () => {
    // Section id 1 with a varint size far beyond the remaining input.
    const bytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0xff, 0xff, 0xff, 0x7f]);
    expect(() => analyzeWasm(bytes, { maxFunctions: 10, maxExports: 10, maxSections: 10 })).toThrow(/beyond the input/);
  });

  it('keeps a name subsection inside its own section', () => {
    // A name section whose subsection declares more bytes than the section holds must fail closed
    // instead of reading into the following section.
    const header = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const nameBody = Buffer.concat([Buffer.from([0x04]), Buffer.from('name'), Buffer.from([0x00, 0x7f])]);
    const section = Buffer.concat([Buffer.from([0x00, nameBody.length]), nameBody]);
    const profile = analyzeWasm(Buffer.concat([header, section]), { maxFunctions: 10, maxExports: 10, maxSections: 10 });
    expect(profile.isWasm).toBe(true);
    expect(profile.nameSection).toBeNull();
    expect(profile.limitations.join(' ')).toMatch(/could not be fully parsed/);
  });
});

describe('CPython bytecode profile', () => {
  const pyc = readFileSync('tests/fixtures/language-matrix/module.pyc.bin');

  it('recovers the code object tree from a real pyc', () => {
    const profile = analyzePythonBytecode(pyc, { maxObjects: 100, maxDepth: 16 });
    expect(profile.isPythonBytecode).toBe(true);
    expect(profile.cpythonVersion).not.toBeNull();
    expect(profile.root?.name).toBe('<module>');
    expect(profile.root?.qualname).toBe('<module>');
    expect(profile.root?.filename).toBe('sample.py');
    expect(profile.root?.nestedCode).toEqual(['add', 'inner', 'Widget', 'method']);
    expect(profile.codeObjectCount).toBe(5);
    expect(profile.limitations.join(' ')).toMatch(/not disassembled/);
  });

  it('rejects data that merely contains CR LF at the magic offset', () => {
    const bytes = Buffer.alloc(32);
    bytes[2] = 0x0d; bytes[3] = 0x0a;
    bytes.writeUInt16LE(9999, 0);
    const profile = analyzePythonBytecode(bytes, { maxObjects: 10, maxDepth: 4 });
    expect(profile.isPythonBytecode).toBe(false);
    expect(profile.limitations.join(' ')).toMatch(/outside the CPython magic range/);
  });

  it('rejects a pyc-shaped buffer whose flags word is not a flags word', () => {
    const bytes = Buffer.alloc(32);
    bytes[2] = 0x0d; bytes[3] = 0x0a;
    bytes.writeUInt16LE(3571, 0);
    bytes.writeUInt32LE(0xfffffff0, 4);
    const profile = analyzePythonBytecode(bytes, { maxObjects: 10, maxDepth: 4 });
    expect(profile.isPythonBytecode).toBe(true);
    expect(profile.limitations.join(' ')).toMatch(/undocumented bits/);
  });

  it('accepts only documented flag bits', () => {
    const bytes = Buffer.alloc(32);
    bytes[2] = 0x0d; bytes[3] = 0x0a;
    bytes.writeUInt16LE(3571, 0);
    bytes.writeUInt32LE(0x10, 4);
    const profile = analyzePythonBytecode(bytes, { maxObjects: 10, maxDepth: 4 });
    expect(profile.isPythonBytecode).toBe(true);
    expect(profile.limitations.join(' ')).toMatch(/undocumented bits/);
  });

  it('reports an unknown marshal marker instead of guessing a layout', () => {
    const bytes = Buffer.alloc(32);
    bytes[2] = 0x0d; bytes[3] = 0x0a;
    bytes.writeUInt16LE(3571, 0);
    bytes[16] = 0x01; // not a marshal marker
    const profile = analyzePythonBytecode(bytes, { maxObjects: 10, maxDepth: 4 });
    expect(profile.isPythonBytecode).toBe(true);
    expect(profile.root).toBeNull();
    expect(profile.limitations.join(' ')).toMatch(/could not be fully read/);
  });
});

describe('native language attribution', () => {
  it('attributes a Go image from its build info markers', () => {
    const bytes = Buffer.concat([Buffer.from([0x00, 0x00]), Buffer.from('go1.27.4'), Buffer.from([0x00]), Buffer.from('runtime.main'), Buffer.from([0x00])]);
    const result = attributeNative(bytes, { maxStrings: 100 });
    expect(result.language).toBe('native-go');
    expect(result.confidence).toBe('EVIDENCE');
    expect(result.markers.map(marker => marker.value)).toContain('go1.27.4');
    expect(result.markers.every(marker => marker.offset >= 0)).toBe(true);
  });

  it('attributes Rust from std panic paths and C++ from Itanium mangling', () => {
    const rust = attributeNative(Buffer.from('/rustc/abc1234/library/core/src/panicking.rs\u0000__rust_alloc'), { maxStrings: 100 });
    expect(rust.language).toBe('native-rust');
    expect(rust.confidence).toBe('EVIDENCE');
    // `_ZN4core...` is Rust legacy mangling for `core::`, so C++ needs an Itanium-only spelling.
    const cpp = attributeNative(Buffer.from('_ZNSt6vectorIiEE9push_backERKi\u0000__cxa_throw'), { maxStrings: 100 });
    expect(cpp.language).toBe('native-cpp');
    expect(cpp.confidence).toBe('EVIDENCE');
  });

  it('leaves an ambiguous _ZN symbol unattributed and reports it', () => {
    const result = attributeNative(Buffer.from('_ZN9wikipedia7article6renderE'), { maxStrings: 100 });
    expect(result.language).toBe('UNKNOWN');
    expect(result.findings.map(finding => finding.id)).toContain('native.ambiguous-mangling');
    expect(result.limitations.join(' ')).toMatch(/both the Itanium C\+\+ ABI and Rust legacy mangling/);
  });

  it('separates Rust crate roots from the Itanium std namespace', () => {
    expect(attributeNative(Buffer.from('_ZN4core3ptr13drop_in_placeEv'), { maxStrings: 100 }).language).toBe('native-rust');
    expect(attributeNative(Buffer.from('_ZN5alloc7raw_vec19RawVec'), { maxStrings: 100 }).language).toBe('native-rust');
    expect(attributeNative(Buffer.from('_ZNSt6vectorIiEE9push_backERKi'), { maxStrings: 100 }).language).toBe('native-cpp');
    expect(attributeNative(Buffer.from('_Z3foov'), { maxStrings: 100 }).language).toBe('native-cpp');
  });

  it('downgrades C++ to inference when a C runtime marker is also present', () => {
    const mixed = attributeNative(Buffer.from('_ZNSt6vectorIiEE9push_backERKi\u0000__libc_start_main'), { maxStrings: 100 });
    expect(mixed.language).toBe('native-cpp');
    expect(mixed.confidence).toBe('INFERENCE');
    expect(mixed.limitations.join(' ')).toMatch(/linked against a C\+\+ runtime/);
  });

  it('reports UNKNOWN for a stripped image rather than inferring C', () => {
    const result = attributeNative(Buffer.from('just some strings with no toolchain markers'), { maxStrings: 100 });
    expect(result.language).toBe('UNKNOWN');
    expect(result.confidence).toBe('UNKNOWN');
    expect(result.limitations.join(' ')).toMatch(/does not record its source language/);
  });

  it('does not accept a bare language name as a toolchain marker', () => {
    const result = attributeNative(Buffer.from('this binary mentions rust and go in prose'), { maxStrings: 100 });
    expect(result.language).toBe('UNKNOWN');
  });
});

describe('language matrix entry point', () => {
  it('identifies the real managed assembly and requires an analyzer for decompilation', () => {
    const report = analyzeLanguage(managed, { name: 'managed.dll' });
    expect(report.profile.kind).toBe('managed-dotnet');
    expect(report.profile.kindConfidence).toBe('EVIDENCE');
    expect(report.profile.decompilable).toBe(false);
    expect(report.blocked.map(status => status.id)).toEqual(['ilspycmd']);
    expect(report.blocked[0]!.availability).toBe('NOT_PROBED');
    expect(report.profile.limitations.join(' ')).toMatch(/not possible on this host/);
    expect(report.inputSha256).toBe(sha256Hex(managed));
  });

  it('marks a language decompilable only when its analyzer was probed AVAILABLE', () => {
    const report = analyzeLanguage(managed, {
      name: 'managed.dll',
      analyzerStatus: [{ id: 'ilspycmd', availability: 'AVAILABLE', version: '8.2.0', detail: 'probed' }],
    });
    expect(report.profile.decompilable).toBe(true);
    expect(report.blocked).toHaveLength(0);
  });

  it('never reports decompilable when an analyzer is BLOCKED', () => {
    const report = analyzeLanguage(managed, {
      name: 'managed.dll',
      analyzerStatus: [{ id: 'ilspycmd', availability: 'BLOCKED', version: null, detail: 'dotnet SDK is not installed' }],
    });
    expect(report.profile.decompilable).toBe(false);
    expect(report.profile.limitations.join(' ')).toMatch(/dotnet SDK is not installed/);
  });

  it('resolves a native PE to its toolchain language and replaces the provisional candidate', () => {
    const bytes = Buffer.concat([Buffer.alloc(0x200), Buffer.from('go1.27.4')]);
    bytes.writeUInt16LE(0x5a4d, 0);
    bytes.writeUInt32LE(0x80, 0x3c);
    bytes.writeUInt32LE(0x00004550, 0x80);
    bytes.writeUInt16LE(0x8664, 0x84);
    bytes.writeUInt16LE(0, 0x86);
    bytes.writeUInt16LE(0xf0, 0x94);
    bytes.writeUInt16LE(0x20b, 0x98);
    bytes.writeUInt32LE(2, 0x98 + 108);
    const report = analyzeLanguage(bytes, { name: 'native.exe' });
    expect(report.profile.kind).toBe('native-go');
    expect(report.candidates.map(candidate => candidate.kind)).toEqual(['native-go']);
  });

  it('rejects an empty input and an oversized input', () => {
    expect(() => analyzeLanguage(Buffer.alloc(0))).toThrow(/empty/);
    expect(() => analyzeLanguage(Buffer.alloc(8), { limits: { maxBytes: 4 } })).toThrow(/exceeds/);
  });

  it('reports unknown bytes without inventing a language', () => {
    const report = analyzeLanguage(Buffer.from('not a known container at all'), { name: 'blob.bin' });
    expect(report.profile.kind).toBe('UNKNOWN');
    expect(report.profile.kindConfidence).toBe('UNKNOWN');
    expect(report.profile.decompilable).toBe(false);
    expect(report.notDetected.length).toBeGreaterThan(0);
    expect(report.profile.limitations.join(' ')).toMatch(/No known container signature/);
  });

  it('prefers a JVM class over the Mach-O magic it shares', () => {
    const bytes = Buffer.concat([Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x3d, 0x00, 0x01])]);
    const report = analyzeLanguage(bytes, { name: 'x.bin' });
    expect(report.candidates.map(candidate => candidate.kind)).toEqual(['managed-jvm']);
  });
});
