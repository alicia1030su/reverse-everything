import { assertProgramIr, upgradeProgramIrToV3, type ProgramIr } from '@reverse/program-ir';
import { KnowledgeGraphError, type GraphEdgeInput, type GraphNodeInput, type GraphEvidenceKind } from './graph-types.js';

export interface ExtractedGraph {
  nodes: GraphNodeInput[];
  edges: GraphEdgeInput[];
  /** Facts the IR does not record, so the caller can surface them instead of hiding them. */
  limitations: string[];
  counts: { nodes: number; edges: number; skippedNodes: number; skippedEdges: number };
}

/**
 * Map an IR evidence kind onto the graph ladder. `VERIFIED` survives only when the IR itself
 * says so; anything else keeps its level. An absent level is UNKNOWN, never EVIDENCE.
 */
function level(value: unknown): GraphEvidenceKind {
  return value === 'VERIFIED' || value === 'EVIDENCE' || value === 'INFERENCE' ? value : 'UNKNOWN';
}

/** Evidence ids an IR entity cites. An entity with none cannot be an EVIDENCE-level node. */
function evidenceOf(entity: { evidenceIds?: unknown; kindEvidence?: unknown }): { ids: string[]; kind: GraphEvidenceKind } {
  const ids = Array.isArray(entity.evidenceIds) ? entity.evidenceIds.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
  const declared = level(entity.kindEvidence);
  // Without a real evidence record a node may not claim EVIDENCE or VERIFIED.
  const kind = ids.length === 0 && (declared === 'EVIDENCE' || declared === 'VERIFIED') ? 'UNKNOWN' : declared;
  return { ids, kind };
}

/**
 * Build a knowledge graph from a validated Program IR.
 *
 * Only relationships the IR actually records become edges. In particular a call edge requires a
 * `CallSiteIr` row: two functions sharing a callee name is not evidence that one calls the other,
 * and an inferred edge would make every later path query unsound.
 */
