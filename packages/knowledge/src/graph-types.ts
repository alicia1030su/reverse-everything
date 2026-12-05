/**
 * Wave 14 — program knowledge graph.
 *
 * The graph stores entities and relationships that were observed in a validated Program IR
 * artifact. Every node carries the IR identity it came from and the evidence level of the fact;
 * every edge names the relationship and the evidence that supports it. A graph never invents a
 * relationship: an edge without a supporting IR fact is rejected at ingest time.
 */

/** Node kinds mirror Program IR v3 entities. */
export type GraphNodeKind = 'program' | 'module' | 'function' | 'type' | 'signature' | 'variable' | 'data' | 'evidence' | 'artifact';

/** Relationship kinds. Each has a fixed direction and endpoint-kind contract. */
export type GraphEdgeKind =
  | 'contains'        // program -> module, module -> function/type
  | 'calls'           // function -> function
  | 'has-signature'   // function -> signature
  | 'returns'         // signature -> type
  | 'accepts'         // signature -> type (parameter)
  | 'references-type' // function -> type
  | 'uses-variable'   // function -> variable
  | 'reads-data'      // function -> data
  | 'writes-data'     // function -> data
  | 'supported-by'    // any node -> evidence
  | 'derived-from'    // any node -> artifact
  | 'depends-on';     // function -> function (data dependency)

export type GraphEvidenceKind = 'VERIFIED' | 'EVIDENCE' | 'INFERENCE' | 'UNKNOWN';

export interface GraphNodeInput {
  kind: GraphNodeKind;
  /** Identity inside the source Program IR, e.g. `function:0x401000`. */
  irId: string;
  /** Display name. For a symbol this is the name the IR recorded, never a recovered guess. */
  name: string;
  /** Evidence level of this node's existence and attributes. */
  evidenceKind: GraphEvidenceKind;
  /** Real evidence record ids from the source task. */
  evidenceIds: string[];
  /** Bounded attribute bag. Only IR-derived values belong here. */
  attributes?: Record<string, string | number | boolean | null>;
}

export interface GraphEdgeInput {
  kind: GraphEdgeKind;
  /** `irId` of the source node. */
  from: string;
  /** `irId` of the target node. */
  to: string;
  evidenceKind: GraphEvidenceKind;
  evidenceIds: string[];
  attributes?: Record<string, string | number | boolean | null>;
}

export interface GraphIngestInput {
  projectId: string;
  sourceTaskId: string;
  authorizationId: string;
  /** Verified artifact name of the Program IR this graph was built from. */
  artifactName: string;
  /** SHA-256 of that artifact, as recorded in the task's artifact manifest. */
  programIrSha256: string;
  nodes: GraphNodeInput[];
  edges: GraphEdgeInput[];
  expiresAt?: string;
}

export interface GraphNode extends GraphNodeInput {
  id: string;
  projectId: string;
  graphId: string;
  attributes: Record<string, string | number | boolean | null>;
  createdAt: string;
}

export interface GraphEdge extends GraphEdgeInput {
  id: string;
  projectId: string;
  graphId: string;
  fromNodeId: string;
  toNodeId: string;
  attributes: Record<string, string | number | boolean | null>;
  createdAt: string;
}

export interface GraphRecord {
  id: string;
  projectId: string;
  sourceTaskId: string;
  authorizationId: string;
  artifactName: string;
  programIrSha256: string;
  /** Canonical digest of the whole node/edge set; two graphs with the same digest are identical. */
  graphSha256: string;
  nodeCount: number;
  edgeCount: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  revokedAt?: string;
  deletedAt?: string;
}

export interface GraphNeighborhoodQuery {
  projectId: string;
  graphId: string;
  nodeIrId: string;
  /** Traversal depth. Bounded so a dense graph cannot exhaust the query budget. */
  depth?: number;
  /** Restrict traversed edge kinds. */
  edgeKinds?: GraphEdgeKind[];
  /** Restrict returned node kinds. */
  nodeKinds?: GraphNodeKind[];
  limit?: number;
}

export interface GraphNeighborhood {
  graphId: string;
  root: GraphNode;
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** True when the limit or depth bound stopped the traversal before it was complete. */
  truncated: boolean;
  depth: number;
}

export interface GraphPathQuery {
  projectId: string;
  graphId: string;
  fromIrId: string;
  toIrId: string;
  edgeKinds?: GraphEdgeKind[];
  /** Maximum path length. */
  maxDepth?: number;
  limit?: number;
}

export interface GraphPath {
  graphId: string;
  found: boolean;
  /** Node chain from source to target, inclusive. */
  nodes: GraphNode[];
  /** Edges connecting consecutive nodes. */
  edges: GraphEdge[];
  /** True when the search hit its bound without exhausting the graph. */
  truncated: boolean;
}

export interface GraphSearchQuery {
  projectId: string;
  query: string;
  /** Restrict to one graph; omit to search every visible graph in the project. */
  graphId?: string;
  nodeKinds?: GraphNodeKind[];
  /** Only return nodes at or above this evidence level. */
  minEvidence?: GraphEvidenceKind;
  limit?: number;
}

export interface GraphSearchResult {
  items: Array<{ graphId: string; node: GraphNode; score: number }>;
  query: string;
  limit: number;
  truncated: boolean;
}

/** Endpoint kinds each edge kind is allowed to connect. Ingest rejects anything else. */
export const EDGE_ENDPOINT_CONTRACT: Readonly<Record<GraphEdgeKind, { from: readonly GraphNodeKind[]; to: readonly GraphNodeKind[] }>> = Object.freeze({
  'contains': { from: ['program', 'module'], to: ['module', 'function', 'type', 'data'] },
  'calls': { from: ['function'], to: ['function'] },
  'has-signature': { from: ['function'], to: ['signature'] },
  'returns': { from: ['signature'], to: ['type'] },
  'accepts': { from: ['signature'], to: ['type'] },
  'references-type': { from: ['function'], to: ['type'] },
  'uses-variable': { from: ['function'], to: ['variable'] },
  'reads-data': { from: ['function'], to: ['data'] },
  'writes-data': { from: ['function'], to: ['data'] },
  'supported-by': { from: ['program', 'module', 'function', 'type', 'signature', 'variable', 'data', 'artifact'], to: ['evidence'] },
  'derived-from': { from: ['program', 'module', 'function', 'type', 'signature', 'variable', 'data', 'evidence'], to: ['artifact'] },
  'depends-on': { from: ['function'], to: ['function'] },
});

/** Evidence levels ordered from strongest to weakest. */
export const EVIDENCE_ORDER: readonly GraphEvidenceKind[] = Object.freeze(['VERIFIED', 'EVIDENCE', 'INFERENCE', 'UNKNOWN']);

export const GRAPH_LIMITS = Object.freeze({
  maxNodes: 20_000,
  maxEdges: 100_000,
  maxAttributes: 32,
  maxAttributeKeyLength: 64,
  maxAttributeStringLength: 512,
  maxNameLength: 512,
  maxIrIdLength: 256,
  maxEvidenceIds: 256,
  maxDepth: 8,
  maxSearchTerms: 32,
  maxLimit: 500,
});

export class KnowledgeGraphError extends Error {
  constructor(readonly code: 'GRAPH_INVALID' | 'GRAPH_NOT_FOUND' | 'GRAPH_FORBIDDEN' | 'GRAPH_CONFLICT', message: string, readonly status = 400) {
    super(message);
    this.name = 'KnowledgeGraphError';
  }
}
