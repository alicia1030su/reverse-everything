import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { canonical } from '@reverse/evidence';
import {
  EDGE_ENDPOINT_CONTRACT, EVIDENCE_ORDER, GRAPH_LIMITS, KnowledgeGraphError,
  type GraphEdge, type GraphEdgeInput, type GraphEdgeKind, type GraphIngestInput, type GraphNeighborhood,
  type GraphNeighborhoodQuery, type GraphNode, type GraphNodeInput, type GraphNodeKind, type GraphPath,
  type GraphPathQuery, type GraphRecord, type GraphSearchQuery, type GraphSearchResult,
} from './graph-types.js';

const NODE_KINDS = new Set<GraphNodeKind>(['program', 'module', 'function', 'type', 'signature', 'variable', 'data', 'evidence', 'artifact']);
const EDGE_KINDS = new Set<GraphEdgeKind>(Object.keys(EDGE_ENDPOINT_CONTRACT) as GraphEdgeKind[]);
const EVIDENCE_KINDS = new Set<string>(EVIDENCE_ORDER);
const CONTROL_BYTES = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function digest(value: unknown): string { return createHash('sha256').update(canonical(value)).digest('hex'); }

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || CONTROL_BYTES.test(value)) {
    throw new KnowledgeGraphError('GRAPH_INVALID', `${label} is invalid`);
  }
  return value.trim();
}

/**
 * Attributes are a bounded bag of scalars. Objects, arrays and functions are refused so an
 * attribute can never smuggle an unbounded structure into the graph.
 */
function attributes(value: unknown, label: string): Record<string, string | number | boolean | null> {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new KnowledgeGraphError('GRAPH_INVALID', `${label} must be an object`);
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > GRAPH_LIMITS.maxAttributes) throw new KnowledgeGraphError('GRAPH_INVALID', `${label} exceeds ${GRAPH_LIMITS.maxAttributes} entries`);
  const result: Record<string, string | number | boolean | null> = {};
  for (const [key, item] of entries) {
    if (!key || key.length > GRAPH_LIMITS.maxAttributeKeyLength || CONTROL_BYTES.test(key)) throw new KnowledgeGraphError('GRAPH_INVALID', `${label} key is invalid`);
    if (item === null || typeof item === 'boolean') { result[key] = item; continue; }
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) throw new KnowledgeGraphError('GRAPH_INVALID', `${label}.${key} must be a finite number`);
      result[key] = item;
      continue;
    }
    if (typeof item === 'string') {
      if (item.length > GRAPH_LIMITS.maxAttributeStringLength || CONTROL_BYTES.test(item)) throw new KnowledgeGraphError('GRAPH_INVALID', `${label}.${key} is invalid`);
      result[key] = item;
      continue;
    }
    throw new KnowledgeGraphError('GRAPH_INVALID', `${label}.${key} must be a string, finite number, boolean or null`);
  }
  return result;
}

/**
 * Evidence ids a node or edge cites.
 *
 * An empty list is allowed: a node may exist as an IR fact without carrying an evidence record,
 * for example an artifact entry. Such a node must not claim EVIDENCE — `extractGraph` already
 * downgrades it — so an empty list is honest rather than a gap.
 */
function evidenceIds(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length > GRAPH_LIMITS.maxEvidenceIds) {
    throw new KnowledgeGraphError('GRAPH_INVALID', `${label} must contain at most ${GRAPH_LIMITS.maxEvidenceIds} ids`);
  }
  const ids = value.map(id => text(id, `${label} entry`, 128));
  if (new Set(ids).size !== ids.length) throw new KnowledgeGraphError('GRAPH_INVALID', `${label} must be unique`);
  return [...ids].sort();
}

function evidenceRank(kind: string): number {
  const index = EVIDENCE_ORDER.indexOf(kind as (typeof EVIDENCE_ORDER)[number]);
  return index < 0 ? EVIDENCE_ORDER.length : index;
}

function parse<T>(value: string, label: string): T {
  try { return JSON.parse(value) as T; }
  catch { throw new KnowledgeGraphError('GRAPH_INVALID', `${label} is corrupt`, 500); }
}

/**
 * Program knowledge graph store.
 *
 * Ingest is all-or-nothing: nodes and edges are validated together, every edge endpoint must
 * resolve inside the same graph, and the whole set is written in one transaction. A partially
 * ingested graph would let a traversal return a relationship whose context is missing.
 */
export class KnowledgeGraphStore {
  constructor(private readonly raw: DatabaseSync) {
    const table = this.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='knowledge_graphs'").get();
    if (!table) throw new KnowledgeGraphError('GRAPH_INVALID', 'Knowledge graph schema is unavailable; migrate the database first', 500);
  }

