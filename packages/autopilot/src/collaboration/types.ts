import type { JsonObject } from '@reverse/contracts';
import type { ModelRequest, ModelResult, ModelRole } from '../providers.js';

export const AGENT_ROLES = ['planner', 'analyst', 'experimenter', 'reconstructor', 'reviewer'] as const;
export type AgentRole = typeof AGENT_ROLES[number];
export type AgentSessionStatus = 'CREATED' | 'RUNNING' | 'COMPLETED' | 'REJECTED' | 'INCONCLUSIVE' | 'FAILED' | 'INTERRUPTED';
export type AgentRunStatus = 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
export type ReviewDecision = 'ACCEPT' | 'REJECT' | 'INCONCLUSIVE';

export interface AgentBudget { maxCalls: number; maxTokens: number; maxCostUsd: number; maxTokensPerCall: number }
export interface AgentBudgetUsage { calls: number; tokens: number; costUsd: number }
export interface BlackboardEntry { id: string; role: AgentRole; kind: 'EVIDENCE' | 'INFERENCE' | 'UNKNOWN'; summary: string; payload: JsonObject; evidenceIds: string[]; createdAt: string }
export interface AgentAction {
  action: 'call-tool' | 'conclude' | 'review';
  summary: string;
  tool?: string;
  input?: JsonObject;
  decision?: ReviewDecision;
  findings?: string[];
  evidenceIds?: string[];
}
export interface CreateAgentSessionInput { projectId: string; autopilotTaskId?: string; goal: string; authorizationId: string; budget?: Partial<AgentBudget> }
export interface AgentSession { id: string; projectId: string; autopilotTaskId?: string; goal: string; authorizationId: string; status: AgentSessionStatus; revision: number; blackboard: BlackboardEntry[]; budget: AgentBudgetUsage; checkpoint: JsonObject; error?: string; createdAt: string; updatedAt: string }
export interface AgentToolCall { id: string; runId: string; sessionId: string; toolName: string; toolVersion: string; status: 'SUCCEEDED' | 'FAILED'; inputSha256: string; outputSha256?: string; error?: string; createdAt: string }
export interface AgentReview { id: string; sessionId: string; reviewerRunId: string; targetRunId: string; targetSha256: string; decision: ReviewDecision; findings: string[]; evidenceIds: string[]; createdAt: string }
export interface AgentRun { id: string; sessionId: string; role: AgentRole; status: AgentRunStatus; attempt: number; inputRevision: number; inputSha256: string; output?: AgentAction; outputSha256?: string; providerId?: string; model?: string; requestId?: string; finishReason?: string; usage?: { promptTokens: number; completionTokens: number; totalTokens: number }; usageSource?: 'provider' | 'estimated'; refusal?: boolean; rawResponse?: string; costUsd: number; responseSha256?: string; error?: string; startedAt: string; endedAt?: string }
export interface AgentCompletionPort { complete(request: ModelRequest): Promise<ModelResult>; roleHasRemoteProvider?(role: ModelRole): boolean | Promise<boolean> }
