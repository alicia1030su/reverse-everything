import { describe, expect, it } from 'vitest';
import {
  BLIND_RECONSTRUCTION_LIMITS,
  BLIND_RECONSTRUCTION_PROMPT_MAX_CHARS,
  BLIND_RECONSTRUCTION_SYSTEM_PROMPT,
  buildBlindReconstructionPrompt,
  estimateBlindReconstructionReservedTokens,
} from '../../scripts/blind-reconstruction-policy.mjs';

describe('blind reconstruction model budget', () => {
  it('keeps the single-response output limit bounded', () => {
    expect(BLIND_RECONSTRUCTION_LIMITS.maxTokensPerRequest).toBe(4096);
  });

  it('allows large Program IR reconstructions enough time to complete', () => {
    expect(BLIND_RECONSTRUCTION_LIMITS.timeoutMs).toBe(600_000);
    expect(BLIND_RECONSTRUCTION_LIMITS.retries).toBe(1);
  });

  it('caps serialized Program IR evidence at the documented prompt limit', () => {
    const prompt = buildBlindReconstructionPrompt({ payload: 'x'.repeat(BLIND_RECONSTRUCTION_PROMPT_MAX_CHARS * 2) });
    expect(prompt.length).toBeLessThanOrEqual(BLIND_RECONSTRUCTION_PROMPT_MAX_CHARS + 400);
    expect(prompt).toContain('Source code was not provided.');
  });

  it('reserves enough task tokens for the largest prompt plus structured output', () => {
    const prompt = buildBlindReconstructionPrompt({ payload: 'x'.repeat(BLIND_RECONSTRUCTION_PROMPT_MAX_CHARS * 2) });
    const estimatedInputTokens = Math.ceil((BLIND_RECONSTRUCTION_SYSTEM_PROMPT.length + prompt.length) / 4);
    expect(estimateBlindReconstructionReservedTokens(prompt)).toBe(estimatedInputTokens + BLIND_RECONSTRUCTION_LIMITS.maxTokensPerRequest);
    expect(estimateBlindReconstructionReservedTokens(prompt)).toBeLessThanOrEqual(BLIND_RECONSTRUCTION_LIMITS.maxTokensPerTask);
  });
});
