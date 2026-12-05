/**
 * Wave 13 — language-specific analyzer matrix.
 *
 * Every language profile is bound to real container facts that can be read from the bytes on
 * disk. A profile never claims to decompile a language: it reports which analyzer the format
 * requires, whether that analyzer is present, and what facts were actually observed.
 */

/** Container level the bytes were recognised as. `UNKNOWN` means no profile matched. */
export type LanguageKind =
  | 'native-c'
  | 'native-cpp'
  | 'native-rust'
  | 'native-go'
  | 'managed-dotnet'
  | 'managed-jvm'
  | 'managed-kotlin'
  | 'dex'
  | 'wasm'
  | 'python-bytecode'
  | 'javascript-bundle'
  | 'UNKNOWN';

/** How a fact was obtained. Mirrors the repository-wide evidence ladder. */
export type FactConfidence = 'VERIFIED' | 'EVIDENCE' | 'INFERENCE' | 'UNKNOWN';

export interface LanguageFact {
  /** Stable key inside the profile, e.g. `module.name` or `toolchain.version`. */
  key: string;
  value: string;
  confidence: FactConfidence;
  /** Byte range that supports the fact. A fact with no locator is never EVIDENCE. */
  locator?: { offset: number; length: number };
  /** Why the fact was classified at this level. */
  rationale: string;
}

export interface LanguageFinding {
  id: string;
  severity: 'INFO' | 'MEDIUM' | 'HIGH';
  title: string;
  detail: string;
  confidence: FactConfidence;
  locator?: { offset: number; length: number };
}

/** The analyzer a language really needs before its code can be reconstructed. */
export interface AnalyzerRequirement {
  id: string;
  name: string;
  /** Languages that need this analyzer. */
  appliesTo: LanguageKind[];
  /** What the analyzer would add beyond container facts. */
  purpose: string;
  /** How the host must expose it, e.g. `RE_ILSPY_HOME`. */
  environmentHint?: string;
  /** True when the analyzer is only reachable through a commercial licence. */
  commercial: boolean;
}

export type AnalyzerAvailability = 'AVAILABLE' | 'UNAVAILABLE' | 'BLOCKED' | 'NOT_PROBED';

export interface AnalyzerStatus {
  id: string;
  availability: AnalyzerAvailability;
  version: string | null;
  detail: string;
  /** Present only when availability is VERIFIED by an actual probe. */
  probeSha256?: string;
}

/**
 * One matched language profile. Exactly one profile per input; ambiguous containers report the
 * innermost specialised match and list the outer container in `limitations`.
 */
export interface LanguageProfile {
  kind: LanguageKind;
  /**
   * How well the language attribution itself is supported. A container is always EVIDENCE, but
   * telling C from C++ or Rust from C is inference unless a toolchain marker is present.
   */
  kindConfidence: FactConfidence;
  /** Human readable container name, e.g. `JVM class file`. */
  container: string;
  /** Magic bytes or structural signature that identified the container. */
  signature: string;
  /** Input digest the profile was derived from. */
  inputSha256: string;
  inputSize: number;
  /** Version of the container format, when the bytes state one. */
  containerVersion: string | null;
  /** Facts read directly from the bytes. */
  facts: LanguageFact[];
  findings: LanguageFinding[];
  /** Analyzers this language needs; statuses are filled by the caller-provided probe results. */
  analyzers: AnalyzerRequirement[];
  analyzerStatus: AnalyzerStatus[];
  /** True when a real decompilation of this language is possible on this host right now. */
  decompilable: boolean;
  /** Explicit statement of what was NOT established. */
  limitations: string[];
  truncated: boolean;
}

export interface LanguageMatrixReport {
  schemaVersion: 1;
  inputSha256: string;
  inputSize: number;
  /** Every candidate profile that matched, ordered from most to least specific. */
  candidates: Array<{ kind: LanguageKind; container: string; reason: string }>;
  profile: LanguageProfile;
  /** Analyzers that are required but unavailable, with the exact blocking reason. */
  blocked: AnalyzerStatus[];
  /** Languages the matrix knows about but that no profile matched. */
  notDetected: LanguageKind[];
  limitations: string[];
}

