import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentRuntime, createDefaultToolRegistry, type AgentAction, type AgentCompletionPort, type ModelRequest, type ModelResult } from '@reverse/autopilot';
import { Database } from '@reverse/workflow';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function result(action: AgentAction): ModelResult {
  return { content: JSON.stringify(action), parsed: action, providerId: 'mock-provider', model: 'mock-model', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, costUsd: 0, attempts: 1, requestId: 'mock-request', finishReason: 'stop', usageSource: 'provider', responseSha256: 'a'.repeat(64), refusal: false, rawResponse: JSON.stringify(action) };
}
function port(actions: Record<string, AgentAction | Error>): AgentCompletionPort {
  return { complete: async (request: ModelRequest) => {
    const role = /"role":"([a-z]+)"/.exec(request.prompt)?.[1] ?? '';
    const action = actions[role];
    if (action instanceof Error) throw action;
    if (!action) throw new Error(`Missing mock action for ${role}`);
    if (role === 'reviewer' && action.action === 'review' && action.decision === 'ACCEPT' && !action.evidenceIds?.length) {
      const prompt = JSON.parse(request.prompt) as { blackboard: Array<{ id: string }> };
      return result({ ...action, evidenceIds: [prompt.blackboard.at(-1)!.id] });
    }
    return result(action);
  } };
}
async function setup(model: AgentCompletionPort, budget: { maxCalls?: number; maxTokens?: number; maxTokensPerCall?: number } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 're-agents-'));
  cleanups.push(async () => rm(root, { recursive: true, force: true }));
  const db = new Database(':memory:');
  cleanups.push(async () => { if (db.raw.isOpen) db.close(); });
  const project = db.project({ name: 'Agent project', kind: 'software', target: 'owned-target', authorizationConfirmed: true });
  db.raw.prepare(`INSERT INTO authorization_scopes (id,project_id,target,scope_json,allowed_interfaces_json,allowed_operations_json,data_access_json,remote_ai_allowed,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run('auth-1',project.id,project.target,'{}','[]',JSON.stringify(['execute-analyzer']),'{}',0,new Date().toISOString());
  const runtime = new AgentRuntime(db, model, createDefaultToolRegistry(), { workspaceRoot: root });
  const session = runtime.create({ projectId: project.id, goal: 'Analyze an authorized fixture', authorizationId: 'auth-1', budget });
  return { db, project, runtime, session };
}
const conclude = (summary: string): AgentAction => ({ action: 'conclude', summary });

describe('controlled multi-agent collaboration', () => {
  it('runs five roles with an independent review and persisted model evidence', async () => {
    const model = port({ planner: conclude('plan'), analyst: conclude('analysis'), experimenter: conclude('experiment'), reconstructor: conclude('reconstruction'), reviewer: { action: 'review', summary: 'independent review', decision: 'ACCEPT', findings: [] } });
    const { runtime, session, project } = await setup(model);
    const completed = await runtime.run(session.id, project.id);
    expect(completed.status).toBe('COMPLETED');
    expect(completed.budget.calls).toBe(5);
    expect(runtime.runs(session.id, project.id)).toHaveLength(5);
    expect(runtime.runs(session.id, project.id).every(run => run.providerId === 'mock-provider' && run.responseSha256 === 'a'.repeat(64) && run.rawResponse?.includes('summary') && run.usageSource === 'provider' && run.refusal === false)).toBe(true);
    expect(runtime.reviews(session.id, project.id)).toEqual([expect.objectContaining({ decision: 'ACCEPT' })]);
    expect(runtime.reviews(session.id, project.id)[0]?.reviewerRunId).not.toBe(runtime.reviews(session.id, project.id)[0]?.targetRunId);
  });

  it('rejects a role tool outside its allowlist before execution', async () => {
    const model = port({ planner: conclude('plan'), analyst: { action: 'call-tool', summary: 'unsafe', tool: 'dynamic:trace', input: {} } });
    const { runtime, session, project } = await setup(model);
    await expect(runtime.run(session.id, project.id)).rejects.toThrow(/may not call/);
    expect(runtime.toolCalls(session.id, project.id)).toEqual([]);
    expect(runtime.get(session.id, project.id).status).toBe('FAILED');
  });

  it('resumes after a transient role failure without rerunning successful roles', async () => {
    let fail = true;
    const model: AgentCompletionPort = { complete: async request => {
      const role = /"role":"([a-z]+)"/.exec(request.prompt)?.[1] ?? '';
      if (role === 'experimenter' && fail) { fail = false; throw new Error('transient'); }
      const prompt = JSON.parse(request.prompt) as { blackboard: Array<{ id: string }> };
      return result(role === 'reviewer' ? { action: 'review', summary: 'review', decision: 'ACCEPT', findings: [], evidenceIds: [prompt.blackboard.at(-1)!.id] } : conclude(role));
    } };
    const { runtime, session, project } = await setup(model);
    await expect(runtime.run(session.id, project.id)).rejects.toThrow(/transient/);
    const completed = await runtime.run(session.id, project.id);
    expect(completed.status).toBe('COMPLETED');
    expect(runtime.runs(session.id, project.id).filter(run => run.role === 'planner')).toHaveLength(1);
    expect(runtime.runs(session.id, project.id).filter(run => run.role === 'experimenter')).toHaveLength(2);
  });

  it('enforces the persistent model-call budget', async () => {
    const model = port({ planner: conclude('plan'), analyst: conclude('analysis'), experimenter: conclude('experiment'), reconstructor: conclude('reconstruction') });
    const { runtime, session, project } = await setup(model, { maxCalls: 4 });
    await expect(runtime.run(session.id, project.id)).rejects.toThrow(/budget/);
    expect(runtime.get(session.id, project.id).budget.calls).toBe(4);
    expect(runtime.reviews(session.id, project.id)).toEqual([]);
  });

  it('persists failed-call budget reservations so retries cannot reset the limit', async () => {
    const model = port({ planner: { action: 'call-tool', summary: 'missing tool', tool: 'knowledge:search', input: {} } });
    const { runtime, session, project } = await setup(model, { maxCalls: 1 });
    await expect(runtime.run(session.id, project.id)).rejects.toThrow(/not registered/);
    expect(runtime.get(session.id, project.id).budget.calls).toBe(1);
    await expect(runtime.run(session.id, project.id)).rejects.toThrow(/budget/);
    expect(runtime.get(session.id, project.id).budget.calls).toBe(1);
  });

  it('persists actual usage even when it exceeds the token budget', async () => {
    const model: AgentCompletionPort = { complete: async () => ({ ...result(conclude('over-budget')), usage: { promptTokens: 4096, completionTokens: 4096, totalTokens: 8192 } }) };
    const { runtime, session, project } = await setup(model, { maxTokens: 4096, maxTokensPerCall: 4096 });
    await expect(runtime.run(session.id, project.id)).rejects.toThrow(/budget/);
    expect(runtime.get(session.id, project.id).budget.tokens).toBe(8192);
    await expect(runtime.run(session.id, project.id)).rejects.toThrow(/budget/);
    expect(runtime.get(session.id, project.id).budget.calls).toBe(1);
  });

  it('requires project-level remote AI consent when any candidate provider is remote', async () => {
    const base = port({ planner: conclude('plan') });
    const model: AgentCompletionPort = { ...base, roleHasRemoteProvider: () => true };
    const { runtime, session, project } = await setup(model);
    await expect(runtime.run(session.id, project.id)).rejects.toThrow(/remoteAiAllowed/);
    expect(runtime.get(session.id, project.id).budget.calls).toBe(0);
  });

  it('rejects tool input that attempts to override the trusted project', async () => {
    const model = port({ planner: conclude('plan'), analyst: { action: 'call-tool', summary: 'override', tool: 'knowledge:search', input: { projectId: 'other', query: 'x' } } });
    const { runtime, session, project } = await setup(model);
    await expect(runtime.run(session.id, project.id)).rejects.toThrow(/trusted project/);
    expect(runtime.toolCalls(session.id, project.id)).toEqual([]);
  });

  it('rejects sessions without matching execute-analyzer authorization', async () => {
    const { db, project, runtime } = await setup(port({}));
    db.raw.prepare('UPDATE authorization_scopes SET allowed_operations_json=? WHERE id=?').run(JSON.stringify(['read-target']),'auth-1');
    expect(() => runtime.create({ projectId: project.id, goal: 'x', authorizationId: 'auth-1' })).toThrow(/execute-analyzer/);
  });
});
