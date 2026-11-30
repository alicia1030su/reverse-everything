export type KnowledgeKind = 'function-semantic' | 'protocol-fact' | 'tool-recipe' | 'failure-mode' | 'compatibility-result';
export type KnowledgeEvidenceKind = 'EVIDENCE' | 'INFERENCE' | 'UNKNOWN';

export interface KnowledgeInput {
  projectId: string;
  sourceTaskId: string;
  authorizationId: string;
  kind: KnowledgeKind;
  title: string;
  content: string;
  tags: string[];
  evidenceIds: string[];
  evidenceSha256: string;
  kindEvidence: KnowledgeEvidenceKind;
  expiresAt?: string;
}

export interface KnowledgeRecord extends KnowledgeInput {
  id: string;
  contentSha256: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  revokedAt?: string;
  deletedAt?: string;
}

export interface KnowledgeQuery {
  projectId: string;
  query: string;
  limit?: number;
  kind?: KnowledgeKind;
}

export interface KnowledgeSearchResult {
  items: KnowledgeRecord[];
  query: string;
  limit: number;
}
