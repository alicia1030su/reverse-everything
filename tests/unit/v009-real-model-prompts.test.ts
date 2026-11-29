import { describe, expect, it } from 'vitest';
import { createV009RealModelStages } from '../../scripts/v009-real-model-prompts.mjs';

const context = {
  function: { name: 'sum_bytes', signature: 'uint8_t sum_bytes(const uint8_t *data, size_t size)' },
};

function stagePrompt(stageName: string, previous: Record<string, unknown>) {
  const stage = createV009RealModelStages(context).find(([name]) => name === stageName);
  expect(stage).toBeDefined();
  return stage![2](previous);
}

describe('v0.0.9 real-model stage prompts', () => {
  it('keeps all eight stages and lazily supplies reconstructed source to test-repair', () => {
    const stages = createV009RealModelStages(context);
    expect(stages.map(([stage]) => stage)).toEqual([
      'program-analysis', 'function-understanding', 'research-plan', 'tool-selection',
      'behavior-hypothesis', 'reconstruction', 'test-repair', 'final-delivery',
    ]);
    const repairPrompt = stagePrompt('test-repair', { reconstruction: { source: 'int reconstruction_marker(void) { return 7; }' } });
    expect(repairPrompt).toContain('int reconstruction_marker(void) { return 7; }');
  });

  it('passes real parsed outputs from all prerequisite stages to final-delivery', () => {
    const finalPrompt = stagePrompt('final-delivery', {
      'program-analysis': { summary: 'analysis_marker', functions: [], unknowns: [] },
      'function-understanding': { functionName: 'sum_bytes', behavior: 'understanding_marker' },
      'research-plan': { objective: 'plan_marker', steps: [] },
      'tool-selection': { selectedTools: ['program-ir-query'], rationale: 'tool_marker' },
      'behavior-hypothesis': { hypothesis: 'hypothesis_marker', confidence: 0.9, falsification: 'test' },
      reconstruction: { language: 'c', source: 'reconstruction_marker', notes: [] },
      'test-repair': { diagnosis: 'repair_marker', source: 'repaired_marker', tests: ['test_marker'] },
    });
    for (const marker of ['analysis_marker', 'understanding_marker', 'plan_marker', 'tool_marker', 'hypothesis_marker', 'reconstruction_marker', 'repair_marker']) {
      expect(finalPrompt).toContain(marker);
    }
    expect(finalPrompt).not.toContain('Analysis: {}');
    expect(finalPrompt).not.toContain('Function understanding: {}');
    expect(finalPrompt).not.toContain('Plan: {}');
    expect(finalPrompt).not.toContain('Tools: {}');
    expect(finalPrompt).not.toContain('Hypothesis: {}');
    expect(finalPrompt).not.toContain('Reconstruction: {}');
    expect(finalPrompt).not.toContain('Repair: {}');
  });

  it('defines PASSED by complete consistent deliverables rather than unexecuted tests', () => {
    const final = createV009RealModelStages(context).find(([stage]) => stage === 'final-delivery')!;
    expect(final[1]).toContain('PASSED when all required prior-stage deliverables are present and internally consistent');
    expect(final[1]).toContain('Tests that were not executed must be listed in limitations');
    expect(final[1]).toContain('do not block solely because tests were not executed');
    expect(final[1]).toContain('BLOCKED only when a required prior-stage deliverable is missing or contradictory');
  });

  it('distinguishes repair diagnosis input from repaired source output', () => {
    const stages = createV009RealModelStages(context);
    const repair = stages.find(([stage]) => stage === 'test-repair')!;
    const final = stages.find(([stage]) => stage === 'final-delivery')!;
    expect(repair[1]).toContain('diagnosis field must describe the supplied failing input');
    expect(repair[1]).toContain('source field must be the repaired output');
    expect(final[1]).toContain('diagnosis refers to the failing input and source is the repaired output');
    expect(final[1]).toContain('absence of #error in source is expected and is not a contradiction');
  });

  it('fails closed instead of substituting empty prior-stage objects', () => {
    const stages = createV009RealModelStages(context);
    const repair = stages.find(([stage]) => stage === 'test-repair')!;
    const final = stages.find(([stage]) => stage === 'final-delivery')!;
    expect(() => repair[2]({})).toThrow('Missing prior stage output: reconstruction');
    expect(() => final[2]({})).toThrow('Missing prior stage output: program-analysis');
  });
});
