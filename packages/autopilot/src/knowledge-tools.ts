import type { JsonObject } from '@reverse/contracts';
import { KnowledgeStore, KnowledgeStoreError, type KnowledgeInput, type KnowledgeKind } from '@reverse/knowledge';
import { AutopilotError, type ToolDefinition } from './types.js';
import type { ToolRegistry } from './tools.js';

const short = { type: 'string', minLength: 1, maxLength: 512 };
const sha = { type: 'string', pattern: '^[0-9a-f]{64}$' };
const objectSchema = (properties: JsonObject, required: string[]): JsonObject => ({ type: 'object', properties, required, additionalProperties: false });
const output = { type: 'object', additionalProperties: true };
const kinds = ['function-semantic', 'protocol-fact', 'tool-recipe', 'failure-mode', 'compatibility-result'];

function definition(name: string, description: string, inputSchema: JsonObject, permissions: string[]): ToolDefinition {
  return { name, description, inputSchema, outputSchema: output, platforms: ['Web', 'Windows', 'macOS', 'Linux'], formats: ['JSON'], permissions, environment: 'isolated-local', budget: { timeoutMs: 30_000, maxDiskMB: 16 }, version: '1.0.0', available: true, verification: 'IMPLEMENTED', source: '@reverse/knowledge' };
}

function call<T>(operation: () => T): T {
  try { return operation(); }
  catch (error) {
    if (error instanceof KnowledgeStoreError) throw new AutopilotError(error.message, error.code, error.status);
    throw error;
  }
}

export function registerKnowledgeTools(registry: ToolRegistry, store: KnowledgeStore): void {
  registry.register(definition('knowledge:search', 'Search evidence-bound long-term knowledge inside the current project only', objectSchema({
    query: { type: 'string', minLength: 1, maxLength: 200 },
    limit: { type: 'number', minimum: 1, maximum: 100 },
    kind: { type: 'string', enum: kinds },
  }, ['query']), ['read-task-artifacts']), (input, context) => {
    const result = call(() => store.search({ projectId: context.projectId, query: String(input.query), limit: input.limit === undefined ? 10 : Number(input.limit), ...(input.kind !== undefined ? { kind: input.kind as KnowledgeKind } : {}) }));
    return { items: result.items, query: result.query, limit: result.limit };
  });

  registry.register(definition('knowledge:remember', 'Store evidence-bound knowledge under the current project and an explicit authorization scope', objectSchema({
    sourceTaskId: short, authorizationId: short, title: { type: 'string', minLength: 1, maxLength: 300 },
    content: { type: 'string', minLength: 1, maxLength: 32768 }, kind: { type: 'string', enum: kinds },
    tags: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 80 }, maxItems: 64 },
    evidenceIds: { type: 'array', items: short, minItems: 1, maxItems: 256 }, evidenceSha256: sha,
    kindEvidence: { type: 'string', enum: ['EVIDENCE', 'INFERENCE', 'UNKNOWN'] },
    expiresAt: { type: 'string', minLength: 1, maxLength: 40 },
  }, ['sourceTaskId', 'authorizationId', 'title', 'content', 'kind', 'tags', 'evidenceIds', 'evidenceSha256', 'kindEvidence']), ['read-task-artifacts', 'write-task-artifacts']), (input, context) => {
    const value = { ...input, projectId: context.projectId } as unknown as KnowledgeInput;
    return { item: call(() => store.create(value)) };
  });
}
