import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { reconstructFunction } from '@reverse/reconstruction';
import { ghidraMetadataToProgram, upgradeProgramIrToV2 } from '@reverse/program-ir';
import fixture from '../fixtures/program-ir/ghidra-metadata.json';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const linux = process.platform === 'linux';

const adapter = `#include <stdint.h>\n#include <stddef.h>\n#include <string.h>\nsize_t re_contract_invoke(const unsigned char *input,size_t length,unsigned char *output,size_t capacity){(void)length;(void)capacity;uint32_t a=0,b=0;for(int i=0;i<4;i++){a|=(uint32_t)input[i]<<(8*i);b|=(uint32_t)input[4+i]<<(8*i);}uint32_t r=a+b;for(int i=0;i<4;i++)output[i]=(unsigned char)(r>>(8*i));return 4;}`;
const contract = { schemaVersion: 1 as const, symbolName: 'sum_bytes', cSignature: 'uint32_t sum_bytes(uint32_t a, uint32_t b)', returnType: 'uint32_t', parameters: [{ name: 'a', cType: 'uint32_t', direction: 'in' as const, description: 'left operand' }, { name: 'b', cType: 'uint32_t', direction: 'in' as const, description: 'right operand' }], outputCapacity: 4, observedBehavior: ['32-bit wrapping addition'], externalDependencies: [], adapterSource: adapter };
const hex = (n: number) => Buffer.from([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]).toString('hex');

describe.skipIf(!linux)('isolated function reconstruction', () => {
  it('compiles candidates and compares actual output bytes, with immutable attempts and export', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 're-reconstruction-test-')); cleanups.push(() => rm(root, { recursive: true, force: true }));
    const original = path.join(root, 'original.c'); const binary = path.join(root, 'liboriginal.so');
    await writeFile(original, '#include <stdint.h>\nuint32_t sum_bytes(uint32_t a,uint32_t b){return a+b;}\n');
    const { spawnSync } = await import('node:child_process');
    expect(spawnSync('cc', ['-shared', '-fPIC', original, '-o', binary]).status).toBe(0);
    const vectors = [{ id: 'normal', inputHex: hex(2) + hex(3), outputHex: hex(5) }, { id: 'wrap', inputHex: hex(0xffffffff) + hex(1), outputHex: hex(0) }];
    const sources = ['this does not compile', '#include <stdint.h>\nuint32_t sum_bytes(uint32_t a,uint32_t b){return a+b;}\n'];
    let call = 0;
    const programIr = upgradeProgramIrToV2(ghidraMetadataToProgram(structuredClone(fixture) as never, 'reconstruction-integration'));
    Object.assign(programIr.functions[0]!, { signature: contract.cSignature, returnType: contract.returnType });
    const report = await reconstructFunction({ programIr, contract, hiddenTests: vectors, originalPath: binary, outputDir: path.join(root, 'out'), generate: async request => { expect(JSON.stringify(request)).not.toContain('outputHex'); expect(JSON.stringify(request.contract)).not.toContain('adapterSource'); return { source: sources[call++]!, notes: ['candidate'] }; } });
    expect(report.error).toBeUndefined();
    expect(report.status).toBe('SAMPLE_EQUIVALENT');
    expect(report.attempts.map(item => item.failure)).toEqual(['BUILD_FAILED', undefined]);
    expect(report.attempts[1]?.vectorsPassed).toBe(2);
    expect(JSON.parse(await readFile(path.join(root, 'out', 'source-project', 'tests', 'vectors.json'), 'utf8'))).toEqual(vectors);
    expect(await readFile(path.join(root, 'out', 'source-project', 'CMakeLists.txt'), 'utf8')).toContain('add_library');
  });

  it('verifies struct pointers, floating point, output buffers and status bytes', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 're-reconstruction-struct-')); cleanups.push(() => rm(root, { recursive: true, force: true }));
    const original = path.join(root, 'original.c'); const binary = path.join(root, 'liboriginal.so');
    await writeFile(original, '#include <stdint.h>\n#include <stddef.h>\ntypedef struct { int32_t x; int16_t y; uint8_t tag; } Record;\nint transform_records(const Record *input, unsigned char *output, size_t capacity, float scale) { if(!input||!output||capacity<sizeof(Record)+1||scale!=scale) return 2; Record r=*input; r.x=(int32_t)((float)r.x*scale); r.y=(int16_t)((float)r.y*scale); __builtin_memcpy(output,&r,sizeof(r)); return 0; }\n');
    const { spawnSync } = await import('node:child_process');
    expect(spawnSync('cc', ['-shared', '-fPIC', original, '-o', binary]).status).toBe(0);
    const recordContract = { ...contract, symbolName: 'transform_records', cSignature: 'int transform_records(const Record *input, unsigned char *output, size_t capacity, float scale)', returnType: 'int', parameters: [{ name: 'input', cType: 'const Record *', direction: 'in' as const, description: 'record pointer' }, { name: 'output', cType: 'unsigned char *', direction: 'out' as const, description: 'record output' }, { name: 'capacity', cType: 'size_t', direction: 'in' as const, description: 'output capacity' }, { name: 'scale', cType: 'float', direction: 'in' as const, description: 'scale factor' }], outputCapacity: 13, adapterSource: '#include <stdint.h>\n#include <stddef.h>\n#include <string.h>\ntypedef struct { int32_t x; int16_t y; uint8_t tag; } Record;\nextern int transform_records(const Record*,unsigned char*,size_t,float);\nsize_t re_contract_invoke(const unsigned char*input,size_t length,unsigned char*output,size_t capacity){if(length!=16)return 0;Record r;float scale;__builtin_memcpy(&r,input,12);__builtin_memcpy(&scale,input+12,4);int status=transform_records(&r,output+1,capacity-1,scale);output[0]=(unsigned char)status;return status?1:13;}' };
    const input = Buffer.alloc(16); input.writeInt32LE(7, 0); input.writeInt16LE(-3, 4); input[6] = 9; input.writeFloatLE(2, 12);
    const output = Buffer.alloc(13); output.writeInt32LE(14, 1); output.writeInt16LE(-6, 5); output[7] = 9;
    const programIr = upgradeProgramIrToV2(ghidraMetadataToProgram(structuredClone(fixture) as never, 'reconstruction-struct-integration')); Object.assign(programIr.functions[0]!, { name: recordContract.symbolName, signature: recordContract.cSignature, returnType: recordContract.returnType });
    const report = await reconstructFunction({ programIr, contract: recordContract, hiddenTests: [{ id: 'struct-float', inputHex: input.toString('hex'), outputHex: output.toString('hex') }], originalPath: binary, outputDir: path.join(root, 'out'), generate: async () => ({ source: await readFile(original, 'utf8'), notes: ['struct candidate'] }) });
    expect(report.error).toBeUndefined();
    expect(report.status).toBe('SAMPLE_EQUIVALENT');
    expect(report.attempts[0]?.vectorsPassed).toBe(1);
  });
});
