import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildServer } from '../../apps/api/src/server.js';
import { Database } from '@reverse/workflow';
import { SCHEMA_VERSION, VERSION } from '@reverse/contracts';
import { removeManagedPaths } from '../../apps/api/src/project-deletion.js';
import * as security from '@reverse/security';

const token='api-safety-token';const auth={authorization:`Bearer ${token}`};
const queueHashGate=vi.hoisted(()=>({delay:false}));
vi.mock('@reverse/evidence',async importOriginal=>{const actual=await importOriginal<typeof import('@reverse/evidence')>();return {...actual,sha256:async(...args:Parameters<typeof actual.sha256>)=>{if(queueHashGate.delay)await new Promise(resolve=>setTimeout(resolve,25));return actual.sha256(...args);}};});
const dirs:string[]=[];const cleanups:(()=>Promise<void>)[]=[];
afterEach(async()=>{vi.restoreAllMocks();queueHashGate.delay=false;for(const cleanup of cleanups.splice(0).reverse())await cleanup();for(const dir of dirs.splice(0))await rm(dir,{recursive:true,force:true});});
async function setup(){const dataDir=await mkdtemp(path.join(os.tmpdir(),'re-api-safety-'));dirs.push(dataDir);const built=await buildServer({dataDir,token,backgroundResources:false});cleanups.push(async()=>{await built.app.close();if(built.db.raw.isOpen)built.db.close();});return {...built,dataDir};}
async function withEnv<T>(values:Record<string,string>,operation:()=>Promise<T>){const previous=Object.fromEntries(Object.keys(values).map(name=>[name,process.env[name]]));Object.assign(process.env,values);try{return await operation();}finally{for(const [name,value] of Object.entries(previous)){if(value===undefined)delete process.env[name];else process.env[name]=value;}}}
async function within(parent:string,child:string){const canonicalParent=await realpath(parent).catch(()=>path.resolve(parent));const canonicalChild=await realpath(child).catch(()=>path.resolve(child));const relative=path.relative(canonicalParent,canonicalChild);return relative!=='..'&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative);}

