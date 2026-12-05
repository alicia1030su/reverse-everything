import { ByteReader } from './bytes.js';
import { LanguageMatrixError, type LanguageFact, type LanguageFinding } from './types.js';

export interface WasmFunctionSummary {
  /** Index into the module function index space. */
  index: number;
  typeIndex: number;
  /** Present when the module carries a name section entry for this function. */
  name: string | null;
  /** Imported functions occupy the low index space and have no body. */
  imported: boolean;
  bodySize: number | null;
}

export interface WasmProfile {
  isWasm: boolean;
  version: number;
  sections: Array<{ id: number; name: string; offset: number; size: number }>;
  typeCount: number;
  importCount: number;
  functionCount: number;
  tableCount: number;
  memoryCount: number;
  globalCount: number;
  exportCount: number;
  exports: Array<{ name: string; kind: number; kindName: string; index: number }>;
  startFunction: number | null;
  dataSegmentCount: number;
  elementSegmentCount: number;
  /** Present when a name section is present; `null` means no name section was found. */
  nameSection: { moduleName: string | null; functionNames: number; localNames: number } | null;
  /** Producers custom section content, e.g. `clang (LLVM 23.1.1)`. */
  producers: string | null;
  functions: WasmFunctionSummary[];
  facts: LanguageFact[];
  findings: LanguageFinding[];
  limitations: string[];
  truncated: boolean;
}

const SECTION_NAMES: Readonly<Record<number, string>> = Object.freeze({
  0: 'custom', 1: 'type', 2: 'import', 3: 'function', 4: 'table', 5: 'memory', 6: 'global',
  7: 'export', 8: 'start', 9: 'element', 10: 'code', 11: 'data', 12: 'data-count',
});
const EXPORT_KINDS: Readonly<Record<number, string>> = Object.freeze({ 0: 'function', 1: 'table', 2: 'memory', 3: 'global' });
const IMPORT_KIND_SIZES: Readonly<Record<number, number>> = Object.freeze({ 0: 1, 1: 1, 2: 2, 3: 2 });

/** Skip a single value type; used inside block types and function signatures. */
function skipValueType(reader: ByteReader): void { reader.take(1); }

/** Read a name, refusing lengths that cannot fit in the remaining input. */
function readName(reader: ByteReader, limit = reader.remaining()): string {
  const length = reader.varuint(5);
  if (length > limit) throw new LanguageMatrixError(`WASM name declares ${length} bytes beyond its container`, 'MALFORMED');
  return reader.take(length).toString('utf8');
}

function skipLimits(reader: ByteReader): void {
  const flags = reader.varuint(1);
  reader.varuint(5);
  if ((flags & 0x01) !== 0) reader.varuint(5);
}

/**
 * Parse a WebAssembly module: sections, type/import/function/export inventory, name section and
 * producers metadata. Instruction bodies are only measured, never disassembled.
 */
