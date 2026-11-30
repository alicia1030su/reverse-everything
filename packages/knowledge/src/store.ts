import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { canonical } from '@reverse/evidence';
import type { KnowledgeInput, KnowledgeKind, KnowledgeQuery, KnowledgeRecord, KnowledgeSearchResult } from './types.js';

const KINDS = new Set<KnowledgeKind>(['function-semantic', 'protocol-fact', 'tool-recipe', 'failure-mode', 'compatibility-result']);
const EVIDENCE_KINDS = new Set(['EVIDENCE', 'INFERENCE', 'UNKNOWN']);

export class KnowledgeStoreError extends Error {
  constructor(readonly code: 'KNOWLEDGE_INVALID' | 'KNOWLEDGE_NOT_FOUND' | 'KNOWLEDGE_FORBIDDEN' | 'KNOWLEDGE_CONFLICT', message: string, readonly status = 400) {
    super(message); this.name = 'KnowledgeStoreError';
  }
}

function parse<T>(value: string): T {
  try { return JSON.parse(value) as T; }
  catch { throw new KnowledgeStoreError('KNOWLEDGE_INVALID', 'Knowledge record is corrupt', 500); }
}

function digest(value: unknown): string { return createHash('sha256').update(canonical(value)).digest('hex'); }
function validDate(value: string | undefined): boolean { return value === undefined || (value.length <= 40 && Number.isFinite(Date.parse(value))); }
function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) throw new KnowledgeStoreError('KNOWLEDGE_INVALID', `${label} is invalid`);
  return value.trim();
}

export class KnowledgeStore {
  constructor(private readonly raw: DatabaseSync) {
    const table = this.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='knowledge'").get();
    if (!table) throw new KnowledgeStoreError('KNOWLEDGE_INVALID', 'Knowledge schema is unavailable; migrate the database first', 500);
  }

  private evidenceDigest(sourceTaskId: string, projectId: string, evidenceIds: string[]): string {
    const task = this.raw.prepare('SELECT project_id FROM tasks WHERE id=?').get(sourceTaskId) as { project_id: string } | undefined;
    if (!task || task.project_id !== projectId) throw new KnowledgeStoreError('KNOWLEDGE_FORBIDDEN', 'Source task does not belong to the project', 403);
    if (evidenceIds.length === 0 || evidenceIds.length > 256 || new Set(evidenceIds).size !== evidenceIds.length) throw new KnowledgeStoreError('KNOWLEDGE_INVALID', 'evidenceIds must contain 1-256 unique ids');
    const rows = evidenceIds.map(id => {
      const row = this.raw.prepare('SELECT id,task_id,sha256 FROM evidence WHERE id=?').get(id) as { id: string; task_id: string; sha256: string } | undefined;
      if (!row || row.task_id !== sourceTaskId || !/^[0-9a-f]{64}$/i.test(row.sha256)) throw new KnowledgeStoreError('KNOWLEDGE_INVALID', 'Evidence is missing or belongs to another task');
      return { id: row.id, sha256: row.sha256 };
    }).sort((left, right) => left.id.localeCompare(right.id));
    return digest(rows);
  }

  private assertAuthorization(input: KnowledgeInput): void {
    const project = this.raw.prepare('SELECT target FROM projects WHERE id=?').get(input.projectId) as { target: string } | undefined;
    if (!project) throw new KnowledgeStoreError('KNOWLEDGE_NOT_FOUND', 'Project not found', 404);
    const auth = this.raw.prepare('SELECT project_id,target,allowed_operations_json,expires_at,revoked_at FROM authorization_scopes WHERE id=?').get(input.authorizationId) as { project_id: string; target: string; allowed_operations_json: string; expires_at: string | null; revoked_at: string | null } | undefined;
    if (!auth || auth.project_id !== input.projectId) throw new KnowledgeStoreError('KNOWLEDGE_FORBIDDEN', 'Authorization does not belong to the project', 403);
    let operations: unknown;
    try { operations = JSON.parse(auth.allowed_operations_json); } catch { throw new KnowledgeStoreError('KNOWLEDGE_FORBIDDEN', 'Authorization operations are invalid', 403); }
    if (!Array.isArray(operations) || !operations.includes('knowledge-write')) throw new KnowledgeStoreError('KNOWLEDGE_FORBIDDEN', 'Authorization does not allow knowledge-write', 403);
    if (auth.revoked_at !== null || (auth.expires_at !== null && Date.parse(auth.expires_at) <= Date.now())) throw new KnowledgeStoreError('KNOWLEDGE_FORBIDDEN', 'Authorization is revoked or expired', 403);
    if (!project.target || auth.target !== project.target) throw new KnowledgeStoreError('KNOWLEDGE_FORBIDDEN', 'Authorization target does not match the project', 403);
  }

