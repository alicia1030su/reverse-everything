export const BLIND_RECONSTRUCTION_SYSTEM_PROMPT = 'You are a precise reverse-engineering reconstruction model. Use only supplied evidence. In notes, derive the algorithm at instruction level, including register and stack effects, initialization, loops, zero-iteration finalization, byte order, signedness, capacity handling, and edge cases. Never assume a zero-length input produces zero output; trace the evidenced initialization and finalization path. Then return standalone C source in the structured source field.';
export const BLIND_RECONSTRUCTION_PROMPT_MAX_CHARS = 120_000;
export const BLIND_RECONSTRUCTION_MAX_ATTEMPTS = 4;
export const BLIND_RECONSTRUCTION_LIMITS = Object.freeze({
  timeoutMs: 600_000,
  retries: 1,
  rateLimitPerMinute: 30,
  maxTokensPerRequest: 8192,
  maxTokensPerTask: 262_144,
  maxCostUsdPerTask: 10,
});

export function buildBlindReconstructionPrompt(context) {
  const prefix = `Reconstruct the authorized blind ELF shared library from the supplied Ghidra Program IR. First use notes to document the instruction-level derivation, register and stack effects, initialization, loop invariants, zero-iteration finalization, byte order, signedness, capacity handling, and edge cases. Explicitly trace what happens when the loop body executes zero times; do not assume the output is empty unless the evidence requires it. Then return a standalone C source file exporting int re_run(const unsigned char *input, size_t length, unsigned char *output, size_t capacity). Preserve observed behavior and error returns. Do not use external libraries. Do not use Markdown fences. Source code was not provided.\n\nProgram IR:\n`;
  return `${prefix}${JSON.stringify(context, null, 2)}`.slice(0, BLIND_RECONSTRUCTION_PROMPT_MAX_CHARS);
}

export function buildBlindReconstructionRetryPrompt(context) {
  return `${buildBlindReconstructionPrompt(context)}\n\nThe previous independent candidate failed isolated behavioral validation. Re-derive the implementation from the same evidence; do not assume the previous output was correct. Re-check instruction order, operand widths, initialization, zero-iteration finalization, byte order, signedness, loop bounds, output capacity handling, and return/error semantics.`;
}

export function normalizeBlindCandidateSource(source) {
  const trimmed = source.trim();
  const fenced = /^```(?:c|cc|cpp)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  return fenced ? `${fenced[1]}\n` : source;
}

export function buildBlindReconstructionRepairPrompt(context, source, diagnostics) {
  return `${buildBlindReconstructionPrompt(context)}\n\nThe previous candidate did not compile. Repair it using the compiler diagnostics below. Return only standalone C source in the structured source field; do not use Markdown fences.\n\nCompiler diagnostics:\n${String(diagnostics).slice(0, 12_000)}\n\nPrevious candidate source:\n${String(source).slice(0, 20_000)}`;
}

export function isBlindCompilerFailure(details = '') {
  return /candidate\.c:\d+:\d+:|(?:^|\s)error:/m.test(details) && !/Creating new namespace failed|prlimit failed|timed out|sandbox/i.test(details);
}

export function isRetryableBlindValidation(hiddenReport, details = '') {
  if (hiddenReport?.buildPassed === true) return /mismatch round=|candidate protocol failure|candidate worker did not exit cleanly/.test(`${hiddenReport?.error ?? ''}\n${details}`);
  if (hiddenReport?.buildPassed === false) return isBlindCompilerFailure(details);
  return false;
}

export function estimateBlindReconstructionReservedTokens(prompt = buildBlindReconstructionPrompt({})) {
  const estimatedInputTokens = Math.ceil((BLIND_RECONSTRUCTION_SYSTEM_PROMPT.length + prompt.length) / 4);
  return estimatedInputTokens + BLIND_RECONSTRUCTION_LIMITS.maxTokensPerRequest;
}
