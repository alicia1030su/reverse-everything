import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { JsonObject } from '@reverse/contracts';
import { redactSecrets } from '@reverse/ai';
import type { Database } from '@reverse/workflow';
import type { ToolRegistry } from '../tools.js';
import type { JsonSchema, ModelResult, ModelRole } from '../providers.js';
import { AgentStore } from './store.js';
import { AGENT_ROLES, type AgentAction, type AgentCompletionPort, type AgentRole, type AgentRun, type AgentSession, type CreateAgentSessionInput } from './types.js';

export const AGENT_ACTION_SCHEMA: JsonSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['call-tool', 'conclude', 'review'] },
    summary: { type: 'string', minLength: 1, maxLength: 4000 },
    tool: { type: 'string', minLength: 1, maxLength: 128 },
    input: { type: 'object', additionalProperties: true },
    decision: { type: 'string', enum: ['ACCEPT', 'REJECT', 'INCONCLUSIVE'] },
    findings: { type: 'array', items: { type: 'string', maxLength: 2000 }, maxItems: 64 },
    evidenceIds: { type: 'array', items: { type: 'string', maxLength: 256 }, maxItems: 256 },
  },
  required: ['action', 'summary'],
};

const ROLE_MODEL: Record<AgentRole, ModelRole> = { planner: 'main', analyst: 'light', experimenter: 'code', reconstructor: 'code', reviewer: 'reviewer' };
// Wave 5 enables only read-only tools. Mutating tools require durable pre-execution
// intents and provider-side idempotency before they can be exposed to agents.
const ROLE_TOOLS: Record<AgentRole, string[]> = {
  planner: ['knowledge:search'],
  analyst: ['program-ir:query', 'knowledge:search', 'binary-diff:compare'],
  experimenter: ['knowledge:search', 'binary-diff:compare'],
  reconstructor: ['program-ir:query', 'knowledge:search'],
  reviewer: ['program-ir:query', 'knowledge:search'],
};
const PERMISSION_OPERATION: Record<string, string> = { 'read-task-artifacts': 'read-target', 'write-task-artifacts': 'execute-analyzer', 'execute-experiment': 'execute-analyzer' };

export class AgentRuntimeError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); this.name = 'AgentRuntimeError'; }
}

export class AgentRuntime {
  readonly store: AgentStore;
  constructor(private readonly db: Database, private readonly model: AgentCompletionPort, private readonly tools: ToolRegistry, private readonly options: { leaseMs?: number; workspaceRoot: string }) {
    this.store = new AgentStore(db.raw);
    this.store.recover();
  }

  create(input: CreateAgentSessionInput): AgentSession {
    const project = this.db.getProject(input.projectId);
    if (!project) throw new AgentRuntimeError('AGENT_NOT_FOUND', 'Project not found', 404);
    if (typeof input.goal !== 'string' || !input.goal.trim() || input.goal.length > 8000 || /[\u0000-\u001f\u007f]/.test(input.goal)) throw new AgentRuntimeError('AGENT_INVALID', 'goal must be a bounded non-empty string');
    if (input.autopilotTaskId) {
      const task = this.db.raw.prepare('SELECT project_id FROM autopilot_tasks WHERE id=?').get(input.autopilotTaskId) as { project_id: string } | undefined;
      if (!task || task.project_id !== input.projectId) throw new AgentRuntimeError('AGENT_NOT_FOUND', 'Autopilot task not found', 404);
    }
    this.assertAuthorization(input.projectId, input.authorizationId);
    return this.store.create({ ...input, goal: input.goal.trim() });
  }
  get(id: string, projectId: string): AgentSession { const value = this.store.get(id, projectId); if (!value) throw new AgentRuntimeError('AGENT_NOT_FOUND', 'Agent session not found', 404); return value; }
  list(projectId: string, limit = 100): AgentSession[] { this.db.getProject(projectId); return this.store.list(projectId, limit); }
  runs(id: string, projectId: string): AgentRun[] { this.get(id, projectId); return this.store.runs(id); }
  reviews(id: string, projectId: string) { this.get(id, projectId); return this.store.reviews(id); }
  toolCalls(id: string, projectId: string) { this.get(id, projectId); return this.store.toolCalls(id); }

