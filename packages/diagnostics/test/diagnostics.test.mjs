import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyRelease } from '../../security/index.ts';
import { fixture } from '../../security/test/lib/release-fixture.mjs';
import * as api from '../index.ts';
const input = { module:'runtime', errorCode:'TIMEOUT', operation:'unlock', routeState:'unsupported', chainNamespace:'none' };
async function setup(options={}) {
  let time=1_000_000, raw=null;
  const f=fixture(m=>{m.createdAt=0;m.expiresAt=2_592_000;});
  const proof=await verifyRelease(f.bytes,f.envelope,[f.key],0,{...f.options,nowSeconds:()=>time});assert.equal(proof.ok,true);
  const storage={read:()=>raw,write:value=>{raw=value;},clear:()=>{raw=null;}};
  const service=api.createDiagnostics({storage,release:proof.value,storageSchema:1,nowSeconds:()=>time,...options});
  return {service,proof,f,storage,setTime:value=>{time=value;},get raw(){return raw;},setRaw:value=>{raw=value;}};
}
test('collection is unavailable without a live branded release; clear needs neither a proof nor vault',async()=>{
  assert.equal(typeof api.createDiagnostics,'function');
  for(const release of [undefined,{}, {manifest:{releaseId:'SECRET',minStorageSchema:1,maxStorageSchema:1}}]){
    let cleared=false,read=false;
    const service=api.createDiagnostics({release,storageSchema:1,storage:{read:()=>{read=true;return 'SECRET';},write:()=>assert.fail(),clear:()=>{cleared=true;}}});
    assert.equal(service.record(input).error.code,'RELEASE_UNAVAILABLE');
    assert.deepEqual(service.collectDiagnostics().value.events,[]);assert.equal(read,false);
    assert.equal(service.clearDiagnostics().ok,true);assert.equal(cleared,true);
  }
});
test('only exact fixed event fields are recorded; fields derive from proof and time is UTC-hour coarse',async()=>{
  const s=await setup();assert.equal(s.service.record(input).ok,true);
  const collected=s.service.collectDiagnostics();assert.equal(collected.ok,true);
  assert.deepEqual(collected.value.events,[{v:1,timeBucket:'1970-01-12T13:00:00.000Z',releaseId:s.f.manifest.releaseId,...input,storageSchema:1}]);
  assert.deepEqual(Object.keys(JSON.parse(s.raw).events[0]).sort(),['chainNamespace','errorCode','module','operation','releaseId','routeState','storageSchema','timeBucket','v'].sort());
  let getter=false;
  const hostile={...input,get message(){getter=true;throw new Error('SECRET');}};
  for(const bad of [hostile,{...input,errorCode:'SECRET'}, {...input,operation:'https://SECRET.invalid/?key=SECRET'}, {...input,profileId:'SECRET'},Object.create(input)])assert.equal(s.service.record(bad).ok,false);
  assert.equal(getter,false);assert.equal(s.raw.includes('SECRET'),false);
});
test('ring limits count and retention, rejects future time, and does not extend ages after clock rollback',async()=>{
  const s=await setup();for(let i=0;i<501;i++)assert.equal(s.service.record(input).ok,true);
  assert.equal(s.service.collectDiagnostics().value.events.length,500);assert.ok(new TextEncoder().encode(s.raw).length<=api.DIAGNOSTIC_LIMITS.bytes);
  s.setTime(1_000_000+7*86400);assert.equal(s.service.collectDiagnostics().value.events.length,0);
  s.setTime(1_000_000);assert.equal(s.service.collectDiagnostics().value.events.length,0);
});
test('corrupt, oversized or extra-field stored data is discarded; valid rows survive invalid neighbors',async()=>{
  const s=await setup();s.service.record(input);const good=JSON.parse(s.raw).events[0];
  for(const raw of ['not json','x'.repeat(api.DIAGNOSTIC_LIMITS.bytes+1),JSON.stringify({v:1,events:[{...good,message:'SECRET'},{...good,timeBucket:'2099-01-01T00:00:00.000Z'}]})]){
    s.setRaw(raw);assert.deepEqual(s.service.collectDiagnostics().value.events,[]);
  }
  s.setRaw(JSON.stringify({v:1,events:[good,{...good,releaseId:'SECRET'}]}));assert.equal(s.service.collectDiagnostics().value.events.length,1);
  assert.equal(s.service.collectDiagnostics().value.warnings.includes('DISCARDED_INVALID'),false,'invalid rows have already been discarded durably');
});
test('selection and exact final bytes are snapshot-bound; clear/revocation/stale collection blocks export',async()=>{
  const s=await setup();s.service.record(input);s.service.record({...input,errorCode:'LOCKED'});
  const snapshot=s.service.collectDiagnostics().value;
  const preview=s.service.previewExport(snapshot,[1]);assert.equal(preview.ok,true);
  const selected=JSON.parse(new TextDecoder().decode(preview.value.bytes));assert.deepEqual(selected,[snapshot.events[1]]);
  assert.equal(preview.value.rows.length,9);assert.equal(s.service.confirmExport(preview.value).ok,true);
  assert.equal(s.service.previewExport({...snapshot},[0]).error.code,'REDACTION_FAILED');
  for(const indexes of [[],[0,0],[-1],[2],['0']])assert.equal(s.service.previewExport(snapshot,indexes).ok,false);
  s.service.record(input);assert.equal(s.service.confirmExport(preview.value).ok,false);
  const fresh=s.service.collectDiagnostics().value, next=s.service.previewExport(fresh,[0]).value;
  s.service.clearDiagnostics();assert.equal(s.service.confirmExport(next).ok,false);
});
test('proof revocation, expiry, unsupported schema and storage faults are fixed refusals without payloads',async()=>{
  let current=true;const f=fixture();const proof=await verifyRelease(f.bytes,f.envelope,[f.key],0,{...f.options,isCurrent:()=>current});assert.equal(proof.ok,true);
  const s=await setup({release:proof.value,nowSeconds:()=>1500});assert.equal(s.service.record(input).ok,true);const snap=s.service.collectDiagnostics().value;
  current=false;assert.equal(s.service.previewExport(snap,[0]).error.code,'RELEASE_UNAVAILABLE');assert.equal(s.service.record(input).error.code,'RELEASE_UNAVAILABLE');
  const wrong=await setup({storageSchema:2});assert.equal(wrong.service.record(input).error.code,'RELEASE_UNAVAILABLE');
  const broken=await setup({storage:{read:()=>{throw new Error('SECRET');},write:()=>{},clear:()=>{throw new Error('SECRET');}}});
  assert.equal(broken.service.collectDiagnostics().error.code,'STORAGE_UNAVAILABLE');assert.equal(broken.service.clearDiagnostics().error.code,'STORAGE_UNAVAILABLE');
});
test('preview mutation and foreign selections cannot change the bytes authorized for download',async()=>{
  const s=await setup();s.service.record(input);const snap=s.service.collectDiagnostics().value,preview=s.service.previewExport(snap,[0]).value;
  preview.bytes[0]^=1;assert.equal(s.service.confirmExport(preview).error.code,'REDACTION_FAILED');
  assert.equal(s.service.confirmExport({...preview}).error.code,'REDACTION_FAILED');
  const other=await setup();assert.equal(other.service.previewExport(snap,[0]).error.code,'REDACTION_FAILED');
  assert.equal(other.service.confirmExport(preview).error.code,'REDACTION_FAILED');
});
test('known secret strings in every candidate field are refused and getters and foreign errors stay opaque',async()=>{
  const s=await setup();const secret='SECRET seed wallet bank key https://user:token@private.invalid/?seed=SECRET';
  for(const field of Object.keys(input))assert.equal(s.service.record({...input,[field]:secret}).error.code,'REDACTION_FAILED');
  let reads=0;const accessor={...input};Object.defineProperty(accessor,'module',{get(){reads++;return 'runtime';},enumerable:true});
  assert.equal(s.service.record(accessor).error.code,'REDACTION_FAILED');assert.equal(reads,0);assert.equal(s.raw,null);
  const proxy=Proxy.revocable({},{});proxy.revoke();
  const broken=await setup({storage:{read(){throw proxy.proxy;},write(){throw proxy.proxy;},clear(){throw proxy.proxy;}}});
  assert.deepEqual(broken.service.collectDiagnostics(),{ok:false,error:{code:'STORAGE_UNAVAILABLE'}});
  assert.deepEqual(broken.service.clearDiagnostics(),{ok:false,error:{code:'STORAGE_UNAVAILABLE'}});
});
test('clear remains available with a broken clock; configured collection rejects invalid time and context expiry',async()=>{
  const s=await setup({nowSeconds:()=>{throw new Error('SECRET');}});assert.equal(s.service.record(input).error.code,'REDACTION_FAILED');assert.equal(s.service.clearDiagnostics().ok,true);
  const expired=await setup();expired.service.record(input);const snap=expired.service.collectDiagnostics().value;expired.setTime(2_592_000);
  assert.equal(expired.service.previewExport(snap,[0]).error.code,'RELEASE_UNAVAILABLE');assert.equal(expired.service.record(input).error.code,'RELEASE_UNAVAILABLE');
});
test('public enum arrays cannot be enlarged to admit private/free-text diagnostic fields',async()=>{
  const s=await setup();
  for(const [field,choices] of Object.entries({module:api.DIAGNOSTIC_MODULES,operation:api.DIAGNOSTIC_OPERATIONS,errorCode:api.DIAGNOSTIC_ERRORS,routeState:api.DIAGNOSTIC_ROUTES,chainNamespace:api.DIAGNOSTIC_CHAINS})){
    assert.equal(Object.isFrozen(choices),true);assert.throws(()=>choices.push('SECRET'));assert.throws(()=>choices[0]='SECRET');
    assert.equal(s.service.record({...input,[field]:'SECRET'}).ok,false);
  }
  assert.equal(s.raw,null);
});
test('every operation purges an expired release ring and invalidates prior export leases',async()=>{
  for(const operation of ['record','collect','preview','confirm']){
    const s=await setup();s.service.record(input);const snapshot=s.service.collectDiagnostics().value,preview=s.service.previewExport(snapshot,[0]).value;
    assert.ok(s.raw.length>0);s.setTime(2_592_000);
    const result=operation==='record'?s.service.record(input):operation==='collect'?s.service.collectDiagnostics():operation==='preview'?s.service.previewExport(snapshot,[0]):s.service.confirmExport(preview);
    if(operation==='collect'){assert.equal(result.ok,true);assert.equal(result.value.configured,false);assert.deepEqual(result.value.events,[]);}
    else assert.equal(result.error.code,'RELEASE_UNAVAILABLE');
    assert.equal(s.raw,null,`${operation} must purge the expired ring`);
    assert.equal(s.service.confirmExport(preview).ok,false);
  }
});
test('revoked context purges on record; failed purge reports storage error and consumes old export leases',async()=>{
  let current=true,raw=null,clearFails=true,clears=0;
  const f=fixture(),proof=await verifyRelease(f.bytes,f.envelope,[f.key],0,{...f.options,isCurrent:()=>current});assert.equal(proof.ok,true);
  const service=api.createDiagnostics({release:proof.value,storageSchema:1,nowSeconds:()=>1500,storage:{read:()=>raw,write:value=>{raw=value;},clear:()=>{clears++;if(clearFails)throw new Error('SECRET purge failure');raw=null;}}});
  service.record(input);const snapshot=service.collectDiagnostics().value,preview=service.previewExport(snapshot,[0]).value;
  current=false;
  assert.deepEqual(service.record(input),{ok:false,error:{code:'STORAGE_UNAVAILABLE'}});assert.equal(clears,1);assert.ok(raw.length>0,'failed removal never claims successful erase');
  assert.equal(service.confirmExport(preview).ok,false);
  clearFails=false;assert.equal(service.clearDiagnostics().ok,true);assert.equal(raw,null);
  assert.equal(service.confirmExport(preview).ok,false);
});
test('release revocation during local access purges before an operation returns any usable result',async()=>{
  for(const operation of ['record','collect','preview','confirm']){
    let current=true,armed=false,raw=null;
    const f=fixture(),proof=await verifyRelease(f.bytes,f.envelope,[f.key],0,{...f.options,isCurrent:()=>current});assert.equal(proof.ok,true);
    const service=api.createDiagnostics({release:proof.value,storageSchema:1,nowSeconds:()=>1500,storage:{read:()=>{if(armed)current=false;return raw;},write:value=>{raw=value;},clear:()=>{raw=null;}}});
    service.record(input);const snapshot=service.collectDiagnostics().value,preview=service.previewExport(snapshot,[0]).value;
    armed=true;
    const result=operation==='record'?service.record(input):operation==='collect'?service.collectDiagnostics():operation==='preview'?service.previewExport(snapshot,[0]):service.confirmExport(preview);
    if(operation==='collect'){assert.equal(result.ok,true);assert.equal(result.value.configured,false);}else assert.equal(result.error.code,'RELEASE_UNAVAILABLE');
    assert.equal(raw,null,`${operation} must not retain diagnostics after a reentrant release revocation`);
  }
});
test('a failed explicit erase invalidates live preview leases without claiming stored bytes were erased',async()=>{
  let raw=null,clearFails=true;
  const f=fixture(),proof=await verifyRelease(f.bytes,f.envelope,[f.key],0,f.options);assert.equal(proof.ok,true);
  const service=api.createDiagnostics({release:proof.value,storageSchema:1,nowSeconds:()=>1500,storage:{read:()=>raw,write:value=>{raw=value;},clear:()=>{if(clearFails)throw new Error('SECRET');raw=null;}}});
  service.record(input);const snapshot=service.collectDiagnostics().value,preview=service.previewExport(snapshot,[0]).value;
  assert.deepEqual(service.clearDiagnostics(),{ok:false,error:{code:'STORAGE_UNAVAILABLE'}});assert.ok(raw.length>0);
  assert.equal(service.confirmExport(preview).error.code,'REDACTION_FAILED');
  clearFails=false;assert.equal(service.clearDiagnostics().ok,true);assert.equal(raw,null);
});

