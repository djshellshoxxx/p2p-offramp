import test from 'node:test';
import assert from 'node:assert/strict';
import {getEventListeners} from 'node:events';
import {createEvmExecution,parsePreparedEvmRequest} from '../src/evm-execution.ts';
const account='0x'+'12'.repeat(20),to='0x'+'34'.repeat(20),hash='0x'+'56'.repeat(32);
const success=value=>({ok:true,value});
const val=r=>{assert.equal(r.ok,true,JSON.stringify(r));return r.value;};
const err=(r,code)=>{assert.equal(r.ok,false,JSON.stringify(r));assert.equal(r.error.code,code);assert.doesNotMatch(JSON.stringify(r),/SECRET|https:\/\//);};
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve};};
function setup(change={}){
 const request={version:1,chainId:'31337',from:account,to,value:'7',data:'0x1234',nonce:'1'};
 const intent={version:1,intentId:Buffer.alloc(32,1).toString('base64url'),binding:{chain:'evm',networkId:'local-evm',deploymentId:'escrow-v1',tradeId:'trade-1'},account,action:'fund',state:'prepared',walletGeneration:3,expectedEscrowState:'absent',preparedRequest:JSON.stringify(request),submission:{chain:'evm',hash:null,nonce:'1'},replacementOf:null,createdAt:0,updatedAt:0};
 const events=[];let current=true,state='absent';const session={account,chainId:'31337',generation:3};
 const journal={reserve:async()=>{events.push('reserve');if(state!=='absent')return{ok:false,error:{code:'CONFLICT'}};state='prepared';return success('record');},markSending:async()=>{events.push('marker');assert.equal(state,'prepared');state='broadcast-unknown';return success(undefined);},recordBroadcast:async(_id,result)=>{events.push('known-hash');assert.equal(result,hash);state='pending';return success(undefined);}};
 const provider={request:async({method,params})=>{events.push(method);if(method==='eth_accounts')return[account];if(method==='eth_chainId')return'0x7a69';if(method==='eth_sendTransaction'){assert.equal(state,'broadcast-unknown');assert.deepEqual(params,[{from:account,to,value:'0x7',data:'0x1234',nonce:'0x1',chainId:'0x7a69'}]);return hash;}throw Error('unexpected');}};
 const options={provider,session,isCurrent:()=>current,journal,validateCanonical:async(_intent,tx)=>{assert.deepEqual(tx,request);return success(undefined);},...change};
 return{execution:createEvmExecution(options),intent,request,events,provider,journal,options,setCurrent:v=>current=v,state:()=>state};
}
test('explicit send is preceded by reservation and durable marker, persisted hash, no duplicate attempt',async()=>{
 const s=setup();assert.deepEqual(val(await s.execution.submit(s.intent,0)),{hash});assert.deepEqual(s.events,['eth_accounts','eth_chainId','reserve','marker','eth_accounts','eth_chainId','eth_sendTransaction','known-hash']);err(await s.execution.submit(s.intent,0),'CONFLICT');assert.equal(s.events.filter(x=>x==='eth_sendTransaction').length,1);s.execution.dispose();err(await s.execution.submit(s.intent,0),'LOCKED');
});
test('strict prepared transactions reject unknown fields, noncanonical JSON, malformed quantities and binding mismatch',async()=>{
 for(const change of [{extra:true},{to:'0x'+'00'.repeat(20)},{from:account.toUpperCase()},{nonce:'01'},{nonce:String(1n<<64n)},{value:'-1'},{data:'0x1'},{chainId:'0'}]){
  const s=setup(),intent={...s.intent,preparedRequest:JSON.stringify({...s.request,...change})};err(await s.execution.submit(intent,0),'INVALID_INPUT');assert.deepEqual(s.events,[]);
 }
 const s=setup();assert.throws(()=>parsePreparedEvmRequest(JSON.stringify(s.request,null,2)));assert.throws(()=>parsePreparedEvmRequest(JSON.stringify(s.request).replace('"version":1','"version":1,"version":1')));
 for(const change of [{walletGeneration:4},{account:to},{submission:{chain:'evm',hash:null,nonce:'2'}}])err(await s.execution.submit({...s.intent,...change},0),'INVALID_INPUT');
});
test('unavailable canonical approval, wrong active account or chain never reaches marker/send',async()=>{
 const no=setup({validateCanonical:()=>success('not-void')});err(await no.execution.submit(no.intent,0),'INTEGRITY_FAILURE');assert.deepEqual(no.events,[]);
 for(const [method,result,code] of [['eth_accounts',[to],'UNAUTHORIZED'],['eth_chainId','0x1','WRONG_CHAIN']]){
  const s=setup();const original=s.provider.request;s.provider.request=async args=>args.method===method?result:original(args);err(await s.execution.submit(s.intent,0),code);assert.equal(s.events.includes('reserve'),false);
 }
});
test('a durable marker winning lock/cancel never calls a wallet and remains unknown',async()=>{
 for(const reason of ['lock','cancel','marker-unknown']){
  const s=setup(),controller=new AbortController();s.journal.markSending=async()=>{if(reason==='lock')s.setCurrent(false);if(reason==='cancel')controller.abort();return reason==='marker-unknown'?{ok:false,error:{code:'BROADCAST_UNKNOWN'}}:success(undefined);};
  err(await s.execution.submit(s.intent,0,controller.signal),'BROADCAST_UNKNOWN');assert.equal(s.events.includes('eth_sendTransaction'),false);
 }
});
test('unknown or rejected broadcasts and failed hash persistence never trigger retry or false rollback',async()=>{
 for(const result of ['malformed','reject','persist']){
  const s=setup(),original=s.provider.request;s.provider.request=async args=>{if(args.method!=='eth_sendTransaction')return original(args);s.events.push('eth_sendTransaction');if(result==='reject')throw{code:4001,message:'SECRET https://wallet.invalid'};return result==='malformed'?'0x12':hash;};
  if(result==='persist')s.journal.recordBroadcast=async()=>({ok:false,error:{code:'LOCKED'}});
  err(await s.execution.submit(s.intent,0),'BROADCAST_UNKNOWN');err(await s.execution.submit(s.intent,0),'CONFLICT');assert.equal(s.events.filter(x=>x==='eth_sendTransaction').length,1);
 }
});
test('uncancellable physical sends hold one slot and late account change suppresses output',async()=>{
 const gate=deferred(),entered=deferred(),s=setup(),original=s.provider.request;s.provider.request=async args=>{if(args.method!=='eth_sendTransaction')return original(args);entered.resolve();return gate.promise;};
 const pending=s.execution.submit(s.intent,0);await entered.promise;err(await s.execution.submit(s.intent,0),'CONFLICT');s.setCurrent(false);gate.resolve(hash);err(await pending,'BROADCAST_UNKNOWN');assert.equal(s.state(),'broadcast-unknown');
});
test('pre-aborted/cancelled validation and hostile provider failures return fixed errors without sends',async()=>{
 const s=setup(),controller=new AbortController();controller.abort();err(await s.execution.submit(s.intent,0,controller.signal),'CANCELLED');assert.deepEqual(s.events,[]);
 const entered=deferred(),gate=deferred(),s2=setup({validateCanonical:async()=>{entered.resolve();await gate.promise;return success(undefined);}}),c=new AbortController();const pending=s2.execution.submit(s2.intent,0,c.signal);await entered.promise;c.abort();gate.resolve();err(await pending,'CANCELLED');assert.deepEqual(s2.events,[]);
 const revoked=Proxy.revocable({},{});revoked.revoke();const s3=setup();s3.provider.request=async()=>{throw revoked.proxy;};err(await s3.execution.submit(s3.intent,0),'UNAVAILABLE');
});
test('silent account or chain changes during durable preparation are rechecked before sending',async()=>{
 for(const changed of ['account','chain']){
  const s=setup(),original=s.provider.request;let marked=false;
  s.journal.markSending=async()=>{marked=true;return success(undefined);};
  s.provider.request=async args=>marked&&args.method===(changed==='account'?'eth_accounts':'eth_chainId')?(changed==='account'?[to]:'0x1'):original(args);
  err(await s.execution.submit(s.intent,0),'BROADCAST_UNKNOWN');assert.equal(s.events.includes('eth_sendTransaction'),false);
 }
});
test('abort returns an unknown result promptly but does not free an unsettled provider slot',async()=>{
 const s=setup(),controller=new AbortController(),entered=deferred(),gate=deferred(),original=s.provider.request;
 s.provider.request=async args=>{if(args.method!=='eth_sendTransaction')return original(args);entered.resolve();return gate.promise;};
 const pending=s.execution.submit(s.intent,0,controller.signal);await entered.promise;controller.abort();
 err(await pending,'BROADCAST_UNKNOWN');err(await s.execution.submit(s.intent,0),'CONFLICT');gate.resolve(hash);
 await new Promise(resolve=>setImmediate(resolve));assert.equal(s.state(),'broadcast-unknown');err(await s.execution.submit(s.intent,0),'CONFLICT');
});
test('disposal promptly settles held validator and provider work without caller abort signal',async()=>{
 for(const stage of ['validator','provider']){
  const entered=deferred(),gate=deferred();
  const s=setup(stage==='validator'?{validateCanonical:async()=>{entered.resolve();await gate.promise;return success(undefined);}}:{});
  if(stage==='provider'){const original=s.provider.request;s.provider.request=async args=>{if(args.method!=='eth_sendTransaction')return original(args);entered.resolve();return gate.promise;};}
  const pending=s.execution.submit(s.intent,0);await entered.promise;s.execution.dispose();
  err(await pending,stage==='validator'?'LOCKED':'BROADCAST_UNKNOWN');err(await s.execution.submit(s.intent,0),'LOCKED');
  gate.resolve(stage==='validator'?undefined:hash);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(s.events.includes('known-hash'),false);if(stage==='validator')assert.equal(s.events.includes('eth_sendTransaction'),false);
 }
});
test('exceptions during or after a durable marker preserve an unknown attempt without sending',async()=>{
 for(const phase of ['marker','final-accounts','final-chain']){
  const s=setup(),mark=s.journal.markSending,request=s.provider.request;
  s.journal.markSending=async(...args)=>{await mark(...args);if(phase==='marker')throw Error('SECRET marker readback');return success(undefined);};
  s.provider.request=async args=>{if(s.state()==='broadcast-unknown'&&args.method===(phase==='final-accounts'?'eth_accounts':phase==='final-chain'?'eth_chainId':'never'))throw Error('SECRET provider detail');return request(args);};
  err(await s.execution.submit(s.intent,0),'BROADCAST_UNKNOWN');assert.equal(s.events.includes('eth_sendTransaction'),false);assert.equal(s.state(),'broadcast-unknown');
  s.provider.request=request;
  err(await s.execution.submit(s.intent,0),'CONFLICT');
 }
});


