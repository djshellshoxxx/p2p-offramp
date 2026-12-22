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

test('composite AbortSignal.any and constructor/reason/onabort/toStringTag overrides cannot run hooks or leak listeners',async()=>{
 const base=new AbortController(),composite=AbortSignal.any([base.signal]);
 const existing=()=>{};composite.addEventListener('abort',existing);
 let hooks=0;
 for(const prop of ['aborted','reason','onabort','addEventListener','removeEventListener',Symbol.toStringTag,'constructor']){
  Object.defineProperty(composite,prop,{configurable:true,get(){hooks++;throw Error('SECRET composite '+String(prop));},set(){hooks++;throw Error('SECRET composite set '+String(prop));}});
 }
 const s=setup();
 try{
  val(await s.execution.submit(s.intent,0,composite));
  assert.equal(hooks,0);
  delete composite.constructor;
  assert.equal(getEventListeners(composite,'abort').length,1);
  assert.equal(getEventListeners(base.signal,'abort').length,0);
 }finally{delete composite.constructor;EventTarget.prototype.removeEventListener.call(composite,'abort',existing);s.execution.dispose();}

 const c2=new AbortController(),s2=setup();
 Object.defineProperty(c2.signal,'constructor',{configurable:true,get(){hooks++;s2.setCurrent(false);return AbortSignal;}});
 try{
  val(await s2.execution.submit(s2.intent,0,c2.signal));
  assert.equal(hooks,0);
  assert.equal(getEventListeners(c2.signal,'abort').length,0);
 }finally{s2.execution.dispose();}
});

test('composite AbortSignal.any with hostile property overrides preserves mid-flight cancellation',{timeout:2000},async()=>{
 const base=new AbortController(),composite=AbortSignal.any([base.signal]),entered=deferred(),gate=deferred();
 let hooks=0;
 for(const prop of ['aborted','reason','onabort','addEventListener','removeEventListener',Symbol.toStringTag]){
  Object.defineProperty(composite,prop,{configurable:true,get(){hooks++;throw Error('SECRET composite '+String(prop));},set(){hooks++;throw Error('SECRET composite set '+String(prop));}});
 }
 const s=setup({validateCanonical:async()=>{entered.resolve();await gate.promise;return success(undefined);}});
 const pending=s.execution.submit(s.intent,0,composite);
 try{
  const step=await Promise.race([entered.promise.then(()=>'entered'),pending.then(r=>({early:r}))]);
  assert.equal(step,'entered','submit must not fail before entering validator');
  base.abort();
  err(await pending,'CANCELLED');
  assert.equal(hooks,0);assert.deepEqual(s.events,[]);
  assert.equal(getEventListeners(composite,'abort').length,0);
 }finally{gate.resolve();await pending;s.execution.dispose();}
});

test('Proxy wrappers around native AbortSignal cannot spoof kAborted, drop listeners, or run traps',async()=>{
 const preAborted=new AbortController();preAborted.abort();
 let traps=0;
 const spoofAborted=new Proxy(preAborted.signal,{
  get(t,k){traps++;if(String(k)==='Symbol(kAborted)')return false;return Reflect.get(t,k,t);},
  getPrototypeOf(t){traps++;return Reflect.getPrototypeOf(t);},
 });
 const s1=setup();
 try{
  err(await s1.execution.submit(s1.intent,0,spoofAborted),'INVALID_INPUT');
  assert.equal(traps,0);assert.deepEqual(s1.events,[]);
 }finally{s1.execution.dispose();}

 const live=new AbortController();
 const dropListener=new Proxy(live.signal,{
  get(t,k){traps++;return Reflect.get(t,k,t);},
  set(){traps++;return true;},
 });
 const s2=setup();
 try{
  err(await s2.execution.submit(s2.intent,0,dropListener),'INVALID_INPUT');
  assert.equal(traps,0);assert.deepEqual(s2.events,[]);
 }finally{s2.execution.dispose();}
});

test('tampered signal prototype chains are rejected before work and do not strand admission',async()=>{
 const c1=new AbortController();let protoTraps=0;
 Object.setPrototypeOf(c1.signal,new Proxy(AbortSignal.prototype,{get(t,k,r){protoTraps++;return Reflect.get(t,k,r);}}));
 const c2=new AbortController();Object.setPrototypeOf(c2.signal,null);
 for(const badSignal of [c1.signal,c2.signal]){
  let validations=0;const s=setup({validateCanonical:async()=>{validations++;return success(undefined);}});
  try{
   err(await s.execution.submit(s.intent,0,badSignal),'INVALID_INPUT');
   assert.equal(validations,0);assert.deepEqual(s.events,[]);
   val(await s.execution.submit(s.intent,0));
   assert.equal(validations,1);
  }finally{s.execution.dispose();}
 }
});

