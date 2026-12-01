import { describe, expect, it } from 'vitest';
import { assertFusionReport, fuseDecompilerResults, requireResolvedFunction, type EngineRunResult } from '@reverse/decompiler';
import { fusionSha256 } from '@reverse/decompiler';
import { ghidraMetadataToProgram, upgradeProgramIrToV2 } from '@reverse/program-ir';
import fixture from '../fixtures/program-ir/ghidra-metadata.json';

function result(id: string, mutate?: (program: ReturnType<typeof upgradeProgramIrToV2>) => void): EngineRunResult {
  const program = upgradeProgramIrToV2(ghidraMetadataToProgram(structuredClone(fixture) as never, id)); program.provenance = { inputSha256: 'a'.repeat(64), analyzer: 'fixture', analyzerVersion: '1', environment: 'test', generatedAt: '2026-01-01T00:00:00.000Z' }; mutate?.(program);
  return { engine: id, runId: id, kind: 'decompiler', status: 'completed', startedAt: '2026-01-01T00:00:00.000Z', completedAt: '2026-01-01T00:00:01.000Z', inputSha256: 'a'.repeat(64), payload: { programIr: program }, limitations: [] };
}

describe('multi-engine decompilation fusion', () => {
  it('preserves raw runs and resolves identical normalized fields with traceable evidence', () => {
    const report = fuseDecompilerResults([result('one'), result('two')]); assertFusionReport(report);
    expect(report.runs).toHaveLength(2); expect(report.functions.length).toBeGreaterThan(0);
    const fn = report.functions.find(item => item.entry === '0x101000')!;
    expect(fn.signature.status).toBe('ACCEPTED'); expect(fn.cfg.status).toBe('ACCEPTED'); expect(fn.expressions.status).toBe('ACCEPTED');
    expect(fn.signature.selected?.evidence[0]?.jsonPointer).toMatch(/^\/programIr\/functions\/\d+\/signature$/);
    expect(report.runs.every(run => run.payloadSha256.length === 64)).toBe(true);
  });

  it('does not use majority voting and retains conflicting signature candidates', () => {
    const report = fuseDecompilerResults([result('a'), result('b'), result('c', program => { program.functions[0]!.signature = 'uint64_t sum_bytes(uint8_t *data, uint32_t length)'; program.functions[0]!.returnType = 'uint64_t'; })]);
    const fn = report.functions.find(item => item.entry === '0x101000')!;
    expect(fn.signature.status).toBe('CONFLICT'); expect(fn.signature.selected).toBeUndefined(); expect(fn.signature.candidates).toHaveLength(3);
    expect(fn.diffs.some(diff => diff.field === 'signature')).toBe(true);
    expect(() => requireResolvedFunction(report, 'sum_bytes')).toThrow(/UNKNOWN_SEMANTICS/);
  });

  it('rejects cross-input fusion, duplicate runs and dangling evidence', () => {
    expect(() => fuseDecompilerResults([result('a'), { ...result('b'), inputSha256: 'b'.repeat(64) }])).toThrow(/different/);
    expect(() => fuseDecompilerResults([result('a'), result('a')])).toThrow(/Duplicate/);
    const report = fuseDecompilerResults([result('a')]); report.functions[0]!.signature.candidates[0]!.evidence[0]!.jsonPointer = '/programIr/functions/999/signature';
    expect(() => assertFusionReport(report)).toThrow(/does not resolve/);
    const wrongFunction = fuseDecompilerResults([result('wrong-function')]); wrongFunction.functions[0]!.signature.candidates[0]!.evidence[0]!.jsonPointer = '/programIr/functions/1/signature';
    expect(() => assertFusionReport(wrongFunction)).toThrow(/does not support/);
  });

  it('fails closed on unavailable P-Code, forged selections and mismatched provenance', () => {
    const report = fuseDecompilerResults([result('unknown-pcode', program => { program.instructions[0]!.pcodeStatus = 'unavailable'; program.instructions[0]!.pcode = undefined; })]);
    expect(report.functions.find(item => item.entry === '0x101000')!.expressions.status).toBe('UNKNOWN');
    const valid = fuseDecompilerResults([result('valid')]); const signature = valid.functions[0]!.signature;
    signature.selected = { ...signature.selected!, value: { raw: 'FORGED', canonical: 'FORGED' } };
    expect(() => assertFusionReport(valid)).toThrow(/does not match/);
    expect(() => fuseDecompilerResults([result('bad-provenance', program => { program.provenance = { inputSha256: 'b'.repeat(64) }; })])).toThrow(/provenance/);
    const tampered = fuseDecompilerResults([result('tampered')]); const payload = tampered.runs[0]!.payload as { programIr: { provenance: { inputSha256: string } } }; payload.programIr.provenance.inputSha256 = 'b'.repeat(64); tampered.runs[0]!.payloadSha256 = fusionSha256(tampered.runs[0]!.payload);
    expect(() => assertFusionReport(tampered)).toThrow(/provenance/);
    const emptyEvidence = fuseDecompilerResults([result('empty-evidence')]); emptyEvidence.functions[0]!.signature.candidates[0]!.evidence = [];
    expect(() => assertFusionReport(emptyEvidence)).toThrow(/Invalid fusion candidate/);
  });

  it('keeps pseudocode differences instead of selecting the longest output', () => {
    const report = fuseDecompilerResults([result('short', program => { program.functions[0]!.pseudocode = 'int f(){return 1;}'; }), result('long', program => { program.functions[0]!.pseudocode = 'int f(){ /* much longer */ return 1; }'; })]);
    const fn = report.functions.find(item => item.entry === '0x101000')!;
    expect(fn.pseudocode.status).toBe('CONFLICT'); expect(fn.pseudocode.candidates).toHaveLength(2);
  });
});
