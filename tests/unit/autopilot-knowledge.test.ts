import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonical } from '@reverse/evidence';
import { KnowledgeStore } from '@reverse/knowledge';
import { createDefaultToolRegistry } from '@reverse/autopilot';
import { Database } from '@reverse/workflow';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

describe('Autopilot knowledge tools', () => {
  it('uses the trusted project context and rejects cross-project tool input', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 're-autopilot-knowledge-'));
    cleanups.push(async () => rm(root, { recursive: true, force: true }));
    const cwd = path.join(root, 'work'); await mkdir(cwd);
    const db = new Database(':memory:');
    cleanups.push(async () => { if (db.raw.isOpen) db.close(); });
    const project = db.project({ name: 'Tools', kind: 'software', target: 'owned-target', authorizationConfirmed: true });
    const task = db.createTask(project.id, 'file', { adapter: 'file' }, 'a'.repeat(64));
    const evidenceId = 'evidence-1'; const evidenceSha = 'b'.repeat(64);
    db.raw.prepare('INSERT INTO evidence (id,task_id,kind,title,source,locator,content_json,sha256,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(evidenceId, task.id, 'EVIDENCE', 'fixture', 'test', 'locator', '{}', evidenceSha, new Date().toISOString());
    db.raw.prepare(`INSERT INTO authorization_scopes (id,project_id,target,scope_json,allowed_interfaces_json,allowed_operations_json,data_access_json,remote_ai_allowed,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run('auth-1', project.id, project.target, '{}', '[]', JSON.stringify(['knowledge-write']), '{}', 0, new Date().toISOString());
    const evidenceSha256 = createHash('sha256').update(canonical([{ id: evidenceId, sha256: evidenceSha }])).digest('hex');
    const store = new KnowledgeStore(db.raw);
    const registry = createDefaultToolRegistry({ knowledge: store });
    const context = { permissions: ['read-task-artifacts', 'write-task-artifacts'], budget: { timeoutMs: 30_000, maxDiskMB: 10 }, cwd, workspaceRoot: root, taskId: task.id, projectId: project.id };
    const payload = {
      sourceTaskId: task.id, authorizationId: 'auth-1', kind: 'tool-recipe', title: 'Trusted recipe',
      content: 'Use the bounded parser', tags: ['parser'], evidenceIds: [evidenceId], evidenceSha256, kindEvidence: 'EVIDENCE',
    };
    await expect(registry.invoke('knowledge:remember', { ...payload, projectId: 'attacker-project' }, context)).rejects.toThrow();
    const created = await registry.invoke('knowledge:remember', payload, context);
    expect(created).toMatchObject({ item: { projectId: project.id, title: 'Trusted recipe' } });
    const found = await registry.invoke('knowledge:search', { query: 'bounded' }, context);
    expect(found).toMatchObject({ items: [expect.objectContaining({ projectId: project.id })] });
  });
});