export function extractGraph(program: ProgramIr): ExtractedGraph {
  try { assertProgramIr(program, { allowPartial: true }); }
  catch (error) { throw new KnowledgeGraphError('GRAPH_INVALID', `Program IR is invalid: ${error instanceof Error ? error.message : String(error)}`); }
  const ir = program.schemaVersion === 3 ? program : upgradeProgramIrToV3(program);

  const nodes: GraphNodeInput[] = [];
  const edges: GraphEdgeInput[] = [];
  const limitations: string[] = [];
  const present = new Set<string>();
  let skippedNodes = 0;
  let skippedEdges = 0;

  const addNode = (node: GraphNodeInput): void => {
    if (present.has(node.irId)) { skippedNodes++; return; }
    present.add(node.irId);
    nodes.push(node);
  };
  const addEdge = (edge: GraphEdgeInput): void => {
    if (!present.has(edge.from) || !present.has(edge.to)) { skippedEdges++; return; }
    edges.push(edge);
  };

  // The program node anchors everything; its evidence is the IR's own provenance evidence.
  const programEvidenceIds = ir.evidence.map(item => item.id).slice(0, 64);
  addNode({
    kind: 'program', irId: ir.id, name: ir.id,
    // The program node may only claim EVIDENCE when it actually cites evidence records.
    evidenceKind: ir.provenance?.inputSha256 && programEvidenceIds.length > 0 ? 'EVIDENCE' : 'UNKNOWN',
    evidenceIds: programEvidenceIds,
    attributes: {
      format: ir.format, architecture: ir.architecture, compilerSpec: ir.compilerSpec, imageBase: ir.imageBase,
      schemaVersion: ir.schemaVersion, ...(ir.provenance?.inputSha256 ? { inputSha256: ir.provenance.inputSha256 } : {}),
      ...(ir.provenance?.analyzer ? { analyzer: ir.provenance.analyzer } : {}),
      ...(ir.provenance?.analyzerVersion ? { analyzerVersion: ir.provenance.analyzerVersion } : {}),
    },
  });

  // Evidence records become nodes so `supported-by` edges have real endpoints.
  const evidenceNodeIds = new Map<string, string>();
  for (const item of ir.evidence) {
    const irId = `evidence:${item.id}`;
    evidenceNodeIds.set(item.id, irId);
    addNode({
      kind: 'evidence', irId, name: item.summary || item.id,
      evidenceKind: level(item.kind),
      evidenceIds: [item.id],
      attributes: { source: item.source, locator: item.locator, kind: item.kind, ...(item.artifactId ? { artifactId: item.artifactId } : {}) },
    });
  }
  // An artifact node has no evidence record of its own: its identity is the recorded digest, and
  // the artifact manifest is what proves it. Claiming EVIDENCE here would assert support that no
  // evidence record backs, so the node stays UNKNOWN.
  for (const item of ir.artifacts ?? []) {
    addNode({
      kind: 'artifact', irId: item.id, name: item.locator || item.id,
      evidenceKind: 'UNKNOWN', evidenceIds: [],
      attributes: { kind: item.kind, sha256: item.sha256, mediaType: item.mediaType, sizeBytes: item.sizeBytes, locator: item.locator },
    });
  }

  for (const module of ir.modules) {
    const { ids, kind } = evidenceOf(module);
    addNode({
      kind: 'module', irId: module.id, name: module.name, evidenceKind: kind, evidenceIds: ids,
      attributes: { ...(module.kind ? { moduleKind: module.kind } : {}), ...(module.format ? { format: module.format } : {}), ...(module.architecture ? { architecture: module.architecture } : {}), ...(module.imageBase ? { imageBase: module.imageBase } : {}) },
    });
    addEdge({ kind: 'contains', from: ir.id, to: module.id, evidenceKind: kind, evidenceIds: ids });
  }

  for (const fn of ir.functions) {
    const { ids, kind } = evidenceOf(fn);
    addNode({
      kind: 'function', irId: fn.id, name: fn.name, evidenceKind: kind, evidenceIds: ids,
      attributes: {
        entry: fn.entry, bodyStart: fn.bodyStart, thunk: fn.thunk, external: fn.external,
        ...(fn.signature ? { signature: fn.signature } : {}),
        ...(fn.returnType ? { returnType: fn.returnType } : {}),
        ...(fn.callingConvention ? { callingConvention: fn.callingConvention } : {}),
        ...(fn.moduleId ? { moduleId: fn.moduleId } : {}),
      },
    });
    if (fn.moduleId) addEdge({ kind: 'contains', from: fn.moduleId, to: fn.id, evidenceKind: kind, evidenceIds: ids });
  }

  for (const type of ir.types ?? []) {
    const { ids, kind } = evidenceOf(type);
    addNode({
      kind: 'type', irId: type.id, name: type.name, evidenceKind: kind, evidenceIds: ids,
      attributes: {
        typeKind: type.kind, revision: type.revision,
        ...(type.sizeBits !== undefined ? { sizeBits: type.sizeBits } : {}),
        ...(type.alignBits !== undefined ? { alignBits: type.alignBits } : {}),
        ...(type.rawType ? { rawType: type.rawType } : {}),
        ...(type.supersedesId ? { supersedesId: type.supersedesId } : {}),
      },
    });
    if (type.moduleId) addEdge({ kind: 'contains', from: type.moduleId, to: type.id, evidenceKind: kind, evidenceIds: ids });
  }

  for (const signature of ir.signatures ?? []) {
    const { ids, kind } = evidenceOf(signature);
    addNode({
      kind: 'signature', irId: signature.id, name: signature.canonical || signature.raw, evidenceKind: kind, evidenceIds: ids,
      attributes: {
        raw: signature.raw, canonical: signature.canonical, parseStatus: signature.parseStatus, revision: signature.revision,
        ...(signature.callingConvention ? { callingConvention: signature.callingConvention } : {}),
        ...(signature.variadic !== undefined ? { variadic: signature.variadic } : {}),
      },
    });
    if (signature.functionId) addEdge({ kind: 'has-signature', from: signature.functionId, to: signature.id, evidenceKind: kind, evidenceIds: ids });
    if (signature.returnTypeId) addEdge({ kind: 'returns', from: signature.id, to: signature.returnTypeId, evidenceKind: kind, evidenceIds: ids });
    signature.parameterTypeIds.forEach((typeId, index) => {
      addEdge({ kind: 'accepts', from: signature.id, to: typeId, evidenceKind: kind, evidenceIds: ids, attributes: { parameterIndex: index } });
    });
  }

  for (const variable of ir.variables) {
    const { ids, kind } = evidenceOf(variable);
    addNode({
      kind: 'variable', irId: variable.id, name: variable.name, evidenceKind: kind, evidenceIds: ids,
      attributes: {
        variableKind: variable.kind, dataType: variable.dataType,
        ...(variable.storage ? { storage: variable.storage } : {}),
        ...(variable.parameterIndex !== undefined ? { parameterIndex: variable.parameterIndex } : {}),
      },
    });
    if (variable.functionId) addEdge({ kind: 'uses-variable', from: variable.functionId, to: variable.id, evidenceKind: kind, evidenceIds: ids });
  }

  // A call effect names a global by address, while data nodes are keyed by DataItemIr.id. Keep an
  // address index so a global read or write can be attached to the data item that owns it.
  const dataIdByAddress = new Map<string, string>();
  for (const item of ir.data) {
    const { ids, kind } = evidenceOf(item);
    addNode({
      kind: 'data', irId: item.id, name: item.address, evidenceKind: kind, evidenceIds: ids,
      attributes: {
        dataKind: item.kind, address: item.address,
        ...(item.dataType ? { dataType: item.dataType } : {}),
        ...(item.size !== undefined ? { size: item.size } : {}),
      },
    });
    if (item.moduleId) addEdge({ kind: 'contains', from: item.moduleId, to: item.id, evidenceKind: kind, evidenceIds: ids });
    if (!dataIdByAddress.has(item.address)) dataIdByAddress.set(item.address, item.id);
  }

  // Call edges come only from recorded call sites.
  for (const call of ir.calls) {
    const { ids, kind } = evidenceOf(call);
    addEdge({ kind: 'calls', from: call.callerId, to: call.calleeId, evidenceKind: kind, evidenceIds: ids, attributes: { callSiteId: call.id, ...(call.address ? { address: call.address } : {}) } });
  }

  // Type references come from the type id a variable or data item records.
  for (const variable of ir.variables) {
    if (!variable.typeId) continue;
    const { ids, kind } = evidenceOf(variable);
    const owner = variable.functionId;
    if (owner) addEdge({ kind: 'references-type', from: owner, to: variable.typeId, evidenceKind: kind, evidenceIds: ids });
  }

  // Function-level dependency comes from recorded call effects, which name a caller and a callee.
  // DataDependencyIr endpoints are variable/instruction level, so they cannot express a
  // function-to-function edge and are not used here.
  for (const effect of ir.callEffects ?? []) {
    const { ids, kind } = evidenceOf(effect);
    // Call effects are only ever INFERENCE or UNKNOWN in the IR; that ceiling is preserved.
    addEdge({
      kind: 'depends-on', from: effect.callerId, to: effect.calleeId, evidenceKind: kind, evidenceIds: ids,
      attributes: { callEffectId: effect.id, callSiteId: effect.callSiteId, memoryEffects: effect.memoryEffects, ...(effect.returnVariable ? { returnVariable: effect.returnVariable } : {}) },
    });
    for (const address of effect.globalReads) {
      const dataId = dataIdByAddress.get(address);
      if (dataId) addEdge({ kind: 'reads-data', from: effect.callerId, to: dataId, evidenceKind: kind, evidenceIds: ids, attributes: { address } });
      else skippedEdges++;
    }
    for (const address of effect.globalWrites) {
      const dataId = dataIdByAddress.get(address);
      if (dataId) addEdge({ kind: 'writes-data', from: effect.callerId, to: dataId, evidenceKind: kind, evidenceIds: ids, attributes: { address } });
      else skippedEdges++;
    }
  }

  // An unresolved indirect call has no target, so it creates no edge; it is reported instead.
  const unresolvedIndirect = (ir.indirectCalls ?? []).filter(call => !call.resolved).length;
  if (unresolvedIndirect > 0) limitations.push(`${unresolvedIndirect} indirect call site(s) have no resolved target; no call edge was created for them`);

  // Every node that cites evidence gets a supported-by edge, so evidence can be traced back.
  // An edge that was already produced earlier in this pass is skipped rather than duplicated.
  const emitted = new Set(edges.map(item => `${item.kind}\u0000${item.from}\u0000${item.to}`));
  for (const node of nodes) {
    if (node.kind === 'evidence' || node.kind === 'artifact') continue;
    for (const evidenceId of node.evidenceIds) {
      const target = evidenceNodeIds.get(evidenceId);
      if (!target) continue;
      const key = `supported-by\u0000${node.irId}\u0000${target}`;
      if (emitted.has(key)) continue;
      emitted.add(key);
      addEdge({ kind: 'supported-by', from: node.irId, to: target, evidenceKind: node.evidenceKind, evidenceIds: [evidenceId] });
    }
  }

  // Decompilation and behaviour verification are attributes on the function node, not separate
  // entities: they describe the same function rather than a new one.
  const decompilationsByFunction = new Map<string, string[]>();
  for (const item of ir.decompilations ?? []) {
    const list = decompilationsByFunction.get(item.functionId);
    const label = `${item.engine}@${item.engineVersion}:${item.status}`;
    if (list) list.push(label); else decompilationsByFunction.set(item.functionId, [label]);
  }
  const verificationsByFunction = new Map<string, string[]>();
  for (const item of ir.behaviorVerifications ?? []) {
    if (!item.functionId) continue;
    const list = verificationsByFunction.get(item.functionId);
    const label = `${item.method}:${item.status}:tests=${item.testCount}`;
    if (list) list.push(label); else verificationsByFunction.set(item.functionId, [label]);
  }
  for (const node of nodes) {
    if (node.kind !== 'function') continue;
    const decompilations = decompilationsByFunction.get(node.irId);
    const verifications = verificationsByFunction.get(node.irId);
    if (decompilations) node.attributes = { ...node.attributes, decompilations: decompilations.join('|') };
    if (verifications) node.attributes = { ...node.attributes, behaviorVerifications: verifications.join('|') };
  }

  if (skippedNodes > 0) limitations.push(`${skippedNodes} duplicate node id(s) were not added`);
  if (skippedEdges > 0) limitations.push(`${skippedEdges} relationship(s) were skipped because an endpoint is not present in this Program IR`);
  if (!ir.types?.length) limitations.push('The Program IR carries no type graph; type relationships are absent');
  if (!ir.signatures?.length) limitations.push('The Program IR carries no signatures; parameter and return relationships are absent');
  if (!ir.calls.length) limitations.push('The Program IR records no call sites; no call edges were created');
  limitations.push('Edges are only as sound as the Program IR they were read from; an IR-level inference stays at its own evidence level');
  return { nodes, edges, limitations, counts: { nodes: nodes.length, edges: edges.length, skippedNodes, skippedEdges } };
}