  private assertAuthorization(projectId: string, authorizationId: string, operation: string): void {
    const project = this.raw.prepare('SELECT target FROM projects WHERE id=?').get(projectId) as { target: string } | undefined;
    if (!project) throw new KnowledgeGraphError('GRAPH_NOT_FOUND', 'Project not found', 404);
    const auth = this.raw.prepare('SELECT project_id,target,allowed_operations_json,expires_at,revoked_at FROM authorization_scopes WHERE id=?').get(authorizationId) as
      { project_id: string; target: string; allowed_operations_json: string; expires_at: string | null; revoked_at: string | null } | undefined;
    if (!auth || auth.project_id !== projectId) throw new KnowledgeGraphError('GRAPH_FORBIDDEN', 'Authorization does not belong to the project', 403);
    let operations: unknown;
    try { operations = JSON.parse(auth.allowed_operations_json); } catch { throw new KnowledgeGraphError('GRAPH_FORBIDDEN', 'Authorization operations are invalid', 403); }
    if (!Array.isArray(operations) || !operations.includes(operation)) throw new KnowledgeGraphError('GRAPH_FORBIDDEN', `Authorization does not allow ${operation}`, 403);
    if (auth.revoked_at !== null || (auth.expires_at !== null && Date.parse(auth.expires_at) <= Date.now())) {
      throw new KnowledgeGraphError('GRAPH_FORBIDDEN', 'Authorization is revoked or expired', 403);
    }
    if (!project.target || auth.target !== project.target) throw new KnowledgeGraphError('GRAPH_FORBIDDEN', 'Authorization target does not match the project', 403);
  }

  /**
   * Confirm the Program IR artifact exists on the source task and still matches its recorded
   * digest. Without this a graph could be attached to a binary it was never derived from.
   */
  private assertProgramIrArtifact(sourceTaskId: string, projectId: string, artifactName: string, programIrSha256: string): void {
    const task = this.raw.prepare('SELECT project_id FROM tasks WHERE id=?').get(sourceTaskId) as { project_id: string } | undefined;
    if (!task || task.project_id !== projectId) throw new KnowledgeGraphError('GRAPH_FORBIDDEN', 'Source task does not belong to the project', 403);
    const artifact = this.raw.prepare('SELECT name,sha256 FROM artifacts WHERE task_id=? AND name=?').get(sourceTaskId, artifactName) as { name: string; sha256: string } | undefined;
    if (!artifact) throw new KnowledgeGraphError('GRAPH_NOT_FOUND', 'Program IR artifact not found on the source task', 404);
    if (artifact.sha256.toLowerCase() !== programIrSha256.toLowerCase()) {
      throw new KnowledgeGraphError('GRAPH_CONFLICT', 'Program IR artifact digest does not match the graph input', 409);
    }
  }