export function analyzeWasm(bytes: Buffer, limits: { maxFunctions: number; maxExports: number; maxSections: number }): WasmProfile {
  const facts: LanguageFact[] = [];
  const findings: LanguageFinding[] = [];
  const limitations: string[] = [];
  const base: WasmProfile = {
    isWasm: false, version: 0, sections: [], typeCount: 0, importCount: 0, functionCount: 0,
    tableCount: 0, memoryCount: 0, globalCount: 0, exportCount: 0, exports: [], startFunction: null,
    dataSegmentCount: 0, elementSegmentCount: 0, nameSection: null, producers: null, functions: [],
    facts, findings, limitations, truncated: false,
  };
  if (bytes.length < 8 || !bytes.subarray(0, 4).equals(Buffer.from([0x00, 0x61, 0x73, 0x6d]))) {
    return { ...base, limitations: ['Input is not a WebAssembly module'] };
  }
  const version = bytes.readUInt32LE(4);
  if (version !== 1) return { ...base, limitations: [`WASM binary version ${version} is not the supported version 1`] };
  base.isWasm = true; base.version = version;
  facts.push({ key: 'wasm.version', value: String(version), confidence: 'EVIDENCE', locator: { offset: 4, length: 4 }, rationale: 'WASM binary version field' });

  const reader = new ByteReader(bytes);
  reader.seek(8);
  const typeSignatures: Array<{ params: number; results: number }> = [];
  const importedFunctions: Array<{ module: string; name: string; typeIndex: number }> = [];
  const functionTypeIndices: number[] = [];
  const nameMap = new Map<number, string>();
  const codeBodies: Array<{ size: number }> = [];

  while (reader.remaining() > 0) {
    const sectionStart = reader.offset;
    const id = reader.u8();
    const size = reader.varuint(5);
    if (size > reader.remaining()) throw new LanguageMatrixError(`WASM section ${id} declares ${size} bytes beyond the input`, 'MALFORMED');
    const bodyStart = reader.offset;
    const bodyEnd = bodyStart + size;
    const sectionName = SECTION_NAMES[id];
    if (!sectionName) { limitations.push(`Unknown WASM section id ${id} was skipped`); reader.seek(bodyEnd); continue; }
    if (base.sections.length < limits.maxSections) base.sections.push({ id, name: sectionName, offset: sectionStart, size });
    else base.truncated = true;

    const sectionReader = new ByteReader(bytes);
    sectionReader.seek(bodyStart);
    try {
      switch (id) {
        case 1: {
          const count = sectionReader.varuint(5);
          base.typeCount = count;
          for (let index = 0; index < count; index++) {
            const form = sectionReader.u8();
            if (form !== 0x60) throw new LanguageMatrixError(`Type ${index} form 0x${form.toString(16)} is not a function type`, 'MALFORMED');
            const params = sectionReader.varuint(5);
            for (let p = 0; p < params; p++) skipValueType(sectionReader);
            const results = sectionReader.varuint(5);
            for (let r = 0; r < results; r++) skipValueType(sectionReader);
            typeSignatures.push({ params, results });
          }
          break;
        }
        case 2: {
          const count = sectionReader.varuint(5);
          base.importCount = count;
          for (let index = 0; index < count; index++) {
            const module = readName(sectionReader);
            const name = readName(sectionReader);
            const kind = sectionReader.u8();
            if (kind === 0) {
              const typeIndex = sectionReader.varuint(5);
              importedFunctions.push({ module, name, typeIndex });
            } else if (kind === 1) { sectionReader.varuint(1); skipLimits(sectionReader); }
            else if (kind === 2) skipLimits(sectionReader);
            else if (kind === 3) { sectionReader.u8(); sectionReader.u8(); }
            else throw new LanguageMatrixError(`Import ${index} has unknown kind ${kind}`, 'MALFORMED');
            void IMPORT_KIND_SIZES;
          }
          break;
        }
        case 3: {
          const count = sectionReader.varuint(5);
          base.functionCount = count;
          for (let index = 0; index < count; index++) functionTypeIndices.push(sectionReader.varuint(5));
          break;
        }
        case 4: base.tableCount = sectionReader.varuint(5); break;
        case 5: base.memoryCount = sectionReader.varuint(5); break;
        case 6: base.globalCount = sectionReader.varuint(5); break;
        case 7: {
          const count = sectionReader.varuint(5);
          base.exportCount = count;
          for (let index = 0; index < count; index++) {
            const name = readName(sectionReader);
            const kind = sectionReader.u8();
            const exportIndex = sectionReader.varuint(5);
            if (base.exports.length < limits.maxExports) base.exports.push({ name, kind, kindName: EXPORT_KINDS[kind] ?? `kind-${kind}`, index: exportIndex });
            else base.truncated = true;
          }
          break;
        }
        case 8: base.startFunction = sectionReader.varuint(5); break;
        case 9: base.elementSegmentCount = sectionReader.varuint(5); break;
        case 10: {
          const count = sectionReader.varuint(5);
          for (let index = 0; index < count; index++) {
            const bodySize = sectionReader.varuint(5);
            if (bodySize > sectionReader.remaining()) throw new LanguageMatrixError(`Code body ${index} declares ${bodySize} bytes beyond the section`, 'MALFORMED');
            sectionReader.take(bodySize);
            codeBodies.push({ size: bodySize });
          }
          break;
        }
        case 11: base.dataSegmentCount = sectionReader.varuint(5); break;
        case 12: sectionReader.varuint(5); break;
        case 0: {
          const customName = readName(sectionReader);
          if (customName === 'name') {
            let moduleName: string | null = null; let functionNames = 0; let localNames = 0;
            // Subsection iteration must stop at this section's end, not at end of input.
            while (sectionReader.offset < bodyEnd) {
              const subId = sectionReader.u8();
              const subSize = sectionReader.varuint(5);
              if (sectionReader.offset + subSize > bodyEnd) throw new LanguageMatrixError('Name subsection exceeds its section', 'MALFORMED');
              const subEnd = sectionReader.offset + subSize;
              if (subId === 0) { moduleName = readName(sectionReader, subEnd - sectionReader.offset); }
              else if (subId === 1) {
                const count = sectionReader.varuint(5);
                for (let index = 0; index < count; index++) { const fnIndex = sectionReader.varuint(5); nameMap.set(fnIndex, readName(sectionReader, subEnd - sectionReader.offset)); functionNames++; }
              } else if (subId === 2) {
                const count = sectionReader.varuint(5);
                for (let index = 0; index < count; index++) { sectionReader.varuint(5); const locals = sectionReader.varuint(5); for (let l = 0; l < locals; l++) { sectionReader.varuint(5); readName(sectionReader, subEnd - sectionReader.offset); } localNames++; }
              }
              sectionReader.seek(subEnd);
            }
            base.nameSection = { moduleName, functionNames, localNames };
            facts.push({ key: 'wasm.nameSection', value: `module=${moduleName ?? 'none'},functions=${functionNames},locals=${localNames}`, confidence: 'EVIDENCE', locator: { offset: bodyStart, length: size }, rationale: 'WASM name custom section' });
          } else if (customName === 'producers') {
            const text = bytes.subarray(sectionReader.offset, bodyEnd).toString('latin1');
            const cleaned = text.replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
            base.producers = cleaned.slice(0, 200) || null;
            if (base.producers) facts.push({ key: 'wasm.producers', value: base.producers, confidence: 'EVIDENCE', locator: { offset: bodyStart, length: size }, rationale: 'WASM producers custom section' });
          } else if (customName === 'target_features') {
            const features = bytes.subarray(sectionReader.offset, bodyEnd).toString('latin1').replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
            facts.push({ key: 'wasm.targetFeatures', value: features || 'present', confidence: 'EVIDENCE', locator: { offset: bodyStart, length: size }, rationale: 'WASM target_features custom section' });
          } else {
            facts.push({ key: `wasm.custom.${customName.slice(0, 60)}`, value: `${size} bytes`, confidence: 'EVIDENCE', locator: { offset: bodyStart, length: size }, rationale: 'Unrecognised custom section name and size' });
          }
          break;
        }
        default: break;
      }
    } catch (error) {
      limitations.push(`WASM ${sectionName} section could not be fully parsed: ${error instanceof Error ? error.message : String(error)}`);
      base.truncated = true;
    }
    reader.seek(bodyEnd);
  }

  // Function index space: imported functions first, then defined functions.
  const importedCount = importedFunctions.length;
  for (let index = 0; index < importedCount + functionTypeIndices.length; index++) {
    if (base.functions.length >= limits.maxFunctions) { base.truncated = true; break; }
    const imported = index < importedCount;
    base.functions.push({
      index,
      typeIndex: imported ? importedFunctions[index]!.typeIndex : functionTypeIndices[index - importedCount]!,
      name: nameMap.get(index) ?? (imported ? `${importedFunctions[index]!.module}.${importedFunctions[index]!.name}` : null),
      imported,
      bodySize: imported ? null : codeBodies[index - importedCount]?.size ?? null,
    });
  }

  const memoryExport = base.exports.find(item => item.kindName === 'memory');
  if (base.memoryCount > 0 && memoryExport) findings.push({ id: 'wasm.exported-memory', severity: 'MEDIUM', title: 'Linear memory is exported', detail: `Memory export ${JSON.stringify(memoryExport.name)} exposes the module heap to the host`, confidence: 'EVIDENCE' });
  if (base.startFunction !== null) facts.push({ key: 'wasm.start', value: String(base.startFunction), confidence: 'EVIDENCE', rationale: 'WASM start section function index' });
  if (base.dataSegmentCount > 0) findings.push({ id: 'wasm.data-segments', severity: 'INFO', title: 'Data segments present', detail: `${base.dataSegmentCount} data segment(s) carry initialised memory content`, confidence: 'EVIDENCE' });
  if (base.tableCount > 0) findings.push({ id: 'wasm.table', severity: 'INFO', title: 'Table present', detail: `${base.tableCount} table(s) enable indirect calls`, confidence: 'EVIDENCE' });
  if (typeSignatures.length > 0) facts.push({ key: 'wasm.types', value: String(typeSignatures.length), confidence: 'EVIDENCE', rationale: 'WASM type section entry count' });
  facts.push({ key: 'wasm.imports', value: String(base.importCount), confidence: 'EVIDENCE', rationale: 'WASM import section entry count' });
  facts.push({ key: 'wasm.functions', value: String(base.functionCount), confidence: 'EVIDENCE', rationale: 'WASM function section entry count' });
  facts.push({ key: 'wasm.exports', value: String(base.exportCount), confidence: 'EVIDENCE', rationale: 'WASM export section entry count' });
  facts.push({ key: 'wasm.memories', value: String(base.memoryCount), confidence: 'EVIDENCE', rationale: 'WASM memory section entry count' });
  if (base.functionCount !== codeBodies.length) limitations.push(`Function section declares ${base.functionCount} function(s) but the code section holds ${codeBodies.length} bod${codeBodies.length === 1 ? 'y' : 'ies'}`);
  if (!base.nameSection) limitations.push('No name section is present; function names are absent unless they were imported');
  limitations.push('WASM instruction bodies are measured, not disassembled; a WASM decompiler is required for readable source');
  limitations.push('A WASM module does not record which source language produced it');
  return base;
}