  private authorization(id: string) {
    return this.db.raw.prepare('SELECT project_id,target,allowed_operations_json,remote_ai_allowed,expires_at,revoked_at FROM authorization_scopes WHERE id=?').get(id) as { project_id: string; target: string; allowed_operations_json: string; remote_ai_allowed: number; expires_at: string | null; revoked_at: string | null };
  }
  private assertAuthorization(projectId: string, authorizationId: string): void {
    const project = this.db.getProject(projectId); if (!project) throw new AgentRuntimeError('AGENT_NOT_FOUND', 'Project not found', 404);
    const auth = this.authorization(authorizationId);
    if (!auth || auth.project_id !== projectId || auth.target !== project.target) throw new AgentRuntimeError('AGENT_FORBIDDEN', 'Authorization target does not match the project', 403);
    if (auth.revoked_at || (auth.expires_at && Date.parse(auth.expires_at) <= Date.now())) throw new AgentRuntimeError('AGENT_FORBIDDEN', 'Authorization is revoked or expired', 403);
    let operations: unknown; try { operations = JSON.parse(auth.allowed_operations_json); } catch { throw new AgentRuntimeError('AGENT_FORBIDDEN', 'Authorization operations are invalid', 403); }
    if (!Array.isArray(operations) || !operations.includes('execute-analyzer')) throw new AgentRuntimeError('AGENT_FORBIDDEN', 'Authorization does not allow execute-analyzer', 403);
  }

  async run(id: string, projectId: string): Promise<AgentSession> {
    const initial = this.get(id, projectId); this.assertAuthorization(projectId, initial.authorizationId);
    const owner = randomUUID(), leaseMs = this.options.leaseMs ?? 30_000, controller = new AbortController();
    if (!this.store.claim(id, projectId, owner, leaseMs)) throw new AgentRuntimeError('AGENT_CONFLICT', 'Agent session is not runnable', 409);
    let session = this.get(id, projectId); session.status = 'RUNNING';
    let leaseLost = false;
    const heartbeat = setInterval(() => { if (!this.store.renew(id, owner, leaseMs)) { leaseLost = true; controller.abort(); } }, Math.max(1, Math.floor(leaseMs / 3)));
    heartbeat.unref();
    try {
      for (const role of AGENT_ROLES) {
        if (leaseLost) throw new AgentRuntimeError('AGENT_CONFLICT', 'Agent session lease lost', 409);
        if (this.store.runs(id).some(run => run.role === role && run.status === 'SUCCEEDED')) continue;
        const run = this.store.startRun(id, role, session.revision, session.blackboard);
        try {
          const result = await this.complete(session, role, owner, controller.signal);
          this.settleBudget(session, role, owner, result);
          const output = actionOutput(result, role);
          const toolOutput = output.action === 'call-tool' ? await this.executeTool(session, run, output, controller.signal) : undefined;
          this.db.raw.exec('BEGIN IMMEDIATE');
          try {
            this.store.finishRun(run, { status: 'SUCCEEDED', output, providerId: result.providerId, model: result.model, ...(result.requestId !== undefined ? { requestId: result.requestId } : {}), ...(result.finishReason !== undefined ? { finishReason: result.finishReason } : {}), usage: result.usage, usageSource: result.usageSource, refusal: result.refusal, rawResponse: result.rawResponse, costUsd: result.costUsd, responseSha256: result.responseSha256 }, owner);
            if (role === 'reviewer') this.applyReview(session, run, output); else this.applyAction(session, run, output, toolOutput);
            session.revision++; session.updatedAt = new Date().toISOString();
            if (!this.store.save(session, session.revision - 1, session.status, undefined, owner)) throw new AgentRuntimeError('AGENT_CONFLICT', 'Agent session revision or lease conflict', 409);
            this.db.raw.exec('COMMIT');
          } catch (error) { try { this.db.raw.exec('ROLLBACK'); } catch { /* preserve original */ } throw error; }
        } catch (error) {
          this.store.finishRun(run, { status: 'FAILED', error: error instanceof Error ? error.message : 'Agent role failed' }, owner);
          throw error;
        }
      }
      this.assertIndependentReview(session);
      session = this.get(id, projectId); session.revision++;
      const status = session.checkpoint.reviewDecision === 'REJECT' ? 'REJECTED' : session.checkpoint.reviewDecision === 'INCONCLUSIVE' ? 'INCONCLUSIVE' : 'COMPLETED';
      if (!this.store.save(session, session.revision - 1, status, undefined, owner)) throw new AgentRuntimeError('AGENT_CONFLICT', 'Agent session revision or lease conflict', 409);
      return this.get(id, projectId);
    } catch (error) {
      const current = this.get(id, projectId);
      this.store.save({ ...current, revision: current.revision + 1 }, current.revision, 'FAILED', error instanceof Error ? error.message : 'Agent session failed', owner);
      throw error;
    } finally { clearInterval(heartbeat); this.store.release(id, owner); }
  }

