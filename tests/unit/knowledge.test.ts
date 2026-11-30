import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { canonical } from '@reverse/evidence';
import { KnowledgeStore } from '@reverse/knowledge';
import { Database } from '@reverse/workflow';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function setup(file = ':memory:') {
  const db = new Database(file);
  cleanups.push(() => { if (db.raw.isOpen) db.close(); });
  const project = db.project({ name: 'Knowledge project', kind: 'software', target: 'owned-target', authorizationConfirmed: true });
  const task = db.createTask(project.id, 'file', { adapter: 'file' }, 'a'.repeat(64));
  const evidenceId = 'evidence-1'; const evidenceSha = 'b'.repeat(64);
  db.raw.prepare('INSERT INTO evidence (id,task_id,kind,title,source,locator,content_json,sha256,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(evidenceId, task.id, 'EVIDENCE', 'fixture', 'test', 'locator', '{"value":1}', evidenceSha, new Date().toISOString());
  const authId = 'auth-1';
  db.raw.prepare(`INSERT INTO authorization_scopes
    (id,project_id,target,scope_json,allowed_interfaces_json,allowed_operations_json,data_access_json,remote_ai_allowed,expires_at,created_at,revoked_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(authId, project.id, project.target, '{}', '[]', JSON.stringify(['knowledge-write']), '{}', 0, null, new Date().toISOString(), null);
  const evidenceSha256 = createHash('sha256').update(canonical([{ id: evidenceId, sha256: evidenceSha }])).digest('hex');
  const store = new KnowledgeStore(db.raw);
  const input = { projectId: project.id, sourceTaskId: task.id, authorizationId: authId, kind: 'function-semantic' as const, title: 'Fixture semantic', content: 'The function returns the observed sum.', tags: ['fixture'], evidenceIds: [evidenceId], evidenceSha256, kindEvidence: 'EVIDENCE' as const };
  return { db, store, project, task, authId, input };
}

describe('evidence-bound long-term knowledge', () => {
  it('achieves Recall@10 on 50 known answers without cross-project leakage', () => {
    const { store, project, input } = setup();
    for (let index = 0; index < 50; index++) store.create({ ...input, title: `semantic${index}`, content: `known answer token${index}`, tags: [`token${index}`] });
    let hits = 0;
    for (let index = 0; index < 50; index++) if (store.search({ projectId: project.id, query: `token${index}`, limit: 10 }).items.some(item => item.title === `semantic${index}`)) hits++;
    expect(hits / 50).toBeGreaterThanOrEqual(0.9);
    const other = store.search({ projectId: 'another-project', query: 'token1', limit: 10 });
    expect(other.items).toEqual([]);
  });

  it('enforces TTL, revocation, deletion and authorization revocation immediately', () => {
    const { db, store, project, authId, input } = setup();
    const revoked = store.create({ ...input, title: 'revoked' });
    const deleted = store.create({ ...input, title: 'deleted' });
    const expired = store.create({ ...input, title: 'expired', expiresAt: '2000-01-01T00:00:00.000Z' });
    store.revoke(revoked.id, project.id, 1);
    store.delete(deleted.id, project.id, 1);
    expect(store.search({ projectId: project.id, query: 'revoked' }).items).toEqual([]);
    expect(store.search({ projectId: project.id, query: 'deleted' }).items).toEqual([]);
    expect(store.search({ projectId: project.id, query: 'expired' }).items).toEqual([]);
    expect(() => store.get(expired.id, project.id)).toThrow(/not found/);
    db.raw.prepare('UPDATE authorization_scopes SET revoked_at=? WHERE id=?').run(new Date().toISOString(), authId);
    expect(store.search({ projectId: project.id, query: 'Fixture' }).items).toEqual([]);
  });

  it('fails closed when evidence changes and enforces revision CAS', () => {
    const { db, store, project, task, input } = setup();
    const record = store.create(input);
    expect(() => store.revoke(record.id, project.id, 2)).toThrow(/revision conflict/);
    db.raw.prepare('UPDATE evidence SET sha256=? WHERE id=?').run('c'.repeat(64), input.evidenceIds[0]);
    expect(store.search({ projectId: project.id, query: 'Fixture' }).items).toEqual([]);
    expect(() => store.get(record.id, project.id)).toThrow(/not found|no longer valid/);
    expect(db.getTask(task.id)?.id).toBe(task.id);
  });

  it('rejects missing authorization, target mismatch and cross-project source tasks', () => {
    const { db, store, project, input } = setup();
    const other = db.project({ name: 'Other', kind: 'software', target: 'owned-target', authorizationConfirmed: true });
    const otherTask = db.createTask(other.id, 'file', { adapter: 'file' }, 'd'.repeat(64));
    expect(() => store.create({ ...input, authorizationId: 'missing' })).toThrow(/Authorization/);
    expect(() => store.create({ ...input, sourceTaskId: otherTask.id })).toThrow(/does not belong/);
    db.raw.prepare('UPDATE projects SET target=? WHERE id=?').run('different', project.id);
    expect(() => store.create(input)).toThrow(/target does not match/);
  });

  it('compares timezone-offset TTLs by instant rather than lexical order', () => {
    const { store, project, input } = setup();
    const lexicallyFutureButExpired = new Date(Date.now() + 3_600_000).toISOString().replace('Z', '+14:00');
    expect(Date.parse(lexicallyFutureButExpired)).toBeLessThan(Date.now());
    store.create({ ...input, title: 'offset-expired', expiresAt: lexicallyFutureButExpired });
    expect(store.search({ projectId: project.id, query: 'offset-expired' }).items).toEqual([]);
  });

  it('rebuilds a missing FTS table without losing existing knowledge', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 're-knowledge-fts-'));
    cleanups.push(async () => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'knowledge.sqlite');
    const first = setup(file);
    first.store.create(first.input);
    first.db.close();
    const raw = new DatabaseSync(file); raw.exec('DROP TABLE knowledge_fts'); raw.close();
    const reopened = new Database(file);
    cleanups.push(() => { if (reopened.raw.isOpen) reopened.close(); });
    const store = new KnowledgeStore(reopened.raw);
    expect(store.search({ projectId: first.project.id, query: 'Fixture' }).items).toHaveLength(1);
  });

  it('cascades knowledge removal with project deletion', () => {
    const { db, store, project, input } = setup();
    store.create(input);
    db.raw.prepare('DELETE FROM projects WHERE id=?').run(project.id);
    expect(db.raw.prepare('SELECT COUNT(*) n FROM knowledge').get()).toEqual({ n: 0 });
  });
});