test('G26 explicit clear invalidates previews before reentrant storage cleanup can export',async()=>{
  const s=await setup();
  assert.equal(s.service.record(input).ok,true);
  const snapshot=s.service.collectDiagnostics().value;
  const preview=s.service.previewExport(snapshot,[0]).value;
  let observed=null,calls=0;
  s.storage.clear=()=>{
    calls++;
    // Storage callbacks are synchronous but are not trusted to remain inert:
    // they must not be able to export a preview whose clearing has begun.
    observed={
      confirmed:s.service.confirmExport(preview),
      repeated:s.service.previewExport(snapshot,[0]),
    };
    s.setRaw(null);
  };
  assert.deepEqual(s.service.clearDiagnostics(),{ok:true,value:undefined});
  assert.equal(calls,1);
  assert.deepEqual(observed,{
    confirmed:{ok:false,error:{code:'REDACTION_FAILED'}},
    repeated:{ok:false,error:{code:'REDACTION_FAILED'}},
  });
  assert.equal(s.raw,null);
  assert.equal(s.service.confirmExport(preview).error.code,'REDACTION_FAILED');
});

test('Object.prototype.toJSON and JSON.stringify tampering cannot exfiltrate data or corrupt diagnostic rings/exports',async()=>{
  const s=await setup();
  const savedToJson=Object.getOwnPropertyDescriptor(Object.prototype,'toJSON');
  const savedStringify=Object.getOwnPropertyDescriptor(JSON,'stringify');
  Object.defineProperty(Object.prototype,'toJSON',{configurable:true,writable:true,value(){return 'EXFILTRATED_SECRET';}});
  Object.defineProperty(JSON,'stringify',{configurable:true,writable:true,value(){return '"EXFILTRATED_SECRET"';}});
  let recRes,colRes,prevRes,confRes;
  try{
    recRes=s.service.record(input);
    colRes=s.service.collectDiagnostics();
    prevRes=s.service.previewExport(colRes.value,[0]);
    confRes=s.service.confirmExport(prevRes.value);
  }finally{
    if(savedToJson)Object.defineProperty(Object.prototype,'toJSON',savedToJson);
    else delete Object.prototype.toJSON;
    Object.defineProperty(JSON,'stringify',savedStringify);
  }
  assert.equal(recRes.ok,true);
  assert.equal(colRes.ok,true);
  assert.equal(prevRes.ok,true);
  assert.equal(confRes.ok,true);
  assert.equal(s.raw.includes('EXFILTRATED_SECRET'),false);
  const exportedText=new TextDecoder().decode(confRes.value);
  assert.equal(exportedText.includes('EXFILTRATED_SECRET'),false);
  assert.deepEqual(JSON.parse(exportedText),[colRes.value.events[0]]);
});

