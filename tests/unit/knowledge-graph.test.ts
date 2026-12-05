import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EDGE_ENDPOINT_CONTRACT, GRAPH_LIMITS, KnowledgeGraphError, KnowledgeGraphStore, extractGraph,
  type GraphEdgeInput, type GraphNodeInput,
} from '@reverse/knowledge';
import { ghidraMetadataToProgram, upgradeProgramIrToV3, type ProgramIr } from '@reverse/program-ir';
import { Database, migrateDatabase } from '@reverse/workflow';
import fixture from '../fixtures/program-ir/ghidra-metadata.json';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const program = (): ProgramIr => upgradeProgramIrToV3(ghidraMetadataToProgram(structuredClone(fixture) as never, 'knowledge-graph-test'));

function setup() {
  const db = new Database(':memory:');
  cleanups.push(() => { if (db.raw.isOpen) db.close(); });
  const project = db.project({ name: 'Graph project', kind: 'software', target: 'owned-target', authorizationConfirmed: true });
  const task = db.createTask(project.id, 'file', { adapter: 'file' }, 'a'.repeat(64));
  const now = new Date().toISOString();
  const evidenceIds = ['evidence-1', 'evidence-2', 'evidence-3'];
  evidenceIds.forEach((id, index) => {
    db.raw.prepare('INSERT INTO evidence (id,task_id,kind,title,source,locator,content_json,sha256,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, task.id, 'EVIDENCE', `fixture ${index}`, 'test', 'locator', '{"value":1}', String(index + 1).repeat(64), now);
  });
  const authId = 'auth-1';
  db.raw.prepare(`INSERT INTO authorization_scopes
    (id,project_id,target,scope_json,allowed_interfaces_json,allowed_operations_json,data_access_json,remote_ai_allowed,expires_at,created_at,revoked_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(authId, project.id, project.target, '{}', '[]', JSON.stringify(['knowledge-write']), '{}', 0, null, now, null);
  // The Program IR artifact the graph is derived from.
  const artifactName = 'program-ir.json';
  const programIrSha256 = 'c'.repeat(64);
  db.raw.prepare('INSERT INTO artifacts (id,task_id,name,stored_path,size,sha256,mime,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('artifact-1', task.id, artifactName, 'objects/program-ir.json', 1024, programIrSha256, 'application/json', now);
  const store = new KnowledgeGraphStore(db.raw);
  return { db, store, project, task, authId, artifactName, programIrSha256, evidenceIds };
}

function ingestInput(setupResult: ReturnType<typeof setup>, nodes: GraphNodeInput[], edges: GraphEdgeInput[]) {
  return {
    projectId: setupResult.project.id, sourceTaskId: setupResult.task.id, authorizationId: setupResult.authId,
    artifactName: setupResult.artifactName, programIrSha256: setupResult.programIrSha256, nodes, edges,
  };
}

const node = (irId: string, kind: GraphNodeInput['kind'], evidenceIds: string[], evidenceKind: GraphNodeInput['evidenceKind'] = 'EVIDENCE'): GraphNodeInput =>
  ({ kind, irId, name: irId, evidenceKind, evidenceIds, attributes: {} });
const edge = (kind: GraphEdgeInput['kind'], from: string, to: string, evidenceIds: string[], evidenceKind: GraphEdgeInput['evidenceKind'] = 'EVIDENCE'): GraphEdgeInput =>
  ({ kind, from, to, evidenceKind, evidenceIds, attributes: {} });

describe('program knowledge graph store', () => {
  it('ingests a graph and returns it with a stable digest', () => {
    const context = setup();
    const { store, evidenceIds } = context;
    const result = store.ingest(ingestInput(context, [
      node('program:1', 'program', evidenceIds),
      node('module:1', 'module', evidenceIds),
      node('function:main', 'function', evidenceIds),
    ], [
      edge('contains', 'program:1', 'module:1', evidenceIds),
      edge('contains', 'module:1', 'function:main', evidenceIds),
    ]));
    expect(result.graph.nodeCount).toBe(3);
    expect(result.graph.edgeCount).toBe(2);
    expect(result.graph.graphSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.graph.revision).toBe(1);
    const fetched = store.get(result.graph.id, context.project.id);
    expect(fetched.graphSha256).toBe(result.graph.graphSha256);
    expect(fetched.programIrSha256).toBe(context.programIrSha256);
  });

  it('rejects an edge whose endpoint is missing from the graph', () => {
    const context = setup();
    expect(() => context.store.ingest(ingestInput(context, [
      node('function:a', 'function', context.evidenceIds),
    ], [edge('calls', 'function:a', 'function:missing', context.evidenceIds)])))
      .toThrow(/not in this graph/);
  });

  it('enforces the endpoint-kind contract for every edge kind', () => {
    const context = setup();
    // `calls` connects function to function; module to function must be refused.
    expect(() => context.store.ingest(ingestInput(context, [
      node('module:1', 'module', context.evidenceIds),
      node('function:a', 'function', context.evidenceIds),
    ], [edge('calls', 'module:1', 'function:a', context.evidenceIds)])))
      .toThrow(/cannot connect module to function/);
    // A self-loop would make traversal degenerate.
    expect(() => context.store.ingest(ingestInput(context, [
      node('function:a', 'function', context.evidenceIds),
    ], [edge('calls', 'function:a', 'function:a', context.evidenceIds)])))
      .toThrow(/self-loop/);
    expect(EDGE_ENDPOINT_CONTRACT.calls.from).toEqual(['function']);
  });

  it('refuses a malformed Program IR evidence reference', () => {
    const context = setup();
    // Evidence ids are Program IR references (`ev:...`), not task evidence row ids, so they are
    // checked for shape rather than resolved against the evidence table. A malformed one is refused.
    expect(() => context.store.ingest(ingestInput(context, [
      node('function:a', 'function', ['evidence id with spaces']),
    ], []))).toThrow(/well-formed Program IR evidence reference/);
    expect(() => context.store.ingest(ingestInput(context, [
      node('function:a', 'function', context.evidenceIds),
    ], [edge('calls', 'function:a', 'function:a', ['bad id'])]))).toThrow(/self-loop/);
  });

  it('refuses a node that claims EVIDENCE without citing evidence', () => {
    const context = setup();
    const result = context.store.ingest(ingestInput(context, [
      node('function:a', 'function', context.evidenceIds),
    ], []));
    expect(result.nodes[0]!.evidenceKind).toBe('EVIDENCE');
    // An empty evidence list cannot support an EVIDENCE claim.
    expect(() => context.store.ingest(ingestInput(context, [
      { kind: 'function', irId: 'function:b', name: 'b', evidenceKind: 'EVIDENCE', evidenceIds: [] },
    ], []))).toThrow(/claims EVIDENCE without citing evidence/);
    // An UNKNOWN node may legitimately cite nothing.
    const unknown = context.store.ingest(ingestInput(context, [
      { kind: 'artifact', irId: 'artifact:1', name: 'a', evidenceKind: 'UNKNOWN', evidenceIds: [] },
    ], []));
    expect(unknown.nodes[0]!.evidenceKind).toBe('UNKNOWN');
  });

  it('rejects a Program IR digest that does not match the recorded artifact', () => {
    const context = setup();
    expect(() => context.store.ingest({
      ...ingestInput(context, [node('function:a', 'function', context.evidenceIds)], []),
      programIrSha256: 'd'.repeat(64),
    })).toThrow(/digest does not match/);
  });

  it('rejects a Program IR artifact that is not on the source task', () => {
    const context = setup();
    expect(() => context.store.ingest({
      ...ingestInput(context, [node('function:a', 'function', context.evidenceIds)], []),
      artifactName: 'absent.json',
    })).toThrow(/artifact not found/);
  });

  it('refuses ingest without knowledge-write authorization', () => {
    const context = setup();
    context.db.raw.prepare("UPDATE authorization_scopes SET allowed_operations_json='[\"read\"]' WHERE id=?").run(context.authId);
    expect(() => context.store.ingest(ingestInput(context, [node('function:a', 'function', context.evidenceIds)], [])))
      .toThrow(/does not allow knowledge-write/);
  });

  it('refuses ingest once the authorization is revoked', () => {
    const context = setup();
    context.db.raw.prepare('UPDATE authorization_scopes SET revoked_at=? WHERE id=?').run(new Date().toISOString(), context.authId);
    expect(() => context.store.ingest(ingestInput(context, [node('function:a', 'function', context.evidenceIds)], [])))
      .toThrow(/revoked or expired/);
  });

  it('rejects an identical graph for the same task but allows it for another task', () => {
    const context = setup();
    const nodes = [node('function:a', 'function', context.evidenceIds)];
    context.store.ingest(ingestInput(context, nodes, []));
    expect(() => context.store.ingest(ingestInput(context, nodes, []))).toThrow(/identical graph already exists/);
    const other = context.db.createTask(context.project.id, 'file', { adapter: 'file' }, 'b'.repeat(64));
    context.db.raw.prepare('INSERT INTO artifacts (id,task_id,name,stored_path,size,sha256,mime,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run('artifact-2', other.id, context.artifactName, 'objects/program-ir.json', 1024, context.programIrSha256, 'application/json', new Date().toISOString());
    context.db.raw.prepare('INSERT INTO evidence (id,task_id,kind,title,source,locator,content_json,sha256,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run('evidence-other', other.id, 'EVIDENCE', 'other', 'test', 'locator', '{}', '9'.repeat(64), new Date().toISOString());
    const second = context.store.ingest({
      projectId: context.project.id, sourceTaskId: other.id, authorizationId: context.authId,
      artifactName: context.artifactName, programIrSha256: context.programIrSha256,
      nodes: [node('function:a', 'function', ['evidence-other'])], edges: [],
    });
    expect(second.graph.sourceTaskId).toBe(other.id);
  });

  it('rejects duplicate node ids and duplicate edges', () => {
    const context = setup();
    expect(() => context.store.ingest(ingestInput(context, [
      node('function:a', 'function', context.evidenceIds),
      node('function:a', 'function', context.evidenceIds),
    ], []))).toThrow(/Duplicate node irId/);
    expect(() => context.store.ingest(ingestInput(context, [
      node('function:a', 'function', context.evidenceIds),
      node('function:b', 'function', context.evidenceIds),
    ], [
      edge('calls', 'function:a', 'function:b', context.evidenceIds),
      edge('calls', 'function:a', 'function:b', context.evidenceIds),
    ]))).toThrow(/Duplicate edge/);
  });

  it('rejects attributes that are not bounded scalars', () => {
    const context = setup();
    expect(() => context.store.ingest(ingestInput(context, [{
      kind: 'function', irId: 'function:a', name: 'a', evidenceKind: 'EVIDENCE',
      evidenceIds: context.evidenceIds, attributes: { nested: { deep: 1 } as never },
    }], []))).toThrow(/must be a string, finite number, boolean or null/);
    expect(() => context.store.ingest(ingestInput(context, [{
      kind: 'function', irId: 'function:a', name: 'a', evidenceKind: 'EVIDENCE',
      evidenceIds: context.evidenceIds, attributes: { bad: Number.NaN },
    }], []))).toThrow(/finite number/);
    expect(() => context.store.ingest(ingestInput(context, [{
      kind: 'function', irId: 'function:a', name: 'a', evidenceKind: 'EVIDENCE',
      evidenceIds: context.evidenceIds, attributes: Object.fromEntries(Array.from({ length: GRAPH_LIMITS.maxAttributes + 1 }, (_, index) => [`k${index}`, index])),
    }], []))).toThrow(/exceeds/);
  });

  it('rejects control bytes and oversized identifiers', () => {
    const context = setup();
    expect(() => context.store.ingest(ingestInput(context, [{
      kind: 'function', irId: 'function:a', name: 'bad\u0000name', evidenceKind: 'EVIDENCE', evidenceIds: context.evidenceIds,
    }], []))).toThrow(/node name is invalid/);
    expect(() => context.store.ingest(ingestInput(context, [{
      kind: 'function', irId: 'x'.repeat(GRAPH_LIMITS.maxIrIdLength + 1), name: 'a', evidenceKind: 'EVIDENCE', evidenceIds: context.evidenceIds,
    }], []))).toThrow(/node irId is invalid/);
  });
});

describe('knowledge graph traversal', () => {
  function graph() {
    const context = setup();
    const { evidenceIds } = context;
    const nodes = [
      node('program:1', 'program', evidenceIds),
      node('module:1', 'module', evidenceIds),
      node('function:main', 'function', evidenceIds),
      node('function:helper', 'function', evidenceIds),
      node('function:leaf', 'function', evidenceIds),
      node('type:int', 'type', evidenceIds),
      node('signature:main', 'signature', evidenceIds),
      node(`evidence:${evidenceIds[0]}`, 'evidence', [evidenceIds[0]!]),
    ];
    const edges = [
      edge('contains', 'program:1', 'module:1', evidenceIds),
      edge('contains', 'module:1', 'function:main', evidenceIds),
      edge('contains', 'module:1', 'function:helper', evidenceIds),
      edge('calls', 'function:main', 'function:helper', evidenceIds),
      edge('calls', 'function:helper', 'function:leaf', evidenceIds),
      edge('has-signature', 'function:main', 'signature:main', evidenceIds),
      edge('returns', 'signature:main', 'type:int', evidenceIds),
      edge('supported-by', 'function:main', `evidence:${evidenceIds[0]}`, [evidenceIds[0]!]),
    ];
    const result = context.store.ingest(ingestInput(context, nodes, edges));
    return { ...context, graphId: result.graph.id };
  }

  it('returns a bounded neighbourhood and reports truncation', () => {
    const context = graph();
    const shallow = context.store.neighborhood({ projectId: context.project.id, graphId: context.graphId, nodeIrId: 'function:main', depth: 1 });
    expect(shallow.root.irId).toBe('function:main');
    expect(shallow.nodes.map(item => item.irId)).toContain('function:helper');
    expect(shallow.truncated).toBe(false);
    // Depth 0 returns only the root.
    const root = context.store.neighborhood({ projectId: context.project.id, graphId: context.graphId, nodeIrId: 'function:main', depth: 0 });
    expect(root.nodes).toHaveLength(1);
    // A limit smaller than the reachable set must say it stopped early.
    const limited = context.store.neighborhood({ projectId: context.project.id, graphId: context.graphId, nodeIrId: 'program:1', depth: 3, limit: 2 });
    expect(limited.truncated).toBe(true);
    expect(limited.nodes.length).toBeLessThanOrEqual(2);
  });

  it('filters a neighbourhood by edge and node kind', () => {
    const context = graph();
    const callsOnly = context.store.neighborhood({
      projectId: context.project.id, graphId: context.graphId, nodeIrId: 'function:main',
      depth: 2, edgeKinds: ['calls'], nodeKinds: ['function'],
    });
    expect(callsOnly.edges.every(item => item.kind === 'calls')).toBe(true);
    expect(callsOnly.nodes.every(item => item.kind === 'function')).toBe(true);
    expect(callsOnly.nodes.map(item => item.irId)).toContain('function:leaf');
  });

  it('finds a directed path and reports when none exists', () => {
    const context = graph();
    const found = context.store.path({ projectId: context.project.id, graphId: context.graphId, fromIrId: 'function:main', toIrId: 'function:leaf' });
    expect(found.found).toBe(true);
    expect(found.nodes.map(item => item.irId)).toEqual(['function:main', 'function:helper', 'function:leaf']);
    expect(found.edges).toHaveLength(2);
    // The graph is directed: leaf does not reach main.
    const reverse = context.store.path({ projectId: context.project.id, graphId: context.graphId, fromIrId: 'function:leaf', toIrId: 'function:main' });
    expect(reverse.found).toBe(false);
    expect(reverse.nodes).toEqual([]);
  });

  it('honours the path depth bound', () => {
    const context = graph();
    const shallow = context.store.path({ projectId: context.project.id, graphId: context.graphId, fromIrId: 'function:main', toIrId: 'function:leaf', maxDepth: 1 });
    expect(shallow.found).toBe(false);
  });

  it('rejects an unknown node and an out-of-range depth', () => {
    const context = graph();
    expect(() => context.store.neighborhood({ projectId: context.project.id, graphId: context.graphId, nodeIrId: 'function:absent' }))
      .toThrow(/Node not found/);
    expect(() => context.store.neighborhood({ projectId: context.project.id, graphId: context.graphId, nodeIrId: 'function:main', depth: GRAPH_LIMITS.maxDepth + 1 }))
      .toThrow(/depth must be between/);
    expect(() => context.store.path({ projectId: context.project.id, graphId: context.graphId, fromIrId: 'function:absent', toIrId: 'function:main' }))
      .toThrow(/endpoint not found/);
  });
});

describe('knowledge graph search and lifecycle', () => {
  function searchable() {
    const context = setup();
    const { evidenceIds } = context;
    const result = context.store.ingest(ingestInput(context, [
      { kind: 'function', irId: 'function:parse', name: 'parse_header', evidenceKind: 'VERIFIED', evidenceIds, attributes: { entry: '0x1000' } },
      { kind: 'function', irId: 'function:emit', name: 'emit_packet', evidenceKind: 'INFERENCE', evidenceIds, attributes: {} },
      { kind: 'type', irId: 'type:header', name: 'packet_header', evidenceKind: 'EVIDENCE', evidenceIds, attributes: {} },
    ], []));
    return { ...context, graphId: result.graph.id };
  }

  it('searches node names across graphs and ranks by relevance', () => {
    const context = searchable();
    const hits = context.store.search({ projectId: context.project.id, query: 'parse_header' });
    expect(hits.items.map(item => item.node.irId)).toContain('function:parse');
    expect(hits.items[0]!.node.name).toBe('parse_header');
    expect(hits.truncated).toBe(false);
  });

  it('filters search by node kind and minimum evidence level', () => {
    const context = searchable();
    const typesOnly = context.store.search({ projectId: context.project.id, query: 'packet_header', nodeKinds: ['type'] });
    expect(typesOnly.items.every(item => item.node.kind === 'type')).toBe(true);
    // An INFERENCE node must not appear when VERIFIED is required.
    const verifiedOnly = context.store.search({ projectId: context.project.id, query: 'emit_packet', minEvidence: 'VERIFIED' });
    expect(verifiedOnly.items).toEqual([]);
    const inference = context.store.search({ projectId: context.project.id, query: 'emit_packet', minEvidence: 'INFERENCE' });
    expect(inference.items.map(item => item.node.irId)).toContain('function:emit');
  });

  it('rejects an unsearchable query and an invalid limit', () => {
    const context = searchable();
    expect(() => context.store.search({ projectId: context.project.id, query: '!!!' })).toThrow(/searchable terms/);
    expect(() => context.store.search({ projectId: context.project.id, query: 'parse', limit: GRAPH_LIMITS.maxLimit + 1 })).toThrow(/limit is invalid/);
  });

  it('hides a revoked or deleted graph from every read path', () => {
    const context = searchable();
    context.store.revoke(context.graphId, context.project.id, 1);
    expect(() => context.store.get(context.graphId, context.project.id)).toThrow(/not found/);
    expect(context.store.list(context.project.id)).toEqual([]);
    expect(context.store.search({ projectId: context.project.id, query: 'parse_header' }).items).toEqual([]);

    const second = setup();
    const result = second.store.ingest(ingestInput(second, [node('function:x', 'function', second.evidenceIds)], []));
    second.store.delete(result.graph.id, second.project.id, 1);
    expect(() => second.store.get(result.graph.id, second.project.id)).toThrow(/not found/);
  });

  it('enforces compare-and-swap on revoke and delete', () => {
    const context = searchable();
    expect(() => context.store.revoke(context.graphId, context.project.id, 99)).toThrow(/revision conflict/);
    const revoked = context.store.revoke(context.graphId, context.project.id, 1);
    expect(revoked.revision).toBe(2);
    // A second revoke on the same revision must fail rather than silently succeed.
    expect(() => context.store.revoke(context.graphId, context.project.id, 1)).toThrow(/not found|revision conflict/);
  });

  it('hides a graph whose TTL has passed', () => {
    const context = setup();
    const result = context.store.ingest({
      ...ingestInput(context, [node('function:a', 'function', context.evidenceIds)], []),
      expiresAt: '2000-01-01T00:00:00.000Z',
    });
    expect(() => context.store.get(result.graph.id, context.project.id)).toThrow(/not found/);
    expect(context.store.search({ projectId: context.project.id, query: 'function' }).items).toEqual([]);
  });

  it('never leaks a graph across projects', () => {
    const context = searchable();
    const other = context.store.search({ projectId: 'another-project', query: 'parse_header' });
    expect(other.items).toEqual([]);
    expect(() => context.store.get(context.graphId, 'another-project')).toThrow(/not found/);
  });

  it('refuses to read a graph whose Program IR artifact digest changed', () => {
    const context = searchable();
    context.db.raw.prepare('UPDATE artifacts SET sha256=? WHERE task_id=? AND name=?')
      .run('e'.repeat(64), context.task.id, context.artifactName);
    expect(() => context.store.get(context.graphId, context.project.id)).toThrow(/digest does not match/);
  });
});

describe('graph extraction from Program IR', () => {
  it('builds nodes and edges only from facts the IR records', () => {
    const extracted = extractGraph(program());
    expect(extracted.counts.nodes).toBeGreaterThan(0);
    expect(extracted.counts.edges).toBeGreaterThan(0);
    const kinds = new Set(extracted.nodes.map(item => item.kind));
    expect(kinds.has('program')).toBe(true);
    expect(kinds.has('function')).toBe(true);
    const edgeKinds = new Set(extracted.edges.map(item => item.kind));
    expect(edgeKinds.has('contains')).toBe(true);
    // Every edge endpoint must resolve inside the extracted node set.
    const ids = new Set(extracted.nodes.map(item => item.irId));
    for (const item of extracted.edges) {
      expect(ids.has(item.from)).toBe(true);
      expect(ids.has(item.to)).toBe(true);
    }
  });

  it('creates a call edge only for a recorded call site', () => {
    const ir = program();
    const before = extractGraph(ir).edges.filter(item => item.kind === 'calls').length;
    expect(before).toBe(ir.calls.length);
    // Two functions that merely share a callee name must not gain a call edge; only a CallSiteIr
    // row can create one, so an IR with no call sites yields no call edges.
    const withoutCalls: ProgramIr = { ...ir, calls: [], callEffects: [], indirectCalls: [] };
    const extracted = extractGraph(withoutCalls);
    expect(extracted.edges.filter(item => item.kind === 'calls')).toEqual([]);
    expect(extracted.limitations.join(' ')).toMatch(/no call sites/);
  });

  it('downgrades an entity that claims evidence without a record', () => {
    const ir = program();
    const stripped: ProgramIr = { ...ir, functions: ir.functions.map(fn => ({ ...fn, evidenceIds: [] })) };
    const extracted = extractGraph(stripped);
    const functions = extracted.nodes.filter(item => item.kind === 'function');
    expect(functions.length).toBeGreaterThan(0);
    for (const fn of functions) expect(fn.evidenceKind).not.toBe('EVIDENCE');
  });

  it('preserves the INFERENCE ceiling on call-effect dependencies', () => {
    const ir = program();
    const call = ir.calls[0];
    expect(call).toBeDefined();
    // A call effect must name a real call site whose caller and callee match the effect.
    const withEffects: ProgramIr = {
      ...ir,
      callEffects: [{
        id: 'effect-1', callSiteId: call!.id, callerId: call!.callerId, calleeId: call!.calleeId,
        parameterReads: [0], globalReads: [], globalWrites: [], memoryEffects: 'read', kindEvidence: 'INFERENCE', evidenceIds: [],
      }],
    };
    const dependencies = extractGraph(withEffects).edges.filter(item => item.kind === 'depends-on');
    expect(dependencies).toHaveLength(1);
    expect(dependencies[0]!.from).toBe(call!.callerId);
    expect(dependencies[0]!.to).toBe(call!.calleeId);
    // A call effect may never be promoted to EVIDENCE by the graph layer.
    expect(dependencies[0]!.evidenceKind).toBe('INFERENCE');
  });

  it('reports an unresolved indirect call instead of inventing a target', () => {
    const ir = program();
    // The instruction must belong to the function that owns the indirect call site.
    const instruction = ir.instructions.find(item => item.functionId === ir.functions[0]!.id);
    expect(instruction).toBeDefined();
    const withIndirect: ProgramIr = {
      ...ir,
      indirectCalls: [{ id: 'indirect-1', functionId: ir.functions[0]!.id, instructionId: instruction!.id, resolved: false, kindEvidence: 'UNKNOWN', evidenceIds: [] }],
    };
    const extracted = extractGraph(withIndirect);
    expect(extracted.limitations.join(' ')).toMatch(/indirect call site/);
    // No edge may be created for a call whose target is unknown.
    expect(extracted.edges.some(item => item.kind === 'calls' && item.to === 'indirect-1')).toBe(false);
  });

  it('rejects a Program IR that fails validation', () => {
    expect(() => extractGraph({ schemaVersion: 3 } as ProgramIr)).toThrow(KnowledgeGraphError);
  });

  it('attaches decompilation and behaviour facts as function attributes', () => {
    const ir = program();
    const target = ir.functions[0]!;
    const moduleId = target.moduleId ?? ir.modules[0]!.id;
    const pseudocode = 'int main(void) { return 0; }';
    // A conclusion must cite at least one EVIDENCE or VERIFIED record that exists in the IR.
    const supportingEvidence = ir.evidence.find(item => item.kind === 'EVIDENCE' || item.kind === 'VERIFIED')?.id;
    expect(supportingEvidence).toBeDefined();
    // A decompilation must name a real module and a real import.
    const importId = ir.imports?.[0]?.id ?? 'import:1';
    const enriched: ProgramIr = {
      ...ir,
      imports: ir.imports?.length ? ir.imports : [{
        id: importId, engine: 'ghidra', engineVersion: '12.2', runId: 'run-1', inputSha256: 'a'.repeat(64),
        rawPayloadSha256: 'b'.repeat(64), programIrSchemaVersion: 3, status: 'completed', importedAt: new Date().toISOString(), limitations: [], evidenceIds: [],
      }],
      // An `available` decompilation must carry output, and its pseudocode hash must match.
      decompilations: [{
        id: 'decomp-1', moduleId, functionId: target.id, importId, engine: 'ghidra', engineVersion: '12.2',
        status: 'available', pseudocode, pseudocodeSha256: createHash('sha256').update(pseudocode).digest('hex'),
        kindEvidence: 'EVIDENCE', evidenceIds: [], limitations: [],
      }],
      // A verification must state its sandbox status and must never claim complete equivalence.
      behaviorVerifications: [{
        id: 'verify-1', moduleId, functionId: target.id, status: 'SAMPLE_EQUIVALENT', method: 'differential-execution',
        subjectSha256: 'a'.repeat(64), programIrSha256: 'b'.repeat(64), testSetSha256: 'c'.repeat(64), testCount: 8,
        environment: 'bubblewrap', sandbox: { status: 'enclosed' }, completeEquivalenceProven: false,
        kindEvidence: 'EVIDENCE', evidenceIds: [supportingEvidence!],
      }],
    };
    const node = extractGraph(enriched).nodes.find(item => item.irId === target.id);
    expect(node?.attributes.decompilations).toBe('ghidra@12.2:available');
    expect(node?.attributes.behaviorVerifications).toBe('differential-execution:SAMPLE_EQUIVALENT:tests=8');
  });
});

describe('schema 10 migration', () => {
  it('creates the graph tables, indexes and FTS triggers', () => {
    const db = new Database(':memory:');
    cleanups.push(() => { if (db.raw.isOpen) db.close(); });
    for (const table of ['knowledge_graphs', 'knowledge_graph_nodes', 'knowledge_graph_edges', 'knowledge_graph_nodes_fts']) {
      const row = db.raw.prepare("SELECT type FROM sqlite_master WHERE name=?").get(table) as { type: string } | undefined;
      expect(row?.type).toBe('table');
    }
    for (const index of ['idx_knowledge_graphs_project', 'idx_knowledge_graph_nodes_graph', 'idx_knowledge_graph_edges_from', 'idx_knowledge_graph_edges_to']) {
      expect(db.raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(index)).toBeTruthy();
    }
    for (const trigger of ['knowledge_graph_nodes_fts_insert', 'knowledge_graph_nodes_fts_delete', 'knowledge_graph_nodes_fts_update']) {
      expect(db.raw.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name=?").get(trigger)).toBeTruthy();
    }
  });

  it('keeps the FTS index in step with the node table', () => {
    const context = setup();
    const result = context.store.ingest(ingestInput(context, [
      node('function:a', 'function', context.evidenceIds),
      node('function:b', 'function', context.evidenceIds),
    ], []));
    const nodeCount = Number((context.db.raw.prepare('SELECT COUNT(*) n FROM knowledge_graph_nodes WHERE graph_id=?').get(result.graph.id) as { n: number }).n);
    const ftsCount = Number((context.db.raw.prepare('SELECT COUNT(*) n FROM knowledge_graph_nodes_fts').get() as { n: number }).n);
    expect(nodeCount).toBe(2);
    expect(ftsCount).toBe(2);
  });

  it('upgrades a schema 9 database to schema 10 without losing rows', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 're-graph-migrate-'));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'db.sqlite');
    // Build a complete database through the normal path, then rewind it to schema 9 so the
    // forward migration has real tables and rows to carry over.
    const seed = new Database(file);
    const project = seed.project({ name: 'Migration project', kind: 'software', target: 'owned-target', authorizationConfirmed: true });
    const task = seed.createTask(project.id, 'file', { adapter: 'file' }, 'a'.repeat(64));
    seed.raw.prepare('INSERT INTO settings (key,value) VALUES (?,?)').run('marker', 'kept');
    seed.raw.exec('PRAGMA user_version=9');
    seed.close();

    const reopened = new DatabaseSync(file);
    cleanups.push(() => { if (reopened.isOpen) reopened.close(); });
    const result = migrateDatabase(reopened, file);
    expect(result.version).toBe(10);
    expect(result.applied).toContain(10);
    expect((reopened.prepare('SELECT value FROM settings WHERE key=?').get('marker') as { value: string }).value).toBe('kept');
    expect(reopened.prepare('SELECT id FROM tasks WHERE id=?').get(task.id)).toBeTruthy();
    for (const table of ['knowledge_graphs', 'knowledge_graph_nodes', 'knowledge_graph_edges', 'knowledge_graph_nodes_fts']) {
      expect(reopened.prepare("SELECT name FROM sqlite_master WHERE name=?").get(table)).toBeTruthy();
    }
  });
});
