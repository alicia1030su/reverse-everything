import type { ProgramIr, VariableIr } from '@reverse/program-ir';
import type { NameEvidence, RecoveredName } from './types.js';

const C_KEYWORDS = new Set(['auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum', 'extern', 'float', 'for', 'goto', 'if', 'inline', 'int', 'long', 'register', 'restrict', 'return', 'short', 'signed', 'sizeof', 'static', 'struct', 'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while', '_Bool', '_Complex', '_Imaginary', 'main', 'printf', 'malloc', 'free', 'memcpy', 'memset', 'strlen']);

/** Names produced by the engine must be reviewable, already-valid C identifiers. */
export function sanitizeIdentifier(input: string): string | null {
  const collapsed = input.trim().replace(/[^A-Za-z0-9_]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  if (!collapsed) return null;
  const lowered = collapsed.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  const parts = lowered.split('_').filter(Boolean);
  const camel = parts.map((part, index) => index === 0 ? part : part[0]!.toUpperCase() + part.slice(1)).join('');
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(camel)) return null;
  if (C_KEYWORDS.has(camel) || C_KEYWORDS.has(parts.join(''))) return null;
  if (camel.length > 64) return camel.slice(0, 64);
  return camel;
}

/** Renaming a decompiler symbol is only safe when the symbol is already a valid identifier. */
export function normalizeExistingSymbol(name: string): string | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return null;
  if (C_KEYWORDS.has(name)) return null;
  return name;
}

export function isReserved(candidate: string, reserved: Set<string>): boolean { return reserved.has(candidate) || C_KEYWORDS.has(candidate); }

export function recovered(name: string, evidence: NameEvidence[], confidence: RecoveredName['confidence'], rationale: string): RecoveredName {
  return { name, origin: 'recovered', confidence, evidence, rationale, fromBinarySymbol: false };
}

export function preserve(originalName: string, reason: string, evidence: NameEvidence[] = []): RecoveredName {
  return { name: null, origin: 'preserved', confidence: 'UNKNOWN', evidence, rationale: reason, fromBinarySymbol: false };
}

/** Evidence anchored on real IR evidence records; `locator` points at the IR node under review. */
export function evidence(kind: NameEvidence['kind'], detail: string, locator: string, evidenceIds: string[] = []): NameEvidence {
  return { kind, detail, evidenceIds: [...new Set(evidenceIds)].slice(0, 8), ...(locator ? { locator } : {}), derived: evidenceIds.length === 0 };
}

export interface NamingFacts {
  functionId: string;
  functionName: string;
  evidenceIds: string[];
  strings: string[];
  callees: string[];
  parameterTypes: string[];
  loopCount: number;
  returnType?: string;
  writesToMemory: boolean;
}

/**
 * Collect only facts the IR observes for this function. Pre-indexes xrefs and data so the scan is
 * O(data + xrefs) per program rather than O(data × xrefs) per function.
 */
export function namingFacts(program: ProgramIr, functionId: string): NamingFacts {
  const fn = program.functions.find(item => item.id === functionId);
  if (!fn) throw new Error(`Unknown function: ${functionId}`);
  const dataByAddress = new Map(program.data.map(item => [item.address, item]));
  const referenced = new Set(program.xrefs.filter(xref => xref.functionId === fn.id).map(xref => xref.to));
  const strings = new Set<string>();
  for (const address of referenced) { const item = dataByAddress.get(address); if (item?.kind === 'string' && item.value) strings.add(item.value); }
  const functionsById = new Map(program.functions.map(item => [item.id, item.name]));
  const callees = fn.calleeIds.map(id => functionsById.get(id)).filter((item): item is string => Boolean(item));
  const summary = program.summaries?.find(item => item.functionId === fn.id);
  const variablesById = new Map(program.variables.map(item => [item.id, item]));
  const parameters = fn.parameterIds.map(id => variablesById.get(id)).filter((item): item is VariableIr => Boolean(item));
  const memoryWrites = (program.memoryAccesses ?? []).some(item => item.functionId === fn.id && item.access === 'write');
  return {
    functionId: fn.id, functionName: fn.name, evidenceIds: [...fn.evidenceIds],
    strings: [...strings].sort(),
    callees: [...callees].sort(),
    parameterTypes: parameters.map(item => item.dataType),
    loopCount: summary?.loopCount ?? 0,
    ...(fn.returnType ? { returnType: fn.returnType } : {}),
    writesToMemory: memoryWrites,
  };
}

