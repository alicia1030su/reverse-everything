import { createHash } from 'node:crypto';
import { assertProgramIr, type FunctionIr, type ProgramIr, type VariableIr } from '@reverse/program-ir';
import { codeSkeleton, commentSafe, compareStructure, freeIdentifiers, prependComment, renameIdentifiers, reservedCIdentifiers, unsupportedConstructs } from './code.js';
import { evidence, inferFieldName, inferFunctionName, inferTypeName, inferVariableName, isReserved, namingFacts, preserve, recovered } from './naming.js';
import type { FieldRefinement, FunctionRefinement, ModelNamingPort, ParameterDoc, RecoveredName, RefinementOptions, RefinementReport, TypeRefinement, VariableRefinement } from './types.js';

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const MAX_FUNCTIONS = 5_000;
const MAX_PSEUDOCODE_BYTES = 4 * 1024 * 1024;

/** Direction from observed dataflow edges; memory accesses may carry only an address. */
function parameterDirection(program: ProgramIr, fn: FunctionIr, variable: VariableIr): 'in' | 'out' | 'inout' | 'unknown' {
  const edges = (program.dataflow ?? []).filter(edge => edge.functionId === fn.id && edge.variable === variable.name);
  const reads = edges.some(edge => edge.access === 'read');
  const writes = edges.some(edge => edge.access === 'write');
  if (reads && writes) return 'inout';
  if (reads) return 'in';
  if (writes) return 'out';
  return 'unknown';
}

function commentBlock(functionId: string, name: string, parameters: ParameterDoc[], algorithm: FunctionRefinement['algorithm'], limitations: string[], recoveredName: boolean): string {
  const lines: string[] = [];
  lines.push(`/* ${commentSafe(name, 80)} - reconstructed by reverse-everything (${commentSafe(functionId, 80)}).`);
  if (recoveredName) {
    lines.push(' * 这是恢复出的语义名称，不代表原始源码中的真实符号。');
    lines.push(' * Recovered semantic name; not the original source symbol.');
  } else {
    lines.push(' * 保留反编译器名称；用途尚未确认。');
    lines.push(' * Decompiler name retained; purpose not established.');
  }
  if (parameters.length) lines.push(` * Params: ${parameters.map(item => `${commentSafe(item.name, 64)}:${commentSafe(item.typeName, 64)}(${item.direction})`).join(', ')}`);
  if (algorithm) lines.push(` * 算法 / algorithm: ${commentSafe(algorithm.summaryEn)}`);
  if (limitations.length) lines.push(` * 未确认 / unconfirmed: ${limitations.slice(0, 4).map(item => commentSafe(item, 120)).join('; ')}`);
  lines.push(' */');
  return lines.join('\n');
}

interface PlannedFunctionRename { functionId: string; from: string; to: string }

/**
 * Build the refinement report. No code is executed here: behavior preservation is guaranteed by
 * comparing the token stream before and after and rejecting any change that is not an approved
 * identifier substitution inside the current function scope.
 */