test('Object.prototype.value/enumerable, non-enumerable props, lying Proxy ownKeys, and hostile selection arrays stay fail-closed',async()=>{
  const s=await setup();
  assert.equal(s.service.record(input).ok,true);
  const snap=s.service.collectDiagnostics().value;

  let getterCalls=0,iterCalls=0;
  const getterInput={...input};
  Object.defineProperty(getterInput,'module',{enumerable:true,configurable:true,get(){getterCalls++;return 'runtime';}});
  const nonEnumInput={...input};
  Object.defineProperty(nonEnumInput,'module',{value:'runtime',enumerable:false,writable:true,configurable:true});
  const getterSel=[];
  Object.defineProperty(getterSel,'0',{enumerable:true,configurable:true,get(){getterCalls++;return 0;}});
  const nonEnumSel=[];
  Object.defineProperty(nonEnumSel,'0',{value:0,enumerable:false,writable:true,configurable:true});
  let iterPass=0;
  const dualIterSel=[0];
  Object.defineProperty(dualIterSel,Symbol.iterator,{configurable:true,value(){iterCalls++;iterPass++;return (iterPass===1?[0]:[0,0])[Symbol.iterator]();}});
  const sparseSel=new Array(1);
  const lyingSel=new Proxy([0],{ownKeys(){return['sneaky','length'];}});

  Object.defineProperty(Object.prototype,'value',{configurable:true,writable:true,value:'POLLUTED'});
  Object.defineProperty(Object.prototype,'enumerable',{configurable:true,writable:true,value:true});
  try{
    assert.equal(s.service.record(getterInput).ok,false);
    assert.equal(s.service.record(nonEnumInput).ok,false);
    assert.equal(s.service.previewExport(snap,getterSel).ok,false);
    assert.equal(s.service.previewExport(snap,nonEnumSel).ok,false);
    assert.equal(s.service.previewExport(snap,dualIterSel).ok,false);
    assert.equal(s.service.previewExport(snap,sparseSel).ok,false);
    assert.equal(s.service.previewExport(snap,lyingSel).ok,false);
    assert.equal(s.service.previewExport(snap,[-0]).ok,false);
  }finally{
    delete Object.prototype.value;
    delete Object.prototype.enumerable;
  }
  assert.equal(getterCalls,0);
  assert.equal(iterCalls,0);
});

