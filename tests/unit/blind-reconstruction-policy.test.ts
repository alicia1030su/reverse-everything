import { describe, expect, it } from 'vitest';
import {
  BLIND_RECONSTRUCTION_LIMITS,
  BLIND_RECONSTRUCTION_MAX_ATTEMPTS,
  BLIND_RECONSTRUCTION_PROMPT_MAX_CHARS,
  BLIND_RECONSTRUCTION_SYSTEM_PROMPT,
  buildBlindReconstructionPrompt,
  buildBlindReconstructionRepairPrompt,
  buildBlindReconstructionRetryPrompt,
  estimateBlindReconstructionReservedTokens,
  isBlindCompilerFailure,
  isRetryableBlindValidation,
  normalizeBlindCandidateSource,
} from '../../scripts/blind-reconstruction-policy.mjs';

describe('blind reconstruction model budget', () => {
  it('keeps the single-response output limit bounded', () => {
    expect(BLIND_RECONSTRUCTION_LIMITS.maxTokensPerRequest).toBe(8192);
  });

  it('allows large Program IR reconstructions enough time to complete', () => {
    expect(BLIND_RECONSTRUCTION_LIMITS.timeoutMs).toBe(600_000);
    expect(BLIND_RECONSTRUCTION_LIMITS.retries).toBe(1);
  });

  it('caps serialized Program IR evidence at the documented prompt limit', () => {
    const prompt = buildBlindReconstructionPrompt({ payload: 'x'.repeat(BLIND_RECONSTRUCTION_PROMPT_MAX_CHARS * 2) });
    expect(prompt.length).toBeLessThanOrEqual(BLIND_RECONSTRUCTION_PROMPT_MAX_CHARS + 600);
    expect(prompt).toContain('Source code was not provided.');
    expect(prompt).toContain('First use notes to document the instruction-level derivation');
  });

  it('allows bounded independent behavioral retries without exposing hidden tests', () => {
    const retry = buildBlindReconstructionRetryPrompt({ payload: 'evidence' });
    expect(BLIND_RECONSTRUCTION_MAX_ATTEMPTS).toBe(4);
    expect(retry).toContain('failed isolated behavioral validation');
    expect(retry).toContain('Re-derive the implementation from the same evidence');
    expect(retry).not.toMatch(/round=|length=|expected=|actual=/);
  });

  it('normalizes Markdown fences without changing ordinary C source', () => {
    expect(normalizeBlindCandidateSource('```c\nint re_run(void) { return 0; }\n```')).toBe('int re_run(void) { return 0; }\n');
    const source = '#include <stddef.h>\nint re_run(void) { return 0; }\n';
    expect(normalizeBlindCandidateSource(source)).toBe(source);
  });

  it('provides compiler diagnostics for a bounded repair prompt', () => {
    const prompt = buildBlindReconstructionRepairPrompt({ payload: 'evidence' }, 'int re_run(void) { return r9; }', 'candidate.c:1:1: error: r9 undeclared');
    expect(prompt).toContain('Compiler diagnostics:');
    expect(prompt).toContain('candidate.c:1:1: error: r9 undeclared');
    expect(prompt).toContain('Previous candidate source:');
    expect(prompt).toContain('do not use Markdown fences');
  });

  it('retries behavioral and compiler failures but not sandbox failures', () => {
    expect(isRetryableBlindValidation({ buildPassed: true, error: 'mismatch round=2 length=2' })).toBe(true);
    expect(isRetryableBlindValidation({ buildPassed: true }, 'candidate protocol failure round=3')).toBe(true);
    expect(isRetryableBlindValidation({ buildPassed: false }, 'candidate.c:1:1: error: r9 undeclared')).toBe(true);
    expect(isRetryableBlindValidation({ buildPassed: false }, 'bwrap: Creating new namespace failed')).toBe(false);
    expect(isRetryableBlindValidation(null, 'bwrap: Creating new namespace failed')).toBe(false);
    expect(isBlindCompilerFailure('candidate.c:1:1: error: invalid C')).toBe(true);
    expect(isBlindCompilerFailure('/usr/bin/prlimit failed: bwrap: Creating new namespace failed')).toBe(false);
  });

  it('reserves enough task tokens for four largest prompts plus structured output', () => {
    const context = { payload: 'x'.repeat(BLIND_RECONSTRUCTION_PROMPT_MAX_CHARS * 2) };
    const prompts = [buildBlindReconstructionPrompt(context), buildBlindReconstructionRetryPrompt(context)];
    for (const prompt of prompts) {
      const estimatedInputTokens = Math.ceil((BLIND_RECONSTRUCTION_SYSTEM_PROMPT.length + prompt.length) / 4);
      expect(estimateBlindReconstructionReservedTokens(prompt)).toBe(estimatedInputTokens + BLIND_RECONSTRUCTION_LIMITS.maxTokensPerRequest);
    }
    const reserved = Math.max(...prompts.map(estimateBlindReconstructionReservedTokens)) * BLIND_RECONSTRUCTION_MAX_ATTEMPTS;
    expect(reserved).toBeLessThanOrEqual(BLIND_RECONSTRUCTION_LIMITS.maxTokensPerTask);
  });
});