function nounFromString(value: string): string | null {
  const cleaned = value.replace(/%[-+ #0-9.lhu]*[diouxXeEfgGcs]/g, ' ').replace(/[^A-Za-z0-9_ ]+/g, ' ').trim();
  const words = cleaned.split(/\s+/).filter(word => word.length > 2 && !/^\d+$/.test(word));
  if (!words.length) return null;
  return sanitizeIdentifier(words.slice(0, 3).join('_'));
}

/**
 * Deterministic, evidence-first naming. A function is renamed only when an observed fact supports a
 * verb/noun pair; otherwise the decompiler name is preserved with the reason recorded.
 */
export function inferFunctionName(facts: NamingFacts): RecoveredName {
  const evidenceList: NameEvidence[] = [];
  const fnEvidence = facts.evidenceIds;
  if (facts.functionName === 'main') return preserve(facts.functionName, 'Program entry point keeps its ABI name');
  let verb: string | null = null;
  for (const value of facts.strings) {
    if (/^%[-+ #0-9.lhu]*[diouxXeEfgGcs]$/.test(value.trim()) || /0x%[-+ #0-9.lhu]*[xX]/.test(value)) {
      verb = 'print'; evidenceList.push(evidence('string-literal', `format literal: ${value.slice(0, 60)}`, `function:${facts.functionId}`, fnEvidence)); break;
    }
  }
  let noun: string | null = null;
  for (const value of facts.strings) {
    const candidate = nounFromString(value);
    if (candidate) { noun = candidate; evidenceList.push(evidence('string-literal', `referenced literal: ${value.slice(0, 80)}`, `function:${facts.functionId}`, fnEvidence)); break; }
  }
  if (!noun && facts.callees.length === 1) {
    const candidate = sanitizeIdentifier(facts.callees[0]!);
    if (candidate) { noun = candidate; evidenceList.push(evidence('call-target', `sole callee: ${facts.callees[0]}`, `function:${facts.functionId}`, fnEvidence)); }
  }
  if (!verb) {
    if (facts.parameterTypes.some(type => /(?:^|\s)(?:const\s+)?char\s*\*/.test(type))) verb = 'parse';
    else if (facts.loopCount > 0) verb = 'process';
    else if (facts.writesToMemory) verb = 'update';
    if (verb) evidenceList.push(evidence(verb === 'update' ? 'dataflow' : 'parameter-type', `${verb} inferred from ${facts.parameterTypes.join(', ') || 'no parameters'}${facts.loopCount ? ` and ${facts.loopCount} loop(s)` : ''}`, `function:${facts.functionId}`, facts.evidenceIds));
  }
  if (!verb || !noun) return preserve(facts.functionName, 'No observed string, callee or parameter pattern establishes a function purpose', evidenceList);
  const name = sanitizeIdentifier(`${verb}_${noun}`);
  if (!name) return preserve(facts.functionName, 'Derived name is not a valid C identifier', evidenceList);
  return recovered(name, evidenceList, 'INFERENCE', `Purpose derived from ${evidenceList.map(item => item.detail).join('; ')}`);
}

const POINTER_TO_BYTES = /(?:^|\s)(?:const\s+)?(?:unsigned\s+)?char\s*\*|uint8_t\s*\*|(?:^|\s)void\s*\*|(?:^|\s)(?:const\s+)?uint8_t\s+(?:data|input|buffer)\b/;
const INTEGER_SIZE = /^(?:u?int(?:8|16|32|64)_t|size_t|unsigned(?:\s+(?:int|long|short))?|long|short|int)$/;

/**
 * Role names require both an ABI position and observed direction. Type alone is not enough:
 * an integer parameter named `flags` must not become `size`.
 */
export function inferVariableName(variable: VariableIr, direction: 'in' | 'out' | 'inout' | 'unknown'): RecoveredName {
  const type = variable.dataType.trim();
  const isParameter = variable.parameterIndex !== undefined;
  const variableLocator = `variable:${variable.id}`;
  const variableEvidence = [...variable.evidenceIds];
  if (!isParameter) return preserve(variable.name, 'Local variables have no ABI role to anchor a recovered name', [evidence('parameter-type', `local of type ${type}`, variableLocator, variableEvidence)]);
  if (POINTER_TO_BYTES.test(type)) {
    if (direction === 'in') return recovered('inputData', [evidence('parameter-type', `pointer-to-bytes parameter read by the function`, variableLocator, variableEvidence)], 'INFERENCE', 'Pointer-to-bytes parameter with observed reads only');
    if (direction === 'out') return recovered('outputBuffer', [evidence('dataflow', `pointer-to-bytes parameter written by the function`, variableLocator, variableEvidence)], 'INFERENCE', 'Pointer-to-bytes parameter with observed writes only');
    return preserve(variable.name, `Pointer-to-bytes parameter has ${direction} direction and cannot be named as a buffer`, [evidence('dataflow', `${direction} direction`, variableLocator, variableEvidence)]);
  }
  if (INTEGER_SIZE.test(type) && /count|length|size|len|amount|num|total/i.test(variable.name) && direction !== 'unknown') {
    return recovered('size', [evidence('parameter-type', `integer size parameter ${variable.name}:${type} with observed ${direction} use`, variableLocator, variableEvidence)], 'INFERENCE', 'Integer parameter whose symbol denotes a size and whose direction is observed');
  }
  if (INTEGER_SIZE.test(type)) return preserve(variable.name, `Integer parameter ${variable.name}:${type} has no observed size/count role`, [evidence('parameter-type', `${variable.name}:${type}`, variableLocator, variableEvidence)]);
  if (normalizeExistingSymbol(variable.name)) return preserve(variable.name, `Type ${type || 'unknown'} does not determine a role; decompiler symbol kept`);
  return preserve(variable.name, `Type ${type || 'unknown'} and usage do not identify a role`);
}

/**
 * Structure/enum/typedef symbols are only reused when the decompiler symbol is already a valid C
 * identifier. Truncating `sha256` to `sha` would invent a different name, so it is preserved.
 */
export function inferTypeName(type: { id: string; name: string; evidenceIds?: string[] }): RecoveredName {
  const stripped = type.name.replace(/^(?:struct|union|enum)\s+/i, '');
  if (normalizeExistingSymbol(stripped) && stripped === type.name) return recovered(stripped, [evidence('symbol', `decompiler type ${type.name}`, `type:${type.id}`, type.evidenceIds ?? [])], 'INFERENCE', 'Decompiler type symbol is already a valid identifier');
  if (normalizeExistingSymbol(stripped)) return recovered(stripped, [evidence('symbol', `decompiler type ${type.name} (keyword prefix removed)`, `type:${type.id}`, type.evidenceIds ?? [])], 'INFERENCE', 'Type keyword prefix removed; symbol itself unchanged');
  return preserve(type.name, 'Type symbol is not a valid C identifier');
}

/** Field names are reused verbatim or not at all: offset numbers are not names. */
export function inferFieldName(field: { id: string; name: string; offsetBits: number }, typeName: string, typeEvidenceIds: string[] = []): RecoveredName {
  if (normalizeExistingSymbol(field.name) && !/^\d/.test(field.name)) {
    return recovered(field.name, [evidence('symbol', `decompiler field symbol ${field.name} in ${typeName}`, `field:${field.id}`, typeEvidenceIds)], 'INFERENCE', 'Field symbol preserved verbatim');
  }
  return preserve(field.name, `Offset ${field.offsetBits} bits has no semantic symbol`);
}
