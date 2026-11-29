import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { assertFinalDeliveryPassed, serializeModelResponseEvidence } from '../../scripts/model-evidence.mjs';
import { createV009RealModelStages } from '../../scripts/v009-real-model-prompts.mjs';

describe('v009 real model stage prompts', () => {
  const context = { function: { name: 'sum_bytes', signature: 'int sum_bytes(int *data, int len)' } };
  const previous = {
    'program-analysis': { summary: 'observed-addition-loop' },
    'function-understanding': { functionName: 'sum_bytes', behavior: 'understanding-marker' },
    'research-plan': { objective: 'plan-marker', steps: [] },
    'tool-selection': { selectedTools: ['program-ir-query'], rationale: 'tool-marker' },
    'behavior-hypothesis': { hypothesis: 'sums-signed-bytes' },
    reconstruction: { language: 'c', source: 'int sum_bytes(int *data, int len) { return data[0]; }' },
    'test-repair': { diagnosis: 'repair-marker', source: 'int sum_bytes(int *data, int len) { int sum = 0; return sum; }' },
  };

  it('builds dependent prompts lazily from real prior stage output', () => {
    const stages = createV009RealModelStages(context);
    const repair = stages.find(([stage]) => stage === 'test-repair')?.[2](previous);
    const delivery = stages.find(([stage]) => stage === 'final-delivery')?.[2](previous);

    expect(repair).toContain(previous.reconstruction.source);
    expect(delivery).toContain('observed-addition-loop');
    expect(delivery).toContain('understanding-marker');
    expect(delivery).toContain('plan-marker');
    expect(delivery).toContain('tool-marker');
    expect(delivery).toContain('sums-signed-bytes');
    expect(delivery).toContain(previous.reconstruction.source);
    expect(delivery).toContain('repair-marker');
    expect(delivery).not.toMatch(/Analysis: \{\}|Hypothesis: \{\}|Reconstruction: \{\}|Repair: \{\}/);
  });
});

describe('model evidence serialization', () => {
  it('rejects BLOCKED or missing final delivery evidence', () => {
    expect(() => assertFinalDeliveryPassed({ status: 'BLOCKED' })).toThrow(/Final delivery/);
    expect(() => assertFinalDeliveryPassed(undefined)).toThrow(/Final delivery/);
    expect(() => assertFinalDeliveryPassed({ status: 'PASSED' })).not.toThrow();
  });
  it('binds the response digest to the exact evidence file bytes', () => {
    const result = serializeModelResponseEvidence({
      stage: 'program-analysis', requestId: 'req-1', finishReason: 'stop', usageSource: 'provider', refusal: false,
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, promptSha256: 'a'.repeat(64),
      provider: 'openai-compatible', model: 'fixture', response: '{"summary":"ok"}', parsed: { summary: 'ok' },
    });
    expect(result.sha256).toBe(createHash('sha256').update(result.serialized).digest('hex'));
    expect(JSON.parse(result.serialized)).toMatchObject({ stage: 'program-analysis', requestId: 'req-1', realModelCalled: true, usageSource: 'provider' });
    expect(JSON.parse(result.serialized)).not.toHaveProperty('responseSha256');
  });
});
