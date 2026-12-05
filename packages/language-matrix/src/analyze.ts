import { sha256Hex } from './bytes.js';
import { analyzeDex } from './dex.js';
import { analyzeDotNet } from './dotnet.js';
import { analyzeJvmClass } from './jvm.js';
import { attributeNative } from './native.js';
import { analyzePythonBytecode } from './python.js';
import { analyzeWasm } from './wasm.js';
import {
  ANALYZER_REQUIREMENTS, DEFAULT_LANGUAGE_LIMITS, KNOWN_LANGUAGES, LanguageMatrixError,
  type AnalyzerStatus, type LanguageFact, type LanguageFinding, type LanguageKind,
  type LanguageMatrixLimits, type LanguageMatrixReport, type LanguageProfile,
} from './types.js';

export interface AnalyzeOptions {
  /** Probe results for the analyzers this input needs. Omit to leave them NOT_PROBED. */
  analyzerStatus?: AnalyzerStatus[];
  limits?: Partial<LanguageMatrixLimits>;
}

interface Candidate { kind: LanguageKind; container: string; reason: string; score: number }

function isPe(bytes: Buffer): boolean { return bytes.length >= 0x40 && bytes.readUInt16LE(0) === 0x5a4d; }
function isElf(bytes: Buffer): boolean { return bytes.length >= 20 && bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])); }
/**
 * Mach-O magic. `0xcafebabe` is shared with JVM class files and fat Mach-O binaries, so it only
 * counts as Mach-O when the following word cannot be a class-file version.
 */
function isMachO(bytes: Buffer): boolean {
  if (bytes.length < 8) return false;
  const magic = bytes.readUInt32BE(0);
  if (magic === 0xfeedface || magic === 0xfeedfacf || magic === 0xbebafeca) return true;
  if (magic !== 0xcafebabe) return false;
  // A fat Mach-O stores the architecture count in the next word and that count is small; a class
  // file stores minor then major version, and a real class file always has a plausible version.
  const minor = bytes.readUInt16BE(4);
  const major = bytes.readUInt16BE(6);
  if (major >= 45 && major <= 70 && minor <= 65535) return false;
  return bytes.readUInt32BE(4) > 0 && bytes.readUInt32BE(4) <= 32;
}
function isJvmClass(bytes: Buffer): boolean { return bytes.length >= 10 && bytes.readUInt32BE(0) === 0xcafebabe; }
function isDex(bytes: Buffer): boolean { return bytes.length >= 8 && bytes.subarray(0, 4).equals(Buffer.from([0x64, 0x65, 0x78, 0x0a])); }
function isWasm(bytes: Buffer): boolean { return bytes.length >= 8 && bytes.subarray(0, 4).equals(Buffer.from([0x00, 0x61, 0x73, 0x6d])); }
/**
 * A pyc is a 2-byte magic, CR LF, then a flags word. The magic must be a plausible CPython value
 * and the bytes after it must be a flags word whose documented bits are the only ones set, so
 * arbitrary data that happens to contain CR LF is not misread as bytecode.
 */
function isPyc(bytes: Buffer): boolean {
  if (bytes.length < 16 || bytes[2] !== 0x0d || bytes[3] !== 0x0a) return false;
  const magic = bytes.readUInt16LE(0);
  if (magic < 3000 || magic > 4000) return false;
  return (bytes.readUInt32LE(4) & ~0x03) === 0;
}

/** Detect every container present, ordered from the most specific to the outermost. */
function detectCandidates(bytes: Buffer, name: string): Candidate[] {
  const candidates: Candidate[] = [];
  if (isWasm(bytes)) candidates.push({ kind: 'wasm', container: 'WebAssembly module', reason: 'WASM magic 00 61 73 6d', score: 100 });
  if (isJvmClass(bytes)) candidates.push({ kind: 'managed-jvm', container: 'JVM class file', reason: 'CAFEBABE class magic with a class-file version', score: 95 });
  if (isDex(bytes)) candidates.push({ kind: 'dex', container: 'Dalvik executable', reason: 'dex\\n magic with a three-digit version', score: 95 });
  if (isPyc(bytes)) candidates.push({ kind: 'python-bytecode', container: 'CPython bytecode', reason: 'pyc magic followed by CR LF', score: 90 });
  if (isPe(bytes)) {
    // A PE carrying a CLI header is managed; the dotnet analyser decides, so mark it provisional.
    candidates.push({ kind: 'managed-dotnet', container: 'PE image (managed or native)', reason: 'MZ/PE signature', score: 60 });
  }
  if (isElf(bytes)) candidates.push({ kind: 'native-c', container: 'ELF image', reason: 'ELF magic 7f 45 4c 46', score: 50 });
  if (isMachO(bytes)) candidates.push({ kind: 'native-c', container: 'Mach-O image', reason: 'Mach-O magic', score: 50 });
  if (/\.(?:js|mjs|cjs)$/i.test(name)) candidates.push({ kind: 'javascript-bundle', container: 'JavaScript source or bundle', reason: 'file name extension', score: 20 });
  return candidates.sort((a, b) => b.score - a.score);
}

