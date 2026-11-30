import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { canonical } from '@reverse/evidence';
import type { AgentAction, AgentBudget, AgentBudgetUsage, AgentReview, AgentRole, AgentRun, AgentSession, AgentSessionStatus, AgentToolCall, BlackboardEntry, CreateAgentSessionInput } from './types.js';

const DEFAULT_BUDGET: AgentBudget = { maxCalls: 10, maxTokens: 100_000, maxCostUsd: 5, maxTokensPerCall: 4096 };
const digest = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex');
const parse = <T>(value: string): T => JSON.parse(value) as T;

interface SessionRow { id: string; project_id: string; autopilot_task_id: string | null; goal: string; authorization_id: string; status: AgentSessionStatus; revision: number; blackboard_json: string; budget_json: string; checkpoint_json: string; error: string | null; created_at: string; updated_at: string }
interface RunRow { id: string; session_id: string; role: AgentRole; status: AgentRun['status']; attempt: number; input_revision: number; input_sha256: string; output_json: string | null; output_sha256: string | null; provider_id: string | null; model: string | null; request_id: string | null; finish_reason: string | null; usage_json: string | null; cost_usd: number; response_sha256: string | null; response_content: string | null; usage_source: string | null; refusal: number | null; error: string | null; started_at: string; ended_at: string | null }

function mapSession(row: SessionRow): AgentSession {
  return { id: row.id, projectId: row.project_id, ...(row.autopilot_task_id ? { autopilotTaskId: row.autopilot_task_id } : {}), goal: row.goal, authorizationId: row.authorization_id, status: row.status, revision: row.revision, blackboard: parse<BlackboardEntry[]>(row.blackboard_json), budget: parse<AgentBudgetUsage>(row.budget_json), checkpoint: parse(row.checkpoint_json), ...(row.error ? { error: row.error } : {}), createdAt: row.created_at, updatedAt: row.updated_at };
}
function mapRun(row: RunRow): AgentRun {
  return { id: row.id, sessionId: row.session_id, role: row.role, status: row.status, attempt: row.attempt, inputRevision: row.input_revision, inputSha256: row.input_sha256, ...(row.output_json ? { output: parse<AgentAction>(row.output_json) } : {}), ...(row.output_sha256 ? { outputSha256: row.output_sha256 } : {}), ...(row.provider_id ? { providerId: row.provider_id } : {}), ...(row.model ? { model: row.model } : {}), ...(row.request_id ? { requestId: row.request_id } : {}), ...(row.finish_reason ? { finishReason: row.finish_reason } : {}), ...(row.usage_json ? { usage: parse(row.usage_json) } : {}), ...(row.usage_source ? { usageSource: row.usage_source as NonNullable<AgentRun['usageSource']> } : {}), ...(row.refusal !== null ? { refusal: row.refusal === 1 } : {}), ...(row.response_content ? { rawResponse: row.response_content } : {}), costUsd: row.cost_usd, ...(row.response_sha256 ? { responseSha256: row.response_sha256 } : {}), ...(row.error ? { error: row.error } : {}), startedAt: row.started_at, ...(row.ended_at ? { endedAt: row.ended_at } : {}) };
}