  /**
   * Validate the evidence ids a node or edge cites.
   *
   * These are Program IR evidence ids (`ev:...`), which live in the IR's own namespace and are
   * not task evidence row ids. What can be checked here is that each id is well-formed and that
   * the IR they come from is the verified artifact — which `assertProgramIrArtifact` already
   * enforces. Resolving an IR evidence id to a task evidence row would require an IR-to-task
   * evidence mapping that the artifact does not carry.
   */
  private assertEvidenceIds(ids: string[]): void {
    for (const id of ids) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) {
        throw new KnowledgeGraphError('GRAPH_INVALID', `Evidence id ${JSON.stringify(id)} is not a well-formed Program IR evidence reference`);
      }
    }
  }

  ingest(input: GraphIngestInput): { graph: GraphRecord; nodes: GraphNode[]; edges: GraphEdge[] } {
    const projectId = text(input.projectId, 'projectId', 128);
    const sourceTaskId = text(input.sourceTaskId, 'sourceTaskId', 128);
    const authorizationId = text(input.authorizationId, 'authorizationId', 128);
    const artifactName = text(input.artifactName, 'artifactName', 128);
    if (!/^[0-9a-f]{64}$/i.test(input.programIrSha256)) throw new KnowledgeGraphError('GRAPH_INVALID', 'programIrSha256 is invalid');
    const programIrSha256 = input.programIrSha256.toLowerCase();
    if (!Array.isArray(input.nodes) || input.nodes.length === 0) throw new KnowledgeGraphError('GRAPH_INVALID', 'nodes must be a non-empty array');
    if (input.nodes.length > GRAPH_LIMITS.maxNodes) throw new KnowledgeGraphError('GRAPH_INVALID', `nodes exceed ${GRAPH_LIMITS.maxNodes}`);
    if (!Array.isArray(input.edges)) throw new KnowledgeGraphError('GRAPH_INVALID', 'edges must be an array');
    if (input.edges.length > GRAPH_LIMITS.maxEdges) throw new KnowledgeGraphError('GRAPH_INVALID', `edges exceed ${GRAPH_LIMITS.maxEdges}`);
    if (input.expiresAt !== undefined && (!input.expiresAt || input.expiresAt.length > 40 || !Number.isFinite(Date.parse(input.expiresAt)))) {
      throw new KnowledgeGraphError('GRAPH_INVALID', 'expiresAt is invalid');
    }
    const expiresAt = input.expiresAt === undefined ? null : new Date(input.expiresAt).toISOString();

    this.assertAuthorization(projectId, authorizationId, 'knowledge-write');
    this.assertProgramIrArtifact(sourceTaskId, projectId, artifactName, programIrSha256);

    // Validate nodes first so edge endpoints can be resolved against a complete set.
    const nodeByIrId = new Map<string, GraphNode>();
    const nodes: GraphNode[] = [];
    const now = new Date().toISOString();
    const graphId = randomUUID();
    for (const raw of input.nodes) {
      if (!NODE_KINDS.has(raw.kind)) throw new KnowledgeGraphError('GRAPH_INVALID', `Unknown node kind ${String(raw.kind)}`);
      if (!EVIDENCE_KINDS.has(raw.evidenceKind)) throw new KnowledgeGraphError('GRAPH_INVALID', 'Invalid node evidence kind');
      const irId = text(raw.irId, 'node irId', GRAPH_LIMITS.maxIrIdLength);
      if (nodeByIrId.has(irId)) throw new KnowledgeGraphError('GRAPH_INVALID', `Duplicate node irId ${irId}`);
      const ids = evidenceIds(raw.evidenceIds, 'node evidenceIds');
      this.assertEvidenceIds(ids);
      // A node cannot claim a supported evidence level without citing any evidence.
      if (ids.length === 0 && (raw.evidenceKind === 'EVIDENCE' || raw.evidenceKind === 'VERIFIED')) {
        throw new KnowledgeGraphError('GRAPH_INVALID', `Node ${irId} claims ${raw.evidenceKind} without citing evidence`);
      }
      const node: GraphNode = {
        id: randomUUID(), projectId, graphId, kind: raw.kind, irId,
        name: text(raw.name, 'node name', GRAPH_LIMITS.maxNameLength),
        evidenceKind: raw.evidenceKind, evidenceIds: ids,
        attributes: attributes(raw.attributes, 'node attributes'), createdAt: now,
      };
      nodeByIrId.set(irId, node);
      nodes.push(node);
    }

    const edges: GraphEdge[] = [];
    const seenEdges = new Set<string>();
    for (const raw of input.edges) {
      if (!EDGE_KINDS.has(raw.kind)) throw new KnowledgeGraphError('GRAPH_INVALID', `Unknown edge kind ${String(raw.kind)}`);
      if (!EVIDENCE_KINDS.has(raw.evidenceKind)) throw new KnowledgeGraphError('GRAPH_INVALID', 'Invalid edge evidence kind');
      const from = nodeByIrId.get(raw.from);
      const to = nodeByIrId.get(raw.to);
      if (!from || !to) throw new KnowledgeGraphError('GRAPH_INVALID', `Edge ${raw.kind} references a node that is not in this graph`);
      const contract = EDGE_ENDPOINT_CONTRACT[raw.kind];
      if (!contract.from.includes(from.kind) || !contract.to.includes(to.kind)) {
        throw new KnowledgeGraphError('GRAPH_INVALID', `Edge ${raw.kind} cannot connect ${from.kind} to ${to.kind}`);
      }
      if (from.id === to.id) throw new KnowledgeGraphError('GRAPH_INVALID', `Edge ${raw.kind} cannot be a self-loop`);
      const ids = evidenceIds(raw.evidenceIds, 'edge evidenceIds');
      this.assertEvidenceIds(ids);
      if (ids.length === 0 && (raw.evidenceKind === 'EVIDENCE' || raw.evidenceKind === 'VERIFIED')) {
        throw new KnowledgeGraphError('GRAPH_INVALID', `Edge ${raw.kind} claims ${raw.evidenceKind} without citing evidence`);
      }
      const key = `${raw.kind}\u0000${from.id}\u0000${to.id}`;
      if (seenEdges.has(key)) throw new KnowledgeGraphError('GRAPH_INVALID', `Duplicate edge ${raw.kind} between the same nodes`);
      seenEdges.add(key);
      edges.push({
        id: randomUUID(), projectId, graphId, kind: raw.kind, from: raw.from, to: raw.to,
        fromNodeId: from.id, toNodeId: to.id, evidenceKind: raw.evidenceKind, evidenceIds: ids,
        attributes: attributes(raw.attributes, 'edge attributes'), createdAt: now,
      });
    }

    // The graph digest covers identities and relationships only, so re-ingesting the same facts
    // from the same Program IR produces the same digest regardless of insertion order.
    const graphSha256 = digest({
      programIrSha256, artifactName,
      nodes: nodes.map(node => ({ kind: node.kind, irId: node.irId, name: node.name, evidenceKind: node.evidenceKind, evidenceIds: node.evidenceIds, attributes: node.attributes })),
      edges: edges.map(edge => ({ kind: edge.kind, from: edge.from, to: edge.to, evidenceKind: edge.evidenceKind, evidenceIds: edge.evidenceIds, attributes: edge.attributes })),
    });

    const existing = this.raw.prepare(`SELECT id FROM knowledge_graphs WHERE project_id=? AND source_task_id=? AND graph_sha256=?
      AND deleted_at IS NULL AND revoked_at IS NULL`).get(projectId, sourceTaskId, graphSha256) as { id: string } | undefined;
    if (existing) throw new KnowledgeGraphError('GRAPH_CONFLICT', 'An identical graph already exists for this task', 409);

    const record: GraphRecord = {
      id: graphId, projectId, sourceTaskId, authorizationId, artifactName, programIrSha256, graphSha256,
      nodeCount: nodes.length, edgeCount: edges.length, revision: 1, createdAt: now, updatedAt: now,
      ...(expiresAt !== null ? { expiresAt } : {}),
    };

    this.raw.exec('BEGIN IMMEDIATE');
    try {
      this.raw.prepare(`INSERT INTO knowledge_graphs
        (id,project_id,source_task_id,authorization_id,artifact_name,program_ir_sha256,graph_sha256,node_count,edge_count,revision,created_at,updated_at,expires_at,revoked_at,deleted_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)`)
        .run(record.id, projectId, sourceTaskId, authorizationId, artifactName, programIrSha256, graphSha256, nodes.length, edges.length, 1, now, now, expiresAt);
      const insertNode = this.raw.prepare(`INSERT INTO knowledge_graph_nodes
        (id,graph_id,project_id,kind,ir_id,name,evidence_kind,evidence_ids_json,attributes_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`);
      for (const node of nodes) {
        insertNode.run(node.id, graphId, projectId, node.kind, node.irId, node.name, node.evidenceKind, JSON.stringify(node.evidenceIds), JSON.stringify(node.attributes), now);
      }
      const insertEdge = this.raw.prepare(`INSERT INTO knowledge_graph_edges
        (id,graph_id,project_id,kind,from_node_id,to_node_id,evidence_kind,evidence_ids_json,attributes_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`);
      for (const edge of edges) {
        insertEdge.run(edge.id, graphId, projectId, edge.kind, edge.fromNodeId, edge.toNodeId, edge.evidenceKind, JSON.stringify(edge.evidenceIds), JSON.stringify(edge.attributes), now);
      }
      this.raw.exec('COMMIT');
    } catch (error) {
      try { this.raw.exec('ROLLBACK'); } catch { /* preserve the original failure */ }
      throw error;
    }
    return { graph: record, nodes, edges };
  }

  private visibleGraph(graphId: string, projectId: string): GraphRecord {
    const now = new Date().toISOString();
    const row = this.raw.prepare(`SELECT g.* FROM knowledge_graphs g JOIN authorization_scopes a ON a.id=g.authorization_id
      WHERE g.id=? AND g.project_id=? AND g.deleted_at IS NULL AND g.revoked_at IS NULL
      AND (g.expires_at IS NULL OR julianday(g.expires_at)>julianday(?)) AND a.project_id=g.project_id AND a.revoked_at IS NULL
      AND (a.expires_at IS NULL OR julianday(a.expires_at)>julianday(?))`).get(graphId, projectId, now, now) as Record<string, unknown> | undefined;
    if (!row) throw new KnowledgeGraphError('GRAPH_NOT_FOUND', 'Knowledge graph not found', 404);
    const graph: GraphRecord = {
      id: String(row.id), projectId: String(row.project_id), sourceTaskId: String(row.source_task_id),
      authorizationId: String(row.authorization_id), artifactName: String(row.artifact_name),
      programIrSha256: String(row.program_ir_sha256), graphSha256: String(row.graph_sha256),
      nodeCount: Number(row.node_count), edgeCount: Number(row.edge_count), revision: Number(row.revision),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
      ...(row.expires_at !== null && row.expires_at !== undefined ? { expiresAt: String(row.expires_at) } : {}),
      ...(row.revoked_at !== null && row.revoked_at !== undefined ? { revokedAt: String(row.revoked_at) } : {}),
      ...(row.deleted_at !== null && row.deleted_at !== undefined ? { deletedAt: String(row.deleted_at) } : {}),
    };
    // The artifact must still carry the digest the graph was built from, otherwise the graph
    // describes a binary that no longer exists in this task.
    this.assertProgramIrArtifact(graph.sourceTaskId, graph.projectId, graph.artifactName, graph.programIrSha256);
    return graph;
  }

  get(graphId: string, projectId: string): GraphRecord {
    return this.visibleGraph(text(graphId, 'graphId', 128), text(projectId, 'projectId', 128));
  }

  list(projectId: string, limit = 50): GraphRecord[] {
    const id = text(projectId, 'projectId', 128);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > GRAPH_LIMITS.maxLimit) throw new KnowledgeGraphError('GRAPH_INVALID', 'limit is invalid');
    const now = new Date().toISOString();
    const rows = this.raw.prepare(`SELECT g.id FROM knowledge_graphs g JOIN authorization_scopes a ON a.id=g.authorization_id
      WHERE g.project_id=? AND g.deleted_at IS NULL AND g.revoked_at IS NULL
      AND (g.expires_at IS NULL OR julianday(g.expires_at)>julianday(?)) AND a.project_id=g.project_id AND a.revoked_at IS NULL
      AND (a.expires_at IS NULL OR julianday(a.expires_at)>julianday(?))
      ORDER BY g.created_at DESC LIMIT ?`).all(id, now, now, limit) as { id: string }[];
    return rows.map(row => this.visibleGraph(row.id, id));
  }

  private nodeFromRow(row: Record<string, unknown>): GraphNode {
    return {
      id: String(row.id), projectId: String(row.project_id), graphId: String(row.graph_id),
      kind: String(row.kind) as GraphNodeKind, irId: String(row.ir_id), name: String(row.name),
      evidenceKind: String(row.evidence_kind) as GraphNode['evidenceKind'],
      evidenceIds: parse<string[]>(String(row.evidence_ids_json), 'node evidence ids'),
      attributes: parse<Record<string, string | number | boolean | null>>(String(row.attributes_json), 'node attributes'),
      createdAt: String(row.created_at),
    };
  }

  private edgeFromRow(row: Record<string, unknown>, irIdByNodeId: Map<string, string>): GraphEdge {
    const fromNodeId = String(row.from_node_id);
    const toNodeId = String(row.to_node_id);
    const from = irIdByNodeId.get(fromNodeId);
    const to = irIdByNodeId.get(toNodeId);
    if (from === undefined || to === undefined) throw new KnowledgeGraphError('GRAPH_INVALID', 'Edge references a node outside its graph', 500);
    return {
      id: String(row.id), projectId: String(row.project_id), graphId: String(row.graph_id),
      kind: String(row.kind) as GraphEdgeKind, from, to, fromNodeId, toNodeId,
      evidenceKind: String(row.evidence_kind) as GraphEdge['evidenceKind'],
      evidenceIds: parse<string[]>(String(row.evidence_ids_json), 'edge evidence ids'),
      attributes: parse<Record<string, string | number | boolean | null>>(String(row.attributes_json), 'edge attributes'),
      createdAt: String(row.created_at),
    };
  }

  private nodesOf(graphId: string, projectId: string): GraphNode[] {
    const rows = this.raw.prepare('SELECT * FROM knowledge_graph_nodes WHERE graph_id=? AND project_id=? ORDER BY ir_id').all(graphId, projectId) as Record<string, unknown>[];
    return rows.map(row => this.nodeFromRow(row));
  }

  private edgesOf(graphId: string, projectId: string, irIdByNodeId: Map<string, string>): GraphEdge[] {
    const rows = this.raw.prepare('SELECT * FROM knowledge_graph_edges WHERE graph_id=? AND project_id=? ORDER BY kind,id').all(graphId, projectId) as Record<string, unknown>[];
    return rows.map(row => this.edgeFromRow(row, irIdByNodeId));
  }

  /**
   * Breadth-first neighbourhood around a node. The traversal is bounded by depth and result count;
   * when either bound stops it early the result says so rather than pretending to be complete.
   */
  neighborhood(input: GraphNeighborhoodQuery): GraphNeighborhood {
    const projectId = text(input.projectId, 'projectId', 128);
    const graphId = text(input.graphId, 'graphId', 128);
    const nodeIrId = text(input.nodeIrId, 'nodeIrId', GRAPH_LIMITS.maxIrIdLength);
    const depth = input.depth ?? 1;
    if (!Number.isSafeInteger(depth) || depth < 0 || depth > GRAPH_LIMITS.maxDepth) throw new KnowledgeGraphError('GRAPH_INVALID', `depth must be between 0 and ${GRAPH_LIMITS.maxDepth}`);
    const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > GRAPH_LIMITS.maxLimit) throw new KnowledgeGraphError('GRAPH_INVALID', 'limit is invalid');
    for (const kind of input.edgeKinds ?? []) if (!EDGE_KINDS.has(kind)) throw new KnowledgeGraphError('GRAPH_INVALID', `Unknown edge kind ${kind}`);
    for (const kind of input.nodeKinds ?? []) if (!NODE_KINDS.has(kind)) throw new KnowledgeGraphError('GRAPH_INVALID', `Unknown node kind ${kind}`);

    this.visibleGraph(graphId, projectId);
    const rootRow = this.raw.prepare('SELECT * FROM knowledge_graph_nodes WHERE graph_id=? AND project_id=? AND ir_id=?').get(graphId, projectId, nodeIrId) as Record<string, unknown> | undefined;
    if (!rootRow) throw new KnowledgeGraphError('GRAPH_NOT_FOUND', 'Node not found in this graph', 404);
    const root = this.nodeFromRow(rootRow);

    const nodeRows = this.raw.prepare('SELECT * FROM knowledge_graph_nodes WHERE graph_id=? AND project_id=?').all(graphId, projectId) as Record<string, unknown>[];
    const byId = new Map<string, GraphNode>();
    const irIdByNodeId = new Map<string, string>();
    for (const row of nodeRows) { const node = this.nodeFromRow(row); byId.set(node.id, node); irIdByNodeId.set(node.id, node.irId); }
    const edgeRows = this.raw.prepare('SELECT * FROM knowledge_graph_edges WHERE graph_id=? AND project_id=?').all(graphId, projectId) as Record<string, unknown>[];
    const edges = edgeRows.map(row => this.edgeFromRow(row, irIdByNodeId));
    const adjacency = new Map<string, GraphEdge[]>();
    for (const edge of edges) {
      if (input.edgeKinds && !input.edgeKinds.includes(edge.kind)) continue;
      for (const endpoint of [edge.fromNodeId, edge.toNodeId]) {
        const list = adjacency.get(endpoint);
        if (list) list.push(edge); else adjacency.set(endpoint, [edge]);
      }
    }

    const visited = new Set<string>([root.id]);
    const collectedNodes: GraphNode[] = [root];
    const collectedEdges = new Map<string, GraphEdge>();
    let frontier = [root.id];
    let truncated = false;
    for (let level = 0; level < depth && frontier.length > 0; level++) {
      const next: string[] = [];
      for (const nodeId of frontier) {
        for (const edge of adjacency.get(nodeId) ?? []) {
          collectedEdges.set(edge.id, edge);
          for (const otherId of [edge.fromNodeId, edge.toNodeId]) {
            if (visited.has(otherId)) continue;
            const other = byId.get(otherId);
            if (!other) continue;
            if (input.nodeKinds && !input.nodeKinds.includes(other.kind)) continue;
            if (collectedNodes.length >= limit) { truncated = true; break; }
            visited.add(otherId);
            collectedNodes.push(other);
            next.push(otherId);
          }
          if (truncated) break;
        }
        if (truncated) break;
      }
      if (truncated) break;
      frontier = next;
    }
    // Edges between collected nodes are useful context even when they were not traversed.
    if (!truncated) {
      const ids = new Set(collectedNodes.map(node => node.id));
      for (const edge of edges) {
        if (ids.has(edge.fromNodeId) && ids.has(edge.toNodeId)) collectedEdges.set(edge.id, edge);
      }
    }
    return { graphId, root, nodes: collectedNodes, edges: [...collectedEdges.values()], truncated, depth };
  }

  /** Shortest directed path between two nodes, bounded by depth and result count. */
  path(input: GraphPathQuery): GraphPath {
    const projectId = text(input.projectId, 'projectId', 128);
    const graphId = text(input.graphId, 'graphId', 128);
    const fromIrId = text(input.fromIrId, 'fromIrId', GRAPH_LIMITS.maxIrIdLength);
    const toIrId = text(input.toIrId, 'toIrId', GRAPH_LIMITS.maxIrIdLength);
    const maxDepth = input.maxDepth ?? GRAPH_LIMITS.maxDepth;
    if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > GRAPH_LIMITS.maxDepth) throw new KnowledgeGraphError('GRAPH_INVALID', `maxDepth must be between 1 and ${GRAPH_LIMITS.maxDepth}`);
    const limit = input.limit ?? GRAPH_LIMITS.maxLimit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > GRAPH_LIMITS.maxLimit) throw new KnowledgeGraphError('GRAPH_INVALID', 'limit is invalid');
    for (const kind of input.edgeKinds ?? []) if (!EDGE_KINDS.has(kind)) throw new KnowledgeGraphError('GRAPH_INVALID', `Unknown edge kind ${kind}`);

    this.visibleGraph(graphId, projectId);
    const nodeRows = this.raw.prepare('SELECT * FROM knowledge_graph_nodes WHERE graph_id=? AND project_id=?').all(graphId, projectId) as Record<string, unknown>[];
    const byId = new Map<string, GraphNode>();
    const irIdByNodeId = new Map<string, string>();
    const byIrId = new Map<string, GraphNode>();
    for (const row of nodeRows) { const node = this.nodeFromRow(row); byId.set(node.id, node); irIdByNodeId.set(node.id, node.irId); byIrId.set(node.irId, node); }
    const start = byIrId.get(fromIrId);
    const target = byIrId.get(toIrId);
    if (!start || !target) throw new KnowledgeGraphError('GRAPH_NOT_FOUND', 'Path endpoint not found in this graph', 404);

    const edgeRows = this.raw.prepare('SELECT * FROM knowledge_graph_edges WHERE graph_id=? AND project_id=?').all(graphId, projectId) as Record<string, unknown>[];
    const outgoing = new Map<string, GraphEdge[]>();
    for (const row of edgeRows) {
      const edge = this.edgeFromRow(row, irIdByNodeId);
      if (input.edgeKinds && !input.edgeKinds.includes(edge.kind)) continue;
      const list = outgoing.get(edge.fromNodeId);
      if (list) list.push(edge); else outgoing.set(edge.fromNodeId, [edge]);
    }

    const previous = new Map<string, { nodeId: string; edge: GraphEdge }>();
    const visited = new Set<string>([start.id]);
    let frontier = [start.id];
    let found = start.id === target.id;
    let truncated = false;
    let expanded = 0;
    for (let level = 0; level < maxDepth && frontier.length > 0 && !found; level++) {
      const next: string[] = [];
      for (const nodeId of frontier) {
        for (const edge of outgoing.get(nodeId) ?? []) {
          if (++expanded > limit) { truncated = true; break; }
          if (visited.has(edge.toNodeId)) continue;
          visited.add(edge.toNodeId);
          previous.set(edge.toNodeId, { nodeId, edge });
          if (edge.toNodeId === target.id) { found = true; break; }
          next.push(edge.toNodeId);
        }
        if (found || truncated) break;
      }
      if (found || truncated) break;
      frontier = next;
    }

    if (!found) return { graphId, found: false, nodes: [], edges: [], truncated };
    const nodes: GraphNode[] = [target];
    const pathEdges: GraphEdge[] = [];
    let cursor = target.id;
    while (cursor !== start.id) {
      const step = previous.get(cursor);
      if (!step) throw new KnowledgeGraphError('GRAPH_INVALID', 'Path reconstruction failed', 500);
      pathEdges.unshift(step.edge);
      const node = byId.get(step.nodeId);
      if (!node) throw new KnowledgeGraphError('GRAPH_INVALID', 'Path reconstruction failed', 500);
      nodes.unshift(node);
      cursor = step.nodeId;
    }
    return { graphId, found: true, nodes, edges: pathEdges, truncated };
  }

  /**
   * Search node names and attributes across visible graphs. Results are ranked by FTS relevance
   * and filtered by evidence level, so an UNKNOWN node never outranks a VERIFIED one by default.
   */
  search(input: GraphSearchQuery): GraphSearchResult {
    const projectId = text(input.projectId, 'projectId', 128);
    const query = text(input.query, 'query', 200);
    const tokens = query.match(/[\p{L}\p{N}_-]+/gu) ?? [];
    if (tokens.length === 0 || tokens.length > GRAPH_LIMITS.maxSearchTerms) throw new KnowledgeGraphError('GRAPH_INVALID', `query must contain 1-${GRAPH_LIMITS.maxSearchTerms} searchable terms`);
    const limit = input.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > GRAPH_LIMITS.maxLimit) throw new KnowledgeGraphError('GRAPH_INVALID', 'limit is invalid');
    for (const kind of input.nodeKinds ?? []) if (!NODE_KINDS.has(kind)) throw new KnowledgeGraphError('GRAPH_INVALID', `Unknown node kind ${kind}`);
    if (input.minEvidence !== undefined && !EVIDENCE_KINDS.has(input.minEvidence)) throw new KnowledgeGraphError('GRAPH_INVALID', 'Invalid minEvidence');
    const graphId = input.graphId === undefined ? undefined : text(input.graphId, 'graphId', 128);
    if (graphId !== undefined) this.visibleGraph(graphId, projectId);

    const match = tokens.map(token => `"${token.replace(/"/g, '""')}"`).join(' AND ');
    const now = new Date().toISOString();
    const args: Array<string | number> = [match, projectId, now, now];
    let extra = '';
    if (graphId !== undefined) { extra += ' AND n.graph_id=?'; args.push(graphId); }
    if (input.nodeKinds?.length) { extra += ` AND n.kind IN (${input.nodeKinds.map(() => '?').join(',')})`; args.push(...input.nodeKinds); }
    args.push(Math.min(GRAPH_LIMITS.maxLimit, Math.max(50, limit * 5)));
    const rows = this.raw.prepare(`SELECT n.*, bm25(knowledge_graph_nodes_fts) AS score
      FROM knowledge_graph_nodes_fts
      JOIN knowledge_graph_nodes n ON n.rowid=knowledge_graph_nodes_fts.rowid
      JOIN knowledge_graphs g ON g.id=n.graph_id
      JOIN authorization_scopes a ON a.id=g.authorization_id
      WHERE knowledge_graph_nodes_fts MATCH ? AND n.project_id=? AND g.deleted_at IS NULL AND g.revoked_at IS NULL
      AND (g.expires_at IS NULL OR julianday(g.expires_at)>julianday(?)) AND a.project_id=g.project_id AND a.revoked_at IS NULL
      AND (a.expires_at IS NULL OR julianday(a.expires_at)>julianday(?))${extra}
      ORDER BY score, n.rowid DESC LIMIT ?`).all(...args) as Record<string, unknown>[];

    const items: GraphSearchResult['items'] = [];
    let truncated = false;
    const ceiling = input.minEvidence === undefined ? EVIDENCE_ORDER.length - 1 : evidenceRank(input.minEvidence);
    for (const row of rows) {
      const node = this.nodeFromRow(row);
      if (evidenceRank(node.evidenceKind) > ceiling) continue;
      // Re-check visibility so a stale FTS row cannot leak a revoked graph.
      try { this.visibleGraph(node.graphId, projectId); } catch (error) {
        if (error instanceof KnowledgeGraphError && error.code === 'GRAPH_NOT_FOUND') continue;
        throw error;
      }
      if (items.length === limit) { truncated = true; break; }
      items.push({ graphId: node.graphId, node, score: Number(row.score) });
    }
    return { items, query, limit, truncated };
  }

  private transition(graphId: string, projectId: string, expectedRevision: number, action: 'revoke' | 'delete'): GraphRecord {
    const current = this.visibleGraph(graphId, projectId);
    if (current.revision !== expectedRevision) throw new KnowledgeGraphError('GRAPH_CONFLICT', 'Knowledge graph revision conflict', 409);
    const now = new Date().toISOString();
    const column = action === 'revoke' ? 'revoked_at' : 'deleted_at';
    const changed = this.raw.prepare(`UPDATE knowledge_graphs SET revision=revision+1,updated_at=?,${column}=?
      WHERE id=? AND project_id=? AND revision=? AND revoked_at IS NULL AND deleted_at IS NULL`)
      .run(now, now, graphId, projectId, expectedRevision);
    if (Number(changed.changes) !== 1) throw new KnowledgeGraphError('GRAPH_CONFLICT', 'Knowledge graph revision conflict', 409);
    // The updated row is no longer visible by design, so read it directly rather than through
    // the visibility filter — otherwise a successful revoke would be reported as not found.
    const row = this.raw.prepare('SELECT * FROM knowledge_graphs WHERE id=? AND project_id=?').get(graphId, projectId) as Record<string, unknown>;
    return {
      id: String(row.id), projectId: String(row.project_id), sourceTaskId: String(row.source_task_id),
      authorizationId: String(row.authorization_id), artifactName: String(row.artifact_name),
      programIrSha256: String(row.program_ir_sha256), graphSha256: String(row.graph_sha256),
      nodeCount: Number(row.node_count), edgeCount: Number(row.edge_count), revision: Number(row.revision),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at),
      ...(row.expires_at !== null && row.expires_at !== undefined ? { expiresAt: String(row.expires_at) } : {}),
      ...(row.revoked_at !== null && row.revoked_at !== undefined ? { revokedAt: String(row.revoked_at) } : {}),
      ...(row.deleted_at !== null && row.deleted_at !== undefined ? { deletedAt: String(row.deleted_at) } : {}),
    };
  }

  revoke(graphId: string, projectId: string, expectedRevision: number): GraphRecord {
    return this.transition(text(graphId, 'graphId', 128), text(projectId, 'projectId', 128), expectedRevision, 'revoke');
  }

  delete(graphId: string, projectId: string, expectedRevision: number): GraphRecord {
    return this.transition(text(graphId, 'graphId', 128), text(projectId, 'projectId', 128), expectedRevision, 'delete');
  }
}
