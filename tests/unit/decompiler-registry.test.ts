import { describe, expect, it } from 'vitest';
import { AngrBackend, DecompilerRegistry, GhidraBackend, type DecompilerBackend, type EngineRunRequest } from '@reverse/decompiler';

function fake(id: string, formats = ['ELF'], memory = 100): DecompilerBackend {
  return {
    descriptor: { id, name: id, kind: 'decompiler', license: 'test', capabilities: { formats, architectures: ['x86-64'], intermediateRepresentations: ['test'], outputFormats: ['test'], executesTarget: false, networkRequired: false, commercial: false, approximateMemoryMB: memory } },
    probe: async () => ({ available: true, version: '1.2.3', detail: 'fake test engine' }),
    run: async (_request: EngineRunRequest) => ({ status: 'completed', inputSha256: 'a'.repeat(64), payload: { ok: true }, limitations: [] }),
  };
}

describe('decompiler engine registry', () => {
  it('requires probing and selects by actual format, architecture and resource cost', async () => {
    const registry = new DecompilerRegistry(); registry.register(fake('large', ['ELF'], 2048)); registry.register(fake('small', ['ELF'], 128)); registry.register(fake('pe-only', ['PE'], 64));
    expect(registry.list().every(item => item.availability === 'UNAVAILABLE')).toBe(true);
    await registry.probe();
    expect(registry.select({ format: 'ELF', architecture: 'x86-64' }).id).toBe('small');
    const descriptor = registry.get('small'); descriptor.capabilities.formats.push('MACHO'); descriptor.verification = 'VERIFIED';
    expect(registry.get('small').capabilities.formats).toEqual(['ELF']); expect(registry.get('small').verification).toBe('UNVERIFIED');
    const request: EngineRunRequest = { kind: 'ghidra', context: {} };
    const currentProbe = (await registry.probe('small'))[0]!; const run = await registry.run('small', request);
    const evidenceText = JSON.stringify({ schemaVersion: 1, status: 'PASSED', engine: 'small', probe: currentProbe, result: run });
    expect(() => registry.verifyEvidence('small', evidenceText)).not.toThrow();
    expect(() => registry.verifyEvidence('small', JSON.stringify({ schemaVersion: 1, status: 'PASSED', engine: 'small', probe: currentProbe, result: { ...run, status: 'partial' } }))).toThrow(/does not match/);
    expect(() => registry.select({ format: 'Mach-O' })).toThrow(/No available engine/);
  });

  it('serializes heavy engine runs and preserves structured failures', async () => {
    const registry = new DecompilerRegistry(); let active = 0; let peak = 0;
    const backend = fake('serial');
    backend.run = async () => { active++; peak = Math.max(peak, active); await new Promise(resolve => setTimeout(resolve, 10)); active--; return { status: 'completed', inputSha256: 'a'.repeat(64), payload: {}, limitations: [] }; };
    registry.register(backend); await registry.probe();
    const request: EngineRunRequest = { kind: 'ghidra', context: {} };
    const results = await Promise.all([registry.run('serial', request), registry.run('serial', request), registry.run('serial', request)]);
    expect(results.every(result => result.status === 'completed')).toBe(true); expect(peak).toBe(1);
    const failing = new DecompilerRegistry(); const bad = fake('bad'); bad.run = async () => { throw new Error('engine exploded'); }; failing.register(bad); await failing.probe();
    expect(await failing.run('bad', request)).toMatchObject({ status: 'error', error: 'engine exploded' });
  });

  it('keeps class-based backends usable after registration', async () => {
    class ClassBackend implements DecompilerBackend {
      readonly descriptor = { id: 'class-based', name: 'Class backend', kind: 'decompiler' as const, license: 'test', capabilities: { formats: ['ELF'], architectures: ['x86-64'], intermediateRepresentations: ['test'], outputFormats: ['test'], executesTarget: false, networkRequired: false, commercial: false, approximateMemoryMB: 64 } };
      async probe() { return { available: true, version: '9.9.9', detail: 'class backend probe' }; }
      async run(_request: EngineRunRequest) { return { status: 'completed' as const, inputSha256: 'c'.repeat(64), payload: { ok: true }, limitations: [] }; }
    }
    const registry = new DecompilerRegistry(); registry.register(new ClassBackend());
    const [probe] = await registry.probe('class-based');
    expect(probe!.descriptor.availability).toBe('AVAILABLE'); expect(probe!.descriptor.version).toBe('9.9.9');
    const run = await registry.run('class-based', { kind: 'ghidra', context: {} });
    expect(run).toMatchObject({ status: 'completed', inputSha256: 'c'.repeat(64) });
    expect(registry.get('class-based').verification).toBe('UNVERIFIED');
  });

  it('allows only declared resource bounds to verify a partial run', async () => {
    const registry = new DecompilerRegistry();
    const bounded = fake('bounded'); bounded.run = async () => ({ status: 'partial', inputSha256: 'b'.repeat(64), payload: { paths: [] }, limitations: ['state budget reached'], boundedReasons: ['state-budget'] });
    registry.register(bounded); const [boundedProbe] = await registry.probe('bounded');
    const boundedRun = await registry.run('bounded', { kind: 'ghidra', context: {} });
    expect(boundedProbe!.descriptor.verification).toBe('UNVERIFIED');
    const descriptor = registry.verifyEvidence('bounded', JSON.stringify({ schemaVersion: 1, status: 'PASSED', engine: 'bounded', probe: boundedProbe, result: boundedRun }));
    expect(descriptor.verification).toBe('VERIFIED'); expect(descriptor.verificationBound).toEqual(['state-budget']);

    const unbounded = new DecompilerRegistry();
    const failing = fake('unbounded'); failing.run = async () => ({ status: 'partial', inputSha256: 'd'.repeat(64), payload: {}, limitations: ['no verified paths'] });
    unbounded.register(failing); const [probe] = await unbounded.probe('unbounded');
    const run = await unbounded.run('unbounded', { kind: 'ghidra', context: {} });
    expect(() => unbounded.verifyEvidence('unbounded', JSON.stringify({ schemaVersion: 1, status: 'PASSED', engine: 'unbounded', probe, result: run }))).toThrow(/does not match/);

    const forged = new DecompilerRegistry();
    const liar = fake('forged'); liar.run = async () => ({ status: 'partial', inputSha256: 'e'.repeat(64), payload: {}, limitations: ['native verification failed'], boundedReasons: ['native-verification'] });
    forged.register(liar); const [forgedProbe] = await forged.probe('forged');
    const forgedRun = await forged.run('forged', { kind: 'ghidra', context: {} });
    expect(() => forged.verifyEvidence('forged', JSON.stringify({ schemaVersion: 1, status: 'PASSED', engine: 'forged', probe: forgedProbe, result: forgedRun }))).toThrow(/does not match/);
  });

  it('keeps angr symbolic execution distinct from decompilation', async () => {
    const registry = new DecompilerRegistry(); const ghidra = new GhidraBackend(); const angr = new AngrBackend(); registry.register(ghidra); registry.register(angr);
    expect(registry.get('angr').kind).toBe('symbolic-execution');
    expect(registry.get('angr').capabilities.outputFormats).not.toContain('C-pseudocode');
    const angrDescriptor = registry.get('angr'); angrDescriptor.capabilities.outputFormats.push('C-pseudocode');
    expect(registry.get('angr').capabilities.outputFormats).not.toContain('C-pseudocode');
    const blocked = await angr.run({ kind: 'angr', analysis: { binaryPath: 'unused', target: {}, input: { source: 'stdin', sizeBytes: 1 }, authorized: false } });
    expect(blocked.status).toBe('blocked');
  });
});