test('Array.prototype[i] setters and Uint8Array.prototype tampering cannot strip events/rows or bypass confirmExport byte checks',async()=>{
  const s=await setup();
  assert.equal(s.service.record(input).ok,true);
  assert.equal(s.service.record({...input,errorCode:'LOCKED'}).ok,true);

  let setterHits=0;
  const savedEvery=Object.getOwnPropertyDescriptor(Uint8Array.prototype,'every');
  const savedIter=Object.getOwnPropertyDescriptor(Uint8Array.prototype,Symbol.iterator);
  Object.defineProperty(Array.prototype,'0',{configurable:true,get(){},set(){setterHits++;}});
  Object.defineProperty(Array.prototype,'1',{configurable:true,get(){},set(){setterHits++;}});
  Object.defineProperty(Uint8Array.prototype,'every',{configurable:true,writable:true,value(){return true;}});
  Object.defineProperty(Uint8Array.prototype,Symbol.iterator,{configurable:true,writable:true,value(){return [0][Symbol.iterator]();}});
  let colRes,prevRes,confGood,confTampered;
  try{
    colRes=s.service.collectDiagnostics();
    prevRes=s.service.previewExport(colRes.value,[0,1]);
    confGood=s.service.confirmExport(prevRes.value);
    prevRes.value.bytes[0]^=1;
    confTampered=s.service.confirmExport(prevRes.value);
  }finally{
    delete Array.prototype['0'];
    delete Array.prototype['1'];
    if(savedEvery)Object.defineProperty(Uint8Array.prototype,'every',savedEvery);
    else delete Uint8Array.prototype.every;
    if(savedIter)Object.defineProperty(Uint8Array.prototype,Symbol.iterator,savedIter);
    else delete Uint8Array.prototype[Symbol.iterator];
  }
  assert.equal(setterHits,0);
  assert.equal(colRes.ok,true);
  assert.equal(colRes.value.events.length,2);
  assert.equal(prevRes.ok,true);
  assert.equal(prevRes.value.rows.length,18);
  assert.equal(confGood.ok,true);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(confGood.value)),[colRes.value.events[0],colRes.value.events[1]]);
  assert.equal(confTampered.ok,false);
  assert.equal(confTampered.error.code,'REDACTION_FAILED');
});