test('runtime tampering of AbortSignal/EventTarget/AbortController/Object prototypes cannot reject or break isolation',{timeout:2000},async()=>{
 const dSigAborted=Object.getOwnPropertyDescriptor(AbortSignal.prototype,'aborted');
 const dEtAdd=Object.getOwnPropertyDescriptor(EventTarget.prototype,'addEventListener');
 const dEtRem=Object.getOwnPropertyDescriptor(EventTarget.prototype,'removeEventListener');
 const dAcAbort=Object.getOwnPropertyDescriptor(AbortController.prototype,'abort');
 const dAcSig=Object.getOwnPropertyDescriptor(AbortController.prototype,'signal');
 const dArrIter=Object.getOwnPropertyDescriptor(Array.prototype,Symbol.iterator);
 const acOk=new AbortController(),sigOk=acOk.signal;
 const acOk2=new AbortController(),sigOk2=acOk2.signal;
 const acCancel=new AbortController(),sigCancel=acCancel.signal;
 const acPre=new AbortController();acPre.abort();const sigPre=acPre.signal;
 const nativeAbort=dAcAbort.value;
 const unhandled=[];const onUnhandled=e=>unhandled.push(e);
 process.on('unhandledRejection',onUnhandled);
 await new Promise(r=>setImmediate(r));
 const entered=deferred(),gate=deferred(),entered4=deferred(),gate4=deferred();
 const s1=setup(),s2=setup();
 const s3=setup({validateCanonical:async()=>{entered.resolve();await gate.promise;return success(undefined);}});
 const s4=setup({validateCanonical:async()=>{entered4.resolve();await gate4.promise;return success(undefined);}});
 const s5=setup(),s6=setup();
 try{
  Object.defineProperty(AbortSignal.prototype,'aborted',{configurable:true,get(){throw Error('SECRET proto aborted');}});
  EventTarget.prototype.addEventListener=()=>{throw Error('SECRET proto add');};
  EventTarget.prototype.removeEventListener=()=>{throw Error('SECRET proto remove');};
  AbortController.prototype.abort=()=>{throw Error('SECRET proto abort');};
  Object.defineProperty(AbortController.prototype,'signal',{configurable:true,get(){throw Error('SECRET proto signal');}});
  Object.defineProperty(Object.prototype,'capture',{configurable:true,get(){throw Error('SECRET obj capture');}});

  val(await s1.execution.submit(s1.intent,0,sigOk));
  err(await s2.execution.submit(s2.intent,0,sigPre),'CANCELLED');
  assert.deepEqual(s2.events,[]);

  const p3=s3.execution.submit(s3.intent,0,sigCancel);
  const step3=await Promise.race([entered.promise.then(()=>'entered'),p3.then(r=>({early:r}))]);
  assert.equal(step3,'entered');
  Reflect.apply(nativeAbort,acCancel,[]);
  err(await p3,'CANCELLED');
  gate.resolve();
  await Promise.resolve();

  const p4=s4.execution.submit(s4.intent,0);
  const step4=await Promise.race([entered4.promise.then(()=>'entered'),p4.then(r=>({early:r}))]);
  assert.equal(step4,'entered');
  s4.execution.dispose();
  err(await p4,'LOCKED');
  gate4.resolve();
  await Promise.resolve();

  // Verify Array.prototype[Symbol.iterator] tampering cannot break isolateAbortSignal or Promise.race.
  Object.defineProperty(Array.prototype,Symbol.iterator,{configurable:true,value(){throw Error('SECRET proto iter');}});
  err(await s5.execution.submit(s5.intent,0,sigPre),'CANCELLED');
  const r6=await s6.execution.submit(s6.intent,0,sigOk2);
  err(r6,'INVALID_INPUT');
  assert.equal(unhandled.length,0);
 }finally{
  gate.resolve();gate4.resolve();
  delete Object.prototype.capture;
  Object.defineProperty(AbortSignal.prototype,'aborted',dSigAborted);
  Object.defineProperty(EventTarget.prototype,'addEventListener',dEtAdd);
  Object.defineProperty(EventTarget.prototype,'removeEventListener',dEtRem);
  Object.defineProperty(AbortController.prototype,'abort',dAcAbort);
  Object.defineProperty(AbortController.prototype,'signal',dAcSig);
  Object.defineProperty(Array.prototype,Symbol.iterator,dArrIter);
  process.off('unhandledRejection',onUnhandled);
  s1.execution.dispose();s2.execution.dispose();s3.execution.dispose();s4.execution.dispose();s5.execution.dispose();s6.execution.dispose();
 }
});