export async function refineProgram(options: RefinementOptions): Promise<RefinementReport> {
  const program = options.programIr;
  assertProgramIr(program, { allowPartial: true });
  if (program.schemaVersion !== 3) throw new Error('Semantic refinement requires Program IR v3');
  if (program.functions.length > MAX_FUNCTIONS) throw new Error(`Program IR has ${program.functions.length} functions, above the refinement limit`);

  // One shared namespace: renaming must never collide with another function, global, type, caller-reserved
  // names, or any identifier that already appears in some function body (bodies may use names the IR omits).
  const bodyNames = new Set<string>();
  for (const fn of program.functions) if (fn.pseudocode) { for (const name of freeIdentifiers(fn.pseudocode)) bodyNames.add(name); for (const name of reservedCIdentifiers(fn.pseudocode)) bodyNames.add(name); }
  const taken = new Set<string>([...(options.reservedNames ?? []), ...program.functions.map(fn => fn.name), ...program.variables.filter(item => item.kind === 'global').map(item => item.name), ...(program.types ?? []).map(type => type.name), ...bodyNames]);

  // One global rename plan: deterministic proposals and model proposals are both resolved before any
  // body is rewritten, so every call site is updated consistently regardless of function order.
  const functionRenames = new Map<string, PlannedFunctionRename>();
  const plannedNames: Array<{ fn: FunctionIr; refined: RecoveredName }> = [];
  const skippedRenames: RefinementReport['skippedRenames'] = [];
  // Facts are computed once per function; namingFacts indexes the whole program each call.
  const factsCache = new Map<string, ReturnType<typeof namingFacts>>();
  const factsOf = (fn: FunctionIr) => { const cached = factsCache.get(fn.id); if (cached) return cached; const computed = namingFacts(program, fn.id); factsCache.set(fn.id, computed); return computed; };
  for (const fn of program.functions) {
    if (fn.external || fn.thunk || fn.name === 'main') { plannedNames.push({ fn, refined: preserve(fn.name, 'ABI entry point, external import or thunk keeps its name') }); continue; }
    const facts = factsOf(fn);
    const proposed = inferFunctionName(facts);
    plannedNames.push({ fn, refined: proposed.name ? proposed : preserve(fn.name, proposed.rationale, proposed.evidence) });
  }

  // Model proposals are requested once, before any rewrite, and still pass every identifier check.
  if (options.model) {
    for (const plan of plannedNames) {
      const fn = plan.fn;
      if (!fn.signature || fn.external || fn.thunk || fn.name === 'main') continue;
      const facts = factsOf(fn);
      const proposal = await proposeWithModel(options.model, fn, facts.strings, facts.callees, plan.refined, options.modelTaskId);
      if (!proposal?.functionName) continue;
      const candidate = proposal.functionName.trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(candidate) && candidate.length <= 64 && !candidate.startsWith('__') && !taken.has(candidate) && !isReserved(candidate, new Set())) {
        plan.refined = recovered(candidate, [evidence('model-proposal', `model proposal for ${fn.name}`, `function:${fn.id}`, fn.evidenceIds)], 'INFERENCE', 'Model proposal accepted after identifier and collision checks');
      } else skippedRenames.push({ functionId: fn.id, identifier: fn.name, reason: 'Model proposal was invalid, reserved, colliding or targeted main' });
    }
  }

  for (const plan of plannedNames) {
    if (!plan.refined.name || plan.refined.name === plan.fn.name) continue;
    if (taken.has(plan.refined.name) || isReserved(plan.refined.name, new Set())) {
      skippedRenames.push({ functionId: plan.fn.id, identifier: plan.fn.name, reason: `Recovered name ${plan.refined.name} collides with an existing symbol or C keyword` });
      plan.refined = preserve(plan.fn.name, 'Recovered name collides with an existing symbol', plan.refined.evidence);
      continue;
    }
    // A function body that already uses this name would silently become a call through a local.
    taken.add(plan.refined.name);
    functionRenames.set(plan.fn.id, { functionId: plan.fn.id, from: plan.fn.name, to: plan.refined.name });
  }
  const functionRefined = new Map(plannedNames.map(plan => [plan.fn.id, plan.refined] as const));

  const functions: FunctionRefinement[] = [];
  const appliedRenames: RefinementReport['appliedRenames'] = [];
  const variablesById = new Map(program.variables.map(item => [item.id, item]));
  const typeById = new Map((program.types ?? []).map(item => [item.id, item]));

  for (const fn of program.functions) {
    if (fn.external || fn.thunk) continue;
    const facts = factsOf(fn);

    // Scope-local namespace: every name already visible inside this function is off-limits.
    // The decompiler body is authoritative too — pseudocode may use identifiers the IR does not model.
    const bodyNames = fn.pseudocode ? freeIdentifiers(fn.pseudocode) : new Set<string>();
    const localScopeNames = fn.parameterIds.concat(fn.localIds).map(id => variablesById.get(id)?.name).filter((item): item is string => Boolean(item));
    const local = new Set<string>([...taken, ...bodyNames, ...localScopeNames]);
    const parameters: ParameterDoc[] = [];
    const variables: VariableRefinement[] = [];
    const variableRenames = new Map<string, string>();
    for (const id of [...fn.parameterIds, ...fn.localIds]) {
      const variable = variablesById.get(id);
      if (!variable) continue;
      const direction = parameterDirection(program, fn, variable);
      const inferred = inferVariableName(variable, direction);
      let final = inferred;
      if (inferred.name) {
        if (inferred.name === variable.name) { final = preserve(variable.name, 'Derived role matches the existing decompiler symbol', inferred.evidence); }
        else if (local.has(inferred.name) || isReserved(inferred.name, new Set())) {
          skippedRenames.push({ functionId: fn.id, identifier: variable.name, reason: `Derived name ${inferred.name} collides in scope or is reserved` });
          final = preserve(variable.name, 'Derived name collides in scope or is reserved', inferred.evidence);
        } else { local.add(inferred.name); variableRenames.set(variable.name, inferred.name); }
      }
      variables.push({ variableId: variable.id, originalName: variable.name, kind: variable.kind, typeName: variable.dataType, refined: final });
      if (variable.kind === 'parameter') parameters.push({ name: final.name ?? variable.name, typeName: variable.dataType, direction });
    }

    const types: TypeRefinement[] = [];
    for (const type of program.types ?? []) {
      if (type.kind !== 'struct' && type.kind !== 'union' && type.kind !== 'enum') continue;
      if (!variables.some(variable => variable.typeName.includes(type.name)) && !(fn.signature ?? '').includes(type.name)) continue;
      const fields: FieldRefinement[] = (type.definition.kind === 'struct' || type.definition.kind === 'union')
        ? type.definition.fields.map(field => ({ fieldId: field.id, offsetBits: field.offsetBits, originalName: field.name, refined: inferFieldName(field, type.name) }))
        : [];
      types.push({ typeId: type.id, kind: type.kind, refined: inferTypeName(type), fields, evidence: [] }); void typeById;
    }

    const limitations: string[] = [];
    if (fn.pseudocode === undefined) limitations.push('No decompiler pseudocode was supplied; only metadata was refined');
    if (!facts.strings.length) limitations.push('No observed string literals to derive a purpose');
    if (facts.loopCount === 0 && !facts.writesToMemory) limitations.push('No loop or memory effect observed, purpose cannot be narrowed');

    let algorithm: FunctionRefinement['algorithm'];
    const summary = program.summaries?.find(item => item.functionId === fn.id);
    if (summary && fn.pseudocode && fn.signature) {
      const steps = [
        `读取 ${(summary.readVariables ?? []).slice(0, 6).join(', ') || '无参数/局部变量'}`,
        ...(summary.loopCount ? [`执行 ${summary.loopCount} 个已识别的循环`] : []),
        ...((summary.calleeIds ?? []).length ? [`调用 ${summary.calleeIds.length} 个已识别函数`] : []),
        `返回 ${summary.returnVariables?.slice(0, 3).join(', ') || '未记录'}`,
      ];
      algorithm = { summaryZh: `基于 Program IR 摘要的 ${summary.loopCount} 循环 / ${summary.calleeIds.length} 调用结构`, summaryEn: `Observed ${summary.loopCount} loop(s) and ${summary.calleeIds.length} call(s); variables: ${(summary.readVariables ?? []).join(', ') || 'none'}`, steps, confidence: 'INFERENCE' };
    }

    if (options.model && fn.signature) {
      // Model proposals were already resolved in the global plan pass above.
    }
    const finalRefined = functionRefined.get(fn.id)!;

    const base: Omit<FunctionRefinement, 'comments'> = {
      functionId: fn.id, originalName: fn.name, refinedName: functionRefined.get(fn.id)!, signature: fn.signature ?? `${fn.returnType ?? 'void'} ${fn.name}(void)`,
      parameters, ...(fn.returnType ? { returnDoc: { typeName: fn.returnType } } : {}), variables, types,
      ...(algorithm ? { algorithm } : {}), limitations,
    };

    let pseudocodeAfter: string | null = null;
    let pseudocodeSha256After: string | null = null;
    if (fn.pseudocode) {
      if (Buffer.byteLength(fn.pseudocode) > MAX_PSEUDOCODE_BYTES) throw new Error(`REFINEMENT_LIMIT: pseudocode for ${fn.id} exceeds the refinement budget`);
      // Fail closed: constructs outside the modelled C subset are never rewritten.
      const unsupported = unsupportedConstructs(fn.pseudocode);
      if (unsupported.length) {
        // Fail closed: emit the original body unchanged so the report still carries both sides.
        limitations.push(`Not refined: ${[...new Set(unsupported)].join(', ')}`);
        skippedRenames.push({ functionId: fn.id, identifier: fn.name, reason: `Refinement skipped: ${[...new Set(unsupported)].join(', ')}` });
        pseudocodeAfter = fn.pseudocode; pseudocodeSha256After = sha256(fn.pseudocode);
      } else {
          // Tokenize once per body; every subsequent check reuses this set instead of re-analysing.
        const available = freeIdentifiers(fn.pseudocode);
        const allowed = new Map<string, string>();
        // Function renames apply to this body as well, so call sites stay consistent.
        for (const rename of functionRenames.values()) if (available.has(rename.from)) allowed.set(rename.from, rename.to);
        for (const [from, to] of variableRenames) if (available.has(from)) allowed.set(from, to);
        const renamed = renameIdentifiers(fn.pseudocode, allowed);
        for (const item of renamed.skipped) if (variableRenames.has(item.identifier)) skippedRenames.push({ functionId: fn.id, identifier: item.identifier, reason: item.reason });
        const issues = compareStructure(fn.pseudocode, renamed.text, allowed);
        if (issues.length) throw new Error(`REFINEMENT_SAFETY: ${issues[0]!.reason} for ${fn.id}`);
        const body = prependComment(renamed.text, commentBlock(fn.id, finalRefined.name ?? fn.name, parameters, algorithm, limitations, finalRefined.name !== null));
        // Re-validate after comments: comments are stripped, so any change here means an escape.
        const afterCommentIssues = compareStructure(fn.pseudocode, body, allowed);
        if (afterCommentIssues.length) throw new Error(`REFINEMENT_SAFETY: comment altered structure for ${fn.id}: ${afterCommentIssues[0]!.reason}`);
        if (codeSkeleton(fn.pseudocode) !== codeSkeleton(renamed.text)) throw new Error(`REFINEMENT_SAFETY: token skeleton changed for ${fn.id}`);
        pseudocodeAfter = body; pseudocodeSha256After = sha256(body);
        for (const [from, to] of allowed) {
          // Only record a rename that the lexer actually performed; member/macro occurrences are skipped.
          if (!renamed.applied.has(from)) continue;
          appliedRenames.push({ functionId: fn.id, from, to, scope: [...functionRenames.values()].some(rename => rename.from === from) ? 'function' : 'variable' });
        }
      }
    }

    functions.push({
      ...base,
      comments: { summaryZh: algorithm?.summaryZh ?? `恢复函数 ${finalRefined.name ?? fn.name} 的用途尚未确认`, summaryEn: algorithm?.summaryEn ?? `Purpose of ${finalRefined.name ?? fn.name} is not established`, uncertaintyNotes: limitations },
      ...(fn.pseudocode ? { pseudocodeBefore: fn.pseudocode, pseudocodeSha256Before: sha256(fn.pseudocode) } : {}),
      ...(pseudocodeAfter !== null && pseudocodeSha256After !== null ? { pseudocodeAfter, pseudocodeSha256After } : {}),
    });
  }

  // Every planned function rename must actually appear somewhere, otherwise the report is misleading.
  for (const rename of functionRenames.values()) {
    const used = appliedRenames.some(item => item.scope === 'function' && item.from === rename.from);
    if (!used) skippedRenames.push({ functionId: rename.functionId, identifier: rename.from, reason: 'Renamed function is never referenced by any refined body' });
  }

  return {
    schemaVersion: 1,
    ...(options.programIrArtifactSha256 ? { programIrArtifactSha256: options.programIrArtifactSha256 } : {}),
    programIrCanonicalSha256: sha256(JSON.stringify(program)),
    ...(program.provenance?.inputSha256 ? { inputSha256: program.provenance.inputSha256 } : {}),
    functions, appliedRenames, skippedRenames, generatedAt: new Date().toISOString(),
    limitations: [
      '所有名称均为恢复结果，不代表原始源码符号；原始名称与指纹均已保留。',
      'Code refinement only substitutes in-scope identifiers and prepends comments; the token stream is compared before and after.',
      'Behavioural equivalence is not re-proven here; use @reverse/reconstruction differential vectors for that claim.',
    ],
  };
}