  private async complete(session: AgentSession, role: AgentRole, owner: string, signal: AbortSignal): Promise<ModelResult> {
    const limits = session.checkpoint.limits as { maxCalls: number; maxTokens: number; maxCostUsd: number; maxTokensPerCall: number };
    if (session.budget.calls >= limits.maxCalls || session.budget.tokens + limits.maxTokensPerCall > limits.maxTokens || session.budget.costUsd >= limits.maxCostUsd) throw new AgentRuntimeError('AGENT_BUDGET', 'Agent model budget exhausted', 429);
    if (this.model.roleHasRemoteProvider && await this.model.roleHasRemoteProvider(ROLE_MODEL[role])) {
      const auth = this.authorization(session.authorizationId); let operations: string[] = [];
      try { operations = JSON.parse(auth.allowed_operations_json) as string[]; } catch { /* denied below */ }
      if (auth.remote_ai_allowed !== 1 || !operations.includes('network-access')) throw new AgentRuntimeError('AGENT_FORBIDDEN', 'Remote model use requires remoteAiAllowed and network-access', 403);
    }
    const expected = session.revision;
    session.budget = { calls: session.budget.calls + 1, tokens: session.budget.tokens + limits.maxTokensPerCall, costUsd: session.budget.costUsd };
    session.revision++;
    if (!this.store.saveBudget(session, expected, owner)) throw new AgentRuntimeError('AGENT_CONFLICT', 'Agent budget reservation lost its lease', 409);
    const prompt = redactSecrets(JSON.stringify({ goal: session.goal, role, blackboard: session.blackboard.slice(-100) })).slice(0, 48_000);
    const result = await this.model.complete({ role: ROLE_MODEL[role], taskId: session.id, system: 'You are a bounded reverse-engineering collaboration agent. Return only the requested JSON action. Model conclusions are INFERENCE, never VERIFIED.', prompt, schema: AGENT_ACTION_SCHEMA, maxTokens: limits.maxTokensPerCall, temperature: 0, signal });
    if (result.refusal) throw new AgentRuntimeError('AGENT_INVALID', 'Model refused the agent action', 502);
    return result;
  }

  private settleBudget(session: AgentSession, role: AgentRole, owner: string, result: ModelResult): void {
    const limits = session.checkpoint.limits as { maxTokens: number; maxCostUsd: number; maxTokensPerCall: number };
    session.budget.tokens = Math.max(0, session.budget.tokens - limits.maxTokensPerCall + result.usage.totalTokens);
    session.budget.costUsd += result.costUsd;
    const expected = session.revision; session.revision++;
    if (!this.store.saveBudget(session, expected, owner)) throw new AgentRuntimeError('AGENT_CONFLICT', 'Agent budget settlement lost its lease', 409);
    if (session.budget.tokens > limits.maxTokens || session.budget.costUsd > limits.maxCostUsd) throw new AgentRuntimeError('AGENT_BUDGET', 'Agent model budget exhausted', 429);
    void role;
  }

  private async executeTool(session: AgentSession, run: AgentRun, action: AgentAction, signal: AbortSignal): Promise<JsonObject> {
    if (!action.tool || !ROLE_TOOLS[run.role].includes(action.tool)) throw new AgentRuntimeError('AGENT_FORBIDDEN', `Role ${run.role} may not call ${action.tool ?? 'unknown tool'}`, 403);
    if (action.input && 'projectId' in action.input) throw new AgentRuntimeError('AGENT_FORBIDDEN', 'Tool input may not override the trusted project', 403);
    const definition = this.tools.get(action.tool); if (!definition) throw new AgentRuntimeError('AGENT_FORBIDDEN', 'Tool is not registered', 403);
    const auth = this.authorization(session.authorizationId); const operations = JSON.parse(auth.allowed_operations_json) as string[];
    for (const permission of definition.permissions) if (!operations.includes(PERMISSION_OPERATION[permission] ?? 'execute-analyzer')) throw new AgentRuntimeError('AGENT_FORBIDDEN', 'Authorization does not allow the tool operation', 403);
    const cwd = path.join(this.options.workspaceRoot, run.id); await mkdir(cwd, { recursive: true });
    return this.tools.invoke(action.tool, action.input ?? {}, { permissions: definition.permissions, budget: { timeoutMs: Math.min(definition.budget.timeoutMs, 120_000), maxDiskMB: Math.min(definition.budget.maxDiskMB, 256) }, cwd, workspaceRoot: this.options.workspaceRoot, taskId: run.id, projectId: session.projectId, signal });
  }