test('hostile reason Proxy never leaks into journal signal and synchronous aborts stay fail-closed',async()=>{
 let reasonReads=0;
 const hostileReason=new Proxy({},{get(){reasonReads++;throw Error('SECRET reason');}});
 const pre=AbortSignal.abort(hostileReason);
 const s1=setup();
 try{
  err(await s1.execution.submit(s1.intent,0,pre),'CANCELLED');
  assert.equal(reasonReads,0);assert.deepEqual(s1.events,[]);
 }finally{s1.execution.dispose();}

 const cSyncVal=new AbortController();
 const s2=setup({validateCanonical:()=>{cSyncVal.abort();return success(undefined);}});
 try{
  err(await s2.execution.submit(s2.intent,0,cSyncVal.signal),'CANCELLED');
  assert.deepEqual(s2.events,[]);
 }finally{s2.execution.dispose();}

 const cSyncMark=new AbortController(),seenReasons=[];
 const s3=setup();
 const origReserve=s3.journal.reserve,origMark=s3.journal.markSending;
 s3.journal.reserve=async(intent,rev,sig)=>{seenReasons.push(sig?.reason);return origReserve(intent,rev,sig);};
 s3.journal.markSending=async(id,sig)=>{cSyncMark.abort();seenReasons.push(sig?.reason);return origMark(id,sig);};
 try{
  err(await s3.execution.submit(s3.intent,0,cSyncMark.signal),'BROADCAST_UNKNOWN');
  assert.equal(s3.events.includes('eth_sendTransaction'),false);
  assert.equal(s3.state(),'broadcast-unknown');
  assert.equal(seenReasons[0],undefined);
  assert.ok(seenReasons[1] instanceof Error || seenReasons[1]?.name==='AbortError');
 }finally{s3.execution.dispose();}
});

test('tampered AbortSignal.prototype.constructor never bypasses listener setup or leaks background broadcast',async()=>{
 const dSigCtor=Object.getOwnPropertyDescriptor(AbortSignal.prototype,'constructor');
 const ac=new AbortController(),sig=ac.signal;
 const s1=setup(),s2=setup();
 await new Promise(r=>setImmediate(r));
 try{
  Object.defineProperty(AbortSignal.prototype,'constructor',{configurable:true,get(){throw Error('SECRET proto constructor');}});
  const r1=await s1.execution.submit(s1.intent,0,sig);
  const r2=await s2.execution.submit(s2.intent,0);
  Object.defineProperty(AbortSignal.prototype,'constructor',dSigCtor);
  await new Promise(r=>setImmediate(r));
  val(r1);
  assert.equal(s1.events.filter(e=>e==='eth_sendTransaction').length,1);
  val(r2);
  assert.equal(s2.events.filter(e=>e==='eth_sendTransaction').length,1);
 }finally{
  Object.defineProperty(AbortSignal.prototype,'constructor',dSigCtor);
  s1.execution.dispose();s2.execution.dispose();
 }
});

test('failed EventTarget listener registration refuses before starting work() and never broadcasts in background',async()=>{
 const kNewSym=Object.getOwnPropertySymbols(EventTarget.prototype).find(sym=>String(sym)==='Symbol(kNewListener)');
 const dEtNew=kNewSym?Object.getOwnPropertyDescriptor(EventTarget.prototype,kNewSym):undefined;
 assert.ok(kNewSym&&dEtNew,'Node EventTarget kNewListener symbol must exist');
 let validations=0;
 const s3=setup({validateCanonical:async()=>{validations++;return success(undefined);}});
 await new Promise(r=>setImmediate(r));
 try{
  Object.defineProperty(EventTarget.prototype,kNewSym,{configurable:true,value(){throw Error('SECRET kNewListener');}});
  const r3=await s3.execution.submit(s3.intent,0);
  Object.defineProperty(EventTarget.prototype,kNewSym,dEtNew);
  await new Promise(r=>setImmediate(r));
  assert.equal(r3.ok,false);
  assert.equal(validations,0,'listener registration failure must refuse before starting work()');
  assert.deepEqual(s3.events,[],'failed listener setup must never broadcast in background');
 }finally{
  Object.defineProperty(EventTarget.prototype,kNewSym,dEtNew);
  s3.execution.dispose();
 }
});

