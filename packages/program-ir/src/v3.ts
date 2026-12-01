import { createHash } from 'node:crypto';
import type { ArtifactIr, DataDependencyIr, DecompilationIr, ExpressionIr, ImportIr, ProgramIr, SignatureIr, TypeIr } from './types.js';
import { upgradeProgramIrToV2 } from './semantics-v2.js';

const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
const opaqueId = (raw: string): string => `type:opaque:${digest(raw).slice(0, 24)}`;

export function upgradeProgramIrToV3(program: ProgramIr): ProgramIr {
  if (program.schemaVersion === 3) return structuredClone(program);
  if (program.schemaVersion !== 1 && program.schemaVersion !== 2) throw new Error('Unsupported Program IR schema');
  if (program.schemaVersion === 1) program = upgradeProgramIrToV2(program);
  const moduleId = program.modules[0]?.id ?? 'module:unknown';
  const functionsById = new Map(program.functions.map(item => [item.id, item])); const blocksById = new Map(program.blocks.map(item => [item.id, item])); const variablesById = new Map(program.variables.map(item => [item.id, item]));
  const rawTypes = new Set<string>();
  for (const variable of program.variables) if (variable.dataType) rawTypes.add(variable.dataType);
  for (const fn of program.functions) if (fn.returnType) rawTypes.add(fn.returnType);
  const types: TypeIr[] = [...rawTypes].sort().map(raw => ({ id: opaqueId(raw), moduleId, name: raw, revision: 1, kind: 'opaque', rawType: raw, definition: { kind: 'opaque' }, kindEvidence: 'INFERENCE', evidenceIds: [] }));
  const typeByRaw = new Map(types.map(type => [type.rawType, type.id]));
  const signatureByFunction = new Map<string, SignatureIr>();
  const signatures: SignatureIr[] = program.functions.filter(fn => fn.signature).map(fn => {
    const signature: SignatureIr = {
    id: `signature:${fn.id}`, moduleId: fn.moduleId ?? moduleId, functionId: fn.id, revision: 1,
    raw: fn.signature!, canonical: fn.signature!.replace(/\s+/g, ''), ...(fn.returnType && typeByRaw.has(fn.returnType) ? { returnTypeId: typeByRaw.get(fn.returnType)! } : {}),
    parameterTypeIds: fn.parameterIds.map(id => variablesById.get(id)?.dataType).filter((raw): raw is string => Boolean(raw && typeByRaw.has(raw))).map(raw => typeByRaw.get(raw)!),
    ...(fn.callingConvention ? { callingConvention: fn.callingConvention } : {}), parseStatus: 'raw-only', kindEvidence: 'INFERENCE', evidenceIds: [...fn.evidenceIds],
    };
    signatureByFunction.set(fn.id, signature); return signature;
  });
  const expressions: ExpressionIr[] = [];
  for (const instruction of program.instructions) {
    const block = blocksById.get(instruction.blockId); if (!block) continue;
    const pcode = instruction.pcode ?? [];
    expressions.push({ id: `expression:${instruction.id}`, ...(functionsById.get(instruction.functionId)?.moduleId ? { moduleId: functionsById.get(instruction.functionId)!.moduleId! } : {}), functionId: instruction.functionId, blockId: instruction.blockId, instructionId: instruction.id, dialect: 'ghidra-pcode-v1', op: pcode[0]?.split(/\s+/)[0] ?? 'UNKNOWN', operands: [], rawText: pcode.join('\n'), parseStatus: 'raw-only', kindEvidence: instruction.pcodeStatus === 'available' ? 'EVIDENCE' : 'UNKNOWN', evidenceIds: [...instruction.evidenceIds] });
  }
  const dependencies: DataDependencyIr[] = (program.dataflow ?? []).map(edge => ({ id: `dependency:${edge.id}`, functionId: edge.functionId, scope: 'intraprocedural', kind: 'def-use', source: edge.access === 'write' ? { kind: 'instruction', instructionId: edge.instructionId } : { kind: 'variable', name: edge.variable }, target: edge.access === 'write' ? { kind: 'variable', name: edge.variable } : { kind: 'instruction', instructionId: edge.instructionId }, kindEvidence: 'INFERENCE', evidenceIds: [...edge.evidenceIds] }));
  const rawPayloadSha256 = digest(JSON.stringify(program));
  const importId = `import:${program.id}`;
  const decompilations: DecompilationIr[] = program.functions.filter(fn => fn.pseudocode).map(fn => ({ id: `decompilation:${fn.id}`, moduleId: fn.moduleId ?? moduleId, functionId: fn.id, importId, engine: program.provenance?.analyzer ?? 'unknown', engineVersion: program.provenance?.analyzerVersion ?? 'UNKNOWN', status: 'available', pseudocode: fn.pseudocode!, pseudocodeSha256: digest(fn.pseudocode!), kindEvidence: 'EVIDENCE', evidenceIds: [...fn.evidenceIds], limitations: ['Pseudocode is decompiler output, not original source or behavioral proof'] }));
  const imports: ImportIr[] = [{ id: importId, engine: program.provenance?.analyzer ?? 'unknown', engineVersion: program.provenance?.analyzerVersion ?? 'UNKNOWN', runId: program.id, inputSha256: program.provenance?.inputSha256 ?? '0'.repeat(64), rawPayloadSha256, rawArtifactId: `artifact:raw:${rawPayloadSha256}`, programIrSchemaVersion: 2, status: 'completed', importedAt: program.provenance?.generatedAt ?? new Date(0).toISOString(), limitations: ['V3 upgrade preserves v2 semantics and adds raw-only projections'], evidenceIds: [] }];
  const artifacts: ArtifactIr[] = [
    { id: `artifact:input:${program.provenance?.inputSha256 ?? 'unknown'}`, kind: 'input-binary', sha256: program.provenance?.inputSha256 ?? '0'.repeat(64), mediaType: 'application/octet-stream', sizeBytes: 0, locator: 'input-binary' },
    { id: `artifact:raw:${rawPayloadSha256}`, kind: 'raw-engine-output', sha256: rawPayloadSha256, mediaType: 'application/json', sizeBytes: Buffer.byteLength(JSON.stringify(program)), locator: `program-ir:${program.id}:v2` },
  ];
  return {
    ...structuredClone(program), schemaVersion: 3,
    modules: program.modules.map(module => ({ ...module, kind: module.kind ?? 'unknown' })),
    functions: program.functions.map(fn => ({ ...fn, moduleId: fn.moduleId ?? moduleId, ...(signatureByFunction.has(fn.id) ? { signatureId: `signature:${fn.id}` } : {}) })),
    variables: program.variables.map(variable => ({ ...variable, ...(variable.dataType && typeByRaw.has(variable.dataType) ? { typeId: typeByRaw.get(variable.dataType)! } : {}) })),
    instructions: program.instructions.map(instruction => ({ ...instruction, importId })),
    types, signatures, expressions, dependencies, decompilations, behaviorVerifications: [], imports, artifacts,
    provenance: { ...program.provenance, parentProgramIrSha256: rawPayloadSha256, sourceImportIds: [importId] },
    limitations: [...new Set([...program.limitations, 'V3 type and signature projections are raw-only; structured layouts require independent evidence', 'V3 dependencies preserve observed read/write relations and do not replace reaching definitions'])],
  };
}
