import { ByteReader, readUInt, scanStrings } from './bytes.js';
import { LanguageMatrixError, type LanguageFact, type LanguageFinding } from './types.js';

export interface DotNetCliFacts {
  /** IMAGE_COR20_HEADER.cb */
  headerSize: number;
  majorRuntimeVersion: number;
  minorRuntimeVersion: number;
  flags: number;
  entryPointToken: number | null;
  metadataRva: number;
  metadataSize: number;
  resourcesSize: number;
  strongNameRva: number;
  strongNameSize: number;
  metadataVersion: string;
  streamNames: string[];
  tablesSize: number;
  stringHeapSize: number;
  blobHeapSize: number;
  guidHeapSize: number;
  userStringHeapSize: number;
  moduleName: string | null;
  mvid: string | null;
  targetFramework: string | null;
}

export interface DotNetProfile {
  isDotNet: boolean;
  machine: number;
  architecture: string;
  is64Bit: boolean;
  subsystem: number;
  subsystemName: string;
  dllCharacteristics: number;
  /** CLI header facts; absent when the PE carries no managed metadata. */
  cli: DotNetCliFacts | null;
  facts: LanguageFact[];
  findings: LanguageFinding[];
  limitations: string[];
  truncated: boolean;
}

const STREAM_NAMES_ALLOWLIST = new Set(['#~', '#-', '#Strings', '#US', '#GUID', '#Blob', '#JTD', '#Pdb']);
const SUBSYSTEM_NAMES: Readonly<Record<number, string>> = Object.freeze({
  1: 'native', 2: 'windows-gui', 3: 'windows-console', 5: 'os2-console', 7: 'posix-console',
  9: 'windows-ce-gui', 10: 'efi-application', 11: 'efi-boot-service-driver', 12: 'efi-runtime-driver',
  13: 'efi-rom', 14: 'xbox', 16: 'windows-boot-application',
});
const HEAP_SCAN_LIMIT = 1024 * 1024;
const TARGET_FRAMEWORK = /^(?:\.NET(?:CoreApp|Framework|Standard)|net\d)[, ]?v?\d[\w.\-]*/i;

function hex(value: number): string { return `0x${value.toString(16).padStart(8, '0')}`; }

function formatGuid(guid: Buffer): string {
  const part = (start: number, length: number, reverse: boolean): string =>
    (reverse ? Buffer.from(guid.subarray(start, start + length)).reverse() : guid.subarray(start, start + length)).toString('hex');
  return `${part(0, 4, true)}-${part(4, 2, true)}-${part(6, 2, true)}-${part(8, 2, false)}-${part(10, 6, false)}`;
}

/**
 * Parse the PE/CLI headers far enough to prove whether managed metadata exists and which
 * runtime produced it. Table rows are not decoded beyond the Module row: that requires an IL
 * reader, and claiming method bodies without one would be fabrication.
 */
