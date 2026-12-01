import { describe, expect, it } from 'vitest';
import { ghidraMetadataToProgram, upgradeProgramIrToV3 } from '@reverse/program-ir';
import { codeSkeleton, compareStructure, refineProgram, renameIdentifiers, sanitizeIdentifier, tokenize, unsupportedConstructs, type RefinementOptions } from '@reverse/refinement';
import fixture from '../fixtures/program-ir/ghidra-metadata.json';

const program = () => upgradeProgramIrToV3(ghidraMetadataToProgram(structuredClone(fixture) as never, 'refinement-test'));

describe('semantic code refinement', () => {
  it('keeps pseudocode behavior identical while renaming identifiers', async () => {
    const report = await refineProgram({ programIr: program() });
    const sum = report.functions.find(item => item.originalName === 'sum_bytes')!;
    expect(sum.pseudocodeBefore).toBeTruthy(); expect(sum.pseudocodeAfter).toBeTruthy();
    const body = sum.pseudocodeAfter!.split('\n').pop()!;
    const allowed = new Map(report.appliedRenames.filter(item => item.functionId === sum.functionId).map(item => [item.from, item.to] as [string, string]));
    expect(compareStructure(sum.pseudocodeBefore!, body, allowed)).toEqual([]);
    expect(body).toMatch(/inputData/);
    expect(sum.pseudocodeSha256Before).toHaveLength(64); expect(sum.pseudocodeSha256After).toHaveLength(64);
    expect(report.appliedRenames.some(item => item.from === 'data' && item.to === 'inputData' && item.scope === 'variable')).toBe(true);
  });

  it('preserves names when evidence does not establish a role', async () => {
    const report = await refineProgram({ programIr: program() });
    const sum = report.functions.find(item => item.originalName === 'sum_bytes')!;
    expect(sum.refinedName.name).toBeNull(); expect(sum.refinedName.confidence).toBe('UNKNOWN');
    expect(sum.variables.find(item => item.originalName === 'sum')!.refined.name).toBeNull();
    expect(report.functions.find(item => item.originalName === 'main')!.refinedName.name).toBeNull();
  });

  it('never renames into reserved words or invalid identifiers', () => {
    expect(sanitizeIdentifier('for')).toBeNull(); expect(sanitizeIdentifier('int')).toBeNull(); expect(sanitizeIdentifier('123abc')).toBeNull();
    expect(sanitizeIdentifier('calculate total price')).toBe('calculateTotalPrice');
  });

  it('never renames structure members, preprocessor symbols or literals', () => {
    const source = 'int f(int data){ struct S s; s.data = data; const char *t = "data"; return s.data + data; }';
    const outcome = renameIdentifiers(source, new Map([['data', 'inputData']]));
    expect(outcome.text).toBe('int f(int inputData){ struct S s; s.data = inputData; const char *t = "data"; return s.data + inputData; }');
    expect(outcome.skipped.map(item => item.identifier)).toContain('data');
    const macro = renameIdentifiers('#define data(x) ((x)+1)\nint f(int data){ return data; }', new Map([['data', 'inputData']]));
    // When a name is both a macro and a parameter it is left alone: renaming one use site without
    // the directive would silently change meaning.
    expect(macro.text).toContain('#define data(x)');
    expect(macro.text).toContain('int f(int data){ return data; }');
    expect(macro.applied.size).toBe(0);
    // `->` must be a single operator token, otherwise pointer member access is renamed too.
    const arrow = renameIdentifiers('int f(struct S *p){ return p->data; }', new Map([['data', 'inputData']]));
    expect(arrow.text).toBe('int f(struct S *p){ return p->data; }');
    expect(arrow.applied.has('data')).toBe(false);
    // A macro owns its name: renaming the call site without the directive would break compilation.
    const macroCall = renameIdentifiers('#define data(x) ((x)+1)\nint f(uint8_t *data){ return data(1) + data[0]; }', new Map([['data', 'inputData']]));
    expect(macroCall.text).toContain('#define data(x)');
    expect(macroCall.text).toContain('return data(1) + data[0];');
    expect(macroCall.skipped[0]?.reason).toMatch(/macro/);
    // Struct tags live in a separate C namespace and must never follow a variable rename.
    const tagged = renameIdentifiers('int f(uint8_t *data){ struct data *p = (struct data *)data; return 0; }', new Map([['data', 'inputData']]));
    expect(tagged.text).toContain('struct data *p');
    expect(tagged.text).toContain('(struct data *)inputData');
    // Indented directives are still directives.
    const indented = renameIdentifiers('  #define keep(x) (x)\nint f(int keep){ return keep; }', new Map([['keep', 'renamed']]));
    expect(indented.text).toContain('  #define keep(x)');
    expect(indented.text).toContain('int f(int keep)');
    // A comment may precede the directive on its own line; the directive is still protected.
    const commented = renameIdentifiers('int f(int *data) {\n/* note */ #define data(x) ((x)+1)\n return data(1);\n}', new Map([['data', 'inputData']]));
    expect(commented.text).toContain('#define data(x)');
    expect(commented.text).toContain('return data(1);');
    // Fields and enumerators declared inside a compound type body keep their names.
    const compound = renameIdentifiers('int f(uint8_t *data,uint32_t length){ struct hdr { uint32_t length; } h; return h.length + data[length]; }', new Map([['data', 'inputData'], ['length', 'size']]));
    expect(compound.text).toContain('struct hdr { uint32_t length; }');
    expect(compound.text).toContain('h.length + inputData[size]');
  });

  it('treats numeric suffixes, exponents and hex floats as single literals', () => {
    expect(tokenize('10u').map(token => `${token.kind}:${token.text}`)).toEqual(['number:10u']);
    expect(tokenize('0x10L')[0]).toEqual({ kind: 'number', text: '0x10L' });
    expect(tokenize('1.0e-3f')[0]).toEqual({ kind: 'number', text: '1.0e-3f' });
    expect(tokenize('0x1p3')[0]).toEqual({ kind: 'number', text: '0x1p3' });
    expect(tokenize('1.')[0]).toEqual({ kind: 'number', text: '1.' });
    expect(tokenize('a = "b"; c = \'d\'; // e\n').filter(token => token.kind === 'comment')).toHaveLength(1);
  });

  it('neutralizes comment content instead of letting it escape the block', async () => {
    const injected = program();
    injected.variables.find(item => item.name === 'data')!.dataType = 'uint8_t *bogus */ int pwned(void){return 42;} /*';
    const report = await refineProgram({ programIr: injected });
    const sum = report.functions.find(item => item.originalName === 'sum_bytes')!;
    // The hostile type text is neutralized inside the header comment: the emitted code body is untouched.
    expect(sum.pseudocodeAfter).toContain('* /');
    const code = sum.pseudocodeAfter!.split('\n').filter(line => !line.trimStart().startsWith('*') && !line.includes('/*')).at(-1)!;
    expect(code).not.toContain('pwned');
    expect(code.startsWith('uint8_t sum_bytes(')).toBe(true);
  });

  it('refuses a rename that would shadow an identifier used by the body', async () => {
    const shadowed = program();
    shadowed.functions[0]!.pseudocode = 'uint8_t sum_bytes(uint8_t *data,uint32_t length){ uint8_t inputData = 0; return inputData; }';
    const report = await refineProgram({ programIr: shadowed });
    const body = report.functions.find(item => item.originalName === 'sum_bytes')!.pseudocodeAfter!.split('\n').pop()!;
    expect(body).toContain('uint8_t *data');
    expect(body).toContain('uint8_t inputData = 0');
    expect(report.skippedRenames.some(item => item.identifier === 'data' && /collides in scope/.test(item.reason))).toBe(true);
  });

  it('keeps call sites consistent and never renames main', async () => {
    const model = { propose: async (request: { signature: string }) => request.signature.includes('sum_bytes') ? { functionName: 'sumArray' } : {} };
    const report = await refineProgram({ programIr: program(), model });
    const sum = report.functions.find(item => item.originalName === 'sum_bytes')!;
    const main = report.functions.find(item => item.originalName === 'main')!;
    expect(sum.pseudocodeAfter!.split('\n').pop()).toContain('sumArray');
    expect(main.pseudocodeAfter!.split('\n').pop()).toContain('sumArray');
    const mainModel = await refineProgram({ programIr: program(), model: { propose: async () => ({ functionName: 'entryPoint' }) } });
    expect(mainModel.functions.find(item => item.originalName === 'main')!.refinedName.name).toBeNull();
    // Declaration order must not matter: the call site is rewritten from the global plan.
    const reversed = program(); reversed.functions.reverse();
    reversed.functions[0]!.pseudocode = 'int main() { return sum_bytes("abc",3); }';
    const ordered = await refineProgram({ programIr: reversed, model });
    expect(ordered.functions.find(item => item.originalName === 'main')!.pseudocodeAfter!.split('\n').pop()).toContain('sumArray');
    // A function body that already owns the candidate name must block the rename globally.
    const shadowed = program(); shadowed.functions[1]!.pseudocode = 'int main() { int sumArray = 0; return sum_bytes("abc",3); }';
    const blocked = await refineProgram({ programIr: shadowed, model });
    expect(blocked.functions.find(item => item.originalName === 'sum_bytes')!.refinedName.name).toBeNull();
    expect(blocked.skippedRenames.some(item => item.identifier === 'sum_bytes')).toBe(true);
    // A macro in any body reserves the name too: renaming into it would turn a call into a macro.
    const macro = program(); macro.functions[1]!.pseudocode = '#define sumArray(x) (x)\nint main() { return sum_bytes("abc",3); }';
    const macroBlocked = await refineProgram({ programIr: macro, model });
    expect(macroBlocked.functions.find(item => item.originalName === 'sum_bytes')!.refinedName.name).toBeNull();
  });

  it('requires Program IR v3 and rejects v2 input', async () => {
    const v2 = ghidraMetadataToProgram(structuredClone(fixture) as never, 'v2-only');
    await expect(refineProgram({ programIr: v2 })).rejects.toThrow(/v3/);
  });

  it('accepts a model proposal only after identifier review', async () => {
    const report = await refineProgram({ programIr: program(), model: { propose: async () => ({ functionName: 'sumArray', summaryEn: 'sums bytes' }) } });
    const sum = report.functions.find(item => item.originalName === 'sum_bytes')!;
    expect(sum.refinedName.name).toBe('sumArray'); expect(sum.refinedName.confidence).toBe('INFERENCE');
    expect(sum.refinedName.evidence[0]).toMatchObject({ kind: 'model-proposal', locator: expect.stringMatching(/^function:/) });
    const rejected = await refineProgram({ programIr: program(), model: { propose: async () => ({ functionName: 'struct' }) } });
    expect(rejected.functions.find(item => item.originalName === 'sum_bytes')!.refinedName.name).toBeNull();
    expect(rejected.skippedRenames.some(item => /invalid, reserved, colliding/.test(item.reason))).toBe(true);
  });

  it('keeps comments in both languages without leaking hidden test data', async () => {
    const report = await refineProgram({ programIr: program() });
    for (const fn of report.functions.filter(item => item.pseudocodeAfter)) {
      expect(fn.comments.summaryZh.length).toBeGreaterThan(0); expect(fn.comments.summaryEn.length).toBeGreaterThan(0);
      expect(fn.pseudocodeAfter).toContain('reconstructed by reverse-everything');
      expect(fn.pseudocodeAfter).not.toContain('outputHex');
    }
    expect(codeSkeleton('int a = 1;')).toBe(codeSkeleton('int b = 1;'));
  });

  it('anchors evidence on real IR records and marks derived facts', async () => {
    const report = await refineProgram({ programIr: program() });
    const evidenceIds = new Set(program().evidence.map(item => item.id));
    for (const fn of report.functions) {
      for (const item of fn.refinedName.evidence) {
        expect(item.derived).toBe(item.evidenceIds.length === 0);
        for (const id of item.evidenceIds) expect(evidenceIds.has(id), `unknown evidence id ${id}`).toBe(true);
      }
    }
    const proposed = await refineProgram({ programIr: program(), model: { propose: async () => ({ functionName: 'sumArray' }) } });
    const model = proposed.functions.find(item => item.originalName === 'sum_bytes')!.refinedName.evidence[0]!;
    // A model proposal is never presented as observed IR evidence.
    expect(model.kind).toBe('model-proposal'); expect(model.locator).toMatch(/^function:/);
  });

  it('does not let a struct pointer in a signature freeze the function body', () => {
    // `struct S *p` is a pointer parameter, not a compound body: the body must stay refinable.
    const signature = 'struct S *f(struct S *p, uint32_t length){ length = length + 1; return length; }';
    const outcome = renameIdentifiers(signature, new Map([['length', 'size']]));
    expect(outcome.text).toBe('struct S *f(struct S *p, uint32_t size){ size = size + 1; return size; }');
    // `length` appears four times: the parameter declaration plus three uses.
    expect(outcome.applied.get('length')).toBe(4);
    // A real compound body still keeps every member name.
    const compound = renameIdentifiers('int f(void){ struct hdr { uint32_t length; } h; return h.length; }', new Map([['length', 'size']]));
    expect(compound.text).toBe('int f(void){ struct hdr { uint32_t length; } h; return h.length; }');
    // A directive must not freeze the identifier on the following line.
    const directive = renameIdentifiers('uint8_t f(uint8_t *data, uint32_t length){\n#define STEP 1\n length = length + STEP; return data[length]; }', new Map([['length', 'size']]));
    expect(directive.text).toContain('size = size + STEP; return data[size];');
    expect(directive.text).toContain('#define STEP 1');
  });

  it('rejects a partially applied rename instead of reporting success', () => {
    const before = 'int f(int a){ a = a + 1; return a; }';
    const issues = compareStructure(before, before, new Map([['a', 'value']]));
    expect(issues.map(item => item.reason).join(' ')).toMatch(/renamed 0 of 4 occurrences/);
  });

  it('leaves bodies unchanged when the C subset cannot be modelled exactly', async () => {
    const attributed = program();
    attributed.functions[0]!.pseudocode = 'uint8_t sum_bytes(uint8_t *data,uint32_t length){ struct __attribute__((packed)) hdr { uint32_t length; } h; h.length=1; return data[length]; }';
    const report = await refineProgram({ programIr: attributed });
    const fn = report.functions.find(item => item.originalName === 'sum_bytes')!;
    expect(fn.pseudocodeAfter).toBe(fn.pseudocodeBefore);
    expect(fn.limitations.join(' ')).toMatch(/Not refined: compiler attribute/);
    expect(report.skippedRenames.some(item => /Refinement skipped: compiler attribute/.test(item.reason))).toBe(true);
    expect(unsupportedConstructs('int f(){ return __builtin_offsetof(struct s, field); }')).not.toHaveLength(0);
    expect(unsupportedConstructs('int f(int a){ return a + 1; }')).toEqual([]);
  });

  it('reports the artifact hash it was given and the canonical hash separately', async () => {
    const artifact = 'b'.repeat(64);
    const options: RefinementOptions = { programIr: program(), programIrArtifactSha256: artifact };
    const report = await refineProgram(options);
    expect(report.programIrArtifactSha256).toBe(artifact);
    expect(report.programIrCanonicalSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(report.programIrCanonicalSha256).not.toBe(artifact);
  });
});