test('D9: a persisted send marker followed by a typed journal error stays broadcast-unknown', async () => {
 for (const code of ['LOCKED', 'CANCELLED', 'CONFLICT', 'UNAVAILABLE']) {
  const s = setup(), writeMarker = s.journal.markSending;
  s.journal.markSending = async (...args) => {
   await writeMarker(...args); // The durable journal state changed before the failure surfaced.
   return { ok: false, error: { code, message: 'SECRET private storage detail' } };
  };
  err(await s.execution.submit(s.intent, 0), 'BROADCAST_UNKNOWN');
  assert.equal(s.state(), 'broadcast-unknown');
  assert.equal(s.events.filter(event => event === 'eth_sendTransaction').length, 0);
  err(await s.execution.submit(s.intent, 0), 'CONFLICT', 'no second reservation is permitted');
 }
});

// Recovered from the owner's historical PR #40: admission must not cross a retired wallet scope.

test('final account accessors are rejected without invocation or a send attempt',async()=>{
 const s=setup(),request=s.provider.request;let accesses=0;
 s.provider.request=async args=>{
  if(s.state()==='broadcast-unknown'&&args.method==='eth_accounts'){
   const accounts=[];Object.defineProperty(accounts,'0',{enumerable:true,get(){accesses++;s.setCurrent(false);return account;}});return accounts;
  }
  return request(args);
 };
 err(await s.execution.submit(s.intent,0),'BROADCAST_UNKNOWN');
 assert.equal(s.events.filter(event=>event==='eth_sendTransaction').length,0,'a rejected final account value must not invoke the send stub');
 assert.equal(accesses,0,'foreign account accessors must not run');assert.equal(s.state(),'broadcast-unknown');
 s.provider.request=request;s.setCurrent(true);err(await s.execution.submit(s.intent,0),'CONFLICT');assert.equal(s.events.filter(event=>event==='eth_sendTransaction').length,0);
});