export class AgentStore {
  constructor(private readonly raw: DatabaseSync) {}
  create(input: CreateAgentSessionInput): AgentSession {
    const now = new Date().toISOString();
    const limits: AgentBudget = { ...DEFAULT_BUDGET, ...input.budget };
    for (const [key, value] of Object.entries(limits)) if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid agent budget: ${key}`);
    const row: SessionRow = { id: randomUUID(), project_id: input.projectId, autopilot_task_id: input.autopilotTaskId ?? null, goal: input.goal, authorization_id: input.authorizationId, status: 'CREATED', revision: 1, blackboard_json: '[]', budget_json: JSON.stringify({ calls: 0, tokens: 0, costUsd: 0 }), checkpoint_json: JSON.stringify({ limits }), error: null, created_at: now, updated_at: now };
    this.raw.prepare(`INSERT INTO agent_sessions (id,project_id,autopilot_task_id,goal,authorization_id,status,revision,blackboard_json,budget_json,checkpoint_json,lease_owner,lease_expires_at,error,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,?,?)`).run(row.id,row.project_id,row.autopilot_task_id,row.goal,row.authorization_id,row.status,row.revision,row.blackboard_json,row.budget_json,row.checkpoint_json,now,now);
    return mapSession(row);
  }
  get(id: string, projectId: string): AgentSession | undefined {
    const row = this.raw.prepare('SELECT * FROM agent_sessions WHERE id=? AND project_id=?').get(id, projectId) as SessionRow | undefined;
    return row ? mapSession(row) : undefined;
  }
  list(projectId: string, limit = 100): AgentSession[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error('Agent session limit is invalid');
    return (this.raw.prepare('SELECT * FROM agent_sessions WHERE project_id=? ORDER BY created_at DESC LIMIT ?').all(projectId, limit) as unknown as SessionRow[]).map(mapSession);
  }
  claim(id: string, projectId: string, owner: string, leaseMs: number): boolean {
    const now = Date.now();
    const changed = this.raw.prepare(`UPDATE agent_sessions SET status='RUNNING',lease_owner=?,lease_expires_at=?,updated_at=?
      WHERE id=? AND project_id=? AND status IN ('CREATED','INTERRUPTED','FAILED') AND (lease_expires_at IS NULL OR lease_expires_at<=?)`)
      .run(owner,new Date(now+leaseMs).toISOString(),new Date(now).toISOString(),id,projectId,new Date(now).toISOString());
    return Number(changed.changes) === 1;
  }
  renew(id: string, owner: string, leaseMs: number): boolean {
    const changed = this.raw.prepare("UPDATE agent_sessions SET lease_expires_at=?,updated_at=? WHERE id=? AND lease_owner=? AND status='RUNNING' AND lease_expires_at>?").run(new Date(Date.now()+leaseMs).toISOString(),new Date().toISOString(),id,owner,new Date().toISOString());
    return Number(changed.changes) === 1;
  }
  release(id: string, owner: string): void { this.raw.prepare("UPDATE agent_sessions SET lease_owner=NULL,lease_expires_at=NULL,updated_at=? WHERE id=? AND lease_owner=?").run(new Date().toISOString(),id,owner); }
  save(session: AgentSession, expectedRevision: number, status: AgentSessionStatus = session.status, error?: string, owner?: string): boolean {
    const changed = this.raw.prepare(`UPDATE agent_sessions SET status=?,revision=?,blackboard_json=?,budget_json=?,checkpoint_json=?,error=?,updated_at=?
      WHERE id=? AND project_id=? AND revision=? AND (? IS NULL OR (lease_owner=? AND lease_expires_at>?))`)
      .run(status,session.revision,JSON.stringify(session.blackboard),JSON.stringify(session.budget),JSON.stringify(session.checkpoint),error??null,new Date().toISOString(),session.id,session.projectId,expectedRevision,owner??null,owner??null,new Date().toISOString());
    return Number(changed.changes) === 1;
  }
  saveBudget(session: AgentSession, expectedRevision: number, owner: string): boolean {
    const changed = this.raw.prepare(`UPDATE agent_sessions SET budget_json=?,revision=?,updated_at=? WHERE id=? AND project_id=? AND revision=? AND lease_owner=? AND lease_expires_at>?`)
      .run(JSON.stringify(session.budget),session.revision,new Date().toISOString(),session.id,session.projectId,expectedRevision,owner,new Date().toISOString());
    return Number(changed.changes) === 1;
  }
  runs(sessionId: string): AgentRun[] { return (this.raw.prepare('SELECT * FROM agent_runs_v2 WHERE session_id=? ORDER BY started_at').all(sessionId) as unknown as RunRow[]).map(mapRun); }
  startRun(sessionId: string, role: AgentRole, inputRevision: number, blackboard: BlackboardEntry[]): AgentRun {
    const id = randomUUID(), now = new Date().toISOString(), inputSha256 = digest(blackboard);
    const attempt = Number((this.raw.prepare('SELECT COUNT(*) n FROM agent_runs_v2 WHERE session_id=? AND role=? AND input_revision=?').get(sessionId,role,inputRevision) as {n:number}).n) + 1;
    const row: RunRow = { id,session_id:sessionId,role,status:'RUNNING',attempt,input_revision:inputRevision,input_sha256:inputSha256,output_json:null,output_sha256:null,provider_id:null,model:null,request_id:null,finish_reason:null,usage_json:null,cost_usd:0,response_sha256:null,response_content:null,usage_source:null,refusal:null,error:null,started_at:now,ended_at:null };
    this.raw.prepare(`INSERT INTO agent_runs_v2 (id,session_id,role,status,attempt,idempotency_key,input_revision,input_sha256,output_json,output_sha256,provider_id,model,request_id,finish_reason,usage_json,cost_usd,response_sha256,response_content,usage_source,refusal,error,started_at,ended_at)
      VALUES (?,?,?,'RUNNING',?,?,?,?,NULL,NULL,NULL,NULL,NULL,NULL,NULL,0,NULL,NULL,NULL,NULL,NULL,?,NULL)`).run(id,sessionId,role,attempt,`${sessionId}:${role}:${inputRevision}:${attempt}`,inputRevision,inputSha256,now);
    return mapRun(row);
  }
  finishRun(run: AgentRun, result: { status: AgentRun['status']; output?: AgentAction; providerId?: string; model?: string; requestId?: string; finishReason?: string; usage?: AgentRun['usage']; usageSource?: AgentRun['usageSource']; refusal?: boolean; rawResponse?: string; costUsd?: number; responseSha256?: string; error?: string }, owner?: string): void {
    this.raw.prepare(`UPDATE agent_runs_v2 SET status=?,output_json=?,output_sha256=?,provider_id=?,model=?,request_id=?,finish_reason=?,usage_json=?,cost_usd=?,response_sha256=?,response_content=?,usage_source=?,refusal=?,error=?,ended_at=? WHERE id=? AND (? IS NULL OR EXISTS (SELECT 1 FROM agent_sessions s WHERE s.id=agent_runs_v2.session_id AND s.lease_owner=? AND s.lease_expires_at>?))`)
      .run(result.status,result.output?JSON.stringify(result.output):null,result.output?digest(result.output):null,result.providerId??null,result.model??null,result.requestId??null,result.finishReason??null,result.usage?JSON.stringify(result.usage):null,result.costUsd??0,result.responseSha256??null,result.rawResponse??null,result.usageSource??null,result.refusal===undefined?null:result.refusal?1:0,result.error??null,new Date().toISOString(),run.id,owner??null,owner??null,new Date().toISOString());
  }
  toolCalls(sessionId: string): AgentToolCall[] {
    return (this.raw.prepare('SELECT * FROM agent_tool_calls WHERE session_id=? ORDER BY created_at').all(sessionId) as Record<string,unknown>[]).map(row => ({ id:String(row.id),runId:String(row.run_id),sessionId:String(row.session_id),toolName:String(row.tool_name),toolVersion:String(row.tool_version),status:row.status as AgentToolCall['status'],inputSha256:String(row.input_sha256),...(row.output_sha256?{outputSha256:String(row.output_sha256)}:{}),...(row.error?{error:String(row.error)}:{}),createdAt:String(row.created_at) }));
  }
  addToolCall(run: AgentRun, toolName: string, toolVersion: string, input: unknown, output: unknown, authorizationId: string, permissions: string[], error?: string): AgentToolCall {
    const id = randomUUID(), now = new Date().toISOString();
    this.raw.prepare(`INSERT INTO agent_tool_calls (id,run_id,session_id,tool_name,tool_version,input_json,input_sha256,output_json,output_sha256,status,authorization_id,permission_snapshot_json,idempotency_key,error,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,run.id,run.sessionId,toolName,toolVersion,JSON.stringify(input) ?? 'null',digest(input),output===undefined?null:JSON.stringify(output) ?? 'null',output===undefined?null:digest(output),error?'FAILED':'SUCCEEDED',authorizationId,JSON.stringify(permissions),`${run.id}:${toolName}`,error??null,now);
    return { id,runId:run.id,sessionId:run.sessionId,toolName,toolVersion,status:error?'FAILED':'SUCCEEDED',inputSha256:digest(input),...(output!==undefined?{outputSha256:digest(output)}:{}),...(error?{error}:{}),createdAt:now };
  }
  reviews(sessionId: string): AgentReview[] {
    return (this.raw.prepare('SELECT * FROM agent_reviews WHERE session_id=? ORDER BY created_at').all(sessionId) as Record<string,unknown>[]).map(row => ({ id:String(row.id),sessionId:String(row.session_id),reviewerRunId:String(row.reviewer_run_id),targetRunId:String(row.target_run_id),targetSha256:String(row.target_sha256),decision:row.decision as AgentReview['decision'],findings:parse<string[]>(String(row.findings_json)),evidenceIds:parse<string[]>(String(row.evidence_refs_json)),createdAt:String(row.created_at) }));
  }
  addReview(sessionId: string, reviewerRunId: string, targetRunId: string, targetSha256: string, decision: AgentReview['decision'], findings: string[], evidenceIds: string[]): AgentReview {
    const id = randomUUID(), now = new Date().toISOString();
    this.raw.prepare('INSERT INTO agent_reviews (id,session_id,reviewer_run_id,target_run_id,target_sha256,decision,findings_json,evidence_refs_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id,sessionId,reviewerRunId,targetRunId,targetSha256,decision,JSON.stringify(findings),JSON.stringify(evidenceIds),now);
    return { id,sessionId,reviewerRunId,targetRunId,targetSha256,decision,findings,evidenceIds,createdAt:now };
  }
  recover(now = new Date().toISOString()): void {
    this.raw.prepare("UPDATE agent_sessions SET status='INTERRUPTED',lease_owner=NULL,lease_expires_at=NULL,updated_at=? WHERE status='RUNNING' AND lease_expires_at<=?").run(now,now);
    this.raw.prepare("UPDATE agent_runs_v2 SET status='INTERRUPTED',error='Lease expired before completion',ended_at=? WHERE status='RUNNING'").run(now);
  }
}
