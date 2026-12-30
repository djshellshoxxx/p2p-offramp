import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,writeFile,symlink,rm,mkdir} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';import{createHash}from'node:crypto';
import {validateAuthorityDecision,validateProposal,evaluateCompatibility}from'../index.ts';
import {checkGovernanceRecord}from'../../../scripts/governance/check.mjs';
const decision={version:1,decisionId:'a'.repeat(32),scope:'source',affectedCapability:'local-core',previousArtifactHash:null,nextArtifactHash:null,reviewers:[],evidencePaths:['evidence.txt'],status:'proposed'};
const proposal={version:1,id:'change-1',kind:'storage',priorVersion:'v1',proposedVersion:'v2',affectedSpecs:['spec.txt'],compatibleReaders:['v1','v2'],compatibleWriters:['v2'],migrationId:null,recoveryArtifactHashes:[],threatImpactPath:'threat.txt',testEvidencePaths:['evidence.txt'],status:'draft'};
test('exact inert schemas copy/freeze records; imported status or reviewer names confer no authority',()=>{
 const d=structuredClone(decision);const checked=validateAuthorityDecision(d);assert.equal(checked.ok,true);d.evidencePaths[0]='changed';assert.equal(checked.value.evidencePaths[0],'evidence.txt');assert.equal(Object.isFrozen(checked.value.reviewers),true);
 for(const status of ['draft','review','accepted','implemented']){const result=evaluateCompatibility('v2','v2',{...proposal,status});assert.equal(result.value.kind,'compatible');assert.equal(result.value.economicPreparationAllowed,false);assert.equal(result.value.authority,'inert-record-only');}
});
test('negative schema boundaries reject unknown properties, duplicates, versions, paths and hostile input',()=>{
 for(const change of [{extra:true},{decisionId:'A'.repeat(32)},{reviewers:['same','same']},{evidencePaths:['../secret']},{evidencePaths:['https://site/path']},{evidencePaths:['a%2fb']},{evidencePaths:['a\\b']},{evidencePaths:['/etc/passwd']},{evidencePaths:['a//b']},{scope:'admin'},{status:'implemented'},{nextArtifactHash:'0x'+'a'.repeat(64)}])assert.equal(validateAuthorityDecision({...decision,...change}).ok,false);
 assert.equal(validateAuthorityDecision({...decision,version:2}).error.code,'UNSUPPORTED_VERSION');assert.equal(validateProposal({...proposal,testEvidencePaths:Array.from({length:129},(_,i)=>`file-${i}`)}).error.code,'LIMIT_EXCEEDED');
 for(const change of [{kind:'governance'},{status:'proposed'},{compatibleReaders:['v1','v1']},{compatibleWriters:['*']},{proposedVersion:'v2 || execute'},{affectedSpecs:['spec.txt','spec.txt']},{recoveryArtifactHashes:['deadbeef']}])assert.equal(validateProposal({...proposal,...change}).ok,false);
 const hostile=Proxy.revocable({},{});hostile.revoke();assert.equal(validateProposal(hostile.proxy).ok,false);let reads=0;assert.equal(validateAuthorityDecision({...decision,get reviewers(){reads++;throw Error();}}).ok,false);assert.equal(reads,0);
});
test('exact compatibility table never infers semver support or allows inactive proposals',()=>{
 for(const [reader,writer,kind,rationale]of[['v1','v2','compatible','EXACT_MATCH'],['v1','v1','read-only','WRITER_UNSUPPORTED'],['v3','v2','unsupported','READER_UNSUPPORTED']])assert.deepEqual(evaluateCompatibility(reader,writer,proposal).value,{kind,rationale,economicPreparationAllowed:false,authority:'inert-record-only'});
 for(const status of ['rejected','retired'])assert.equal(evaluateCompatibility('v2','v2',{...proposal,status}).value.rationale,'PROPOSAL_INACTIVE');
});
test('status accessors are refused without executing before exact record validation',()=>{
 for(const [validate,record]of[[validateAuthorityDecision,decision],[validateProposal,proposal]]){
  for(const status of [record.status,'historical']){
   let reads=0;
   const hostile={...record};
   Object.defineProperty(hostile,'status',{enumerable:true,get(){reads++;return status;}});
   if(status==='historical')hostile.supersededBy='docs/adr/accepted.md';
   assert.equal(validate(hostile).ok,false);
   assert.equal(reads,0,'status selection must inspect an own data descriptor, never call a getter');
  }
 }
});
test('status and historical-pointer rules use one detached record snapshot',()=>{
 for(const [validate,record]of[[validateAuthorityDecision,decision],[validateProposal,proposal]]){
  for(const withPointer of [false,true]){
   let statusReads=0;
   const target={...record};
   if(withPointer)target.supersededBy='docs/adr/accepted.md';
   const changing=new Proxy(target,{getOwnPropertyDescriptor(object,key){
    const descriptor=Reflect.getOwnPropertyDescriptor(object,key);
    if(key==='status'){
     const first=withPointer?'historical':record.status,later=withPointer?record.status:'historical';
     return{...descriptor,value:++statusReads===1?first:later};
    }
    return descriptor;
   }});
   const checked=validate(changing);
   assert.equal(checked.ok,true);
   assert.equal(statusReads,1,'classification must not read input.status a second time');
   assert.equal(checked.value.status==='historical',Object.hasOwn(checked.value,'supersededBy'));
  }
 }
});
test('local evidence checks missing/dead files, digest linkage and symlink escape without executing files',async()=>{
 const root=await mkdtemp(join(tmpdir(),'governance-')),outside=await mkdtemp(join(tmpdir(),'gov-outside-'));
 try{
  const write=async record=>writeFile(join(root,'record.json'),JSON.stringify(record));await writeFile(join(root,'evidence.txt'),'inert code: never execute');await write(decision);assert.equal((await checkGovernanceRecord(root,'record.json')).ok,true);
  await write({...decision,evidencePaths:['missing']});assert.equal((await checkGovernanceRecord(root,'record.json')).ok,false);
  await writeFile(join(outside,'secret'),'outside');await symlink(join(outside,'secret'),join(root,'escape'));await write({...decision,evidencePaths:['escape']});assert.equal((await checkGovernanceRecord(root,'record.json')).ok,false);
  await mkdir(join(root,'directory'));await write({...decision,evidencePaths:['directory']});assert.equal((await checkGovernanceRecord(root,'record.json')).ok,false);
  await write({...decision,nextArtifactHash:'a'.repeat(64)});assert.equal((await checkGovernanceRecord(root,'record.json')).code,'ARTIFACT_HASH_UNMATCHED');
  const digest=createHash('sha256').update('inert code: never execute').digest('hex');await write({...proposal,affectedSpecs:[],threatImpactPath:'evidence.txt',recoveryArtifactHashes:[digest]});assert.equal((await checkGovernanceRecord(root,'record.json')).ok,true);
  await writeFile(join(root,'evidence.txt'),'altered');assert.equal((await checkGovernanceRecord(root,'record.json')).code,'ARTIFACT_HASH_UNMATCHED');
 }finally{await rm(root,{recursive:true,force:true});await rm(outside,{recursive:true,force:true});}
});
test('descriptor reads reject native final-component swaps and growth for both records and evidence',async()=>{
 const fs=(await import('node:fs/promises')).default,originalOpen=fs.open;
 const root=await mkdtemp(join(tmpdir(),'gov-race-')),outside=await mkdtemp(join(tmpdir(),'gov-race-outside-'));
 try{
  for(const [name,mode]of[['evidence.txt','symlink'],['evidence.txt','grow'],['record.json','grow']]){
   await fs.rm(join(root,'evidence.txt'),{force:true});await writeFile(join(root,'evidence.txt'),'safe');await writeFile(join(outside,'outside'),'untrusted outside');await writeFile(join(root,'record.json'),JSON.stringify(decision));
   let injected=false;
   fs.open=async(path,...args)=>{
    const handle=await originalOpen(path,...args);
    if(path===join(root,name)){
     const stat=handle.stat.bind(handle);
     handle.stat=async(...options)=>{const result=await stat(...options);if(!injected){injected=true;if(mode==='symlink'){await fs.unlink(path);await symlink(join(outside,'outside'),path);}else await fs.truncate(path,name==='record.json'?131073:16*1024*1024+1);}return result;};
    }
    return handle;
   };
   const result=await checkGovernanceRecord(root,'record.json');fs.open=originalOpen;
   assert.equal(injected,true);assert.equal(result.ok,false,`${name} ${mode} must not accept stale stat/path evidence`);
  }
 }finally{fs.open=originalOpen;await rm(root,{recursive:true,force:true});await rm(outside,{recursive:true,force:true});}
});
test('actual descriptor bytes enforce aggregate evidence cap and reject changed same-length content',async()=>{
 const fs=(await import('node:fs/promises')).default,originalOpen=fs.open;const root=await mkdtemp(join(tmpdir(),'gov-bytecap-'));
 try{
  const paths=Array.from({length:5},(_,i)=>`evidence-${i}`);for(const path of paths){await writeFile(join(root,path),'');await fs.truncate(join(root,path),16*1024*1024);}
  await writeFile(join(root,'record.json'),JSON.stringify({...decision,evidencePaths:paths}));assert.equal((await checkGovernanceRecord(root,'record.json')).code,'LIMIT_EXCEEDED');
  await writeFile(join(root,'small'),'a'.repeat(70000));await writeFile(join(root,'record.json'),JSON.stringify({...decision,evidencePaths:['small']}));let changed=false;
  fs.open=async(path,...args)=>{const handle=await originalOpen(path,...args);if(path===join(root,'small')){const read=handle.read.bind(handle);handle.read=async(...options)=>{const result=await read(...options);if(!changed){changed=true;await writeFile(path,'b'.repeat(70000));}return result;};}return handle;};
  assert.equal((await checkGovernanceRecord(root,'record.json')).ok,false);assert.equal(changed,true);
 }finally{fs.open=originalOpen;await rm(root,{recursive:true,force:true});}
});
const INDEX='docs/adr/ACCEPTED-DECISIONS-2026-11-04.md';
test('historical records carry a pointer to the accepted-decision index and are never compatible or pending',()=>{
 const oldDecision={...decision,status:'historical',supersededBy:INDEX},oldProposal={...proposal,status:'historical',supersededBy:INDEX};
 const d=validateAuthorityDecision(oldDecision),p=validateProposal(oldProposal);
 assert.equal(d.ok,true);assert.equal(p.ok,true);assert.equal(d.value.status,'historical');assert.equal(p.value.supersededBy,INDEX);
 assert.equal(evaluateCompatibility('v2','v2',oldProposal).value.rationale,'PROPOSAL_INACTIVE');assert.equal(evaluateCompatibility('v2','v2',oldProposal).value.kind,'unsupported');
 // A historical status without its pointer, or a pointer on a live status, is refused: no half-marked record exists.
 for(const bad of [{...decision,status:'historical'},{...decision,status:'historical',supersededBy:null},{...decision,supersededBy:INDEX},{...oldDecision,supersededBy:'../x'},{...oldDecision,supersededBy:'https://x/y'},{...oldDecision,extra:1}])assert.equal(validateAuthorityDecision(bad).ok,false);
 for(const bad of [{...proposal,status:'historical'},{...proposal,supersededBy:INDEX},{...oldProposal,supersededBy:''}])assert.equal(validateProposal(bad).ok,false);
});
test('the checker reports historical records as not pending and requires the pointer target to exist',async()=>{
 const root=await mkdtemp(join(tmpdir(),'gov-hist-'));
 try{
  await writeFile(join(root,'evidence.txt'),'inert');await mkdir(join(root,'docs/adr'),{recursive:true});await writeFile(join(root,INDEX),'index');
  const write=async record=>writeFile(join(root,'record.json'),JSON.stringify(record));
  await write({...decision,status:'historical',supersededBy:INDEX});
  const ok=await checkGovernanceRecord(root,'record.json');assert.equal(ok.ok,true);assert.equal(ok.status,'historical');assert.equal(ok.pending,false);assert.equal(ok.historical,true);
  await write(decision);const live=await checkGovernanceRecord(root,'record.json');assert.equal(live.pending,true);assert.equal(live.historical,false);
  await rm(join(root,INDEX));await write({...decision,status:'historical',supersededBy:INDEX});assert.equal((await checkGovernanceRecord(root,'record.json')).ok,false);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('Object.prototype.value/enumerable and non-enumerable own properties cannot bypass governance record descriptors or invoke getters',()=>{
 let getterCalls=0;
 const getterArr=[];
 Object.defineProperty(getterArr,'0',{enumerable:true,configurable:true,get(){getterCalls++;return'evidence.txt';}});
 const getterDecision={...decision};
 Object.defineProperty(getterDecision,'scope',{enumerable:true,configurable:true,get(){getterCalls++;return'source';}});
 const nonEnumDecision={...decision};
 Object.defineProperty(nonEnumDecision,'scope',{value:'source',enumerable:false,writable:true,configurable:true});
 const nonEnumArr=[];
 Object.defineProperty(nonEnumArr,'0',{value:'evidence.txt',enumerable:false,writable:true,configurable:true});

 Object.defineProperty(Object.prototype,'value',{configurable:true,writable:true,value:'POLLUTED'});
 Object.defineProperty(Object.prototype,'enumerable',{configurable:true,writable:true,value:true});
 try{
  assert.equal(validateAuthorityDecision(getterDecision).ok,false);
  assert.equal(validateAuthorityDecision({...decision,evidencePaths:getterArr}).ok,false);
  assert.equal(validateAuthorityDecision(nonEnumDecision).ok,false);
  assert.equal(validateAuthorityDecision({...decision,evidencePaths:nonEnumArr}).ok,false);
  assert.equal(validateProposal({...proposal,testEvidencePaths:getterArr}).ok,false);
 }finally{
  delete Object.prototype.value;
  delete Object.prototype.enumerable;
 }
 assert.equal(getterCalls,0);
});

test('lying Proxy ownKeys and single-pass supersededBy inspection prevent TOCTOU and duplicate-key spoofing',()=>{
 const baseKeys=['version','decisionId','scope','affectedCapability','previousArtifactHash','nextArtifactHash','reviewers','evidencePaths','status'];
 const dupKeysProxy=new Proxy(decision,{
  ownKeys(){return['version','version',...baseKeys.slice(2)];},
 });
 assert.equal(validateAuthorityDecision(dupKeysProxy).ok,false);

 const lyingArray=new Proxy(['evidence.txt'],{
  ownKeys(){return['sneaky','length'];},
 });
 assert.equal(validateAuthorityDecision({...decision,evidencePaths:lyingArray}).ok,false);

 // supersededBy must be inspected in a single pass (no pre-snapshot Object.hasOwn + second descriptor read)
 let supersededReads=0;
 const hist={...decision,status:'historical',supersededBy:INDEX};
 const singlePassProxy=new Proxy(hist,{
  getOwnPropertyDescriptor(target,key){
   if(key==='supersededBy')supersededReads++;
   return Reflect.getOwnPropertyDescriptor(target,key);
  },
 });
 const checked=validateAuthorityDecision(singlePassProxy);
 assert.equal(checked.ok,true);
 assert.equal(supersededReads,1,'supersededBy must be read exactly once during record snapshot');
});

test('Array.prototype[i] setters cannot strip reviewers, evidencePaths, or compatibility lists',()=>{
 let setterHits=0;
 Object.defineProperty(Array.prototype,'0',{configurable:true,get(){},set(){setterHits++;}});
 Object.defineProperty(Array.prototype,'1',{configurable:true,get(){},set(){setterHits++;}});
 let decRes,propRes,compatRes;
 try{
  decRes=validateAuthorityDecision({...decision,reviewers:['rev-a','rev-b'],evidencePaths:['a.txt','b.txt']});
  propRes=validateProposal(proposal);
  compatRes=evaluateCompatibility('v1','v2',proposal);
 }finally{
  delete Array.prototype['0'];
  delete Array.prototype['1'];
 }
 assert.equal(setterHits,0);
 assert.equal(decRes.ok,true);
 assert.deepEqual(decRes.value.reviewers,['rev-a','rev-b']);
 assert.deepEqual(decRes.value.evidencePaths,['a.txt','b.txt']);
 assert.equal(propRes.ok,true);
 assert.deepEqual(propRes.value.compatibleReaders,['v1','v2']);
 assert.equal(compatRes.ok,true);
 assert.equal(compatRes.value.kind,'compatible');
});

test('simultaneous intrinsic tampering cannot bypass validation, compatibility, error codes, or frozen error results',async()=>{
 const {governancePath}=await import('../index.ts');
 const saved=[];
 const patch=(obj,key,desc)=>{
  saved[saved.length]=[obj,key,Object.getOwnPropertyDescriptor(obj,key)];
  Object.defineProperty(obj,key,desc);
 };
 const restore=()=>{
  for(let i=saved.length-1;i>=0;i--){
   const item=saved[i];
   if(item[2])Object.defineProperty(item[0],item[1],item[2]);
   else delete item[0][item[1]];
  }
 };
 const OrigError=Error;
 patch(RegExp.prototype,'test',{configurable:true,writable:true,value(){return true;}});
 patch(Array.prototype,'includes',{configurable:true,writable:true,value(){return true;}});
 patch(Array.prototype,'some',{configurable:true,writable:true,value(){return false;}});
 patch(Array.prototype,'push',{configurable:true,writable:true,value(){throw new OrigError('TAMPERED_PUSH');}});
 patch(String.prototype,'split',{configurable:true,writable:true,value(){return['safe'];}});
 patch(String.prototype,'includes',{configurable:true,writable:true,value(){return false;}});
 patch(String.prototype,'startsWith',{configurable:true,writable:true,value(){return false;}});
 patch(Error,Symbol.hasInstance,{configurable:true,writable:true,value(){return false;}});
 patch(globalThis,'Set',{configurable:true,writable:true,value:class{get size(){return 0;}}});
 patch(globalThis,'Error',{configurable:true,writable:true,value:function(){throw new OrigError('TAMPERED_ERROR');}});
 let badScope,badVersion,overLimit,compatWrongReader,badPathThrew=false,goodDec,goodPath;
 try{
  badScope=validateAuthorityDecision({...decision,scope:'admin'});
  badVersion=validateAuthorityDecision({...decision,version:2});
  overLimit=validateProposal({...proposal,testEvidencePaths:Array.from({length:129},(_,i)=>`file-${i}`)});
  compatWrongReader=evaluateCompatibility('v999','v2',proposal);
  try{governancePath('../escape');}catch{badPathThrew=true;}
  goodDec=validateAuthorityDecision(decision);
  goodPath=governancePath('docs/.hidden/a..b');
 }finally{
  restore();
 }
 assert.equal(badScope.ok,false);
 assert.equal(Object.isFrozen(badScope),true);
 assert.equal(Object.isFrozen(badScope.error),true);
 assert.equal(badVersion.ok,false);
 assert.equal(badVersion.error.code,'UNSUPPORTED_VERSION');
 assert.equal(overLimit.ok,false);
 assert.equal(overLimit.error.code,'LIMIT_EXCEEDED');
 assert.equal(compatWrongReader.ok,true);
 assert.equal(compatWrongReader.value.rationale,'READER_UNSUPPORTED');
 assert.equal(compatWrongReader.value.kind,'unsupported');
 assert.equal(badPathThrew,true);
 assert.equal(goodDec.ok,true);
 assert.equal(goodPath,'docs/.hidden/a..b');
 // Additional governancePath and id boundary checks
 assert.equal(governancePath('a'.repeat(512)),'a'.repeat(512));
 assert.throws(()=>governancePath('a'.repeat(513)));
 for(const bad of ['','/a','a/','a//b','.','..','a/./b','a/../b','a\\b','a b']){
  assert.throws(()=>governancePath(bad),`bad path ${JSON.stringify(bad)}`);
 }
 assert.equal(validateAuthorityDecision({...decision,affectedCapability:'a..b'}).ok,false);
});

test('Low-2 boundaries: sparse-extra arrays, Proxy([]) spoofing, Object.prototype pollution, supersededBy strictness, and safeOperationId fallback',()=>{
 // Sparse array with extra named/symbol key matching ownKeys.length === length + 1
 const sparseExtra=new Array(2);sparseExtra[0]='a.txt';sparseExtra.extra='b.txt';
 assert.equal(validateAuthorityDecision({...decision,evidencePaths:sparseExtra}).ok,false);
 const sparseSym=new Array(2);sparseSym[0]='a.txt';sparseSym[Symbol('s')]='b.txt';
 assert.equal(validateAuthorityDecision({...decision,evidencePaths:sparseSym}).ok,false);
 // Proxy([]) spoofing Object.prototype
 const spoofedArr=new Proxy([],{getPrototypeOf(){return Object.prototype;}});
 assert.equal(validateAuthorityDecision(spoofedArr).ok,false);
 assert.equal(validateProposal(spoofedArr).ok,false);
 // Non-enumerable supersededBy on historical record & undefined supersededBy on live record
 const nonEnumHist={...decision,status:'historical'};
 Object.defineProperty(nonEnumHist,'supersededBy',{value:INDEX,enumerable:false,writable:true,configurable:true});
 assert.equal(validateAuthorityDecision(nonEnumHist).ok,false);
 assert.equal(validateAuthorityDecision({...decision,supersededBy:undefined}).ok,false);
 const liveChecked=validateAuthorityDecision(decision);
 assert.equal(liveChecked.ok,true);
 assert.equal(Object.hasOwn(liveChecked.value,'supersededBy'),false);
 // Object.prototype.{status,supersededBy,get,set} pollution + crypto.getRandomValues fallback
 const saved=[];
 const nullDesc=d=>Object.assign(Object.create(null),d);
 const patch=(obj,key,desc)=>{saved[saved.length]=[obj,key,Object.getOwnPropertyDescriptor(obj,key)];Object.defineProperty(obj,key,nullDesc(desc));};
 const restore=()=>{for(let i=saved.length-1;i>=0;i--){const it=saved[i];if(it[2])Object.defineProperty(it[0],it[1],nullDesc(it[2]));else delete it[0][it[1]];}};
 patch(globalThis.crypto,'getRandomValues',{configurable:true,writable:true,value(){throw new Error('NO_RNG');}});
 patch(Object.prototype,'status',{configurable:true,writable:true,value:'historical'});
 patch(Object.prototype,'supersededBy',{configurable:true,writable:true,value:INDEX});
 patch(Object.prototype,'get',{configurable:true,writable:true,value:()=>{}});
 patch(Object.prototype,'set',{configurable:true,writable:true,value:()=>{}});
 let okRes,failRes1,failRes2;
 try{
  okRes=validateAuthorityDecision(decision);
  failRes1=validateAuthorityDecision({...decision,version:2});
  failRes2=validateAuthorityDecision({...decision,version:2});
 }finally{restore();}
 assert.equal(okRes.ok,true);
 assert.equal(Object.hasOwn(okRes.value,'supersededBy'),false);
 assert.equal(failRes1.ok,false);
 assert.equal(failRes1.error.code,'UNSUPPORTED_VERSION');
 assert.match(failRes1.error.correlationId,/^[0-9a-f]{32}$/);
 assert.match(failRes2.error.correlationId,/^[0-9a-f]{32}$/);
 assert.notEqual(failRes1.error.correlationId,failRes2.error.correlationId);
});


