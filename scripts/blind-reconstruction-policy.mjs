export const BLIND_RECONSTRUCTION_SYSTEM_PROMPT = 'You are a precise reverse-engineering reconstruction model. Use only supplied evidence and return structured JSON.';
export const BLIND_RECONSTRUCTION_PROMPT_MAX_CHARS = 120_000;
export const BLIND_RECONSTRUCTION_MAX_ATTEMPTS = 2;
export const BLIND_RECONSTRUCTION_LIMITS = Object.freeze({
  timeoutMs: 600_000,
  retries: 1,
  rateLimitPerMinute: 30,
  maxTokensPerRequest: 4096,
  maxTokensPerTask: 131_072,
  maxCostUsdPerTask: 5,
});

export function buildBlindReconstructionPrompt(context) {
  const evidence = JSON.stringify(context, null, 2).slice(0, BLIND_RECONSTRUCTION_PROMPT_MAX_CHARS);
  return `Reconstruct the authorized blind ELF shared library from the supplied Ghidra Program IR. Return a standalone C source file exporting int re_run(const unsigned char *input, size_t length, unsigned char *output, size_t capacity). Preserve observed behavior and error returns. Do not use external libraries. Source code was not provided.\n\nProgram IR:\n${evidence}`;
}

export function buildBlindReconstructionRetryPrompt(context) {
  return `${buildBlindReconstructionPrompt(context)}\n\nThe previous independent candidate failed isolated behavioral validation. Re-derive the implementation from the same evidence; do not assume the previous output was correct. Re-check instruction order, operand widths, byte order, signedness, loop bounds, output capacity handling, and return/error semantics.`;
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