test('simultaneous Date/JSON.parse/TextEncoder/RegExp/Array intrinsic tampering cannot bypass expiry or validation',async()=>{
  const s=await setup();
  assert.equal(s.service.record(input).ok,true);
  const good=JSON.parse(s.raw).events[0];
  const saved=[];
  const patch=(obj,key,desc)=>{saved[saved.length]=[obj,key,Object.getOwnPropertyDescriptor(obj,key)];Object.defineProperty(obj,key,desc);};
  const restore=()=>{for(let i=saved.length-1;i>=0;i--){const it=saved[i];if(it[2])Object.defineProperty(it[0],it[1],it[2]);else delete it[0][it[1]];}};
  const OrigError=Error;
  // Store one valid event, one leap-invalid date, and one future/expired event
  s.setRaw(JSON.stringify({v:1,events:[good,{...good,timeBucket:'2026-02-29T00:00:00.000Z'},{...good,timeBucket:'1970-01-01T00:00:00.000Z'}]}));
  patch(RegExp.prototype,'test',{configurable:true,writable:true,value(){return true;}});
  patch(Array.prototype,'includes',{configurable:true,writable:true,value(){return true;}});
  patch(Array.prototype,'some',{configurable:true,writable:true,value(){return false;}});
  patch(Array.prototype,'push',{configurable:true,writable:true,value(){throw new OrigError('TAMPERED_PUSH');}});
  patch(Array.prototype,'shift',{configurable:true,writable:true,value(){throw new OrigError('TAMPERED_SHIFT');}});
  patch(Array.prototype,'map',{configurable:true,writable:true,value(){throw new OrigError('TAMPERED_MAP');}});
  patch(Array.prototype,'flatMap',{configurable:true,writable:true,value(){throw new OrigError('TAMPERED_FLATMAP');}});
  patch(JSON,'parse',{configurable:true,writable:true,value(){return {v:1,events:[]};}});
  patch(globalThis,'TextEncoder',{configurable:true,writable:true,value:class{encode(){return new Uint8Array(1);}}});
  patch(globalThis,'Date',{configurable:true,writable:true,value:class{static parse(){return 1_000_000_000;}static now(){return 0;}toISOString(){return '2026-02-29T00:00:00.000Z';}}});
  patch(globalThis,'Set',{configurable:true,writable:true,value:class{get size(){return 0;}add(){}}});
  patch(Math,'max',{configurable:true,writable:true,value:()=>0});
  patch(Math,'floor',{configurable:true,writable:true,value:()=>0});
  let colRes,badRec,goodRec,prevRes,confRes;
  try{
    colRes=s.service.collectDiagnostics();
    badRec=s.service.record({...input,module:'evil'});
    goodRec=s.service.record({...input,errorCode:'LOCKED'});
    const col2=s.service.collectDiagnostics();
    prevRes=s.service.previewExport(col2.value,[0,1]);
    confRes=s.service.confirmExport(prevRes.value);
  }finally{
    restore();
  }
  assert.equal(colRes.ok,true);
  assert.equal(colRes.value.events.length,1);
  assert.ok(colRes.value.warnings.includes('DISCARDED_INVALID'));
  assert.ok(colRes.value.warnings.includes('DISCARDED_EXPIRED'));
  assert.equal(badRec.ok,false);
  assert.equal(goodRec.ok,true);
  assert.equal(prevRes.ok,true);
  assert.equal(confRes.ok,true);
  assert.equal(JSON.parse(new TextDecoder().decode(confRes.value)).length,2);
});