describe('API safety and recovery boundaries',()=>{
  it.skipIf(process.platform==='win32')('refuses project deletion through a linked parent component',async()=>{
    const dataDir=await mkdtemp(path.join(os.tmpdir(),'re-delete-link-'));dirs.push(dataDir);const outside=await mkdtemp(path.join(os.tmpdir(),'re-delete-outside-'));dirs.push(outside);const victim=path.join(outside,'keep.txt');await writeFile(victim,'must survive');await mkdir(path.join(dataDir,'managed'));await symlink(outside,path.join(dataDir,'managed','escape'),'dir');
    await expect(removeManagedPaths(dataDir,['managed/escape/keep.txt'])).rejects.toThrow(/symbolic link|escapes/);expect(await readFile(victim,'utf8')).toBe('must survive');
  });
  it('rejects a second API for the same database and fences a stale lease owner',async()=>{
    const first=await setup();const headers={...auth,'content-type':'application/json'};
    await expect(buildServer({dataDir:first.dataDir,token:'second-api-token',backgroundResources:false})).rejects.toThrow(/single-instance|lease/i);
    const lock=new DatabaseSync(`${first.db.file}.runtime-lock`);lock.prepare("UPDATE runtime_leases SET expires_at='2000-01-01T00:00:00.000Z' WHERE kind='api'").run();lock.close();
    const second=await buildServer({dataDir:first.dataDir,token:'second-api-token',backgroundResources:false});cleanups.push(async()=>{await second.app.close();if(second.db.raw.isOpen)second.db.close();});
    expect((await first.app.inject({method:'GET',url:'/api/projects',headers})).statusCode).toBe(409);
    await second.app.close();second.db.close();
    const replacement=await buildServer({dataDir:first.dataDir,token,backgroundResources:false});cleanups.push(async()=>{await replacement.app.close();if(replacement.db.raw.isOpen)replacement.db.close();});expect((await replacement.app.inject({method:'GET',url:'/api/projects',headers})).statusCode).toBe(200);
  });
  it('allows multiple API servers backed by independent memory databases',async()=>{
    const dataDir=await mkdtemp(path.join(os.tmpdir(),'re-api-memory-'));dirs.push(dataDir);const firstDb=new Database(':memory:');const secondDb=new Database(':memory:');cleanups.push(async()=>{if(firstDb.raw.isOpen)firstDb.close();if(secondDb.raw.isOpen)secondDb.close();});
    const first=await buildServer({dataDir,db:firstDb,token,backgroundResources:false});const second=await buildServer({dataDir,db:secondDb,token,backgroundResources:false});cleanups.push(async()=>{await first.app.close();await second.app.close();});
    expect((await first.app.inject({method:'GET',url:'/api/health'})).statusCode).toBe(200);expect((await second.app.inject({method:'GET',url:'/api/health'})).statusCode).toBe(200);expect(existsSync(path.join(dataDir,'reverse-everything.sqlite.runtime-lock'))).toBe(false);
  });
  it('accepts hardware and firmware project kinds',async()=>{
    const {app}=await setup();
    for(const kind of ['hardware','firmware']){const response=await app.inject({method:'POST',url:'/api/projects',headers:{...auth,'content-type':'application/json'},body:JSON.stringify({name:`${kind} project`,kind,authorizationConfirmed:true})});expect(response.statusCode,response.body).toBe(201);expect(response.json().kind).toBe(kind);}
  });
  it('rejects Legacy direct paths outside RE_LEGACY_ROOTS with 403 before creating a task',async()=>{
    const {app,db,dataDir}=await setup();const allowed=path.join(dataDir,'allowed');await mkdir(allowed);const outside=path.join(dataDir,'outside.ini');await writeFile(outside,'[general]\nname=outside\n');const created=await app.inject({method:'POST',url:'/api/projects',headers:{...auth,'content-type':'application/json'},body:JSON.stringify({name:'legacy allowlist',kind:'software',authorizationConfirmed:true})});expect(created.statusCode,created.body).toBe(201);const projectId=created.json().id as string;
    await withEnv({RE_LEGACY_ROOTS:allowed},async()=>{
      const denied=await app.inject({method:'POST',url:`/api/projects/${projectId}/tasks`,headers:{...auth,'content-type':'application/json'},body:JSON.stringify({adapter:'legacy',options:{path:outside}})});expect(denied.statusCode,denied.body).toBe(403);expect(db.raw.prepare('SELECT COUNT(*) count FROM tasks WHERE project_id=?').get(projectId)).toEqual({count:0});
      const permitted=path.join(allowed,'sample.ini');await writeFile(permitted,'[general]\nname=allowed\n');const accepted=await app.inject({method:'POST',url:`/api/projects/${projectId}/tasks`,headers:{...auth,'content-type':'application/json'},body:JSON.stringify({adapter:'legacy',options:{path:permitted}})});expect(accepted.statusCode,accepted.body).toBe(201);
    });
  });
  it('serves Legacy recovery only as registered artifacts without exposing absolute paths',async()=>{
    const {app,db,engine,dataDir}=await setup();const allowed=path.join(dataDir,'allowed');await mkdir(allowed);const source=path.join(allowed,'old.csv');await writeFile(source,'name,age\nAda,36\n');const headers={...auth,'content-type':'application/json'};let taskId='';
    await withEnv({RE_LEGACY_ROOTS:allowed},async()=>{
      const project=await app.inject({method:'POST',url:'/api/projects',headers,body:JSON.stringify({name:'legacy recovery',kind:'software',authorizationConfirmed:true})});const projectId=project.json().id as string;
      const created=await app.inject({method:'POST',url:`/api/projects/${projectId}/tasks`,headers,body:JSON.stringify({adapter:'legacy',options:{path:source,recover:true}})});expect(created.statusCode,created.body).toBe(201);taskId=created.json().id as string;await engine.execute(taskId);
    });
    const detail=await app.inject({method:'GET',url:`/api/tasks/${taskId}`,headers:auth});expect(detail.statusCode).toBe(200);const detailJson=detail.json() as {options:{path?:string};evidence:Array<{title:string;source:string;content:{sourcePath?:string}}>};expect(detailJson.options.path).toBe('old.csv');expect(detailJson.evidence.every(item=>!path.isAbsolute(item.source))).toBe(true);expect(detailJson.evidence.find(item=>item.title==='Legacy software profile')?.content.sourcePath).toBe('old.csv');expect(detail.body).not.toContain(dataDir);expect(detail.body).not.toContain('outputDir');const manifest=db.artifacts(taskId);expect(manifest.map(item=>item.name)).toEqual(expect.arrayContaining(['recovered.json','recovered.csv','manifest.json','evidence.json','recovery-manifest.json','legacy-profile.json']));
    for(const name of ['recovered.json','recovered.csv','manifest.json','evidence.json','recovery-manifest.json','legacy-profile.json']){const response=await app.inject({method:'GET',url:`/api/tasks/${taskId}/artifacts/${name}`,headers:auth});expect(response.statusCode,response.body).toBe(200);expect(response.body).not.toContain(dataDir);}
    expect((await app.inject({method:'GET',url:`/api/tasks/${taskId}/artifacts/recovered-data/recovered.json`,headers:auth})).statusCode).toBe(404);
  });
  it('accepts bounded local desktop metrics and rejects remote or forged snapshots',async()=>{
    const {app,db}=await setup();const snapshot={sampledAt:new Date().toISOString(),source:'desktop',treeRssMB:100,selfRssMB:60,childRssMB:40,heapUsedMB:20,cpuPercent:5,handles:10,processes:[{pid:100,ppid:1,rssMB:60,name:'main'},{pid:101,ppid:100,rssMB:40,name:'renderer'}],systemFreeMemoryMB:2048,systemTotalMemoryMB:8192,dataDirBytes:1024,diskAvailableBytes:1048576,queuedTasks:0,runningTasks:0,peakTreeRssMB:100,pressure:'normal',limitations:[]};const headers={...auth,'content-type':'application/json'};const body=JSON.stringify(snapshot);
    expect((await app.inject({method:'POST',url:'/api/resources/desktop',headers:{'content-type':'application/json'},body})).statusCode).toBe(401);
    expect((await app.inject({method:'POST',url:'/api/resources/desktop',headers,body,remoteAddress:'203.0.113.10'})).statusCode).toBe(403);
    await withEnv({RE_ALLOW_REMOTE:'true'},async()=>{expect((await app.inject({method:'POST',url:'/api/resources/desktop',headers,body})).statusCode).toBe(403);});
    expect((await app.inject({method:'POST',url:'/api/resources/desktop',headers,body:JSON.stringify({...snapshot,sampledAt:'2000-01-01T00:00:00.000Z'})})).statusCode).toBe(400);
    expect((await app.inject({method:'POST',url:'/api/resources/desktop',headers,body:JSON.stringify({...snapshot,processes:Array.from({length:257},(_,index)=>({pid:index+1,rssMB:0}))})})).statusCode).toBe(400);
    const recorded=await app.inject({method:'POST',url:'/api/resources/desktop',headers,body});expect(recorded.statusCode,recorded.body).toBe(200);expect(recorded.json()).toMatchObject({recorded:true,processes:2});
    const truncated={...snapshot,processes:[{pid:100,ppid:1,rssMB:60,name:'main'}],childRssMB:40,treeRssMB:100,sampledProcessCount:2,processesTruncated:true};expect((await app.inject({method:'POST',url:'/api/resources/desktop',headers,body:JSON.stringify(truncated)})).statusCode).toBe(200);expect((await app.inject({method:'POST',url:'/api/resources/desktop',headers,body:JSON.stringify({...truncated,processesTruncated:false})})).statusCode).toBe(400);
    const resources=await app.inject({method:'GET',url:'/api/resources',headers:auth});expect(resources.json().desktop).toMatchObject({source:'desktop',treeRssMB:100,sampledProcessCount:2,processesTruncated:true,processes:expect.any(Array)});
    await app.inject({method:'PUT',url:'/api/retention',headers,payload:{resourceMaxRows:1,resourceDays:1}});await app.inject({method:'POST',url:'/api/resources/desktop',headers,body});expect(Number((db.raw.prepare('SELECT COUNT(*) n FROM resource_samples').get() as {n:number}).n)).toBe(1);
  });
  it('exports every evidence row for a task without the paginated read limit',async()=>{
    const {db}=await setup();const project=db.project({name:'evidence export',kind:'software',authorizationConfirmed:true});const task=db.createTask(project.id,'file',{adapter:'file'},'evidence-export');const other=db.createTask(project.id,'file',{adapter:'file'},'other-evidence');
    for(let index=0;index<1005;index++)db.addEvidence({taskId:task.id,kind:'EVIDENCE',title:`row-${index}`,source:'fixture',locator:`locator-${index}`,content:{index},sha256:'hash'});db.addEvidence({taskId:other.id,kind:'EVIDENCE',title:'other',source:'fixture',locator:'other',content:{},sha256:'hash'});
    const exported=db.exportEvidence(task.id);expect(exported).toHaveLength(1005);expect(exported[0]?.title).toBe('row-0');expect(exported.at(-1)?.title).toBe('row-1004');expect(exported.every(item=>item.taskId===task.id)).toBe(true);
  });
  it('enforces the queue limit atomically across concurrent task admissions',async()=>{
    await withEnv({RE_MAX_QUEUE:'2'},async()=>{const {app,db}=await setup();const project=db.project({name:'queue race',kind:'software',authorizationConfirmed:true});const headers={...auth,'content-type':'application/json'};const responses=await Promise.all(Array.from({length:8},()=>app.inject({method:'POST',url:`/api/projects/${project.id}/tasks`,headers,body:JSON.stringify({adapter:'file'})})));expect(responses.map(response=>response.statusCode).filter(status=>status===201)).toHaveLength(2);expect(responses.map(response=>response.statusCode).filter(status=>status===429)).toHaveLength(6);expect(responses.filter(response=>response.statusCode===429).every(response=>response.json().error.code==='QUEUE_FULL')).toBe(true);expect(db.raw.prepare("SELECT COUNT(*) n FROM tasks WHERE status='QUEUED'").get()).toEqual({n:2});});
  });
  it('keeps public health minimal and protects resource details',async()=>{
    const {app}=await setup();const health=await app.inject({method:'GET',url:'/api/health'});expect(health.statusCode).toBe(200);expect(health.json()).toEqual({ok:true,product:'reverse-everything',version:VERSION,schemaVersion:SCHEMA_VERSION});
    expect((await app.inject({method:'GET',url:'/api/resources'})).statusCode).toBe(401);
    expect((await app.inject({method:'GET',url:'/api/resources',headers:auth})).statusCode).toBe(200);
  });
  it('never serves an artifact whose bytes no longer match the published digest',async()=>{
    const {app,db,dataDir}=await setup();const original='original-artifact';const tampered='tampered-artifact';const project=db.project({name:'artifact digest',kind:'software',authorizationConfirmed:true});const task=db.createTask(project.id,'file',{adapter:'file'},'artifact-digest');const objects=path.join(dataDir,'tasks',task.id,'artifacts','objects');await mkdir(objects,{recursive:true});const digest=createHash('sha256').update(original).digest('hex');const file=path.join(objects,digest);await writeFile(file,original);db.addArtifact(task.id,'report.md',file,Buffer.byteLength(original),digest,'text/markdown');await writeFile(file,tampered);
    for(const url of [`/api/tasks/${task.id}`,`/api/tasks/${task.id}/report`,`/api/tasks/${task.id}/artifacts/report.md`]){const response=await app.inject({method:'GET',url,headers:auth});expect(response.body,url).not.toContain(tampered);if(url!==`/api/tasks/${task.id}`)expect(response.statusCode,url).toBe(404);}
  });
  it.skipIf(process.platform==='win32')('never serves an artifact path that was replaced with a symbolic link',async()=>{
    const {app,db,dataDir}=await setup();const secret='outside-artifact-secret';const project=db.project({name:'artifact link',kind:'software',authorizationConfirmed:true});const task=db.createTask(project.id,'file',{adapter:'file'},'artifact-link');const objects=path.join(dataDir,'tasks',task.id,'artifacts','objects');await mkdir(objects,{recursive:true});const target=path.join(dataDir,'outside-secret.txt');await writeFile(target,secret);const digest=createHash('sha256').update(secret).digest('hex');const file=path.join(objects,digest);await writeFile(file,secret);db.addArtifact(task.id,'report.md',file,Buffer.byteLength(secret),digest,'text/markdown');await rm(file);await symlink(target,file,'file');
    for(const url of [`/api/tasks/${task.id}`,`/api/tasks/${task.id}/report`,`/api/tasks/${task.id}/artifacts/report.md`]){const response=await app.inject({method:'GET',url,headers:auth});expect(response.body,url).not.toContain(secret);if(url!==`/api/tasks/${task.id}`)expect(response.statusCode,url).toBe(404);}
  });
  it('rejects absolute-form and network-path request targets before API routing',async()=>{
    const {app}=await setup();const address=await app.listen({host:'127.0.0.1',port:0});const port=new URL(address).port;
    const raw=(target:string)=>new Promise<string>((resolve,reject)=>{const socket=createConnection({host:'127.0.0.1',port:Number(port)});let data='';socket.setTimeout(5000,()=>{socket.destroy();reject(new Error('Raw request timeout'));});socket.on('connect',()=>socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`));socket.on('data',chunk=>data+=chunk.toString());socket.on('error',reject);socket.on('end',()=>resolve(data));});
    expect(await raw(`http://127.0.0.1:${port}/api/projects`)).toMatch(/^HTTP\/1\.1 400/);
    expect(await raw('//evil.example/api/projects')).toMatch(/^HTTP\/1\.1 400/);
    for(const target of ['/%61pi/settings','/api%2fsettings','/%2561pi/settings','/foo/%2e%2e/api/settings'])expect(await raw(target),target).toMatch(/^HTTP\/1\.1 401/);
    expect(await raw('/api/%zz/settings')).toMatch(/^HTTP\/1\.1 400/);
    expect((await app.inject({method:'GET',url:'/api/projects',headers:auth})).statusCode).toBe(200);
  });
  it('requires HTTPS for remote AI and rejects URL credentials',async()=>{
    const {app}=await setup();const put=(body:unknown)=>app.inject({method:'PUT',url:'/api/settings',headers:{...auth,'content-type':'application/json'},body:JSON.stringify(body)});
    expect((await put({baseUrl:'http://model.example/v1',allowRemoteData:true})).statusCode).toBe(400);
    expect((await put({baseUrl:'https://user:pass@model.example/v1',allowRemoteData:true})).statusCode).toBe(400);
    expect((await put({baseUrl:'http://127.0.0.1:11434/v1'})).statusCode).toBe(200);
    expect((await put({baseUrl:'https://model.example/v1',allowRemoteData:true})).statusCode).toBe(200);
  });
  it('revalidates remote consent and HTTPS when testing stored AI settings',async()=>{
    const {app,db}=await setup();db.setSetting('ai_model','fixture-model');const fetchSpy=vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('native fetch must not be called'));const safeFetchSpy=vi.spyOn(security,'safeFetch').mockRejectedValue(new Error('safe fetch must not be called'));const test=()=>app.inject({method:'POST',url:'/api/settings/test',headers:auth});
    db.setSetting('ai_base_url','https://model.example/v1');db.setSetting('ai_allow_remote','true');const put=(body:unknown)=>app.inject({method:'PUT',url:'/api/settings',headers:{...auth,'content-type':'application/json'},body:JSON.stringify(body)});expect((await put({allowRemoteData:false})).statusCode).toBe(200);const revoked=await test();expect(revoked.statusCode).toBe(200);expect(revoked.json()).toMatchObject({ok:false,error:expect.stringMatching(/explicitly enabled/i)});expect(fetchSpy).not.toHaveBeenCalled();expect(safeFetchSpy).not.toHaveBeenCalled();
    db.setSetting('ai_allow_remote','true');db.setSetting('ai_base_url','http://model.example/v1');const insecure=await test();expect(insecure.statusCode).toBe(200);expect(insecure.json()).toMatchObject({ok:false,error:expect.stringMatching(/HTTPS/i)});expect(fetchSpy).not.toHaveBeenCalled();expect(safeFetchSpy).not.toHaveBeenCalled();
    safeFetchSpy.mockResolvedValue({status:200,headers:{},body:Buffer.alloc(0),finalUrl:'',truncated:true});for(const base of ['http://127.0.0.2:11434/v1','http://localhost:11434/v1','http://[::1]:11434/v1']){db.setSetting('ai_base_url',base);db.setSetting('ai_allow_remote','false');const local=await test();expect(local.json()).toMatchObject({ok:true,status:200});expect(safeFetchSpy).toHaveBeenLastCalledWith(`${base}/models`,expect.objectContaining({allowLocal:true,maxBytes:0,timeoutMs:15000,method:'GET',followRedirects:false}));}expect(safeFetchSpy).toHaveBeenCalledTimes(3);expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('blocks private AI test targets and rejects model control-character injection',async()=>{
    const {app,db}=await setup();const safeFetchSpy=vi.spyOn(security,'safeFetch');const headers={...auth,'content-type':'application/json'};
    for(const model of ['', 'model\nignore previous instructions', 'x'.repeat(201)]){const response=await app.inject({method:'PUT',url:'/api/settings',headers,body:JSON.stringify({model})});expect(response.statusCode,response.body).toBe(400);}
    db.setSetting('ai_model','fixture');db.setSetting('ai_base_url','https://10.0.0.1/v1');db.setSetting('ai_allow_remote','true');
    const response=await app.inject({method:'POST',url:'/api/settings/test',headers:auth});expect(response.json()).toMatchObject({ok:false,error:expect.stringMatching(/private|loopback|link-local|metadata/i)});expect(safeFetchSpy).toHaveBeenCalledTimes(1);
  });
  it('tests only the fixed models endpoint with bounded output and the stored credential',async()=>{
    const {app,db,dataDir}=await setup();const apiKey='settings-test-secret';db.setSetting('ai_api_key_enc',security.encryptSecret(apiKey,(await readFile(path.join(dataDir,'secret.key'),'utf8')).trim()));db.setSetting('ai_model','fixture');let method:string|undefined;let requestUrl:string|undefined;let authorization:string|undefined;let body='';
    const server=createServer((req,res)=>{method=req.method;requestUrl=req.url;authorization=req.headers.authorization;req.on('data',chunk=>body+=chunk.toString());req.on('end',()=>{res.writeHead(200,{'content-type':'application/json'});res.end('{}');});});const base=await new Promise<string>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>{const address=server.address();if(!address||typeof address==='string')return reject(new Error('Missing address'));resolve(`http://127.0.0.1:${address.port}/v1`);});});db.setSetting('ai_base_url',base);
    try{const response=await app.inject({method:'POST',url:'/api/settings/test',headers:auth});expect(response.json()).toEqual({ok:true,status:200});expect(method).toBe('GET');expect(requestUrl).toBe('/v1/models');expect(authorization).toBe(`Bearer ${apiKey}`);expect(body).toBe('');}finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
  });
  it('refuses AI test redirects without contacting the redirect target',async()=>{
    const {app,db}=await setup();let targetHits=0;let firstHits=0;const servers:ReturnType<typeof createServer>[]=[];
    const listen=(server:ReturnType<typeof createServer>)=>new Promise<string>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>{const address=server.address();if(!address||typeof address==='string')return reject(new Error('Missing test server address'));resolve(`http://127.0.0.1:${address.port}`);});});
    const close=(server:ReturnType<typeof createServer>)=>new Promise<void>((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeAllConnections();});
    try{
      const target=createServer((_req,res)=>{targetHits++;res.end('must not be requested');});servers.push(target);const targetBase=await listen(target);
      const first=createServer((_req,res)=>{firstHits++;res.writeHead(302,{location:`${targetBase}/collect`});res.end();});servers.push(first);const firstBase=await listen(first);db.setSetting('ai_base_url',`${firstBase}/v1`);db.setSetting('ai_model','fixture');
      const response=await app.inject({method:'POST',url:'/api/settings/test',headers:auth});expect(response.statusCode).toBe(200);expect(response.json().ok).toBe(false);expect(firstHits).toBe(1);expect(targetHits).toBe(0);
    }finally{for(const server of servers.reverse())await close(server);}
  });
  it('accepts protocol projects and derives task adapters from the registry',async()=>{
    const {app}=await setup();const project=await app.inject({method:'POST',url:'/api/projects',headers:{...auth,'content-type':'application/json'},body:JSON.stringify({name:'protocol',kind:'protocol',authorizationConfirmed:true})});expect(project.statusCode).toBe(201);
    const task=await app.inject({method:'POST',url:`/api/projects/${project.json().id}/tasks`,headers:{...auth,'content-type':'application/json'},body:JSON.stringify({adapter:'network'})});expect([201,409]).toContain(task.statusCode);if(task.statusCode===409)expect(task.json().error.code).toBe('ADAPTER_UNAVAILABLE');
    const capabilities=await app.inject({method:'GET',url:'/api/capabilities',headers:auth});expect(capabilities.json().adapters.map((adapter:{name:string})=>adapter.name)).toEqual(expect.arrayContaining(['network','apk','ghidra']));
  });
  it('deletes every task directory when a project has more than 200 tasks',async()=>{
    const {app,db,dataDir}=await setup();const project=db.project({name:'many tasks',kind:'software',authorizationConfirmed:true});const taskIds:string[]=[];
    for(let index=0;index<201;index++){const task=db.createTask(project.id,'file',{adapter:'file'},`hash-${index}`);db.updateTask(task.id,{status:'COMPLETED',current_stage:'COMPLETED'});taskIds.push(task.id);const dir=path.join(dataDir,'tasks',task.id,'artifacts');await mkdir(dir,{recursive:true});await writeFile(path.join(dir,'marker.txt'),String(index));}
    db.updateTask(taskIds[0]!,{status:'RUNNING'});const blocked=await app.inject({method:'DELETE',url:`/api/projects/${project.id}`,headers:{...auth,'content-type':'application/json'},body:JSON.stringify({confirm:project.name})});expect(blocked.statusCode).toBe(409);db.updateTask(taskIds[0]!,{status:'COMPLETED'});
    const response=await app.inject({method:'DELETE',url:`/api/projects/${project.id}`,headers:{...auth,'content-type':'application/json'},body:JSON.stringify({confirm:project.name})});expect(response.statusCode).toBe(200);expect(db.getProject(project.id)).toBeUndefined();for(const id of taskIds)expect(existsSync(path.join(dataDir,'tasks',id))).toBe(false);
  });
  it('deletes project cache payloads and task events while preserving global and other-project caches',async()=>{
    const {app,db,cache,dataDir}=await setup();
    const project=db.project({name:'cache deletion',kind:'software',authorizationConfirmed:true});
    const other=db.project({name:'cache survivor',kind:'software',authorizationConfirmed:true});
    const task=db.createTask(project.id,'file',{adapter:'file'},'delete-cache-task');db.updateTask(task.id,{status:'COMPLETED',current_stage:'COMPLETED'});
    const otherTask=db.createTask(other.id,'file',{adapter:'file'},'keep-cache-task');db.addEvent(task.id,'project.task.event',{private:true});db.addEvent(otherTask.id,'other.task.event',{kept:true});db.addEvent(null,'global.event',{kept:true});
    const put=async(projectId:string,shareApproved:boolean,value:string)=>{const identity=await cache.keyFor({projectId,inputHash:`hash-${value}`,adapter:'file',adapterVersion:'1',stage:'ANALYZE',options:{},shareApproved});await cache.put(identity.key,identity.scope,identity.projectId,'file','ANALYZE',{value});return db.raw.prepare('SELECT payload_path FROM cache_entries WHERE key=?').get(identity.key) as {payload_path:string};};
    const projectPayload=await put(project.id,false,'project-private');const globalPayload=await put(project.id,true,'global-shared');const otherPayload=await put(other.id,false,'other-private');
    const outside=path.join(dataDir,'outside-cache-payload.json');await writeFile(outside,'must survive');db.raw.prepare("INSERT INTO cache_entries (key,scope,project_id,adapter,stage,kind,size_bytes,payload_path,payload_sha256,created_at,last_accessed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)").run('unsafe-project-row','project',project.id,'file','ANALYZE','static-analysis',12,outside,'0'.repeat(64),new Date().toISOString(),new Date().toISOString());
    const response=await app.inject({method:'DELETE',url:`/api/projects/${project.id}`,headers:{...auth,'content-type':'application/json'},body:JSON.stringify({confirm:project.name})});expect(response.statusCode).toBe(200);
    expect(db.raw.prepare('SELECT key FROM cache_entries ORDER BY key').all()).toEqual([{key:expect.any(String)},{key:expect.any(String)}]);
    expect(cache.list(project.id).total).toBe(0);expect(cache.list().items.map(item=>item.scope).sort()).toEqual(['global','project']);expect(cache.list().items.find(item=>item.projectId===other.id)).toBeDefined();
    expect(existsSync(projectPayload.payload_path)).toBe(false);expect(existsSync(globalPayload.payload_path)).toBe(true);expect(existsSync(otherPayload.payload_path)).toBe(true);expect(await readFile(outside,'utf8')).toBe('must survive');
    expect(db.raw.prepare('SELECT id FROM events WHERE task_id=?').all(task.id)).toEqual([]);expect(db.raw.prepare('SELECT id FROM events WHERE task_id=?').all(otherTask.id)).toHaveLength(1);expect(db.raw.prepare("SELECT id FROM events WHERE type='global.event'").all()).toHaveLength(1);
  });
  it('keeps project files and records when the deletion transaction fails',async()=>{
    const {app,db,dataDir}=await setup();const project=db.project({name:'rollback delete',kind:'software',authorizationConfirmed:true});const task=db.createTask(project.id,'file',{adapter:'file'},'rollback-hash');db.updateTask(task.id,{status:'COMPLETED',current_stage:'COMPLETED'});
    const taskDir=path.join(dataDir,'tasks',task.id),uploadDir=path.join(dataDir,'uploads',project.id);await mkdir(taskDir,{recursive:true});await mkdir(uploadDir,{recursive:true});await writeFile(path.join(taskDir,'marker.txt'),'keep');await writeFile(path.join(uploadDir,'upload.bin'),'keep');
    db.raw.exec("CREATE TRIGGER fail_project_delete BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT,'injected project delete failure'); END;");
    const failed=await app.inject({method:'DELETE',url:`/api/projects/${project.id}`,headers:{...auth,'content-type':'application/json'},body:JSON.stringify({confirm:project.name})});expect(failed.statusCode).toBe(500);expect(db.getProject(project.id)).toBeDefined();expect(existsSync(path.join(taskDir,'marker.txt'))).toBe(true);expect(existsSync(path.join(uploadDir,'upload.bin'))).toBe(true);expect(db.raw.prepare('SELECT COUNT(*) n FROM project_deletion_intents').get()).toEqual({n:0});
    db.raw.exec('DROP TRIGGER fail_project_delete');const retried=await app.inject({method:'DELETE',url:`/api/projects/${project.id}`,headers:{...auth,'content-type':'application/json'},body:JSON.stringify({confirm:project.name})});expect(retried.statusCode).toBe(200);expect(db.getProject(project.id)).toBeUndefined();expect(existsSync(taskDir)).toBe(false);expect(existsSync(uploadDir)).toBe(false);
  });
  it('keeps SSE delivery live when other tasks flood the global event log',async()=>{
    const {app,db}=await setup();const project=db.project({name:'events',kind:'software',authorizationConfirmed:true});const target=db.createTask(project.id,'file',{adapter:'file'},'target');const other=db.createTask(project.id,'file',{adapter:'file'},'other');
    for(let index=0;index<250;index++)db.addEvent(other.id,'other.event',{index});db.addEvent(target.id,'target.event',{found:true});
    const address=await app.listen({host:'127.0.0.1',port:0});const response=await fetch(`${address}/api/tasks/${target.id}/events`,{headers:{...auth,'last-event-id':'0'},signal:AbortSignal.timeout(5000)});expect(response.status).toBe(200);const reader=response.body!.getReader();let stream='';
    try{while(!stream.includes('event: target.event')){const chunk=await reader.read();if(chunk.done)break;stream+=new TextDecoder().decode(chunk.value);}}finally{await reader.cancel();}
    expect(stream).toContain('event: target.event');expect(stream).toContain('"found":true');
  });
  it('searches evidence with escaped LIKE input filters and pagination totals',async()=>{
    const {app,db}=await setup();const project=db.project({name:'search project',kind:'software',authorizationConfirmed:true});const task=db.createTask(project.id,'file',{adapter:'file'},'search-task');const otherProject=db.project({name:'other project',kind:'software',authorizationConfirmed:true});const otherTask=db.createTask(otherProject.id,'security',{adapter:'security'},'other-task');
    const add=(taskId:string,kind:'EVIDENCE'|'INFERENCE',title:string,content:unknown)=>db.addEvidence({taskId,kind,title,source:'fixture',locator:'locator',content,sha256:'hash'});
    add(task.id,'EVIDENCE','100%_literal',{value:'first'});add(task.id,'INFERENCE','second inference',{value:'second'});add(otherTask.id,'EVIDENCE','other project',{value:'third'});
    expect((await app.inject({method:'GET',url:'/api/evidence/search'})).statusCode).toBe(401);expect((await app.inject({method:'GET',url:'/api/evidence/search',headers:auth})).statusCode).toBe(400);expect((await app.inject({method:'GET',url:`/api/evidence/search?q=${'x'.repeat(201)}`,headers:auth})).statusCode).toBe(400);
    const search=(params:Record<string,string>)=>app.inject({method:'GET',url:`/api/evidence/search?${new URLSearchParams(params)}`,headers:auth});
    const escaped=await search({q:'100%_'});expect(escaped.statusCode).toBe(200);expect(escaped.json().items.map((item:{title:string})=>item.title)).toEqual(['100%_literal']);expect(escaped.json().items[0]).toMatchObject({projectId:project.id,projectName:'search project',adapter:'file'});
    const percent=await search({q:'%'});expect(percent.json().total).toBe(1);const underscore=await search({q:'_'});expect(underscore.json().total).toBe(1);
    const filtered=await search({q:'no-such-evidence',kind:'INFERENCE',projectId:project.id,taskId:task.id});expect(filtered.json().total).toBe(0);
    const inference=await search({q:'inference',kind:'INFERENCE',projectId:project.id,taskId:task.id});expect(inference.json().total).toBe(1);
    const page=await search({q:'e',projectId:project.id,limit:'1',offset:'1'});expect(page.json()).toMatchObject({total:2,limit:1,offset:1});expect(page.json().items).toHaveLength(1);
  });
  it('enforces backup count and byte quotas without changing source records',async()=>{
    await withEnv({RE_MAX_BACKUPS:'1'},async()=>{const {app,db,backups}=await setup();const project=db.project({name:'count quota',kind:'software',authorizationConfirmed:true});const create=()=>app.inject({method:'POST',url:'/api/backups',headers:{...auth,'content-type':'application/json'},body:JSON.stringify({confirm:'CREATE_BACKUP'})});const results=await Promise.all([create(),create()]);expect(results.map(result=>result.statusCode).sort()).toEqual([201,409]);expect(results.find(result=>result.statusCode===409)?.json().error.code).toBe('CONFLICT');expect(backups.list()).toHaveLength(1);expect(db.getProject(project.id)?.name).toBe('count quota');});
    await withEnv({RE_MAX_BACKUP_BYTES:'1'},async()=>{const {app,db,backups}=await setup();const project=db.project({name:'byte quota',kind:'software',authorizationConfirmed:true});const settingsBefore=db.settings();const blocked=await app.inject({method:'POST',url:'/api/backups',headers:{...auth,'content-type':'application/json'},body:JSON.stringify({confirm:'CREATE_BACKUP'})});expect(blocked.statusCode).toBe(409);expect(blocked.json().error.code).toBe('CONFLICT');expect(backups.list()).toEqual([]);expect(db.settings()).toEqual(settingsBefore);expect(db.getProject(project.id)?.name).toBe('byte quota');});
  });
  it('enforces isolated restore directory and byte quotas without changing source records',async()=>{
    await withEnv({RE_MAX_RESTORE_DIRS:'1'},async()=>{const {app,db,dataDir}=await setup();const project=db.project({name:'restore dir quota',kind:'software',authorizationConfirmed:true});const created=await app.inject({method:'POST',url:'/api/backups',headers:{...auth,'content-type':'application/json'},body:JSON.stringify({confirm:'CREATE_BACKUP'})});const id=created.json().id as string;const preview=await app.inject({method:'POST',url:`/api/backups/${id}/preview`,headers:{...auth,'content-type':'application/json'},body:'{}'});expect(preview.statusCode).toBe(200);const restored=await app.inject({method:'POST',url:`/api/backups/${id}/restore`,headers:{...auth,'content-type':'application/json'},body:JSON.stringify({confirm:'RESTORE_BACKUP'})});expect(restored.statusCode).toBe(200);const blocked=await app.inject({method:'POST',url:`/api/backups/${id}/restore`,headers:{...auth,'content-type':'application/json'},body:JSON.stringify({confirm:'RESTORE_BACKUP'})});expect(blocked.statusCode).toBe(409);expect(blocked.json().error.code).toBe('CONFLICT');expect(existsSync(path.join(dataDir,'restores'))).toBe(true);expect(db.getProject(project.id)?.name).toBe('restore dir quota');});
    await withEnv({RE_MAX_RESTORE_BYTES:'1'},async()=>{const {app,db,dataDir}=await setup();const project=db.project({name:'restore byte quota',kind:'software',authorizationConfirmed:true});const created=await app.inject({method:'POST',url:'/api/backups',headers:{...auth,'content-type':'application/json'},body:JSON.stringify({confirm:'CREATE_BACKUP'})});const id=created.json().id as string;const blocked=await app.inject({method:'POST',url:`/api/backups/${id}/preview`,headers:{...auth,'content-type':'application/json'},body:'{}'});expect(blocked.statusCode).toBe(409);expect(blocked.json().error.code).toBe('CONFLICT');expect(existsSync(path.join(dataDir,'restores'))).toBe(false);expect(db.getProject(project.id)?.name).toBe('restore byte quota');});
  });
  it('creates verifies previews and restores backups only into isolated server directories',async()=>{
    const {app,db,dataDir}=await setup();const project=db.project({name:'backup source',kind:'software',authorizationConfirmed:true});const task=db.createTask(project.id,'file',{adapter:'file'},'backup-task-hash');
    expect((await app.inject({method:'GET',url:'/api/backups'})).statusCode).toBe(401);
    expect((await app.inject({method:'GET',url:'/api/backups/not-a-uuid/verify',headers:auth})).statusCode).toBe(400);
    expect((await app.inject({method:'POST',url:'/api/backups',headers:{...auth,'content-type':'application/json'},body:'{}'})).statusCode).toBe(400);
    const created=await app.inject({method:'POST',url:'/api/backups',headers:{...auth,'content-type':'application/json'},body:JSON.stringify({confirm:'CREATE_BACKUP'})});expect(created.statusCode).toBe(201);const backup=created.json();
    const list=await app.inject({method:'GET',url:'/api/backups',headers:auth});expect(list.json().map((item:{id:string})=>item.id)).toContain(backup.id);
    const verified=await app.inject({method:'GET',url:`/api/backups/${backup.id}/verify`,headers:auth});expect(verified.statusCode).toBe(200);expect(verified.json().valid).toBe(true);
    const events=await app.inject({method:'GET',url:`/api/backups/${backup.id}/events`,headers:auth});expect(events.statusCode).toBe(200);expect(events.json().map((event:{action:string})=>event.action)).toContain('backup.created');
    expect((await app.inject({method:'POST',url:`/api/backups/${backup.id}/preview`,headers:{...auth,'content-type':'application/json'},body:JSON.stringify({targetDir:path.join(dataDir,'unsafe')})})).statusCode).toBe(400);
    const preview=await app.inject({method:'POST',url:`/api/backups/${backup.id}/preview`,headers:{...auth,'content-type':'application/json'},body:'{}'});expect(preview.statusCode).toBe(200);expect(await within(path.join(dataDir,'restores'),preview.json().targetDir)).toBe(true);
    expect((await app.inject({method:'POST',url:`/api/backups/${backup.id}/restore`,headers:{...auth,'content-type':'application/json'},body:'{}'})).statusCode).toBe(400);
    expect((await app.inject({method:'POST',url:`/api/backups/${backup.id}/restore`,headers:{...auth,'content-type':'application/json'},body:JSON.stringify({confirm:'RESTORE_BACKUP',targetDir:path.join(dataDir,'unsafe')})})).statusCode).toBe(400);
    const restored=await app.inject({method:'POST',url:`/api/backups/${backup.id}/restore`,headers:{...auth,'content-type':'application/json'},body:JSON.stringify({confirm:'RESTORE_BACKUP'})});expect(restored.statusCode,`status=${restored.statusCode} body=${restored.body}`).toBe(200);expect(await within(path.join(dataDir,'restores'),restored.json().targetDir),`parent=${path.join(dataDir,'restores')} child=${restored.json().targetDir} status=${restored.statusCode} body=${restored.body}`).toBe(true);
    expect(db.getProject(project.id)?.name).toBe('backup source');expect(db.getTask(task.id)?.inputHash).toBe('backup-task-hash');
    const targetFile=restored.json().files[0].path as string;const target=new DatabaseSync(targetFile,{readOnly:true});try{expect(target.prepare('SELECT name FROM projects WHERE id=?').get(project.id)).toEqual({name:'backup source'});expect(target.prepare('SELECT input_hash FROM tasks WHERE id=?').get(task.id)).toEqual({input_hash:'backup-task-hash'});}finally{target.close();}
    await writeFile(backup.path as string,'corrupt');const corrupt=await app.inject({method:'POST',url:`/api/backups/${backup.id}/preview`,headers:{...auth,'content-type':'application/json'},body:'{}'});expect(corrupt.statusCode).toBe(409);
    expect((await app.inject({method:'GET',url:`/api/backups/${randomUUID()}/verify`,headers:auth})).statusCode).toBe(404);
  });
});