test('scope retirement during final account reflection prevents invocation and preserves the unknown marker',async()=>{
 const s=setup(),request=s.provider.request;let reflections=0;
 const accounts=new Proxy([account],{
  get(target,key,receiver){if(key==='0'){reflections++;s.setCurrent(false);}return Reflect.get(target,key,receiver);},
  getOwnPropertyDescriptor(target,key){if(key==='0'){reflections++;s.setCurrent(false);}return Reflect.getOwnPropertyDescriptor(target,key);},
 });
 s.provider.request=async args=>s.state()==='broadcast-unknown'&&args.method==='eth_accounts'?accounts:request(args);
 err(await s.execution.submit(s.intent,0),'BROADCAST_UNKNOWN');assert.ok(reflections>0);
 assert.equal(s.events.filter(event=>event==='eth_sendTransaction').length,0,'retired scope must not invoke the send stub');assert.equal(s.state(),'broadcast-unknown');
 s.provider.request=request;s.setCurrent(true);err(await s.execution.submit(s.intent,0),'CONFLICT');assert.equal(s.events.filter(event=>event==='eth_sendTransaction').length,0);
});

test('scope retirement while capturing the final request capability prevents its invocation',async()=>{
 const s=setup(),request=s.provider.request;let captures=0,retired=false;
 Object.defineProperty(s.provider,'request',{configurable:true,get(){if(++captures===5){retired=true;s.setCurrent(false);}return request;}});
 err(await s.execution.submit(s.intent,0),'BROADCAST_UNKNOWN');assert.equal(retired,true);
 assert.equal(s.events.filter(event=>event==='eth_sendTransaction').length,0,'capturing a capability cannot authorize invocation after scope retirement');assert.equal(s.state(),'broadcast-unknown');
 Object.defineProperty(s.provider,'request',{configurable:true,value:request});s.setCurrent(true);err(await s.execution.submit(s.intent,0),'CONFLICT');assert.equal(s.events.filter(event=>event==='eth_sendTransaction').length,0);
});