export interface LanguageMatrixLimits {
  maxBytes: number;
  maxFacts: number;
  maxFindings: number;
  maxStrings: number;
  maxEntries: number;
}

export const DEFAULT_LANGUAGE_LIMITS: LanguageMatrixLimits = Object.freeze({
  maxBytes: 64 * 1024 * 1024,
  maxFacts: 400,
  maxFindings: 200,
  maxStrings: 400,
  maxEntries: 10_000,
});

/** Raised when the input cannot be analysed within the declared bounds. */
export class LanguageMatrixError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = 'LanguageMatrixError';
  }
}

/** Languages the matrix can recognise. Used to report what was *not* found. */
export const KNOWN_LANGUAGES: readonly LanguageKind[] = Object.freeze([
  'native-c', 'native-cpp', 'native-rust', 'native-go', 'managed-dotnet', 'managed-jvm',
  'managed-kotlin', 'dex', 'wasm', 'python-bytecode', 'javascript-bundle',
]);

/**
 * Analyzer requirements per language. The matrix never claims a language is decompilable
 * without one of these being probed as AVAILABLE.
 */
const NATIVE: readonly AnalyzerRequirement[] = Object.freeze([{
  id: 'ghidra', name: 'Ghidra Headless', appliesTo: ['native-c', 'native-cpp', 'native-rust', 'native-go'] as LanguageKind[],
  purpose: 'Native P-Code and C pseudocode for ELF/PE/Mach-O code', environmentHint: 'RE_GHIDRA_INSTALL_DIR or RE_GHIDRA_HEADLESS', commercial: false,
}]);
const MANAGED_JVM: readonly AnalyzerRequirement[] = Object.freeze([{
  id: 'cfr', name: 'CFR Java decompiler', appliesTo: ['managed-jvm', 'managed-kotlin'] as LanguageKind[],
  purpose: 'JVM bytecode to Java reconstruction; Kotlin metadata carries no separate bytecode decompiler', environmentHint: 'RE_CFR_JAR plus a Java 11+ runtime', commercial: false,
}]);

export const ANALYZER_REQUIREMENTS: Readonly<Record<LanguageKind, readonly AnalyzerRequirement[]>> = Object.freeze({
  'native-c': NATIVE,
  'native-cpp': NATIVE,
  'native-rust': NATIVE,
  'native-go': NATIVE,
  'managed-dotnet': Object.freeze([{
    id: 'ilspycmd', name: 'ILSpy command line', appliesTo: ['managed-dotnet'] as LanguageKind[],
    purpose: 'Managed IL to C# reconstruction', environmentHint: 'RE_ILSPY_CMD or a dotnet tool install of ilspycmd', commercial: false,
  }]),
  'managed-jvm': MANAGED_JVM,
  'managed-kotlin': MANAGED_JVM,
  dex: Object.freeze([{
    id: 'jadx', name: 'JADX', appliesTo: ['dex'] as LanguageKind[],
    purpose: 'Dalvik bytecode to Java reconstruction', environmentHint: 'RE_JADX_HOME or RE_JADX_BIN', commercial: false,
  }]),
  wasm: Object.freeze([{
    id: 'wasm-decompiler', name: 'WebAssembly decompiler', appliesTo: ['wasm'] as LanguageKind[],
    purpose: 'WASM bytecode to readable source; no pinned open-source CLI is integrated yet', commercial: false,
  }]),
  'python-bytecode': Object.freeze([{
    id: 'uncompyle6', name: 'Python bytecode decompiler', appliesTo: ['python-bytecode'] as LanguageKind[],
    purpose: 'CPython bytecode to Python source', environmentHint: 'RE_PYTHON_DECOMPILER', commercial: false,
  }]),
  'javascript-bundle': Object.freeze([{
    id: 'javascript-beautifier', name: 'JavaScript beautifier', appliesTo: ['javascript-bundle'] as LanguageKind[],
    purpose: 'Bundled/minified JavaScript to readable source', environmentHint: 'RE_JS_BEAUTIFIER', commercial: false,
  }]),
  UNKNOWN: Object.freeze([]),
});
