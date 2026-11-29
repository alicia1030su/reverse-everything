export const safePromptText = text => String(text).split(/\r?\n/).map(line => line.slice(0, 2000)).join('\n').slice(0, 100_000);

function requirePrevious(previous, stage) {
  const value = previous?.[stage];
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Missing prior stage output: ${stage}`);
  return value;
}

export function createV009RealModelStages(context, contextText = safePromptText(JSON.stringify(context, null, 2))) {
  return [
    ['program-analysis', 'Analyze the authorized Program IR evidence. Do not invent missing facts.', () => `Program IR context:\n${contextText}`],
    ['function-understanding', 'Explain the selected function using only the supplied evidence. Mark uncertainty explicitly.', () => `Selected function: ${context.function.name}\nProgram IR context:\n${contextText}`],
    ['research-plan', 'Create a minimal evidence-driven plan to validate the function behavior and reconstruct it independently.', () => `Function: ${context.function.name}\nSignature: ${context.function.signature ?? 'unknown'}`],
    ['tool-selection', 'Choose the smallest sufficient tool sequence from the allowlist. Do not choose tools that bypass access controls.', () => `Function: ${context.function.name}\nAvailable tools: program-ir-query, dynamic-trace, symbolic-execute, binary-diff, build-test`],
    ['behavior-hypothesis', 'State one falsifiable behavior hypothesis grounded in the Program IR.', () => `Function: ${context.function.name}\nProgram IR context:\n${contextText}`],
    ['reconstruction', 'Reconstruct the selected function as a standalone C source file. Preserve the observed signature and behavior. Do not use external libraries.', () => `Function: ${context.function.name}\nSignature: ${context.function.signature ?? 'unknown'}\nProgram IR context:\n${contextText}`],
    ['test-repair', 'Repair the supplied C source by removing the deliberate benchmark error. Keep behavior unchanged and add at least one concrete test. The diagnosis field must describe the supplied failing input; the source field must be the repaired output and is expected to omit the deliberate #error directive.', previous => `Deliberate failing source:\n#error deliberate repair benchmark\n${requirePrevious(previous, 'reconstruction').source}`],
    ['final-delivery', 'Deliver an evidence-first summary of all prior-stage deliverables. Status must be PASSED when all required prior-stage deliverables are present and internally consistent. Tests that were not executed must be listed in limitations and must never be claimed as run; do not block solely because tests were not executed. For test-repair, diagnosis refers to the failing input and source is the repaired output; absence of #error in source is expected and is not a contradiction. Status must be BLOCKED only when a required prior-stage deliverable is missing or contradictory.', previous => `Function: ${context.function.name}\nAnalysis: ${safePromptText(JSON.stringify(requirePrevious(previous, 'program-analysis')))}\nFunction understanding: ${safePromptText(JSON.stringify(requirePrevious(previous, 'function-understanding')))}\nPlan: ${safePromptText(JSON.stringify(requirePrevious(previous, 'research-plan')))}\nTools: ${safePromptText(JSON.stringify(requirePrevious(previous, 'tool-selection')))}\nHypothesis: ${safePromptText(JSON.stringify(requirePrevious(previous, 'behavior-hypothesis')))}\nReconstruction: ${safePromptText(JSON.stringify(requirePrevious(previous, 'reconstruction')))}\nRepair: ${safePromptText(JSON.stringify(requirePrevious(previous, 'test-repair')))}`],
  ];
}
