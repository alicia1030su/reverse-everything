import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DecompilerBackend, EngineDescriptor, EngineProbe, EngineRunRequest, EngineRunResult } from './types.js';

function deepFreeze<T>(value: T): T { if (value && typeof value === 'object') { for (const child of Object.values(value)) deepFreeze(child); Object.freeze(value); } return value; }

/**
 * Only explicit resource limits may support a bounded verification. Any other partial reason
 * (missing evidence, failed native check, truncated output) must remain unverified.
 */
const VERIFIABLE_BOUNDS = new Set(['state-budget', 'path-budget']);
function verifiableBounds(reasons: string[] | undefined): string[] | null {
  if (!reasons || reasons.length === 0) return null;
  return reasons.every(reason => VERIFIABLE_BOUNDS.has(reason)) ? [...new Set(reasons)] : null;
}

export class DecompilerRegistry {
  private readonly backends = new Map<string, DecompilerBackend>();
  private readonly probes = new Map<string, EngineProbe>();
  private readonly lastRuns = new Map<string, EngineRunResult>();
  private readonly generations = new Map<string, number>();
  private tail: Promise<unknown> = Promise.resolve();

  register(backend: DecompilerBackend): void {
    const id = backend.descriptor.id;
    if (this.backends.has(id)) throw new Error(`Engine already registered: ${id}`);
    // Keep the original instance: class backends expose probe/run on the prototype, so spreading
    // the object would silently drop them. Only the descriptor copy is frozen for tamper resistance.
    this.backends.set(id, Object.defineProperty(backend, 'descriptor', {
      value: deepFreeze(structuredClone(backend.descriptor)),
      enumerable: true,
      writable: false,
      configurable: false,
    }) as DecompilerBackend);
  }

  list(): EngineDescriptor[] { return [...this.backends.values()].map(backend => structuredClone(this.describe(backend))); }

  get(id: string): EngineDescriptor {
    const backend = this.backends.get(id); if (!backend) throw new Error(`Unknown engine: ${id}`);
    return structuredClone(this.describe(backend));
  }

  async probe(id?: string): Promise<EngineProbe[]> {
    const selected = id ? [this.require(id)] : [...this.backends.values()];
    return Promise.all(selected.map(async backend => {
      const result = await backend.probe(); const checkedAt = new Date().toISOString();
      const probe = { checkedAt, descriptor: { ...backend.descriptor, version: result.version ?? backend.descriptor.version ?? 'UNKNOWN', availability: result.available ? 'AVAILABLE' as const : 'UNAVAILABLE' as const, verification: result.available ? 'UNVERIFIED' as const : 'BLOCKED' as const, detail: result.detail } };
      this.probes.set(backend.descriptor.id, deepFreeze(probe)); this.lastRuns.delete(backend.descriptor.id); this.generations.set(backend.descriptor.id, (this.generations.get(backend.descriptor.id) ?? 0) + 1); return structuredClone(probe);
    }));
  }

  verifyEvidence(id: string, evidenceText: string): EngineDescriptor {
    const probe = this.probes.get(id); if (!probe || probe.descriptor.availability !== 'AVAILABLE') throw new Error('Engine must be available before verification');
    let value: { schemaVersion?: unknown; status?: unknown; engine?: unknown; probe?: { descriptor?: unknown }; result?: unknown } | null;
    try { value = JSON.parse(evidenceText) as typeof value; } catch { throw new Error('Verification evidence is not valid JSON'); }
    const lastRun = this.lastRuns.get(id);
    // The registry re-checks the bound itself: a backend cannot self-declare an arbitrary partial run as verifiable.
    const bounds = lastRun?.status === 'partial' ? verifiableBounds(lastRun.boundedReasons) : null;
    const acceptable = lastRun?.status === 'completed' || bounds !== null;
    if (!value || value.schemaVersion !== 1 || value.status !== 'PASSED' || value.engine !== id || !isDeepStrictEqual(value.probe?.descriptor, probe.descriptor) || !lastRun || !isDeepStrictEqual(value.result, lastRun) || !acceptable || !/^[a-f0-9]{64}$/.test(lastRun.inputSha256)) throw new Error('Verification evidence does not match the current probe and successful run');
    const evidenceSha256 = createHash('sha256').update(evidenceText).digest('hex');
    const bounded = bounds ? { verificationBound: bounds } : {};
    this.probes.set(id, deepFreeze({ checkedAt: probe.checkedAt, descriptor: { ...probe.descriptor, verification: 'VERIFIED', verificationEvidenceSha256: evidenceSha256, ...bounded } }));
    return structuredClone(this.probes.get(id)!.descriptor);
  }

  select(input: { format: string; architecture?: string; kind?: 'decompiler' | 'symbolic-execution' }): EngineDescriptor {
    const candidates = this.list().filter(item => item.availability === 'AVAILABLE' && (!input.kind || item.kind === input.kind) && item.capabilities.formats.some(format => format.toLowerCase() === input.format.toLowerCase()) && (!input.architecture || item.capabilities.architectures.includes(input.architecture)));
    if (!candidates.length) throw new Error(`No available engine supports ${input.format}${input.architecture ? `/${input.architecture}` : ''}`);
    return structuredClone(candidates.sort((a, b) => Number(b.verification === 'VERIFIED') - Number(a.verification === 'VERIFIED') || a.capabilities.approximateMemoryMB - b.capabilities.approximateMemoryMB)[0]!);
  }

  async run(id: string, request: EngineRunRequest): Promise<EngineRunResult> {
    const backend = this.require(id); const probe = this.probes.get(id) ?? (await this.probe(id))[0]!;
    if (probe.descriptor.availability !== 'AVAILABLE') throw new Error(`Engine unavailable: ${probe.descriptor.detail}`);
    const execute = async (): Promise<EngineRunResult> => {
      const startedAt = new Date().toISOString();
      try {
        const result = await backend.run(request);
        return { engine: id, runId: randomUUID(), kind: backend.descriptor.kind, startedAt, completedAt: new Date().toISOString(), ...result };
      } catch (error) {
        return { engine: id, runId: randomUUID(), kind: backend.descriptor.kind, status: 'error', startedAt, completedAt: new Date().toISOString(), inputSha256: '', payload: null, limitations: [], error: error instanceof Error ? error.message : String(error) };
      }
    };
    const generation = this.generations.get(id) ?? 0;
    const result = this.tail.then(execute, execute); this.tail = result.then(value => { if ((this.generations.get(id) ?? 0) === generation) this.lastRuns.set(id, deepFreeze(structuredClone(value))); }).catch(() => undefined); return result;
  }

  private require(id: string): DecompilerBackend { const backend = this.backends.get(id); if (!backend) throw new Error(`Unknown engine: ${id}`); return backend; }
  private describe(backend: DecompilerBackend): EngineDescriptor { return structuredClone(this.probes.get(backend.descriptor.id)?.descriptor ?? { ...backend.descriptor, version: backend.descriptor.version ?? 'UNKNOWN', availability: 'UNAVAILABLE', verification: 'BLOCKED', detail: 'Engine has not been probed' }); }
}
