export const BLIND_RECONSTRUCTION_SYSTEM_PROMPT = 'You are a precise reverse-engineering reconstruction model. Use only supplied evidence and return structured JSON.';
export const BLIND_RECONSTRUCTION_PROMPT_MAX_CHARS = 120_000;
export const BLIND_RECONSTRUCTION_LIMITS = Object.freeze({
  timeoutMs: 600_000,
  retries: 1,
  rateLimitPerMinute: 30,
  maxTokensPerRequest: 4096,
  maxTokensPerTask: 65_536,
  maxCostUsdPerTask: 5,
});

export function buildBlindReconstructionPrompt(context) {
  const evidence = JSON.stringify(context, null, 2).slice(0, BLIND_RECONSTRUCTION_PROMPT_MAX_CHARS);
  return `Reconstruct the authorized blind ELF shared library from the supplied Ghidra Program IR. Return a standalone C source file exporting int re_run(const unsigned char *input, size_t length, unsigned char *output, size_t capacity). Preserve observed behavior and error returns. Do not use external libraries. Source code was not provided.\n\nProgram IR:\n${evidence}`;
}

export function estimateBlindReconstructionReservedTokens(prompt = buildBlindReconstructionPrompt({})) {
  const estimatedInputTokens = Math.ceil((BLIND_RECONSTRUCTION_SYSTEM_PROMPT.length + prompt.length) / 4);
  return estimatedInputTokens + BLIND_RECONSTRUCTION_LIMITS.maxTokensPerRequest;
}