  private applyAction(session: AgentSession, run: AgentRun, action: AgentAction, output?: JsonObject): void {
    if (action.action === 'review') throw new AgentRuntimeError('AGENT_INVALID', 'Only reviewer may submit a review', 403);
    if (action.action === 'call-tool') {
      if (output === undefined) throw new AgentRuntimeError('AGENT_INVALID', 'Tool output is missing', 502);
      this.store.addToolCall(run, action.tool!, this.tools.get(action.tool!)!.version, action.input ?? {}, output, session.authorizationId, this.tools.get(action.tool!)!.permissions);
      session.blackboard.push({ id: randomUUID(), role: run.role, kind: 'EVIDENCE', summary: action.summary, payload: output, evidenceIds: action.evidenceIds ?? [], createdAt: new Date().toISOString() });
    } else session.blackboard.push({ id: randomUUID(), role: run.role, kind: 'INFERENCE', summary: action.summary, payload: { evidenceIds: action.evidenceIds ?? [] }, evidenceIds: action.evidenceIds ?? [], createdAt: new Date().toISOString() });
  }

  private applyReview(session: AgentSession, run: AgentRun, action: AgentAction): void {
    if (action.action !== 'review' || !action.decision) throw new AgentRuntimeError('AGENT_INVALID', 'Reviewer must return a review decision', 502);
    const target = [...this.store.runs(session.id)].reverse().find(item => item.role !== 'reviewer' && item.status === 'SUCCEEDED' && item.outputSha256);
    if (!target || target.id === run.id || target.outputSha256 === undefined) throw new AgentRuntimeError('AGENT_FORBIDDEN', 'Reviewer has no independent producer run to review', 403);
    const known = new Set(session.blackboard.map(entry => entry.id));
    if (action.decision === 'ACCEPT' && (!action.evidenceIds?.length || action.evidenceIds.some(id => !known.has(id)))) throw new AgentRuntimeError('AGENT_INVALID', 'ACCEPT requires evidence from the current blackboard', 502);
    if (action.decision === 'REJECT' && !action.findings?.length) throw new AgentRuntimeError('AGENT_INVALID', 'REJECT requires at least one finding', 502);
    this.store.addReview(session.id, run.id, target.id, target.outputSha256, action.decision, action.findings ?? [], action.evidenceIds ?? []);
    session.checkpoint = { ...session.checkpoint, reviewDecision: action.decision };
    session.blackboard.push({ id: randomUUID(), role: 'reviewer', kind: 'INFERENCE', summary: action.summary, payload: { decision: action.decision, findings: action.findings ?? [] }, evidenceIds: action.evidenceIds ?? [], createdAt: new Date().toISOString() });
  }

  private assertIndependentReview(session: AgentSession): void {
    const producer = [...this.store.runs(session.id)].reverse().find(run => run.role !== 'reviewer' && run.status === 'SUCCEEDED' && run.outputSha256);
    const review = this.store.reviews(session.id).find(item => item.targetRunId === producer?.id && item.targetSha256 === producer?.outputSha256 && item.reviewerRunId !== producer?.id);
    if (!producer || !review) throw new AgentRuntimeError('AGENT_FORBIDDEN', 'A valid independent review is required before completion', 403);
  }
}

function actionOutput(result: ModelResult, role: AgentRole): AgentAction {
  const action = result.parsed as AgentAction | undefined;
  if (!action || typeof action.summary !== 'string' || !['call-tool','conclude','review'].includes(action.action)) throw new AgentRuntimeError('AGENT_INVALID', 'Model returned an invalid agent action', 502);
  if (role === 'reviewer' ? action.action !== 'review' : action.action === 'review') throw new AgentRuntimeError('AGENT_INVALID', 'Agent action does not match its role', 502);
  return action;
}