/** Strip secrets and long random runs before any static fact leaves the process. */
export function redactFact(value: string, limit = 160): string {
  return value
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, '[redacted-hex]')
    .replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}\b/g, '[redacted-token]')
    .replace(/(?:api[_-]?key|secret|token|password)\s*[:=]\s*\S+/gi, '[redacted-secret]')
    .slice(0, limit);
}

interface ModelOutcome { functionName?: string; response?: { summaryEn?: string } }

/**
 * Models see sanitized static facts only. A proposal is accepted solely as INFERENCE and is still
 * subject to the caller's identifier, keyword and collision checks.
 */
async function proposeWithModel(model: ModelNamingPort, fn: FunctionIr, strings: string[], callees: string[], current: RecoveredName, taskId?: string): Promise<ModelOutcome | undefined> {
  try {
    const response = await model.propose({
      functionId: fn.id,
      signature: fn.signature ?? `${fn.returnType ?? 'void'} ${fn.name}(void)`,
      ...(taskId ? { taskId } : {}),
      facts: [
        `strings: ${strings.slice(0, 6).map(item => redactFact(item)).join(' | ') || 'none'}`,
        `callees: ${callees.slice(0, 6).map(item => redactFact(item, 64)).join(', ') || 'none'}`,
        `parameters: ${(fn.parameterIds.length ? `${fn.parameterIds.length} parameter(s)` : 'none')}`,
        `current: ${current.name ?? 'unresolved'}`,
      ],
      existingNames: [redactFact(fn.name, 64)],
    });
    return { ...(response.functionName ? { functionName: response.functionName } : {}), ...(response.summaryEn ? { response: { summaryEn: response.summaryEn } } : {}) };
  } catch { return undefined; }
}

export { codeSkeleton, commentSafe, compareStructure, freeIdentifiers, identifiersIn, prependComment, renameIdentifiers, reservedCIdentifiers, tokenize, unsupportedConstructs } from './code.js';
