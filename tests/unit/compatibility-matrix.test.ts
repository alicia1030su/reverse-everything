import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { validateCompatibilityMatrix, type CompatibilityMatrix } from '@reverse/contracts';

async function fixture(): Promise<CompatibilityMatrix> { return JSON.parse(await readFile('docs/api/compatibility-v0.0.10.json', 'utf8')) as CompatibilityMatrix; }

describe('compatibility evidence matrix', () => {
  it('accepts the honest development matrix without invented VERIFIED claims', async () => {
    const matrix = await fixture();
    expect(validateCompatibilityMatrix(matrix)).toEqual([]);
    expect(matrix.summary.VERIFIED).toBe(0);
    expect(matrix.summary.BLOCKED).toBe(3);
    // A case that was not run must say "unknown" explicitly, not carry an all-zero digest.
    expect(matrix.cases.every(item => item.subject.sha256 === null)).toBe(true);
  });

  it('rejects an all-zero subject hash even for a non-VERIFIED case', async () => {
    const matrix = await fixture();
    matrix.cases[0]!.subject.sha256 = '0'.repeat(64);
    expect(validateCompatibilityMatrix(matrix).join(' ')).toMatch(/placeholder/i);
  });

  it('rejects VERIFIED without required checks, evidence and current provenance', async () => {
    const matrix = await fixture();
    matrix.cases[0]!.status = 'VERIFIED';
    expect(validateCompatibilityMatrix(matrix).join(' ')).toMatch(/VERIFIED requires/);
    const wrongCommit = structuredClone(matrix); wrongCommit.cases[0]!.status = 'UNVERIFIED'; wrongCommit.cases[0]!.provenance.commit = 'a'.repeat(40);
    expect(validateCompatibilityMatrix(wrongCommit).join(' ')).toMatch(/bound to another build/);
  });

  it('rejects unsafe evidence paths, hash mismatches in shape and summary drift', async () => {
    const matrix = await fixture();
    matrix.cases[0]!.checks[0]!.evidence = [{ path: '../secret', sha256: 'a'.repeat(64), kind: 'log' }];
    expect(validateCompatibilityMatrix(matrix).join(' ')).toMatch(/invalid evidence/);
    const summary = await fixture(); summary.summary.UNVERIFIED = 99;
    expect(validateCompatibilityMatrix(summary).join(' ')).toMatch(/summary.UNVERIFIED/);
  });

  it('distinguishes signed, unsigned and invalid signature evidence', async () => {
    const matrix = await fixture();
    matrix.cases[0]!.signature = { status: 'SIGNED_AND_VALID', verificationStatus: 'UNVERIFIED', evidence: [] };
    expect(validateCompatibilityMatrix(matrix).join(' ')).toMatch(/SIGNED_AND_VALID requires/);
    const invalid = await fixture(); invalid.cases[0]!.signature = { status: 'INVALID', verificationStatus: 'VERIFIED', evidence: [] };
    expect(validateCompatibilityMatrix(invalid).join(' ')).toMatch(/INVALID requires/);
    const wrongKind = await fixture(); wrongKind.cases[0]!.signature = { status: 'INVALID', verificationStatus: 'VERIFIED', evidence: [{ path: 'artifacts/compatibility/fake.log', sha256: 'a'.repeat(64), kind: 'log' }] };
    expect(validateCompatibilityMatrix(wrongKind).join(' ')).toMatch(/signature evidence is invalid/);
  });
});