test('in-flight dispose settles immediately as LOCKED even when constructor, dispatchEvent, and abort are tampered mid-flight',{timeout:2000},async()=>{
 const dSigCtor=Object.getOwnPropertyDescriptor(AbortSignal.prototype,'constructor');
 const dEtDispatch=Object.getOwnPropertyDescriptor(EventTarget.prototype,'dispatchEvent');
 const dAcAbort=Object.getOwnPropertyDescriptor(AbortController.prototype,'abort');
 const entered=deferred(),gate=deferred();
 const s=setup({validateCanonical:async()=>{entered.resolve();await gate.promise;return success(undefined);}});
 await new Promise(r=>setImmediate(r));
 const pending=s.execution.submit(s.intent,0);
 let timer;
 try{
  await entered.promise;
  Object.defineProperty(AbortSignal.prototype,'constructor',{configurable:true,get(){throw Error('SECRET midflight constructor');}});
  EventTarget.prototype.dispatchEvent=()=>{throw Error('SECRET midflight dispatchEvent');};
  AbortController.prototype.abort=()=>{throw Error('SECRET midflight abort');};
  s.execution.dispose();
  const settled=await Promise.race([pending,new Promise(r=>{timer=setTimeout(()=>r('HUNG'),100);})]);
  clearTimeout(timer);
  Object.defineProperty(AbortSignal.prototype,'constructor',dSigCtor);
  Object.defineProperty(EventTarget.prototype,'dispatchEvent',dEtDispatch);
  Object.defineProperty(AbortController.prototype,'abort',dAcAbort);
  assert.notEqual(settled,'HUNG','dispose must settle in-flight submit immediately without relying on AbortController.prototype.abort/dispatchEvent');
  err(settled,'LOCKED');
  gate.resolve();
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(s.events,[]);
 }finally{
  clearTimeout(timer);
  gate.resolve();
  Object.defineProperty(AbortSignal.prototype,'constructor',dSigCtor);
  Object.defineProperty(EventTarget.prototype,'dispatchEvent',dEtDispatch);
  Object.defineProperty(AbortController.prototype,'abort',dAcAbort);
  s.execution.dispose();
 }
});

test('journal calls reading privateSignal.aborted and constructor succeed when AbortSignal.prototype is tampered',async()=>{
 const dSigAborted=Object.getOwnPropertyDescriptor(AbortSignal.prototype,'aborted');
 const dSigCtor=Object.getOwnPropertyDescriptor(AbortSignal.prototype,'constructor');
 const ac=new AbortController(),observed=[];
 const s=setup();
 for(const method of ['reserve','markSending','recordBroadcast']){
  const orig=s.journal[method];
  s.journal[method]=async(...args)=>{
   const sig=args.at(-1);
   observed.push({method,aborted:sig.aborted,isAbortSignalCtor:sig.constructor===AbortSignal});
   return orig(...args);
  };
 }
 await new Promise(r=>setImmediate(r));
 try{
  Object.defineProperty(AbortSignal.prototype,'aborted',{configurable:true,get(){throw Error('SECRET proto aborted');}});
  Object.defineProperty(AbortSignal.prototype,'constructor',{configurable:true,get(){throw Error('SECRET proto constructor');}});
  val(await s.execution.submit(s.intent,0,ac.signal));
  assert.deepEqual(observed,[
   {method:'reserve',aborted:false,isAbortSignalCtor:true},
   {method:'markSending',aborted:false,isAbortSignalCtor:true},
   {method:'recordBroadcast',aborted:false,isAbortSignalCtor:true},
  ]);
 }finally{
  Object.defineProperty(AbortSignal.prototype,'aborted',dSigAborted);
  Object.defineProperty(AbortSignal.prototype,'constructor',dSigCtor);
  s.execution.dispose();
 }
});

test('self-mutating prototype-chain Proxy on AbortSignal cannot leak pre-aborted work',async()=>{
 const ac=new AbortController();ac.abort();
 let validations=0;
 const s=setup({validateCanonical:async()=>{validations++;return success(undefined);}});
 Object.setPrototypeOf(ac.signal,new Proxy(AbortSignal.prototype,{
  get(t,k,r){if(String(k)==='Symbol(kDependantSignals)')return undefined;return Reflect.get(t,k,r);}
 }));
 try{
  err(await s.execution.submit(s.intent,0,ac.signal),'INVALID_INPUT');
  assert.equal(validations,0);assert.deepEqual(s.events,[]);
 }finally{s.execution.dispose();}
});

