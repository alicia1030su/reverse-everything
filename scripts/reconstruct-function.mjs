#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { reconstructFunction, buildEvidence, sha256 } from '../packages/reconstruction/dist/index.js';
import { ModelProviderService } from '../packages/autopilot/dist/providers.js';

const args = process.argv.slice(2);
const value = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const required = name => { const result = value(name); if (!result) throw new Error(`${name} is required`); return result; };
const programIr = JSON.parse(await readFile(required('--program-ir'), 'utf8'));
const contract = JSON.parse(await readFile(required('--contract'), 'utf8'));
const hiddenTests = JSON.parse(await readFile(required('--tests'), 'utf8'));
const outputDir = path.resolve(required('--output'));
const candidatePath = value('--candidate');
const maxAttempts = Number(value('--max-attempts') ?? 4);
let generate;
if (candidatePath) {
  const source = await readFile(candidatePath, 'utf8');
  generate = async () => ({ source, notes: ['deterministic candidate supplied by caller'], generationMode: 'deterministic' });
} else {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('OPENAI_API_KEY is not set');
  const secrets = new Map([['reconstruction-key', apiKey]]);
  const service = new ModelProviderService({ secretStore: { get: async ref => secrets.get(ref) ?? null, set: async (ref, value) => { secrets.set(ref, value); }, delete: async ref => { secrets.delete(ref); }, has: async ref => secrets.has(ref) }, providers: [{ id: 'function-reconstruction', name: 'Function reconstruction', kind: 'openai-compatible', baseUrl: process.env.REAL_MODEL_BASE_URL ?? 'https://api.openai.com/v1', model: process.env.REAL_MODEL_NAME ?? 'gpt-4o-mini', apiKeyRef: 'reconstruction-key', enabled: true, priority: 1, roles: ['code'], capabilities: { chat: true, stream: false, tools: false, structuredOutput: true, vision: false }, limits: { timeoutMs: 600_000, retries: 1, rateLimitPerMinute: 30, maxTokensPerRequest: 8192, maxTokensPerTask: 262_144, maxCostUsdPerTask: 10 }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }] });
  const { buildPrompt } = await import('../packages/reconstruction/dist/index.js');
  const evidence = buildEvidence(programIr, contract);
  generate = async request => {
    const prompt = buildPrompt(request);
    await writeFile(path.join(outputDir, `attempt-${String(request.attempt).padStart(4, '0')}`, 'prompt.txt'), prompt).catch(() => {});
    const result = await service.complete({ role: 'code', taskId: 'function-reconstruction', requiredCapabilities: ['structuredOutput'], maxTokens: 8192, system: 'Return only standalone C source and concise evidence-based notes. Never access hidden tests or the original implementation.', prompt, schema: { type: 'object', properties: { source: { type: 'string', minLength: 1 }, notes: { type: 'array', items: { type: 'string' } } }, required: ['source', 'notes'], additionalProperties: false } });
    if (!result.requestId || result.finishReason !== 'stop' || result.usageSource !== 'provider' || result.refusal || !result.parsed || typeof result.parsed.source !== 'string') throw new Error('MODEL_ERROR: incomplete provider response evidence');
    return { source: result.parsed.source, notes: result.parsed.notes ?? [], requestId: result.requestId, responseSha256: result.responseSha256, usage: result.usage, providerId: result.providerId, model: result.model, finishReason: result.finishReason, refusal: result.refusal, rawResponse: result.rawResponse, generationMode: 'model' };
  };
}
const report = await reconstructFunction({ programIr, contract, hiddenTests, originalPath: required('--original'), outputDir, maxAttempts, generate });
console.log(JSON.stringify({ status: report.status, attempts: report.attempts.length, report: path.join(outputDir, 'report.json'), reportSha256: sha256(JSON.stringify(report)) }, null, 2));
if (report.status !== 'SAMPLE_EQUIVALENT') process.exitCode = 1;