  create(input: KnowledgeInput): KnowledgeRecord {
    const projectId = text(input.projectId, 'projectId', 128);
    const sourceTaskId = text(input.sourceTaskId, 'sourceTaskId', 128);
    const authorizationId = text(input.authorizationId, 'authorizationId', 128);
    const kind = input.kind;
    if (!KINDS.has(kind) || !EVIDENCE_KINDS.has(input.kindEvidence)) throw new KnowledgeStoreError('KNOWLEDGE_INVALID', 'Invalid knowledge kind or evidence kind');
    const title = text(input.title, 'title', 300);
    const content = text(input.content, 'content', 32_768);
    if (!Array.isArray(input.tags) || input.tags.length > 64 || input.tags.some(tag => typeof tag !== 'string' || !tag.trim() || tag.length > 80)) throw new KnowledgeStoreError('KNOWLEDGE_INVALID', 'tags are invalid');
    if (!Array.isArray(input.evidenceIds) || input.evidenceIds.some(id => typeof id !== 'string' || !id || id.length > 128)) throw new KnowledgeStoreError('KNOWLEDGE_INVALID', 'evidenceIds are invalid');
    if (!/^[0-9a-f]{64}$/i.test(input.evidenceSha256)) throw new KnowledgeStoreError('KNOWLEDGE_INVALID', 'evidenceSha256 is invalid');
    if (!validDate(input.expiresAt)) throw new KnowledgeStoreError('KNOWLEDGE_INVALID', 'expiresAt is invalid');
    const expiresAt = input.expiresAt === undefined ? undefined : new Date(input.expiresAt).toISOString();
    this.assertAuthorization({ ...input, projectId, sourceTaskId, authorizationId });
    if (this.evidenceDigest(sourceTaskId, projectId, input.evidenceIds) !== input.evidenceSha256.toLowerCase()) throw new KnowledgeStoreError('KNOWLEDGE_INVALID', 'Evidence digest does not match the source task');
    const now = new Date().toISOString();
    const record: KnowledgeRecord = {
      id: randomUUID(), projectId, sourceTaskId, authorizationId, kind, title, content,
      tags: [...new Set(input.tags.map(tag => tag.trim()))].sort(), evidenceIds: [...input.evidenceIds].sort(),
      evidenceSha256: input.evidenceSha256.toLowerCase(), kindEvidence: input.kindEvidence,
      contentSha256: digest({ title, content, tags: input.tags, kind }), revision: 1, createdAt: now, updatedAt: now,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
    this.raw.prepare(`INSERT INTO knowledge
      (id,project_id,source_task_id,authorization_id,kind,title,content,tags_json,evidence_ids_json,evidence_sha256,kind_evidence,content_sha256,revision,created_at,updated_at,expires_at,revoked_at,deleted_at,json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?)`)
      .run(record.id, projectId, sourceTaskId, authorizationId, kind, title, content, JSON.stringify(record.tags), JSON.stringify(record.evidenceIds), record.evidenceSha256, record.kindEvidence, record.contentSha256, 1, now, now, expiresAt ?? null, JSON.stringify(record));
    return record;
  }

  private visibleRow(id: string, projectId: string): KnowledgeRecord {
    const row = this.raw.prepare(`SELECT k.json FROM knowledge k JOIN authorization_scopes a ON a.id=k.authorization_id
      WHERE k.id=? AND k.project_id=? AND k.deleted_at IS NULL AND k.revoked_at IS NULL
      AND (k.expires_at IS NULL OR julianday(k.expires_at)>julianday(?)) AND a.project_id=k.project_id AND a.revoked_at IS NULL
      AND (a.expires_at IS NULL OR julianday(a.expires_at)>julianday(?))`).get(id, projectId, new Date().toISOString(), new Date().toISOString()) as { json: string } | undefined;
    if (!row) throw new KnowledgeStoreError('KNOWLEDGE_NOT_FOUND', 'Knowledge not found', 404);
    const record = parse<KnowledgeRecord>(row.json);
    try {
      if (this.evidenceDigest(record.sourceTaskId, record.projectId, record.evidenceIds) !== record.evidenceSha256) throw new KnowledgeStoreError('KNOWLEDGE_NOT_FOUND', 'Knowledge evidence is no longer valid', 404);
    } catch (error) {
      if (error instanceof KnowledgeStoreError && error.code === 'KNOWLEDGE_INVALID') throw new KnowledgeStoreError('KNOWLEDGE_NOT_FOUND', 'Knowledge evidence is no longer valid', 404);
      throw error;
    }
    return record;
  }

  get(id: string, projectId: string): KnowledgeRecord { return this.visibleRow(text(id, 'id', 128), text(projectId, 'projectId', 128)); }

  search(input: KnowledgeQuery): KnowledgeSearchResult {
    const projectId = text(input.projectId, 'projectId', 128);
    const query = text(input.query, 'query', 200);
    const tokens = query.match(/[\p{L}\p{N}_-]+/gu) ?? [];
    if (tokens.length === 0 || tokens.length > 32) throw new KnowledgeStoreError('KNOWLEDGE_INVALID', 'query must contain 1-32 searchable terms');
    const limit = input.limit ?? 10;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new KnowledgeStoreError('KNOWLEDGE_INVALID', 'limit must be between 1 and 100');
    if (input.kind !== undefined && !KINDS.has(input.kind)) throw new KnowledgeStoreError('KNOWLEDGE_INVALID', 'Invalid knowledge kind');
    const match = tokens.map(token => `"${token.replace(/"/g, '""')}"`).join(' AND ');
    const now = new Date().toISOString();
    const args: Array<string | number> = [match, projectId, now, now];
    let kindClause = '';
    if (input.kind !== undefined) { kindClause = ' AND k.kind=?'; args.push(input.kind); }
    args.push(Math.min(500, Math.max(50, limit * 5)));
    const rows = this.raw.prepare(`SELECT k.json FROM knowledge_fts
      JOIN knowledge k ON k.rowid=knowledge_fts.rowid JOIN authorization_scopes a ON a.id=k.authorization_id
      WHERE knowledge_fts MATCH ? AND k.project_id=? AND k.deleted_at IS NULL AND k.revoked_at IS NULL
      AND (k.expires_at IS NULL OR julianday(k.expires_at)>julianday(?)) AND a.project_id=k.project_id AND a.revoked_at IS NULL
      AND (a.expires_at IS NULL OR julianday(a.expires_at)>julianday(?))${kindClause}
      ORDER BY bm25(knowledge_fts),k.rowid DESC LIMIT ?`).all(...args) as { json: string }[];
    const items: KnowledgeRecord[] = [];
    for (const row of rows) {
      const record = parse<KnowledgeRecord>(row.json);
      try { this.visibleRow(record.id, projectId); items.push(record); } catch (error) {
        if (!(error instanceof KnowledgeStoreError) || error.code !== 'KNOWLEDGE_NOT_FOUND') throw error;
      }
      if (items.length === limit) break;
    }
    return { items, query, limit };
  }

  private transition(id: string, projectId: string, expectedRevision: number, action: 'revoke' | 'delete'): KnowledgeRecord {
    const current = this.visibleRow(id, projectId);
    if (current.revision !== expectedRevision) throw new KnowledgeStoreError('KNOWLEDGE_CONFLICT', 'Knowledge revision conflict', 409);
    const now = new Date().toISOString();
    const record: KnowledgeRecord = { ...current, revision: current.revision + 1, updatedAt: now, ...(action === 'revoke' ? { revokedAt: now } : { deletedAt: now }) };
    const changed = this.raw.prepare(`UPDATE knowledge SET revision=?,updated_at=?,revoked_at=?,deleted_at=?,json=?
      WHERE id=? AND project_id=? AND revision=? AND revoked_at IS NULL AND deleted_at IS NULL`)
      .run(record.revision, now, record.revokedAt ?? null, record.deletedAt ?? null, JSON.stringify(record), id, projectId, expectedRevision);
    if (Number(changed.changes) !== 1) throw new KnowledgeStoreError('KNOWLEDGE_CONFLICT', 'Knowledge revision conflict', 409);
    return record;
  }

  revoke(id: string, projectId: string, expectedRevision: number): KnowledgeRecord { return this.transition(id, projectId, expectedRevision, 'revoke'); }
  delete(id: string, projectId: string, expectedRevision: number): KnowledgeRecord { return this.transition(id, projectId, expectedRevision, 'delete'); }
}