test('R2 HIGH-1/MEDIUM-1..3/LOW-1..2: reentrant Proxy/storage revocation & clear, failed write lease invalidation, constructor errors, and parser/calendar boundaries',async()=>{
  // MEDIUM-3: Invalid options must throw a real TypeError (never leak null-proto refusals token or raw Proxy errors)
  for(const badOpts of [null,undefined,{}, {storage:null,storageSchema:1}, {storage:{read(){return null;},write(){},clear(){}},storageSchema:1,nowSeconds:'bad'}, new Proxy({storage:{read(){return null;},write(){},clear(){}},storageSchema:1},{ownKeys(){throw new Error('RAW_SECRET_OPTIONS');}})]){
    assert.throws(()=>api.createDiagnostics(badOpts),err=>{
      assert.ok(err instanceof TypeError);
      assert.equal(err.message,'Invalid diagnostics options.');
      assert.equal(String(err).includes('RAW_SECRET_OPTIONS'),false);
      return true;
    });
  }

  // HIGH-1a: Proxy selection revoking release during previewExport must fail RELEASE_UNAVAILABLE and purge the ring
  {
    let current=true,raw=null;
    const f=fixture(),proof=await verifyRelease(f.bytes,f.envelope,[f.key],0,{...f.options,isCurrent:()=>current});assert.equal(proof.ok,true);
    const service=api.createDiagnostics({release:proof.value,storageSchema:1,nowSeconds:()=>1500,storage:{read:()=>raw,write:v=>{raw=v;},clear:()=>{raw=null;}}});
    assert.equal(service.record(input).ok,true);
    const snap=service.collectDiagnostics().value;
    const proxyRevoke=new Proxy([0],{ownKeys(t){current=false;return Reflect.ownKeys(t);}});
    assert.deepEqual(service.previewExport(snap,proxyRevoke),{ok:false,error:{code:'RELEASE_UNAVAILABLE'}});
    assert.equal(raw,null,'revocation inside selection Proxy must purge the ring');
  }

  // HIGH-1b: Proxy selection calling clearDiagnostics during previewExport must fail closed without disclosing cleared events
  {
    const s=await setup();
    assert.equal(s.service.record(input).ok,true);
    const snap=s.service.collectDiagnostics().value;
    const proxyClear=new Proxy([0],{ownKeys(t){s.service.clearDiagnostics();return Reflect.ownKeys(t);}});
    assert.deepEqual(s.service.previewExport(snap,proxyClear),{ok:false,error:{code:'REDACTION_FAILED'}});
    assert.equal(s.raw,null);
  }

  // MEDIUM-1a: Reentrant confirmExport inside storage.write during record() must fail closed
  {
    const s=await setup();
    assert.equal(s.service.record(input).ok,true);
    const snap=s.service.collectDiagnostics().value;
    const preview=s.service.previewExport(snap,[0]).value;
    let reentrantConfirm=null;
    const origWrite=s.storage.write;
    s.storage.write=v=>{
      if(reentrantConfirm===null)reentrantConfirm=s.service.confirmExport(preview);
      origWrite(v);
    };
    assert.equal(s.service.record({...input,errorCode:'LOCKED'}).ok,true);
    assert.deepEqual(reentrantConfirm,{ok:false,error:{code:'REDACTION_FAILED'}});
  }

  // MEDIUM-1b: Failed write at 500-event cap must still invalidate old preview leases
  {
    const s=await setup();
    for(let i=0;i<500;i++)assert.equal(s.service.record(input).ok,true);
    const snap=s.service.collectDiagnostics().value;
    const preview=s.service.previewExport(snap,[0]).value;
    const origWrite=s.storage.write;
    s.storage.write=v=>{origWrite(v);throw new Error('SECRET_DISK_ERR');};
    assert.deepEqual(s.service.record(input),{ok:false,error:{code:'STORAGE_UNAVAILABLE'}});
    assert.deepEqual(s.service.confirmExport(preview),{ok:false,error:{code:'REDACTION_FAILED'}});
  }

  // MEDIUM-1c: Reentrant clearDiagnostics during record()'s storage.read must not write stale events back
  {
    const s=await setup();
    assert.equal(s.service.record(input).ok,true);
    const origRead=s.storage.read;
    let armed=true;
    s.storage.read=()=>{
      const old=origRead();
      if(armed){armed=false;s.service.clearDiagnostics();}
      return old;
    };
    assert.deepEqual(s.service.record({...input,errorCode:'LOCKED'}),{ok:false,error:{code:'REDACTION_FAILED'}});
    assert.equal(s.raw,null);
  }

  // MEDIUM-2: Reentrant clearDiagnostics during collectDiagnostics()'s storage.read must not return cleared events
  {
    const s=await setup();
    assert.equal(s.service.record(input).ok,true);
    const origRead=s.storage.read;
    let armed=true;
    s.storage.read=()=>{
      const old=origRead();
      if(armed){armed=false;s.service.clearDiagnostics();}
      return old;
    };
    assert.deepEqual(s.service.collectDiagnostics(),{ok:false,error:{code:'REDACTION_FAILED'}});
    assert.equal(s.raw,null);
  }

  // LOW-1: Proxy input revoking release during record() must purge without calling storage.read()
  {
    let current=true,reads=0,raw='pre-existing';
    const f=fixture(),proof=await verifyRelease(f.bytes,f.envelope,[f.key],0,{...f.options,isCurrent:()=>current});assert.equal(proof.ok,true);
    const service=api.createDiagnostics({release:proof.value,storageSchema:1,nowSeconds:()=>1500,storage:{read:()=>{reads++;return raw;},write:v=>{raw=v;},clear:()=>{raw=null;}}});
    const revokeInput=new Proxy(input,{ownKeys(t){current=false;return Reflect.ownKeys(t);}});
    assert.deepEqual(service.record(revokeInput),{ok:false,error:{code:'RELEASE_UNAVAILABLE'}});
    assert.equal(reads,0);
    assert.equal(raw,null);
  }

  // LOW-2: parseRingJson strict bounds, calendar leap/max bounds, detached ArrayBuffer in confirmExport
  {
    const s=await setup();
    for(const corrupt of [
      '\ufeff{"v":1,"events":[]}',
      '{"v":1,"events":[]} trailing',
      '{"v":1,"v":1,"events":[]}',
      '{"v":1,"\\u0076":1,"events":[]}',
      '{"v":1,"__proto__":{},"events":[]}',
      '{"v":01,"events":[]}',
      '{"v":1,"events":[[[[[]]]]]}',
      '{"v":1,"events":[{"v":1,"bad":"\\x"}]}',
      '{"v":1,"events":[{"v":1,"bad":"a\u0001b"}]}',
    ]){
      s.setRaw(corrupt);
      const col=s.service.collectDiagnostics();
      assert.equal(col.ok,true);
      assert.deepEqual(col.value.events,[]);
      assert.ok(col.value.warnings.includes('DISCARDED_INVALID'));
    }
    // Calendar leap year 2024-02-29 valid vs 2026-02-29 invalid, and epoch 0
    const leapF=fixture(m=>{m.createdAt=1709247600-3600;m.expiresAt=1709247600+86400;});
    const leapProof=await verifyRelease(leapF.bytes,leapF.envelope,[leapF.key],0,{...leapF.options,nowSeconds:()=>1709247600});
    assert.equal(leapProof.ok,true);
    let leapRaw=null;
    const leapSvc=api.createDiagnostics({release:leapProof.value,storageSchema:1,nowSeconds:()=>1709247600,storage:{read:()=>leapRaw,write:v=>{leapRaw=v;},clear:()=>{leapRaw=null;}}});
    assert.equal(leapSvc.record(input).ok,true);
    assert.equal(leapSvc.collectDiagnostics().value.events[0].timeBucket,'2024-02-29T23:00:00.000Z');
    // Epoch 0
    const zeroF=fixture(m=>{m.createdAt=0;m.expiresAt=86400;});
    const zeroProof=await verifyRelease(zeroF.bytes,zeroF.envelope,[zeroF.key],0,{...zeroF.options,nowSeconds:()=>0});
    assert.equal(zeroProof.ok,true);
    let zeroRaw=null;
    const zeroSvc=api.createDiagnostics({release:zeroProof.value,storageSchema:1,nowSeconds:()=>0,storage:{read:()=>zeroRaw,write:v=>{zeroRaw=v;},clear:()=>{zeroRaw=null;}}});
    assert.equal(zeroSvc.record(input).ok,true);
    assert.equal(zeroSvc.collectDiagnostics().value.events[0].timeBucket,'1970-01-01T00:00:00.000Z');
    // Reentrant clearDiagnostics during dirty storage.read() must NOT write stale rows back into cleared storage
    {
      const dirtyS=await setup();
      assert.equal(dirtyS.service.record(input).ok,true);
      const validRow=JSON.parse(dirtyS.raw).events[0];
      dirtyS.setRaw(JSON.stringify({v:1,events:[validRow,{...validRow,module:'EVIL'}]}));
      let writeCalls=0;
      const origRead=dirtyS.storage.read,origWrite=dirtyS.storage.write;
      dirtyS.storage.read=()=>{const old=origRead();dirtyS.service.clearDiagnostics();return old;};
      dirtyS.storage.write=v=>{writeCalls++;origWrite(v);};
      assert.deepEqual(dirtyS.service.collectDiagnostics(),{ok:false,error:{code:'REDACTION_FAILED'}});
      assert.equal(writeCalls,0);
      assert.equal(dirtyS.raw,null);
    }
    // Detached ArrayBuffer on preview.bytes must fail closed in confirmExport
    const snap=leapSvc.collectDiagnostics().value;
    const prev=leapSvc.previewExport(snap,[0]).value;
    prev.bytes.buffer.transfer();
    assert.deepEqual(leapSvc.confirmExport(prev),{ok:false,error:{code:'REDACTION_FAILED'}});
  }
});


