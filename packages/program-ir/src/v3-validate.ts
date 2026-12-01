import { createHash } from 'node:crypto';
import type { ProgramIr, TypeIr } from './types.js';

const fail = (message: string): never => { throw new Error(message); };
const sha = (value: string): boolean => /^[a-f0-9]{64}$/.test(value);

export function assertProgramIrV3(program: ProgramIr): void {
  const required = ['types', 'signatures', 'expressions', 'dependencies', 'decompilations', 'behaviorVerifications', 'imports', 'artifacts'] as const;
  for (const key of required) if (!Array.isArray(program[key])) fail(`Schema v3 requires ${key}`);
  const types = program.types!, signatures = program.signatures!, expressions = program.expressions!, dependencies = program.dependencies!, decompilations = program.decompilations!, behavior = program.behaviorVerifications!, imports = program.imports!, artifacts = program.artifacts!;
  const modules = new Map(program.modules.map(item => [item.id, item])); const functions = new Map(program.functions.map(item => [item.id, item])); const instructions = new Map(program.instructions.map(item => [item.id, item])); const blocks = new Map(program.blocks.map(item => [item.id, item])); const variables = new Map(program.variables.map(item => [item.id, item])); const calls = new Map(program.calls.map(item => [item.id, item]));
  const typeMap = new Map(types.map(item => [item.id, item])); const signatureMap = new Map(signatures.map(item => [item.id, item])); const expressionMap = new Map(expressions.map(item => [item.id, item])); const artifactMap = new Map(artifacts.map(item => [item.id, item])); const importMap = new Map(imports.map(item => [item.id, item])); const evidenceMap = new Map(program.evidence.map(item => [item.id, item]));
  const requireEvidence = (ids: string[], label: string): void => { for (const id of ids) if (!evidenceMap.has(id)) fail(`Unknown ${label} evidence: ${id}`); };
  for (const type of types) {
    if (!modules.has(type.moduleId) || !Number.isInteger(type.revision) || type.revision < 1) fail(`Invalid type ownership or revision: ${type.id}`);
    if (type.supersedesId && (!typeMap.has(type.supersedesId) || type.supersedesId === type.id)) fail(`Invalid type supersession: ${type.id}`);
    const expected = type.kind;
    if (type.definition.kind !== expected) fail(`Type kind and definition disagree: ${type.id}`);
    const definition = type.definition;
    if ((definition.kind === 'pointer' || definition.kind === 'array' || definition.kind === 'typedef') && !typeMap.has(definition.targetTypeId)) fail(`Unresolved type reference: ${type.id}`);
    if (definition.kind === 'function' && !signatureMap.has(definition.signatureId)) fail(`Unresolved signature reference: ${type.id}`);
    if (definition.kind === 'enum' && !typeMap.has(definition.baseTypeId)) fail(`Unresolved enum base: ${type.id}`);
    if (definition.kind === 'struct' || definition.kind === 'union') {
      let previousEnd = 0;
      for (const field of definition.fields) {
        if (!typeMap.has(field.typeId) || field.offsetBits < 0 || (definition.kind === 'struct' && field.offsetBits < previousEnd)) fail(`Invalid ${definition.kind} field layout: ${type.id}`);
        previousEnd = field.offsetBits;
      }
    }
    requireEvidence(type.evidenceIds, 'type');
  }
  const resolvedKind = (id: string): string => { const seen = new Set<string>(); let current = typeMap.get(id); while (current?.definition.kind === 'typedef') { if (seen.has(current.id)) return current.kind; seen.add(current.id); current = typeMap.get(current.definition.targetTypeId); } return current?.kind ?? 'unknown'; };
  // Iterative DFS: pointer/function indirection may recurse; by-value expansion may not.
  const state = new Map<string, 'visiting' | 'visited'>();
  for (const root of types) {
    if (state.get(root.id) === 'visited') continue;
    const stack: Array<{ type: TypeIr; exit?: boolean }> = [{ type: root }];
    while (stack.length) {
      const frame = stack.pop()!;
      if (frame.exit) { state.set(frame.type.id, 'visited'); continue; }
      if (state.get(frame.type.id) === 'visited') continue;
      if (state.get(frame.type.id) === 'visiting') fail(`Type graph cycle: ${frame.type.id}`);
      state.set(frame.type.id, 'visiting'); stack.push({ type: frame.type, exit: true });
      const d = frame.type.definition; const edges: Array<{ id: string; indirect: boolean }> = [];
      if (d.kind === 'pointer') edges.push({ id: d.targetTypeId, indirect: true });
      else if (d.kind === 'array' || d.kind === 'typedef') edges.push({ id: d.targetTypeId, indirect: false });
      // A pointer field only needs its target declared, so it breaks a by-value layout cycle:
      // `struct node { struct node *next; }` is legal C and must not be rejected as a cycle.
      else if (d.kind === 'struct' || d.kind === 'union') for (const field of d.fields) edges.push({ id: field.typeId, indirect: resolvedKind(field.typeId) === 'pointer' });
      else if (d.kind === 'enum') edges.push({ id: d.baseTypeId, indirect: false });
      else if (d.kind === 'function') {
        const signature = signatureMap.get(d.signatureId); if (!signature) fail(`Unresolved signature reference: ${frame.type.id}`);
        if (signature!.returnTypeId) edges.push({ id: signature!.returnTypeId, indirect: false });
        for (const id of signature!.parameterTypeIds) edges.push({ id, indirect: false });
      }
      for (const edge of edges) {
        const target = typeMap.get(edge.id); if (!target) fail(`Unresolved type reference: ${frame.type.id}`);
        // A pointer edge may close a cycle only when a composite type takes part in it. That accepts
        // `struct node { struct node *next; }` and `typedef struct node *p; struct node { p next; }`
        // while still rejecting a loop made purely of pointer types, which has no final object type.
        if (state.get(target!.id) === 'visiting') {
          const compositeInvolved = ['struct', 'union', 'function'];
          if (edge.indirect && (compositeInvolved.includes(resolvedKind(target!.id)) || compositeInvolved.includes(resolvedKind(frame.type.id)))) continue;
          fail(`Type graph cycle: ${target!.id}`);
        }
        if (state.get(target!.id) !== 'visited') stack.push({ type: target! });
      }
    }
  }
  for (const signature of signatures) {
    if (!modules.has(signature.moduleId) || !functions.has(signature.functionId) || signature.revision < 1 || !['structured', 'raw-only'].includes(signature.parseStatus)) fail(`Invalid signature: ${signature.id}`);
    const fn = functions.get(signature.functionId)!; if (fn.moduleId && fn.moduleId !== signature.moduleId) fail(`Signature module mismatch: ${signature.id}`);
    if (signature.returnTypeId && !typeMap.has(signature.returnTypeId)) fail(`Unresolved signature return type: ${signature.id}`);
    for (const id of signature.parameterTypeIds) if (!typeMap.has(id)) fail(`Unresolved signature parameter type: ${signature.id}`);
    requireEvidence(signature.evidenceIds, 'signature');
  }
  for (const expression of expressions) {
    const instruction = instructions.get(expression.instructionId), block = blocks.get(expression.blockId);
    if (!instruction || !block || instruction.functionId !== expression.functionId || block.functionId !== expression.functionId || instruction.blockId !== expression.blockId) fail(`Invalid expression ownership: ${expression.id}`);
    if (expression.typeId && !typeMap.has(expression.typeId)) fail(`Unresolved expression type: ${expression.id}`);
    requireEvidence(expression.evidenceIds, 'expression');
  }
  for (const dependency of dependencies) {
    if (!functions.has(dependency.functionId) || !['intraprocedural', 'interprocedural'].includes(dependency.scope) || !['def-use', 'memory-address', 'call-argument', 'call-return', 'global'].includes(dependency.kind)) fail(`Invalid dependency: ${dependency.id}`);
    if (dependency.scope === 'interprocedural' && (!dependency.callSiteId || !calls.has(dependency.callSiteId))) fail(`Cross-function dependency lacks call site: ${dependency.id}`);
    if (dependency.callSiteId && calls.get(dependency.callSiteId)!.callerId !== dependency.functionId) fail(`Dependency call site belongs to another function: ${dependency.id}`);
    for (const endpoint of [dependency.source, dependency.target]) {
      if (!['instruction', 'expression', 'variable', 'memory', 'parameter', 'return'].includes(endpoint.kind)) fail(`Invalid dependency endpoint: ${dependency.id}`);
      if ((endpoint.kind === 'instruction' && !endpoint.instructionId) || (endpoint.kind === 'expression' && !endpoint.expressionId) || (endpoint.kind === 'memory' && !endpoint.address) || (endpoint.kind === 'parameter' && endpoint.parameterIndex === undefined) || (endpoint.kind === 'return' && !endpoint.instructionId && !endpoint.variableId && !endpoint.expressionId)) fail(`Dependency endpoint lacks required identity: ${dependency.id}`);
      if (endpoint.instructionId) { const item = instructions.get(endpoint.instructionId); if (!item || item.functionId !== dependency.functionId) fail(`Unresolved dependency instruction: ${dependency.id}`); }
      if (endpoint.expressionId) { const item = expressionMap.get(endpoint.expressionId); if (!item || item.functionId !== dependency.functionId) fail(`Unresolved dependency expression: ${dependency.id}`); }
      if (endpoint.variableId) { const item = variables.get(endpoint.variableId); if (!item || (item.functionId !== null && item.functionId !== dependency.functionId)) fail(`Unresolved dependency variable: ${dependency.id}`); }
      if (endpoint.kind === 'variable' && !endpoint.variableId && !endpoint.name) fail(`Dependency variable lacks identity: ${dependency.id}`);
    }
    requireEvidence(dependency.evidenceIds, 'dependency');
  }
  for (const decompilation of decompilations) {
    if (!functions.has(decompilation.functionId) || !modules.has(decompilation.moduleId) || !importMap.has(decompilation.importId)) fail(`Invalid decompilation ownership: ${decompilation.id}`);
    if (decompilation.pseudocode && decompilation.pseudocodeSha256 !== createHash('sha256').update(decompilation.pseudocode).digest('hex')) fail(`Pseudocode hash mismatch: ${decompilation.id}`);
    if (decompilation.status === 'available' && !decompilation.pseudocode && !decompilation.rawArtifactId) fail(`Available decompilation lacks output: ${decompilation.id}`);
    requireEvidence(decompilation.evidenceIds, 'decompilation');
  }
  for (const verification of behavior) {
    if (!['SUPPORTED', 'REFUTED', 'INCONCLUSIVE', 'SAMPLE_EQUIVALENT', 'FAILED', 'BLOCKED'].includes(verification.status) || !['differential-execution', 'dynamic-trace', 'symbolic', 'unit-test', 'other'].includes(verification.method) || !['enclosed', 'not-required', 'missing'].includes(verification.sandbox.status)) fail(`Invalid behavior verification: ${verification.id}`);
    if (verification.completeEquivalenceProven !== false || !sha(verification.subjectSha256) || !sha(verification.programIrSha256) || !sha(verification.testSetSha256) || !Number.isSafeInteger(verification.testCount) || verification.testCount < 0 || !['EVIDENCE', 'INFERENCE', 'UNKNOWN', 'VERIFIED'].includes(verification.kindEvidence)) fail(`Invalid behavior verification: ${verification.id}`);
    if (['SUPPORTED', 'REFUTED', 'SAMPLE_EQUIVALENT'].includes(verification.status) && (verification.testCount === 0 || !verification.evidenceIds.some(id => ['EVIDENCE', 'VERIFIED'].includes(evidenceMap.get(id)?.kind ?? '')))) fail(`Behavior conclusion lacks evidence: ${verification.id}`);
    if (['differential-execution', 'dynamic-trace'].includes(verification.method) && verification.sandbox.status === 'missing') fail(`Dynamic behavior verification lacks sandbox: ${verification.id}`);
    if (verification.kindEvidence === 'VERIFIED' && verification.evidenceIds.length === 0) fail(`Behavior verification cannot be promoted without evidence: ${verification.id}`);
    if (verification.functionId && !functions.has(verification.functionId)) fail(`Unknown behavior function: ${verification.id}`);
    if (verification.reportArtifactId && !artifactMap.has(verification.reportArtifactId)) fail(`Unknown behavior artifact: ${verification.id}`);
    requireEvidence(verification.evidenceIds, 'behavior');
  }
  for (const artifact of artifacts) if (!sha(artifact.sha256) || !Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes < 0 || !artifact.locator || artifact.locator.startsWith('/') || artifact.locator.includes('..')) fail(`Invalid artifact: ${artifact.id}`);
  for (const item of imports) {
    if (!sha(item.inputSha256) || !sha(item.rawPayloadSha256) || item.programIrSchemaVersion < 1 || !['completed', 'partial', 'error', 'blocked'].includes(item.status)) fail(`Invalid import: ${item.id}`);
    if (item.inputArtifactId && !artifactMap.has(item.inputArtifactId)) fail(`Unknown import artifact: ${item.id}`);
    if (item.rawArtifactId && !artifactMap.has(item.rawArtifactId)) fail(`Unknown raw import artifact: ${item.id}`);
    requireEvidence(item.evidenceIds, 'import');
  }
  for (const fn of program.functions) {
    if (fn.moduleId && !modules.has(fn.moduleId)) fail(`Unknown function module: ${fn.id}`);
    if (fn.signatureId) { const signature = signatureMap.get(fn.signatureId); if (!signature || signature.functionId !== fn.id || (fn.moduleId && signature.moduleId !== fn.moduleId)) fail(`Unknown or mismatched function signature: ${fn.id}`); }
  }
  for (const variable of program.variables) { if (variable.typeId && !typeMap.has(variable.typeId)) fail(`Unknown variable type: ${variable.id}`); requireEvidence(variable.evidenceIds, 'variable'); }
  for (const instruction of program.instructions) if (instruction.importId && !importMap.has(instruction.importId)) fail(`Unknown instruction import: ${instruction.id}`);
  for (const evidence of program.evidence) {
    if (evidence.artifactId && !artifactMap.has(evidence.artifactId)) fail(`Unknown evidence artifact: ${evidence.id}`);
    if (evidence.importId && !importMap.has(evidence.importId)) fail(`Unknown evidence import: ${evidence.id}`);
    for (const id of evidence.derivedFromEvidenceIds ?? []) if (!evidenceMap.has(id)) fail(`Unknown derived evidence: ${evidence.id}`);
  }
  if (program.provenance?.parentProgramIrSha256 && !sha(program.provenance.parentProgramIrSha256)) fail('Invalid parent Program IR hash');
  for (const id of program.provenance?.sourceImportIds ?? []) if (!importMap.has(id)) fail(`Unknown provenance import: ${id}`);
  for (const stage of program.provenance?.pipeline ?? []) if (!sha(stage.inputSha256) || !sha(stage.outputSha256)) fail(`Invalid provenance pipeline stage: ${stage.name}`);
}