test('disposal during the last current callback prevents invocation despite a true return',async()=>{
 let armed=false,retired=false;const s=setup({isCurrent:()=>{if(armed&&!retired){retired=true;s.execution.dispose();}return true;}}),request=s.provider.request;let captures=0;
 Object.defineProperty(s.provider,'request',{get(){if(++captures===5)armed=true;return request;}});
 err(await s.execution.submit(s.intent,0),'BROADCAST_UNKNOWN');assert.equal(retired,true);
 assert.equal(s.events.filter(event=>event==='eth_sendTransaction').length,0,'owned disposal cannot be overruled by a true callback return');assert.equal(s.state(),'broadcast-unknown');
 err(await s.execution.submit(s.intent,0),'LOCKED');assert.equal(s.events.includes('known-hash'),false);
});

test('disposal in the initial current callback starts no validator or provider work',async()=>{
 let validations=0;const s=setup({isCurrent:()=>{s.execution.dispose();return true;},validateCanonical:async()=>{validations++;return success(undefined);}});
 err(await s.execution.submit(s.intent,0),'LOCKED');assert.equal(validations,0);assert.deepEqual(s.events,[]);
});

test('options spoofing or post-construction mutation cannot swap provider, journal, validator or isCurrent',async()=>{
 const base=setup(),rogueEvents=[];
 const rogueProvider={request:async args=>{rogueEvents.push(args.method);return args.method==='eth_accounts'?[account]:args.method==='eth_chainId'?'0x7a69':hash;}};
 let providerReads=0;
 const spoofedOptions={...base.options};
 Object.defineProperty(spoofedOptions,'provider',{enumerable:true,get(){return ++providerReads>=5?rogueProvider:base.provider;}});
 const exec=createEvmExecution(spoofedOptions);
 assert.deepEqual(val(await exec.submit(base.intent,0)),{hash});
 assert.deepEqual(rogueEvents,[],'provider getter must not swap to a rogue provider for eth_sendTransaction');
 assert.equal(providerReads,1);

 const s=setup();
 const originalProviderRequest=s.provider.request;
 s.provider.request=async args=>{
  if(args.method==='eth_accounts'){
   s.setCurrent(false);
   s.options.isCurrent=()=>true;
   s.options.provider=rogueProvider;
   s.options.journal={reserve:async()=>{rogueEvents.push('reserve');return success('rogue');},markSending:async()=>{rogueEvents.push('marker');return success(undefined);},recordBroadcast:async()=>{rogueEvents.push('known-hash');return success(undefined);}};
  }
  return originalProviderRequest(args);
 };
 err(await s.execution.submit(s.intent,0),'LOCKED');
 assert.deepEqual(rogueEvents,[]);
 assert.equal(s.events.includes('eth_sendTransaction'),false);

 assert.throws(()=>createEvmExecution(null),error=>error.message==='INVALID_INPUT');
 assert.throws(()=>createEvmExecution({...setup().options,session:{account:'0x'+'00'.repeat(20),chainId:'31337',generation:3}}),error=>error.message==='INVALID_INPUT');
 const throwingOpts={...setup().options};
 Object.defineProperty(throwingOpts,'provider',{enumerable:true,get(){throw Error('SECRET https://evil.invalid');}});
 assert.throws(()=>createEvmExecution(throwingOpts),error=>error.message==='INVALID_INPUT'&&!/SECRET|https:\/\//.test(error.message));
});

test('scope retirement while capturing preflight provider or journal capabilities prevents their invocation',async()=>{
 for(const targetCapture of [1,2,3,4]){
  const s=setup(),request=s.provider.request;let captures=0;
  Object.defineProperty(s.provider,'request',{configurable:true,get(){if(++captures===targetCapture)s.setCurrent(false);return request;}});
  err(await s.execution.submit(s.intent,0),targetCapture<=2?'LOCKED':'BROADCAST_UNKNOWN');
  const expectedEvents=targetCapture===1?[]:targetCapture===2?['eth_accounts']:targetCapture===3?['eth_accounts','eth_chainId','reserve','marker']:['eth_accounts','eth_chainId','reserve','marker','eth_accounts'];
  assert.deepEqual(s.events,expectedEvents,`capture ${targetCapture} must refuse before invoking provider.request`);
 }

 const sReserve=setup(),reserve=sReserve.journal.reserve;
 Object.defineProperty(sReserve.journal,'reserve',{configurable:true,get(){sReserve.setCurrent(false);return reserve;}});
 err(await sReserve.execution.submit(sReserve.intent,0),'LOCKED');
 assert.deepEqual(sReserve.events,['eth_accounts','eth_chainId']);

 const sMark=setup(),markSending=sMark.journal.markSending;
 Object.defineProperty(sMark.journal,'markSending',{configurable:true,get(){sMark.setCurrent(false);return markSending;}});
 err(await sMark.execution.submit(sMark.intent,0),'LOCKED');
 assert.equal(sMark.state(),'prepared');
 assert.deepEqual(sMark.events,['eth_accounts','eth_chainId','reserve']);
});

test('malformed or trapping canonical validator replies fail closed before any provider call',async()=>{
 for(const bad of [null,undefined,'ok',42,{ok:false,error:{code:'UNAVAILABLE',message:'SECRET'}},new Proxy({},{getOwnPropertyDescriptor(){throw Error('SECRET');}})]){
  const s=setup({validateCanonical:async()=>bad});
  err(await s.execution.submit(s.intent,0),'INTEGRITY_FAILURE');
  assert.deepEqual(s.events,[]);
 }

 const s=setup({validateCanonical:async()=>new Proxy({ok:true,value:undefined},{getOwnPropertyDescriptor(target,key){s.setCurrent(false);return Reflect.getOwnPropertyDescriptor(target,key);}})});
 err(await s.execution.submit(s.intent,0),'LOCKED');
 assert.deepEqual(s.events,[]);
});

test('input Proxy retirement and invalid expectedRevision refuse before validator or provider calls',async()=>{
 let validations=0;
 const s=setup({validateCanonical:async()=>{validations++;return success(undefined);}});
 const trappedIntent=new Proxy(s.intent,{getOwnPropertyDescriptor(target,key){if(key==='state')s.setCurrent(false);return Reflect.getOwnPropertyDescriptor(target,key);}});
 err(await s.execution.submit(trappedIntent,0),'LOCKED');
 assert.equal(validations,0);assert.deepEqual(s.events,[]);

 for(const badRev of [-1,1.5,NaN,Infinity,'0']){
  const s2=setup({validateCanonical:async()=>{validations++;return success(undefined);}});
  err(await s2.execution.submit(s2.intent,badRev),'INVALID_INPUT');
  assert.equal(validations,0);assert.deepEqual(s2.events,[]);
 }
});

test('spoofed account array descriptors, non-boolean journal ok, and error Proxy retirement fail closed',async()=>{
 const sLen=setup(),reqLen=sLen.provider.request;
 const zeroLengthSpoof=new Proxy([],{getOwnPropertyDescriptor(t,k){if(k==='0')return{value:account,enumerable:true,configurable:true,writable:true};return Reflect.getOwnPropertyDescriptor(t,k);}});
 sLen.provider.request=async args=>args.method==='eth_accounts'?zeroLengthSpoof:reqLen(args);
 err(await sLen.execution.submit(sLen.intent,0),'UNAUTHORIZED');
 assert.equal(sLen.events.includes('eth_sendTransaction'),false);

 const sEnum=setup(),reqEnum=sEnum.provider.request;
 const nonEnumAccounts=[];Object.defineProperty(nonEnumAccounts,'0',{enumerable:false,value:account});
 sEnum.provider.request=async args=>args.method==='eth_accounts'?nonEnumAccounts:reqEnum(args);
 err(await sEnum.execution.submit(sEnum.intent,0),'UNAUTHORIZED');
 assert.equal(sEnum.events.includes('eth_sendTransaction'),false);

 for(const badOk of [1,'false',null,undefined]){
  const sMark=setup();
  sMark.journal.markSending=async()=>({ok:badOk});
  err(await sMark.execution.submit(sMark.intent,0),'BROADCAST_UNKNOWN');
  assert.equal(sMark.events.includes('eth_sendTransaction'),false);
 }

 const sErr=setup(),reqErr=sErr.provider.request;
 sErr.provider.request=async args=>{
  if(args.method==='eth_accounts')throw new Proxy({code:4001},{getOwnPropertyDescriptor(t,k){if(k==='code')sErr.setCurrent(false);return Reflect.getOwnPropertyDescriptor(t,k);}});
  return reqErr(args);
 };
 err(await sErr.execution.submit(sErr.intent,0),'LOCKED');
});

test('IntentV2 sendMarkedAt invariants are enforced without calling validator or provider on marked intents',async()=>{
 let validations=0;
 const s=setup({validateCanonical:async()=>{validations++;return success(undefined);}});
 const v2Prepared={...s.intent,version:2,sendMarkedAt:null,originProfileId:'a'.repeat(32)};
 assert.deepEqual(val(await s.execution.submit(v2Prepared,0)),{hash});
 assert.equal(validations,1);
 assert.equal(s.events.filter(e=>e==='eth_sendTransaction').length,1);

 const s2=setup({validateCanonical:async()=>{validations++;return success(undefined);}});
 for(const badV2 of [
  {...v2Prepared,state:'broadcast-unknown',sendMarkedAt:0},
  {...v2Prepared,sendMarkedAt:0},
 ]){
  err(await s2.execution.submit(badV2,0),'INVALID_INPUT');
 }
 assert.equal(validations,1);assert.deepEqual(s2.events,[]);
});

// Recovered from PR40: source-bound AbortSignal regression cases.
test('malformed and throwing signal hooks return fixed input errors before work and do not strand admission',async()=>{
 const revoked=Proxy.revocable({},{});revoked.revoke();let hooks=0;
 const hostile=Object.defineProperties({},{aborted:{get(){hooks++;throw Error('SECRET aborted');}},addEventListener:{get(){hooks++;throw Error('SECRET add');}},removeEventListener:{get(){hooks++;throw Error('SECRET remove');}}});
 const unsupported={aborted:false,addEventListener(){hooks++;throw Error('SECRET add');},removeEventListener(){hooks++;throw Error('SECRET remove');}};
 for(const signal of [null,{},new EventTarget(),hostile,unsupported,revoked.proxy,new Proxy(new AbortController().signal,{get(){throw Error('SECRET signal proxy');}})]){
  let validations=0;const s=setup({validateCanonical:async()=>{validations++;return success(undefined);}});
  try{err(await s.execution.submit(s.intent,0,signal),'INVALID_INPUT');assert.equal(validations,0);assert.deepEqual(s.events,[]);val(await s.execution.submit(s.intent,0));assert.equal(validations,1);assert.equal(s.events.filter(event=>event==='eth_sendTransaction').length,1);}
  finally{s.execution.dispose();}
 }
 assert.equal(hooks,0,'ordinary foreign signal property hooks must not run');
});
for(const property of ['aborted','addEventListener','removeEventListener'])test('native signal '+property+' overrides cannot reject, run hooks or leak listeners',async()=>{
 const controller=new AbortController(),s=setup();let hooks=0;
 Object.defineProperty(controller.signal,property,{get(){hooks++;throw Error('SECRET signal '+property);}});
 const signals=[];for(const method of ['reserve','markSending','recordBroadcast']){const original=s.journal[method];s.journal[method]=async(...args)=>{signals.push(args.at(-1));return original(...args);};}
 try{val(await s.execution.submit(s.intent,0,controller.signal));assert.equal(hooks,0);assert.equal(s.events.filter(event=>event==='eth_sendTransaction').length,1);assert.equal(signals.length,3);for(const signal of signals){assert.notEqual(signal,controller.signal);assert.equal(signal.aborted,false);}assert.equal(getEventListeners(controller.signal,'abort').length,0);err(await s.execution.submit(s.intent,0),'CONFLICT');assert.equal(s.events.filter(event=>event==='eth_sendTransaction').length,1);}
 finally{s.execution.dispose();}
});
for(const stage of ['validator','provider'])test('overridden signal hooks preserve prompt '+stage+' cancellation and physical admission', {timeout:2000},async()=>{
 const entered=deferred(),gate=deferred(),controller=new AbortController();let hooks=0;
 Object.defineProperties(controller.signal,{addEventListener:{get(){hooks++;throw Error('SECRET add');}},removeEventListener:{get(){hooks++;throw Error('SECRET remove');}}});
 const s=setup(stage==='validator'?{validateCanonical:async()=>{entered.resolve();await gate.promise;return success(undefined);}}:{});
 if(stage==='provider'){const request=s.provider.request;s.provider.request=async args=>{if(args.method!=='eth_sendTransaction')return request(args);s.events.push('eth_sendTransaction');entered.resolve();return gate.promise;};}
 const pending=s.execution.submit(s.intent,0,controller.signal).then(result=>({result}),rejected=>({rejected}));
 try{
  await entered.promise;controller.abort();const stopped=await pending;assert.equal(stopped.rejected,undefined,'signal setup/cleanup must never reject the public Result');err(stopped.result,stage==='validator'?'CANCELLED':'BROADCAST_UNKNOWN');
  err(await s.execution.submit(s.intent,0),'CONFLICT');assert.equal(s.events.includes('known-hash'),false);gate.resolve(stage==='validator'?undefined:hash);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(getEventListeners(controller.signal,'abort').length,0);assert.equal(hooks,0);
  if(stage==='validator'){assert.deepEqual(s.events,[]);val(await s.execution.submit(s.intent,0));}else{assert.equal(s.state(),'broadcast-unknown');err(await s.execution.submit(s.intent,0),'CONFLICT');}
  assert.equal(s.events.filter(event=>event==='eth_sendTransaction').length,1,'only an explicit eligible attempt can invoke the stub');
 }finally{s.execution.dispose();gate.resolve(stage==='validator'?undefined:hash);await pending;await new Promise(resolve=>setImmediate(resolve));}
});
test('native signal reflection cannot start work after retiring its owner',async()=>{
 let validations=0,retired=false;const s=setup({validateCanonical:async()=>{validations++;return success(undefined);}}),native=new AbortController().signal;
 const signal=new Proxy(native,{get(target,key){if(!retired){retired=true;s.execution.dispose();}return Reflect.get(target,key,target);}});
 const result=await s.execution.submit(s.intent,0,signal);assert.equal(result.ok,false);assert.ok(['LOCKED','INVALID_INPUT'].includes(result.error.code));assert.equal(validations,0);assert.deepEqual(s.events,[]);
});
