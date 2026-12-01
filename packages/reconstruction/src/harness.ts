export const DRIVER_SOURCE = String.raw`#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
typedef size_t (*invoke_fn)(const unsigned char *, size_t, unsigned char *, size_t);
typedef struct { size_t cap, outcap; unsigned char *input; } frame_t;
static uint64_t fingerprint(const unsigned char *p, size_t n) { uint64_t h=1469598103934665603ULL; for(size_t i=0;i<n;i++){h^=p[i];h*=1099511628211ULL;} return h; }
int main(int argc, char **argv) {
  if (argc != 2) return 64;
  frame_t *frames=NULL; size_t count=0, slots=0;
  for (;;) {
    frame_t f={0,0,NULL};
    if (fread(&f.cap,sizeof(f.cap),1,stdin)!=1) { if(feof(stdin)) break; return 65; }
    if(f.cap==0||f.cap>1048576) return 65;
    f.input=(unsigned char*)malloc(f.cap); if(!f.input) return 66;
    if(fread(f.input,1,f.cap,stdin)!=f.cap) return 67;
    if(fread(&f.outcap,sizeof(f.outcap),1,stdin)!=1||f.outcap==0||f.outcap>1048576) return 68;
    if(count==slots){slots=slots?slots*2:8;frames=(frame_t*)realloc(frames,slots*sizeof(frame_t));if(!frames)return 69;}
    frames[count++]=f;
  }
  void *handle=dlopen(argv[1],RTLD_NOW|RTLD_LOCAL);if(!handle){fprintf(stderr,"%s\n",dlerror());return 70;}
  invoke_fn invoke=(invoke_fn)dlsym(handle,"re_contract_invoke");if(!invoke)return 71;
  for(size_t n=0;n<count;n++) {
    frame_t *f=&frames[n];unsigned char *storage=(unsigned char*)calloc(1,f->outcap+32);if(!storage)return 72;
    unsigned char *output=storage+16;uint64_t before=fingerprint(f->input,f->cap);
    size_t used=invoke(f->input,f->cap,output,f->outcap);
    if(used>f->outcap||fingerprint(f->input,f->cap)!=before)return 73;
    for(int i=0;i<16;i++)if(storage[i]!=0||storage[16+f->outcap+i]!=0)return 74;
    if(fwrite(&used,sizeof(used),1,stdout)!=1||fwrite(output,1,used,stdout)!=used)return 75;
    free(storage);
  }
  for(size_t n=0;n<count;n++)free(frames[n].input);free(frames);dlclose(handle);return 0;
}`;

export function encodeVector(input: Uint8Array, outputCapacity: number): Buffer {
  const inputHeader = Buffer.alloc(8); inputHeader.writeBigUInt64LE(BigInt(input.length), 0);
  const outputHeader = Buffer.alloc(8); outputHeader.writeBigUInt64LE(BigInt(outputCapacity), 0);
  return Buffer.concat([inputHeader, input, outputHeader]);
}
