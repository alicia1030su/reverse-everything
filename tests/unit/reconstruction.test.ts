import { describe, expect, it } from 'vitest';
import { assertCandidateSource, assertContract, assertHiddenTests, buildEvidence, normalizeSource, publicContract, sanitizeCompilerDiagnostics, sha256 } from '@reverse/reconstruction';
import { ghidraMetadataToProgram, upgradeProgramIrToV2 } from '@reverse/program-ir';
import fixture from '../fixtures/program-ir/ghidra-metadata.json';

const contract = {
  schemaVersion: 1 as const, symbolName: 'sum_bytes', cSignature: 'uint8_t sum_bytes(uint8_t *data, uint32_t length)', returnType: 'uint8_t',
  parameters: [{ name: 'data', cType: 'uint8_t *', direction: 'in' as const, description: 'input bytes' }, { name: 'length', cType: 'uint32_t', direction: 'in' as const, description: 'input length' }],
  outputCapacity: 16, observedBehavior: ['returns byte sum'], externalDependencies: [], adapterSource: '#include <stdint.h>\n#include <stddef.h>\nsize_t re_contract_invoke(const unsigned char *input,size_t length,unsigned char *output,size_t capacity){(void)capacity;uint32_t n=0;for(size_t i=0;i<4;i++)n|=(uint32_t)input[i]<<(8*i);uint8_t sum=0;for(uint32_t i=0;i<n;i++)sum+=(uint8_t)input[4+i];output[0]=sum;return 1;}',
};

describe('function reconstruction contracts', () => {
  it('normalizes source and keeps verifier adapter out of model context', () => {
    expect(normalizeSource('```c\nint x;\n```')).toBe('int x;\n');
    expect(JSON.stringify(publicContract(contract))).not.toContain('re_contract_invoke');
    expect(sha256('abc')).toHaveLength(64);
  });
  it('builds evidence from the existing Program IR v2 without hidden vectors', () => {
    const program = upgradeProgramIrToV2(ghidraMetadataToProgram(fixture as never, 'reconstruction-test'));
    const evidence = buildEvidence(program, contract) as Record<string, unknown>;
    expect(evidence).toHaveProperty('summary');
    expect(evidence).toHaveProperty('memoryAccesses');
    expect(evidence).toHaveProperty('callEffects');
    expect(JSON.stringify(evidence)).not.toContain('outputHex');
  });
  it('rejects preprocessing and symbol-aliasing bypasses', () => {
    expect(() => assertCandidateSource('int x; \\\nint y;')).toThrow(/line splicing/);
    expect(() => assertCandidateSource('#/**/pragma weak sum_bytes = sum_bytes_impl')).toThrow(/pragma/);
    expect(() => assertCandidateSource('__attribute__((alias("sum_bytes_impl")))')).toThrow(/aliasing/);
    expect(() => assertCandidateSource('int sum_bytes(int x){return x;}')).not.toThrow();
  });
  it('returns only structured candidate diagnostics across the model boundary', () => {
    const raw = 'In file included from /etc/passwd:1:\n/etc/passwd: In function ‘secret’:\n/etc/passwd:1:1: error: hidden\ncandidate.c:4:2: error: expected expression\n   42\ncandidate.c:5:1: warning: ignored\n';
    const safe = sanitizeCompilerDiagnostics(raw);
    expect(safe).toContain('candidate.c:4:2: error: expected expression');
    expect(safe).not.toContain('/etc/passwd');
    expect(safe).not.toContain('hidden');
    expect(safe).not.toContain('warning');
  });
  it('fails closed on missing P-Code and malformed hidden vectors', () => {
    const program = upgradeProgramIrToV2(ghidraMetadataToProgram(fixture as never, 'reconstruction-test'));
    program.instructions[0]!.pcodeStatus = 'unavailable';
    expect(() => buildEvidence(program, contract)).toThrow(/unavailable P-Code/);
    expect(() => assertHiddenTests([{ id: '../bad', inputHex: '00', outputHex: '01' }])).toThrow();
    expect(() => assertContract({ ...contract, outputCapacity: 0 })).toThrow();
  });
});
