import { scanStrings } from './bytes.js';
import type { FactConfidence, LanguageFact, LanguageFinding } from './types.js';

export interface NativeAttribution {
  /** Best-supported source language for a native image. */
  language: 'native-c' | 'native-cpp' | 'native-rust' | 'native-go' | 'UNKNOWN';
  confidence: FactConfidence;
  /** Toolchain markers that decided the attribution. */
  markers: Array<{ value: string; offset: number; language: string }>;
  facts: LanguageFact[];
  findings: LanguageFinding[];
  limitations: string[];
}

/**
 * Toolchain markers that survive into a native image. Each pattern is anchored to a string that
 * only that toolchain emits; a generic substring such as `rust` inside a path is not accepted.
 */
const MARKERS: ReadonlyArray<{ language: NativeAttribution['language']; pattern: RegExp; rationale: string }> = Object.freeze([
  { language: 'native-go', pattern: /^go1\.\d+(\.\d+)?$/, rationale: 'Go build info records the compiler version as `go1.x.y`' },
  { language: 'native-go', pattern: /^runtime\.main$/, rationale: 'Go runtime entry symbol' },
  { language: 'native-go', pattern: /^go\.(buildid|buildinfo)$/, rationale: 'Go build metadata section name' },
  { language: 'native-go', pattern: /^runtime\.goexit$/, rationale: 'Go runtime goroutine exit symbol' },
  { language: 'native-rust', pattern: /^rustc\/[0-9a-f]{7,40}$/, rationale: 'Rust panic location prefix `rustc/<commit>`' },
  { language: 'native-rust', pattern: /^\/rustc\/[0-9a-f]{7,40}\/library\//, rationale: 'Rust std source path baked into panic messages' },
  { language: 'native-rust', pattern: /^core::panicking::panic$/, rationale: 'Rust core panic symbol' },
  // Rust legacy mangling is `_ZN` + length-prefixed crate path. `core`, `alloc`, `std` and
  // `rustc` are the crate roots Rust emits; `St` is the Itanium spelling of `std::`, which C++
  // uses, so the two spellings are kept apart deliberately.
  { language: 'native-rust', pattern: /^_ZN(?:4core|5alloc|3std|5rustc)\d/, rationale: 'Rust legacy-mangled crate path (core/alloc/std/rustc)' },
  { language: 'native-rust', pattern: /^__rust_alloc$/, rationale: 'Rust allocator shim symbol' },
  // `_Z<len><name>` is a top-level Itanium function; `_ZNSt` is the Itanium `std::` namespace.
  // Both are unambiguous. A bare `_ZN<len>` could be either ABI, so it is reported as a finding
  // instead of being attributed.
  { language: 'native-cpp', pattern: /^_Z\d/, rationale: 'Itanium C++ ABI mangled function symbol' },
  { language: 'native-cpp', pattern: /^_ZNSt\d/, rationale: 'Itanium C++ ABI mangled standard-library symbol' },
  { language: 'native-cpp', pattern: /^__cxa_(throw|begin_catch|end_catch|rethrow)$/, rationale: 'Itanium C++ ABI exception runtime symbol' },
  { language: 'native-cpp', pattern: /^typeinfo for /, rationale: 'Itanium C++ ABI typeinfo name' },
  { language: 'native-cpp', pattern: /^vtable for /, rationale: 'Itanium C++ ABI vtable name' },
  { language: 'native-cpp', pattern: /^std::(basic_string|vector|map|unordered_map|__cxx11)/, rationale: 'libstdc++ demangled symbol' },
  { language: 'native-c', pattern: /^__libc_(start_main|init)$/, rationale: 'glibc C runtime entry symbol' },
  { language: 'native-c', pattern: /^GLIBC_\d+\.\d+(\.\d+)?$/, rationale: 'glibc symbol version requirement' },
]);

/**
 * Attribute a native image to a source language using only toolchain markers present in the
 * bytes. With no marker the result is `UNKNOWN`: a native image never reveals its source
 * language by itself, and guessing from the container would be fabrication.
 */
export function attributeNative(bytes: Buffer, limits: { maxStrings: number }): NativeAttribution {
  const facts: LanguageFact[] = [];
  const findings: LanguageFinding[] = [];
  const limitations: string[] = [];
  const markers: NativeAttribution['markers'] = [];
  const perLanguage = new Map<string, number>();

  // A whole-image scan is required: capping the number of strings would let a large image hide
  // its toolchain markers behind unrelated text, which is exactly where Go and Rust put them.
  for (const hit of scanStrings(bytes, { maxStrings: Number.MAX_SAFE_INTEGER, minLength: 4 })) {
    for (const marker of MARKERS) {
      if (!marker.pattern.test(hit.value)) continue;
      if (markers.length >= limits.maxStrings) break;
      markers.push({ value: hit.value.slice(0, 200), offset: hit.offset, language: marker.language });
      perLanguage.set(marker.language, (perLanguage.get(marker.language) ?? 0) + 1);
      facts.push({
        key: `toolchain.${marker.language}`, value: hit.value.slice(0, 200), confidence: 'EVIDENCE',
        locator: { offset: hit.offset, length: hit.value.length }, rationale: marker.rationale,
      });
      break;
    }
    if (markers.length >= limits.maxStrings) break;
  }

  // Go and Rust markers are unambiguous; C++ mangling can appear in a C program that links a C++
  // runtime, so a C-only marker alongside C++ markers downgrades the attribution.
  const go = perLanguage.get('native-go') ?? 0;
  const rust = perLanguage.get('native-rust') ?? 0;
  const cpp = perLanguage.get('native-cpp') ?? 0;
  const c = perLanguage.get('native-c') ?? 0;

  const ambiguous = scanStrings(bytes, { maxStrings: Number.MAX_SAFE_INTEGER, minLength: 4 })
    .filter(hit => /^_ZN\d/.test(hit.value) && !/^_ZN(?:4core|5alloc|3std|5rustc|St)\d/.test(hit.value));
  if (ambiguous.length > 0) {
    findings.push({
      id: 'native.ambiguous-mangling', severity: 'INFO', title: 'Ambiguous mangled symbols',
      detail: `${ambiguous.length} symbol(s) use _ZN<length> mangling that both the Itanium C++ ABI and Rust legacy mangling emit; they were not attributed`,
      confidence: 'EVIDENCE', locator: { offset: ambiguous[0]!.offset, length: ambiguous[0]!.value.length },
    });
    limitations.push('Some mangled symbols are compatible with both the Itanium C++ ABI and Rust legacy mangling and were left unattributed');
  }

  let language: NativeAttribution['language'] = 'UNKNOWN';
  let confidence: FactConfidence = 'UNKNOWN';
  if (go > 0 && go >= rust && go >= cpp) { language = 'native-go'; confidence = 'EVIDENCE'; }
  else if (rust > 0 && rust >= cpp) { language = 'native-rust'; confidence = 'EVIDENCE'; }
  else if (cpp > 0) {
    language = 'native-cpp';
    confidence = c > 0 ? 'INFERENCE' : 'EVIDENCE';
    if (c > 0) limitations.push('Both C++ ABI and C runtime markers are present; the image may be C code linked against a C++ runtime');
  } else if (c > 0) { language = 'native-c'; confidence = 'EVIDENCE'; }

  if (language === 'UNKNOWN') {
    limitations.push('No toolchain marker was observed; a native image does not record its source language');
  } else {
    facts.push({
      key: 'language.attribution', value: language, confidence,
      rationale: `${perLanguage.get(language) ?? 0} toolchain marker(s) for ${language} were observed`,
    });
  }
  if (go > 0 && rust > 0) findings.push({ id: 'native.mixed-toolchains', severity: 'MEDIUM', title: 'Multiple language toolchains', detail: `Go (${go}) and Rust (${rust}) markers both appear; the image may bundle code from several toolchains`, confidence: 'EVIDENCE' });
  if (go > 0) findings.push({ id: 'native.go-runtime', severity: 'INFO', title: 'Go runtime present', detail: 'Go binaries embed their runtime and reflect metadata; symbol names are not stripped by default', confidence: 'EVIDENCE' });
  if (rust > 0) findings.push({ id: 'native.rust-std', severity: 'INFO', title: 'Rust standard library paths present', detail: 'Panic locations from the Rust standard library are embedded', confidence: 'EVIDENCE' });

  limitations.push('Attribution describes the toolchain that produced the image, not the language of every function in it');
  limitations.push('Stripped images may carry no markers at all; absence is reported, never inferred as C');
  return { language, confidence, markers, facts, findings, limitations };
}