export function analyzeDotNet(bytes: Buffer, limits: { maxStrings: number }): DotNetProfile {
  const limitations: string[] = [];
  const facts: LanguageFact[] = [];
  const findings: LanguageFinding[] = [];
  const base: DotNetProfile = {
    isDotNet: false, machine: 0, architecture: 'unknown', is64Bit: false, subsystem: 0, subsystemName: 'unknown',
    dllCharacteristics: 0, cli: null, facts, findings, limitations, truncated: false,
  };
  if (bytes.length < 0x40 || bytes.readUInt16LE(0) !== 0x5a4d) return { ...base, limitations: ['Input is not a PE image'] };

  const peOffset = readUInt(bytes, 0x3c, 4);
  if (peOffset + 24 > bytes.length || readUInt(bytes, peOffset, 4) !== 0x00004550) {
    return { ...base, limitations: ['PE signature pointer does not reference a valid PE header'] };
  }
  const machine = readUInt(bytes, peOffset + 4, 2);
  const sectionCount = readUInt(bytes, peOffset + 6, 2);
  const optionalSize = readUInt(bytes, peOffset + 20, 2);
  const optional = peOffset + 24;
  if (optional + optionalSize > bytes.length) return { ...base, limitations: ['Optional header extends past the input'] };
  const is64Bit = readUInt(bytes, optional, 2) === 0x20b;
  const architecture = machine === 0x8664 ? 'x86-64' : machine === 0x14c ? 'x86' : machine === 0xaa64 ? 'arm64' : machine === 0x1c0 ? 'arm' : `machine-0x${machine.toString(16)}`;
  // Subsystem and DllCharacteristics sit at the same offsets in PE32 and PE32+; only the data
  // directory start differs (PE32: +96, PE32+: +112).
  const subsystem = readUInt(bytes, optional + 68, 2);
  const dllCharacteristics = readUInt(bytes, optional + 70, 2);
  const subsystemName = SUBSYSTEM_NAMES[subsystem] ?? `unknown-${subsystem}`;
  base.machine = machine; base.architecture = architecture; base.is64Bit = is64Bit;
  base.subsystem = subsystem; base.subsystemName = subsystemName; base.dllCharacteristics = dllCharacteristics;
  facts.push({ key: 'pe.machine', value: architecture, confidence: 'EVIDENCE', locator: { offset: peOffset + 4, length: 2 }, rationale: 'COFF machine field' });
  facts.push({ key: 'pe.subsystem', value: subsystemName, confidence: 'EVIDENCE', locator: { offset: optional + 68, length: 2 }, rationale: 'Optional header subsystem field' });
  facts.push({ key: 'pe.sections', value: String(sectionCount), confidence: 'EVIDENCE', locator: { offset: peOffset + 6, length: 2 }, rationale: 'COFF section count' });
  if ((dllCharacteristics & 0x0040) === 0) findings.push({ id: 'pe.no-aslr', severity: 'MEDIUM', title: 'ASLR not requested', detail: 'IMAGE_DLLCHARACTERISTICS_DYNAMIC_BASE is clear', confidence: 'EVIDENCE', locator: { offset: optional + 70, length: 2 } });
  if ((dllCharacteristics & 0x0100) === 0) findings.push({ id: 'pe.no-nx', severity: 'MEDIUM', title: 'DEP/NX compatibility not requested', detail: 'IMAGE_DLLCHARACTERISTICS_NX_COMPAT is clear', confidence: 'EVIDENCE', locator: { offset: optional + 70, length: 2 } });
  if ((dllCharacteristics & 0x8000) !== 0) findings.push({ id: 'pe.terminal-server-aware', severity: 'INFO', title: 'Terminal Server aware', detail: 'IMAGE_DLLCHARACTERISTICS_TERMINAL_SERVER_AWARE is set', confidence: 'EVIDENCE', locator: { offset: optional + 70, length: 2 } });

  // Section table, needed to translate the CLI header RVA into a file offset.
  const sectionTable = optional + optionalSize;
  const sections: Array<{ name: string; virtualAddress: number; span: number; rawOffset: number }> = [];
  for (let index = 0; index < sectionCount; index++) {
    const entry = sectionTable + index * 40;
    if (entry + 40 > bytes.length) { limitations.push('Section table is truncated'); base.truncated = true; break; }
    const virtualSize = readUInt(bytes, entry + 8, 4);
    const rawSize = readUInt(bytes, entry + 16, 4);
    sections.push({
      name: bytes.subarray(entry, entry + 8).toString('latin1').replace(/\0.*$/, ''),
      virtualAddress: readUInt(bytes, entry + 12, 4),
      span: Math.max(virtualSize, rawSize),
      rawOffset: readUInt(bytes, entry + 20, 4),
    });
  }
  const toFileOffset = (rva: number): number | null => {
    for (const section of sections) {
      if (rva >= section.virtualAddress && rva < section.virtualAddress + section.span) {
        const offset = section.rawOffset + (rva - section.virtualAddress);
        return offset < bytes.length ? offset : null;
      }
    }
    return null;
  };

  // Data directory 14 is the CLI header.
  const dirCountOffset = optional + (is64Bit ? 108 : 92);
  const dirBase = optional + (is64Bit ? 112 : 96);
  if (dirCountOffset + 4 > bytes.length || dirBase + 15 * 8 > bytes.length) {
    return { ...base, limitations: [...limitations, 'Data directories are truncated; managed metadata cannot be located'] };
  }
  const dirCount = readUInt(bytes, dirCountOffset, 4);
  if (dirCount <= 14) { limitations.push('PE declares no CLI header data directory; this is a native image'); return base; }
  const cliRva = readUInt(bytes, dirBase + 14 * 8, 4);
  const cliSize = readUInt(bytes, dirBase + 14 * 8 + 4, 4);
  if (cliRva === 0 || cliSize === 0) { limitations.push('CLI header directory is present but empty; this is a native image'); return base; }
  const cliOffset = toFileOffset(cliRva);
  if (cliOffset === null || cliOffset + 72 > bytes.length) {
    return { ...base, limitations: [...limitations, 'CLI header RVA does not map into any section'] };
  }

  // IMAGE_COR20_HEADER layout.
  const headerSize = readUInt(bytes, cliOffset, 4);
  const majorRuntimeVersion = readUInt(bytes, cliOffset + 4, 2);
  const minorRuntimeVersion = readUInt(bytes, cliOffset + 6, 2);
  const metadataRva = readUInt(bytes, cliOffset + 8, 4);
  const metadataSize = readUInt(bytes, cliOffset + 12, 4);
  const flags = readUInt(bytes, cliOffset + 16, 4);
  const entryPointTokenRaw = readUInt(bytes, cliOffset + 20, 4);
  const resourcesSize = readUInt(bytes, cliOffset + 28, 4);
  const strongNameRva = readUInt(bytes, cliOffset + 32, 4);
  const strongNameSize = readUInt(bytes, cliOffset + 36, 4);
  const entryPointToken = entryPointTokenRaw === 0 ? null : entryPointTokenRaw;
  facts.push({ key: 'cli.runtimeVersion', value: `${majorRuntimeVersion}.${minorRuntimeVersion}`, confidence: 'EVIDENCE', locator: { offset: cliOffset + 4, length: 4 }, rationale: 'CLI header major/minor runtime version fields' });
  facts.push({ key: 'cli.headerSize', value: String(headerSize), confidence: 'EVIDENCE', locator: { offset: cliOffset, length: 4 }, rationale: 'CLI header cb field' });
  facts.push({ key: 'cli.flags', value: hex(flags), confidence: 'EVIDENCE', locator: { offset: cliOffset + 16, length: 4 }, rationale: 'CLI header flags' });
  if (strongNameSize > 0) facts.push({ key: 'cli.strongName', value: `${strongNameSize} bytes at RVA 0x${strongNameRva.toString(16)}`, confidence: 'EVIDENCE', locator: { offset: cliOffset + 32, length: 8 }, rationale: 'Strong name signature RVA and size' });
  if (entryPointToken !== null) facts.push({ key: 'cli.entryPointToken', value: hex(entryPointToken), confidence: 'EVIDENCE', locator: { offset: cliOffset + 20, length: 4 }, rationale: 'CLI header entry point token' });
  if (headerSize < 72) limitations.push(`CLI header declares ${headerSize} bytes, smaller than the 72-byte documented layout`);
  if (headerSize > 72) limitations.push(`CLI header declares ${headerSize} bytes; trailing ${headerSize - 72} bytes were not interpreted`);

  const metadataOffset = toFileOffset(metadataRva);
  if (metadataOffset === null || metadataOffset + 20 > bytes.length) {
    return { ...base, isDotNet: true, limitations: [...limitations, 'Metadata RVA does not map into any section; streams cannot be enumerated'] };
  }
  if (readUInt(bytes, metadataOffset, 4) !== 0x424a5342) throw new LanguageMatrixError('Metadata root signature is not BSJB', 'MALFORMED');

  // Metadata root: signature, version string padded to 4 bytes, flags, stream count, headers.
  const versionLength = readUInt(bytes, metadataOffset + 12, 4);
  const versionStart = metadataOffset + 16;
  if (versionStart + versionLength > bytes.length) return { ...base, isDotNet: true, limitations: [...limitations, 'Metadata version string extends past the input'] };
  const metadataVersion = bytes.subarray(versionStart, versionStart + versionLength).toString('latin1').replace(/\0+$/, '');
  const afterVersion = versionStart + versionLength + ((4 - (versionLength % 4)) % 4);
  if (afterVersion + 4 > bytes.length) return { ...base, isDotNet: true, limitations: [...limitations, 'Metadata root header is truncated'] };
  const streamCount = readUInt(bytes, afterVersion + 2, 2);
  facts.push({ key: 'metadata.version', value: metadataVersion, confidence: 'EVIDENCE', locator: { offset: versionStart, length: versionLength }, rationale: 'Metadata root version string' });

  const reader = new ByteReader(bytes);
  reader.seek(afterVersion + 4);
  const streams = new Map<string, { offset: number; size: number; header: number }>();
  const streamNames: string[] = [];
  for (let index = 0; index < streamCount; index++) {
    const headerStart = reader.offset;
    const offset = reader.u32();
    const size = reader.u32();
    const nameBytes: number[] = [];
    for (let byte = reader.u8(); byte !== 0; byte = reader.u8()) {
      nameBytes.push(byte);
      if (nameBytes.length > 32) throw new LanguageMatrixError('Metadata stream name exceeds 32 bytes', 'MALFORMED');
    }
    const padding = (4 - ((reader.offset - headerStart) % 4)) % 4;
    if (padding > 0) reader.take(padding);
    const name = String.fromCharCode(...nameBytes);
    streamNames.push(name);
    streams.set(name, { offset: metadataOffset + offset, size, header: headerStart });
    if (!STREAM_NAMES_ALLOWLIST.has(name)) limitations.push(`Unrecognised metadata stream ${JSON.stringify(name)} was not interpreted`);
  }
  facts.push({ key: 'metadata.streams', value: streamNames.join(',') || '(none)', confidence: 'EVIDENCE', locator: { offset: afterVersion + 2, length: 2 }, rationale: 'Metadata root stream count and headers' });

  const tables = streams.get('#~') ?? streams.get('#-');
  const strings = streams.get('#Strings');
  const guids = streams.get('#GUID');
  const blobs = streams.get('#Blob');
  const userStrings = streams.get('#US');

  let moduleName: string | null = null;
  let mvid: string | null = null;
  if (!tables) {
    limitations.push('No #~ or #- table stream is present; table rows were not read');
  } else if (tables.offset + 24 > bytes.length) {
    limitations.push('Table stream header is truncated; table rows were not read');
  } else {
    try {
      const tableReader = new ByteReader(bytes);
      tableReader.seek(tables.offset);
      tableReader.u32(); // reserved
      const majorVersion = tableReader.u8();
      const minorVersion = tableReader.u8();
      const heapSizes = tableReader.u8();
      tableReader.u8(); // reserved
      const valid = tableReader.u64();
      tableReader.u64(); // sorted mask
      facts.push({ key: 'tables.schema', value: `${majorVersion}.${minorVersion}`, confidence: 'EVIDENCE', locator: { offset: tables.offset + 4, length: 2 }, rationale: 'Table stream schema version' });
      const stringIndexSize = (heapSizes & 0x01) !== 0 ? 4 : 2;
      const guidIndexSize = (heapSizes & 0x02) !== 0 ? 4 : 2;
      // Row data starts after the row-count array of *every* present table, in table-id order.
      // Reading only the Module count would leave the cursor inside that array.
      let moduleRowCount = 0;
      let presentTables = 0;
      for (let bit = 0; bit < 64; bit++) {
        if ((valid >> BigInt(bit) & 1n) === 0n) continue;
        const count = tableReader.u32();
        presentTables++;
        if (bit === 0) moduleRowCount = count;
      }
      facts.push({ key: 'tables.present', value: String(presentTables), confidence: 'EVIDENCE', locator: { offset: tables.offset + 8, length: 8 }, rationale: 'Table stream valid mask population count' });
      if ((valid & 1n) === 0n) {
        limitations.push('Module table is absent from the table stream; module identity was not read');
      } else if (moduleRowCount < 1) {
        limitations.push('Module table declares zero rows; module identity was not read');
      } else {
          // Module row: Generation (u16), Name, Mvid, EncId, EncBaseId.
          tableReader.u16();
          const nameIndex = stringIndexSize === 4 ? tableReader.u32() : tableReader.u16();
          const mvidIndex = guidIndexSize === 4 ? tableReader.u32() : tableReader.u16();
          tableReader.take(guidIndexSize * 2);
          if (nameIndex > 0 && strings && nameIndex < strings.size) {
            const nameOffset = strings.offset + nameIndex;
            if (nameOffset < bytes.length) {
              const end = bytes.indexOf(0, nameOffset);
              const candidate = bytes.subarray(nameOffset, end < 0 ? Math.min(bytes.length, nameOffset + 512) : end).toString('utf8');
              if (candidate.length > 0) {
                moduleName = candidate;
                facts.push({ key: 'module.name', value: moduleName, confidence: 'EVIDENCE', locator: { offset: nameOffset, length: candidate.length }, rationale: 'Module table name index resolved in the #Strings heap' });
              }
            }
          }
          if (mvidIndex > 0 && guids && mvidIndex * 16 <= guids.size && guids.offset + mvidIndex * 16 <= bytes.length) {
            const guidOffset = guids.offset + (mvidIndex - 1) * 16;
            mvid = formatGuid(bytes.subarray(guidOffset, guidOffset + 16));
            facts.push({ key: 'module.mvid', value: mvid, confidence: 'EVIDENCE', locator: { offset: guidOffset, length: 16 }, rationale: 'Module table Mvid index resolved in the #GUID heap' });
          } else if (mvidIndex > 0) {
            limitations.push('Module Mvid index points outside the #GUID heap; MVID was not reported');
          }
      }
    } catch (error) {
      limitations.push(`Module table row could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // A target framework moniker is plain text inside the #Strings or #Blob heap. Absence is
  // reported as a limitation rather than guessed.
  let targetFramework: string | null = null;
  for (const heap of [strings, blobs]) {
    if (!heap || heap.size === 0) continue;
    const end = Math.min(bytes.length, heap.offset + Math.min(heap.size, HEAP_SCAN_LIMIT));
    if (heap.offset >= end) continue;
    const hit = scanStrings(bytes, { maxStrings: limits.maxStrings, minLength: 8, start: heap.offset, end }).find(item => TARGET_FRAMEWORK.test(item.value));
    if (hit) {
      targetFramework = hit.value.slice(0, 120);
      facts.push({ key: 'targetFramework', value: targetFramework, confidence: 'EVIDENCE', locator: { offset: hit.offset, length: hit.value.length }, rationale: 'Target framework moniker text inside a metadata heap' });
      break;
    }
  }
  if (!targetFramework) limitations.push('No target framework moniker was observed in the metadata heaps');

  if ((flags & 0x01) !== 0) findings.push({ id: 'dotnet.il-only', severity: 'INFO', title: 'IL-only assembly', detail: 'COMIMAGE_FLAGS_ILONLY is set; no native precompiled code is expected', confidence: 'EVIDENCE', locator: { offset: cliOffset + 16, length: 4 } });
  if ((flags & 0x02) !== 0) findings.push({ id: 'dotnet.32bit-required', severity: 'INFO', title: '32-bit required', detail: 'COMIMAGE_FLAGS_32BITREQUIRED is set', confidence: 'EVIDENCE', locator: { offset: cliOffset + 16, length: 4 } });
  if ((flags & 0x08) !== 0) findings.push({ id: 'dotnet.strong-name-flag', severity: 'INFO', title: 'Strong name flag set', detail: 'COMIMAGE_FLAGS_STRONGNAMESIGNED is set', confidence: 'EVIDENCE', locator: { offset: cliOffset + 16, length: 4 } });
  if ((flags & 0x10) !== 0) findings.push({ id: 'dotnet.native-entrypoint', severity: 'MEDIUM', title: 'Native entry point', detail: 'COMIMAGE_FLAGS_NATIVE_ENTRYPOINT is set; the entry point is unmanaged, so managed-only tooling will not cover it', confidence: 'EVIDENCE', locator: { offset: cliOffset + 16, length: 4 } });
  if (strongNameSize > 0) findings.push({ id: 'dotnet.strong-name-signature', severity: 'INFO', title: 'Strong name signature declared', detail: `${strongNameSize} bytes at RVA 0x${strongNameRva.toString(16)}; the signature itself was not verified`, confidence: 'EVIDENCE', locator: { offset: cliOffset + 32, length: 8 } });

  limitations.push('Method bodies, IL instructions and type rows are not decoded; an IL reader is required');
  limitations.push('Managed metadata proves a .NET assembly, not that its original source language was C#');
  return {
    ...base,
    isDotNet: true,
    cli: {
      headerSize, majorRuntimeVersion, minorRuntimeVersion, flags, entryPointToken,
      metadataRva, metadataSize, resourcesSize, strongNameRva, strongNameSize,
      metadataVersion, streamNames,
      tablesSize: tables?.size ?? 0,
      stringHeapSize: strings?.size ?? 0,
      blobHeapSize: blobs?.size ?? 0,
      guidHeapSize: guids?.size ?? 0,
      userStringHeapSize: userStrings?.size ?? 0,
      moduleName, mvid, targetFramework,
    },
  };
}