function statusFor(kind: LanguageKind, provided: AnalyzerStatus[] | undefined, id: string): AnalyzerStatus {
  const found = provided?.find(item => item.id === id);
  if (found) return { ...found };
  return { id, availability: 'NOT_PROBED', version: null, detail: 'Analyzer availability was not probed for this run' };
}

/**
 * Identify the language of a binary and report what can actually be established about it.
 *
 * The matrix never claims a language is decompilable unless a required analyzer was probed as
 * AVAILABLE. Container facts are EVIDENCE; a source-language attribution from toolchain markers is
 * EVIDENCE only when a marker exists, and UNKNOWN otherwise.
 */
export function analyzeLanguage(bytes: Buffer, options: AnalyzeOptions & { name?: string } = {}): LanguageMatrixReport {
  const limits: LanguageMatrixLimits = { ...DEFAULT_LANGUAGE_LIMITS, ...options.limits };
  if (bytes.length === 0) throw new LanguageMatrixError('Input is empty', 'EMPTY_INPUT');
  if (bytes.length > limits.maxBytes) throw new LanguageMatrixError(`Input of ${bytes.length} bytes exceeds the ${limits.maxBytes}-byte limit`, 'INPUT_TOO_LARGE');
  const inputSha256 = sha256Hex(bytes);
  const name = options.name ?? '';
  const candidates = detectCandidates(bytes, name);
  const facts: LanguageFact[] = [];
  const findings: LanguageFinding[] = [];
  const limitations: string[] = [];
  let kind: LanguageKind = 'UNKNOWN';
  let kindConfidence: LanguageProfile['kindConfidence'] = 'UNKNOWN';
  let container = 'unrecognised container';
  let signature = 'none';
  let containerVersion: string | null = null;
  let truncated = false;
  const top = candidates[0] ?? { kind: 'UNKNOWN' as LanguageKind, container: 'unrecognised container', reason: 'none', score: 0 };

  if (candidates.length === 0) {
    limitations.push('No known container signature matched; the input was not interpreted');
  } else {
    container = top.container; signature = top.reason;

    if (top.kind === 'managed-dotnet') {
      const dotnet = analyzeDotNet(bytes, { maxStrings: limits.maxStrings });
      facts.push(...dotnet.facts); findings.push(...dotnet.findings); limitations.push(...dotnet.limitations);
      truncated = dotnet.truncated;
      if (dotnet.isDotNet) {
        kind = 'managed-dotnet'; kindConfidence = 'EVIDENCE';
        container = 'PE image with CLI metadata';
        containerVersion = dotnet.cli?.metadataVersion ?? null;
      } else {
        const native = attributeNative(bytes, { maxStrings: limits.maxStrings });
        facts.push(...native.facts); findings.push(...native.findings); limitations.push(...native.limitations);
        kind = native.language; kindConfidence = native.confidence;
        container = 'PE native image';
      }
    } else if (top.kind === 'managed-jvm') {
      const jvm = analyzeJvmClass(bytes, { maxMethods: limits.maxFacts, maxFields: limits.maxFacts });
      facts.push(...jvm.facts); findings.push(...jvm.findings); limitations.push(...jvm.limitations);
      truncated = jvm.truncated;
      kind = jvm.kotlinMetadata ? 'managed-kotlin' : 'managed-jvm';
      kindConfidence = jvm.kotlinMetadata ? 'EVIDENCE' : 'EVIDENCE';
      container = 'JVM class file';
      containerVersion = `${jvm.majorVersion}.${jvm.minorVersion}`;
      if (jvm.kotlinMetadata) limitations.push('Kotlin metadata proves the class was compiled by Kotlin; its protobuf payload was not decoded');
    } else if (top.kind === 'dex') {
      const dex = analyzeDex(bytes, { maxStrings: limits.maxStrings, maxTypes: limits.maxFacts, maxMethods: limits.maxFacts, maxClasses: limits.maxFacts });
      facts.push(...dex.facts); findings.push(...dex.findings); limitations.push(...dex.limitations);
      truncated = dex.truncated;
      kind = 'dex'; kindConfidence = 'EVIDENCE';
      container = 'Dalvik executable'; containerVersion = dex.version;
    } else if (top.kind === 'wasm') {
      const wasm = analyzeWasm(bytes, { maxFunctions: limits.maxFacts, maxExports: limits.maxFacts, maxSections: limits.maxFindings });
      facts.push(...wasm.facts); findings.push(...wasm.findings); limitations.push(...wasm.limitations);
      truncated = wasm.truncated;
      kind = 'wasm'; kindConfidence = 'EVIDENCE';
      container = 'WebAssembly module'; containerVersion = String(wasm.version);
    } else if (top.kind === 'python-bytecode') {
      const python = analyzePythonBytecode(bytes, { maxObjects: limits.maxFacts, maxDepth: 32 });
      facts.push(...python.facts); findings.push(...python.findings); limitations.push(...python.limitations);
      truncated = python.truncated;
      kind = 'python-bytecode'; kindConfidence = 'EVIDENCE';
      container = 'CPython bytecode'; containerVersion = python.cpythonVersion;
    } else if (top.kind === 'javascript-bundle') {
      kind = 'javascript-bundle'; kindConfidence = 'INFERENCE';
      limitations.push('The JavaScript profile was selected from the file name only; no bundle structure was parsed');
    } else {
      const native = attributeNative(bytes, { maxStrings: limits.maxStrings });
      facts.push(...native.facts); findings.push(...native.findings); limitations.push(...native.limitations);
      kind = native.language; kindConfidence = native.confidence;
      containerVersion = null;
    }
  }

  const analyzers = [...(ANALYZER_REQUIREMENTS[kind] ?? [])];
  const analyzerStatus = analyzers.map(requirement => statusFor(kind, options.analyzerStatus, requirement.id));
  // A language is only decompilable when every analyzer it needs was actually probed AVAILABLE.
  const decompilable = analyzers.length > 0 && analyzerStatus.every(status => status.availability === 'AVAILABLE');
  if (analyzers.length === 0) limitations.push('No analyzer is registered for this language; only container facts can be reported');
  for (const status of analyzerStatus) {
    if (status.availability === 'AVAILABLE') continue;
    limitations.push(`${status.id} is ${status.availability}: ${status.detail}`);
  }
  if (!decompilable && analyzers.length > 0) limitations.push('Decompilation of this input is not possible on this host with the probed analyzers');

  const profile: LanguageProfile = {
    kind, kindConfidence, container, signature, inputSha256, inputSize: bytes.length, containerVersion,
    facts: facts.slice(0, limits.maxFacts),
    findings: findings.slice(0, limits.maxFindings),
    analyzers, analyzerStatus, decompilable,
    limitations: [...new Set(limitations)], truncated,
  };
  const blocked = analyzerStatus.filter(status => status.availability !== 'AVAILABLE');
  const detected = new Set(candidates.map(candidate => candidate.kind));
  detected.add(kind);
  // Replace a provisional container guess with the profile that was actually selected, so the
  // candidate list never advertises a language the analysis rejected.
  const resolvedCandidates = candidates
    .map(({ kind: candidateKind, container: candidateContainer, reason }) => (candidateKind === top.kind && kind !== top.kind
      ? { kind, container, reason: `${reason}; resolved to ${kind}` }
      : { kind: candidateKind, container: candidateContainer, reason }))
    .filter((candidate, index, all) => all.findIndex(other => other.kind === candidate.kind) === index);
  return {
    schemaVersion: 1, inputSha256, inputSize: bytes.length,
    candidates: resolvedCandidates,
    profile,
    blocked,
    notDetected: KNOWN_LANGUAGES.filter(language => !detected.has(language)),
    limitations: [...new Set(limitations)],
  };
}
