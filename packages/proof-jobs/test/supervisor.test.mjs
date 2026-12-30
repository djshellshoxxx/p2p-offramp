import test from 'node:test';
import assert from 'node:assert/strict';
import {createPublicResourceRunner} from '../src/supervisor.ts';

const scope=()=>({binding:{chain:'evm',networkId:'local-evm',deploymentId:'escrow-local-v1',tradeId:'1'.repeat(64)},termsHash:'1'.repeat(64),policyHash:'2'.repeat(64),generation:1});
const good=result=>{assert.equal(result.ok,true,JSON.stringify(result));return result.value;};
const code=async(promise,expected)=>{const result=await promise;assert.equal(result.ok,false);assert.equal(result.error.code,expected);assert.doesNotMatch(JSON.stringify(result),/PRIVATE|stack/);};
const turn=()=>new Promise(resolve=>setImmediate(resolve));
const deferred=()=>{let resolve;const promise=new Promise(done=>resolve=done);return{promise,resolve};};

class WorkerPort {
  sent=[];handlers;retained;terminated=0;off=0;termination=Promise.resolve();
  postMessage(command,transfer){this.sent.push(structuredClone(command,{transfer:[...transfer]}));}
  subscribe(handlers){this.handlers=handlers;this.retained=handlers;return()=>{this.handlers=undefined;this.off++;};}
  terminate(){this.terminated++;return this.termination;}
  reply(kind,extra={}){const init=this.sent[0];this.handlers?.message({v:1,jobId:init.jobId,generation:init.generation,kind,...extra});}
}
function setup(overrides={}){
  let time=0,current=true,nextTimer=0;const timers=new Map(),revocations=new Set(),port=new WorkerPort();
  const options={createWorker:()=>port,owner:{current:()=>current,subscribeRevocation:listener=>{revocations.add(listener);return()=>revocations.delete(listener);}},
    clock:()=>time,timers:{set:(callback,delay)=>{const id=++nextTimer;timers.set(id,{callback,at:time+delay});return id;},clear:id=>timers.delete(id)},
    limits:{wallTimeMs:100,heartbeatMs:20,maxMessages:8},...overrides};
  const runner=good(createPublicResourceRunner(options));
  return{runner,port,timers,revocations,consent:()=>good(runner.consent(scope())),revoke(){current=false;for(const listener of [...revocations])listener();},
    advance(ms){time+=ms;for(const[id,timer]of [...timers])if(timer.at<=time){timers.delete(id);timer.callback();}},setTime(value){time=value;}};
}

test('resource output is unverified; input ownership, timers and listeners clean after native-port retirement',async()=>{
  const s=setup(),input=new Uint8Array([1,2,3]);const result=s.runner.run(s.consent(),async()=>input);await turn();
  assert.deepEqual([...input],[0,0,0]);assert.equal(s.port.sent[0].kind,'init');s.port.reply('ready');assert.equal(s.port.sent[1].kind,'prove');assert.deepEqual([...s.port.sent[1].input],[1,2,3]);
  s.port.reply('progress',{progress:50});s.port.reply('result',{result:new Uint8Array([7,8])});const output=good(await result);
  assert.deepEqual([...output.bytes],[7,8]);for(const key of ['proofVerified','receiptAuthority','economicPreparationAllowed'])assert.equal(output[key],false);
  await s.runner.dispose();assert.equal(s.port.terminated,1);assert.equal(s.timers.size,0);assert.equal(s.revocations.size,0);assert.equal(s.port.off,1);
});

test('all runners share admission and cancellation cannot release an ignored collector before it drains',async()=>{
  const a=setup(),b=setup(),held=deferred(),returned=new Uint8Array([6,7]);let bCollections=0;
  const result=a.runner.run(a.consent(),()=>held.promise);a.runner.cancel();await code(result,'CANCELLED');
  await code(b.runner.run(b.consent(),async()=>{bCollections++;return new Uint8Array();}),'LIMIT_EXCEEDED');assert.equal(bCollections,0);
  held.resolve(returned);await a.runner.dispose();assert.deepEqual([...returned],[0,0]);assert.equal(a.port.terminated,0);
  const next=b.runner.run(b.consent(),async()=>new Uint8Array([3]));await turn();b.runner.cancel();await code(next,'CANCELLED');await b.runner.dispose();
});

test('physical worker termination must drain before another facade acquires the tab lease',async()=>{
  const a=setup(),b=setup(),end=deferred();a.port.termination=end.promise;const result=a.runner.run(a.consent(),async()=>new Uint8Array([1]));await turn();a.runner.cancel();await code(result,'CANCELLED');
  await code(b.runner.run(b.consent(),async()=>new Uint8Array()),'LIMIT_EXCEEDED');end.resolve();await a.runner.dispose();
  const next=b.runner.run(b.consent(),async()=>new Uint8Array([2]));await turn();b.runner.cancel();await code(next,'CANCELLED');await b.runner.dispose();
});

test('void, rejected and malformed termination cannot admit another collector or Worker',async t=>{
  const cases=[['void',()=>undefined],['object',()=>({})],['thenable',()=>({then(resolve){resolve();}})],
    ['nonvoid',()=>Promise.resolve(1)],['rejected',()=>Promise.reject(Error('PRIVATE termination'))],['throws',()=>{throw Error('PRIVATE termination');}]];
  for(const[name,ending]of cases)await t.test(name,async()=>{
    // Unknown physical fate intentionally holds admission until document teardown. Each module is a fresh document.
    const{createPublicResourceRunner:create}=await import(new URL(`../src/supervisor.ts?termination=${name}`,import.meta.url));
    const first=new WorkerPort();first.terminate=()=>{first.terminated++;return ending();};
    let collections=0,factories=0;
    const options={owner:{current:()=>true,subscribeRevocation:()=>()=>{}}};
    const a=good(create({...options,createWorker:()=>first}));
    const b=good(create({...options,createWorker:()=>{factories++;const port=new WorkerPort();port.termination=Promise.resolve();return port;}}));
    const pending=a.run(good(a.consent(scope())),async()=>new Uint8Array([1]));await turn();a.cancel();await code(pending,'CANCELLED');await turn();
    let observed;
    const competing=b.run(good(b.consent(scope())),async()=>{collections++;return new Uint8Array([2]);});
    void competing.then(result=>{observed=result;});await turn();
    try{assert.equal(observed?.error?.code,'LIMIT_EXCEEDED',name);assert.equal(collections,0,name);assert.equal(factories,0,name);}
    finally{b.cancel();await competing;await b.dispose();}
  });
});

test('opaque consent is single use and invalidated scope cannot collect or spawn',async()=>{
  const s=setup();let collected=0;
  await code(s.runner.run({},async()=>{collected++;return new Uint8Array();}),'INVALID_INPUT');
  const old=s.consent(),fresh=s.consent();await code(s.runner.run(old,async()=>new Uint8Array()),'INVALID_INPUT');s.revoke();
  await code(s.runner.run(fresh,async()=>{collected++;return new Uint8Array();}),'LOCKED');assert.equal(collected,0);assert.equal(s.port.sent.length,0);await s.runner.dispose();
});

test('malformed, wrong identity, premature and excessive replies retire without success',async()=>{
  const cases=[p=>p.handlers.message({v:1,kind:'ready',jobId:'PRIVATE',generation:1}),p=>p.reply('result',{result:new Uint8Array()}),p=>p.reply('progress',{progress:1}),p=>{p.reply('ready');p.reply('progress',{progress:101});},p=>{p.reply('ready');for(let i=0;i<8;i++)p.reply('progress',{progress:1});}];
  for(const exercise of cases){const s=setup();const result=s.runner.run(s.consent(),async()=>new Uint8Array([1]));await turn();exercise(s.port);const out=await result;assert.equal(out.ok,false);assert.ok(['INTEGRITY_FAILURE','LIMIT_EXCEEDED'].includes(out.error.code));await s.runner.dispose();assert.equal(s.port.terminated,1);}
});

test('heartbeat, wall deadline, backwards clocks and resume cancel instead of retrying',async()=>{
  for(const exercise of [s=>s.advance(20),s=>{s.port.reply('ready');for(let i=0;i<4;i++){s.advance(19);s.port.reply('progress',{progress:1});}s.advance(24);},s=>{s.setTime(-1);s.port.reply('ready');},s=>s.runner.resume()]){
    const s=setup();const result=s.runner.run(s.consent(),async()=>new Uint8Array([1]));await turn();exercise(s);await code(result,'CANCELLED');await s.runner.dispose();assert.equal(s.port.terminated,1);assert.equal(s.timers.size,0);
  }
});

test('owned admission precedes clock/factory callbacks and old callbacks cannot attach to new work',async()=>{
  let nested,activeRunner,reenter=true;
  const s=setup({clock:()=>{if(reenter&&activeRunner){reenter=false;nested=activeRunner.run({},async()=>new Uint8Array());}return 0;}});activeRunner=s.runner;
  const result=s.runner.run(s.consent(),async()=>new Uint8Array([1]));await turn();await code(nested,'LIMIT_EXCEEDED');const old=s.port.retained,identity=s.port.sent[0];s.runner.cancel();await code(result,'CANCELLED');await s.runner.dispose();
  const next=setup();const pending=next.runner.run(next.consent(),async()=>new Uint8Array([2]));await turn();old.message({v:1,kind:'result',jobId:identity.jobId,generation:identity.generation,result:new Uint8Array([9])});assert.equal(next.port.terminated,0);next.port.reply('ready');next.port.reply('result',{result:new Uint8Array([4])});assert.deepEqual([...good(await pending).bytes],[4]);await next.runner.dispose();
});

test('oversized collection refuses before Worker creation; foreign errors never escape',async()=>{
  let factories=0;const s=setup({createWorker:()=>{factories++;throw Error('PRIVATE');}});
  await code(s.runner.run(s.consent(),async()=>new Uint8Array(1048577)),'LIMIT_EXCEEDED');assert.equal(factories,0);
  await code(s.runner.run(s.consent(),async()=>new Uint8Array([1])),'UNAVAILABLE');assert.equal(factories,1);await s.runner.dispose();
});

test('revocation and factory/listener/post callbacks cannot orphan an acquired Worker or its cleanup',async()=>{
  for(const stage of ['owner','factory','subscribe','post']){
    let runner,collections=0,ownerOff=0;const port=new WorkerPort();
    const realPost=port.postMessage.bind(port),realSubscribe=port.subscribe.bind(port);
    port.postMessage=(command,transfer)=>{realPost(command,transfer);if(stage==='post'&&command.kind==='init')runner.cancel();};
    port.subscribe=handlers=>{const off=realSubscribe(handlers);if(stage==='subscribe')runner.cancel();return off;};
    runner=good(createPublicResourceRunner({createWorker(){if(stage==='factory')runner.cancel();return port;},
      owner:{current:()=>true,subscribeRevocation(){if(stage==='owner')runner.cancel();return()=>ownerOff++;}},limits:{wallTimeMs:100,heartbeatMs:20}}));
    const bytes=new Uint8Array([8]),result=runner.run(good(runner.consent(scope())),async()=>{collections++;return bytes;});
    await code(result,'CANCELLED');await runner.dispose();assert.equal(ownerOff,1);
    assert.equal(collections,stage==='owner'?0:1);assert.equal(port.terminated,stage==='owner'?0:1);
    if(stage!=='owner')assert.deepEqual([...bytes],[0]);
    if(stage==='subscribe'||stage==='post')assert.equal(port.off,1);
  }
});

test('captured scope is detached and external abort retains admission through collector drain',async()=>{
  const captured=[],s=setup({owner:{current:selected=>{captured.push(selected);return selected.generation===1&&selected.binding.tradeId==='1'.repeat(64);},subscribeRevocation:()=>()=>{}}});
  const original=scope(),token=good(s.runner.consent(original));original.binding.tradeId='9'.repeat(64);original.generation=8;
  const abort=new AbortController(),held=deferred(),input=new Uint8Array([5]);const result=s.runner.run(token,()=>held.promise,abort.signal);
  abort.abort();await code(result,'CANCELLED');assert.ok(captured.every(selected=>Object.isFrozen(selected)&&Object.isFrozen(selected.binding)&&selected.generation===1));
  const other=setup();await code(other.runner.run(other.consent(),async()=>new Uint8Array()),'LIMIT_EXCEEDED');held.resolve(input);await s.runner.dispose();assert.deepEqual([...input],[0]);await other.runner.dispose();
});

test('exact maximum output is a single unverified result and retired duplicates are wiped',async()=>{
  const s=setup(),pending=s.runner.run(s.consent(),async()=>new Uint8Array([1]));await turn();s.port.reply('ready');
  const raw=new Uint8Array(2097152).fill(7),retained=s.port.retained,identity=s.port.sent[0];s.port.reply('result',{result:raw});
  const output=good(await pending);assert.equal(output.bytes.length,2097152);assert.equal(output.bytes[0],7);assert.ok(raw.every(byte=>byte===0));await s.runner.dispose();
  const late=new Uint8Array([9]);retained.message({v:1,kind:'result',jobId:identity.jobId,generation:identity.generation,result:late});assert.deepEqual([...late],[0]);assert.equal(output.bytes[0],7);output.bytes.fill(0);
});

test('expired heartbeat cannot be revived by ready, progress, result or late collection before watchdog dispatch',async()=>{
  for(const stage of ['ready','progress','result','collection']){
    const held=deferred(),s=setup();let factories=0;const original=s.port.subscribe.bind(s.port);
    s.port.subscribe=handlers=>{factories++;return original(handlers);};
    const pending=s.runner.run(s.consent(),stage==='collection'?()=>held.promise:async()=>new Uint8Array([1]));await turn();
    if(stage==='progress'||stage==='result')s.port.reply('ready');
    s.setTime(20); // Deliberately leave scheduled watchdog callbacks undispatched.
    if(stage==='collection')held.resolve(new Uint8Array([1]));
    else if(stage==='ready')s.port.reply('ready');
    else if(stage==='progress'){s.port.reply('progress',{progress:1});s.port.reply('result',{result:new Uint8Array([7])});}
    else s.port.reply('result',{result:new Uint8Array([7])});
    await turn();
    if(s.port.handlers){if(stage==='collection')s.port.reply('ready');s.port.reply('result',{result:new Uint8Array([7])});}
    const result=await pending;
    try{assert.equal(result.ok,false,stage);assert.equal(result.error.code,'CANCELLED',stage);}
    finally{await s.runner.dispose();}
    assert.equal(factories,stage==='collection'?0:1);assert.equal(s.timers.size,0);
  }
});

test('cancel, resume and dispose invalidate consent issuance across owner, entropy and reflection callbacks',async()=>{
  for(const action of ['cancel','resume','dispose'])for(const stage of ['reflection','owner-first','entropy-first','entropy-second','owner-last']){
    let runner,interrupted=false,ownerCalls=0,entropyCalls=0,collections=0,factories=0;
    const interrupt=()=>{if(!interrupted){interrupted=true;void runner[action]();}};
    runner=good(createPublicResourceRunner({createWorker:()=>{factories++;return new WorkerPort();},
      owner:{current(){ownerCalls++;if(stage===(ownerCalls===1?'owner-first':'owner-last'))interrupt();return true;},subscribeRevocation:()=>()=>{}},
      entropy(length){entropyCalls++;if(stage===(entropyCalls===1?'entropy-first':'entropy-second'))interrupt();return new Uint8Array(length).fill(entropyCalls);}}));
    const input=stage==='reflection'?new Proxy(scope(),{ownKeys(target){interrupt();return Reflect.ownKeys(target);}}):scope();
    const issued=runner.consent(input);
    try{
      assert.equal(interrupted,true,`${action}/${stage}`);assert.equal(issued.ok,false,`${action}/${stage}`);
      assert.equal(issued.error.code,action==='dispose'?'LOCKED':'CANCELLED');
      await code(runner.run(issued.value,async()=>{collections++;return new Uint8Array();}),action==='dispose'?'LOCKED':'INVALID_INPUT');
      assert.equal(collections,0);assert.equal(factories,0);
    }finally{await runner.dispose();}
  }
});

test('consent maps invalid and oversized trade bindings to INVALID_INPUT and LIMIT_EXCEEDED',async()=>{
  const s=setup();
  try{
    const invalid=s.runner.consent({...scope(),binding:{...scope().binding,chain:'unknown'}});
    assert.equal(invalid.ok,false);assert.equal(invalid.error.code,'INVALID_INPUT');
    const oversized=s.runner.consent({...scope(),binding:{...scope().binding,networkId:'n'.repeat(300)}});
    assert.equal(oversized.ok,false);assert.equal(oversized.error.code,'LIMIT_EXCEEDED');
  }finally{await s.runner.dispose();}
});

test('null or non-object createWorker return fails closed without wedging tab admission',async()=>{
  const a=setup({createWorker:()=>null}),b=setup();
  try{
    await code(a.runner.run(a.consent(),async()=>new Uint8Array([1])),'UNAVAILABLE');
    const pending=b.runner.run(b.consent(),async()=>new Uint8Array([2]));await turn();
    b.port.reply('ready');b.port.reply('result',{result:new Uint8Array([9])});
    assert.deepEqual([...good(await pending).bytes],[9]);
  }finally{await a.runner.dispose();await b.runner.dispose();}
});

test('discard wipes owned ArrayBuffer payloads without mutating SharedArrayBuffer views',async()=>{
  const s=setup(),shared=new Uint8Array(new SharedArrayBuffer(4));shared.set([1,2,3,4]);
  try{
    await code(s.runner.run(s.consent(),async()=>shared),'INVALID_INPUT');
    assert.deepEqual([...shared],[1,2,3,4]);
    const owned=new Uint8Array([5,6,7,8]);
    const held=deferred(),pending=s.runner.run(s.consent(),()=>held.promise);
    s.runner.cancel();held.resolve(owned);await code(pending,'CANCELLED');
    assert.deepEqual([...owned],[0,0,0,0]);
  }finally{await s.runner.dispose();}
});

test('invalid, proxied, and frozen AbortSignals fail closed as INVALID_INPUT with zero Proxy traps and without burning consent or tabLease',async()=>{
  const s=setup();
  let collections=0,traps=0;
  try{
    const token=s.consent();
    const real=new AbortController();
    const proxied=new Proxy(real.signal,new Proxy({},{get(_target,trap){return(...args)=>{traps++;return Reflect[trap](...args);};}}));
    const frozenOpen=Object.freeze(new AbortController().signal);
    const abortedCtrl=new AbortController();abortedCtrl.abort();
    const frozenAborted=Object.freeze(abortedCtrl.signal);
    const prelinkedCtrl=new AbortController();AbortSignal.any([prelinkedCtrl.signal]);
    const frozenPrelinked=Object.freeze(prelinkedCtrl.signal);
    const fake=Object.create(AbortSignal.prototype);
    for(const badSignal of [null,123,{},fake,proxied,frozenOpen,frozenAborted,frozenPrelinked]){
      await code(s.runner.run(token,async()=>{collections++;return new Uint8Array([1]);},badSignal),'INVALID_INPUT');
    }
    assert.equal(traps,0,'Proxy(AbortSignal) must be rejected with zero traps');
    assert.equal(collections,0,'invalid signal must never invoke collector');
    assert.equal(s.port.sent.length,0,'invalid signal must never spawn worker');

    // Original consent token MUST still be usable after invalid-signal refusals (neither burned nor wedged tabLease).
    const validAbort=new AbortController();
    const pending=s.runner.run(token,async()=>new Uint8Array([4,5]),validAbort.signal);
    await turn();
    s.port.reply('ready');
    s.port.reply('result',{result:new Uint8Array([9])});
    assert.deepEqual([...good(await pending).bytes],[9]);

    // Already-aborted valid signal still cancels cleanly without invoking collector or worker.
    const aborted=new AbortController();
    aborted.abort();
    await code(s.runner.run(s.consent(),async()=>{collections++;return new Uint8Array([1]);},aborted.signal),'CANCELLED');
    assert.equal(collections,0);
  }finally{await s.runner.dispose();}
});

test('C1 & H1: synchronous re-entrancy via AbortSignal prototype Proxy/own-symbol getter and global Object.assign/Object.prototype tampering fail closed',async()=>{
  // C1a: Prototype Proxy trying to re-enter runner.run(token) must NOT spawn orphaned workers or clear tabLease.
  let workersSpawned=0;
  const ports=[];
  const s=setup({createWorker:()=>{workersSpawned++;const p=new WorkerPort();ports.push(p);return p;}});
  try{
    const token=s.consent();
    const ac=new AbortController();
    let nestedResult;
    let reentered=false;
    Object.setPrototypeOf(ac.signal,new Proxy(AbortSignal.prototype,{
      get(target,prop,receiver){
        if(!reentered){reentered=true;nestedResult=s.runner.run(token,async()=>new Uint8Array([1]));}
        return Reflect.get(target,prop,receiver);
      },
    }));
    await code(s.runner.run(token,async()=>new Uint8Array([99]),ac.signal),'INVALID_INPUT');
    if(nestedResult)await code(nestedResult,'LIMIT_EXCEEDED');
    await turn();
    assert.equal(workersSpawned,0,'re-entrant prototype Proxy must spawn zero workers');

    // C1b: Prototype Proxy trying confused-deputy consent(scopeB) or dispose() must never execute scopeB or spawn after dispose.
    const ac2=new AbortController();
    let swapped=false;
    const scopeB={...scope(),generation:99};
    Object.setPrototypeOf(ac2.signal,new Proxy(AbortSignal.prototype,{
      get(target,prop,receiver){
        if(!swapped){swapped=true;s.runner.consent(scopeB);}
        return Reflect.get(target,prop,receiver);
      },
    }));
    const outer=await s.runner.run(token,async()=>new Uint8Array([1]),ac2.signal);
    assert.equal(outer.ok,false);
    assert.ok(['INVALID_INPUT','CANCELLED'].includes(outer.error.code));
    await turn();
    assert.equal(workersSpawned,0,'confused-deputy consent swap must spawn zero workers');

    // C1c: Configurable own-symbol getter on a real AbortSignal (Node 24) must fail closed as INVALID_INPUT with zero workers.
    const token3=s.consent();
    const ac3=new AbortController();
    const sym=Reflect.ownKeys(ac3.signal).find(k=>typeof k==='symbol'&&String(k).includes('kAborted'));
    if(sym){
      let getterRan=false;
      let nested3;
      Object.defineProperty(ac3.signal,sym,{
        configurable:true,
        enumerable:true,
        get(){
          if(!getterRan){getterRan=true;nested3=s.runner.run(token3,async()=>new Uint8Array([2]));}
          return false;
        },
      });
      await code(s.runner.run(token3,async()=>new Uint8Array([3]),ac3.signal),'INVALID_INPUT');
      if(nested3)await code(nested3,'LIMIT_EXCEEDED');
      await turn();
      assert.equal(workersSpawned,0,'own-symbol getter re-entrancy must spawn zero workers');
    }

    // H1a: Mutating Object.assign must NOT bypass linkExternalSignal validation or abort propagation.
    const origAssign=Object.assign;
    let collected=0;
    try{
      Object.assign=(()=>[]);
      const t=s.consent();
      await code(s.runner.run(t,async()=>{collected++;return new Uint8Array([1]);},{}),'INVALID_INPUT');
      await code(s.runner.run(t,async()=>{collected++;return new Uint8Array([1]);},AbortSignal.abort()),'CANCELLED');
      assert.equal(collected,0);
    }finally{Object.assign=origAssign;}

    // H1b: Object.prototype.{signal,capture} pollution must NOT disarm external abort listener attachment/removal.
    const proto=Object.prototype;
    const held=deferred();
    try{
      Object.defineProperty(proto,'signal',{configurable:true,writable:true,value:AbortSignal.abort()});
      Object.defineProperty(proto,'capture',{configurable:true,writable:true,value:true});
      const ext=new AbortController();
      const pending=s.runner.run(s.consent(),()=>held.promise,ext.signal);
      await turn();
      ext.abort();
      await code(pending,'CANCELLED');
      held.resolve(new Uint8Array([1]));
      await turn();

      // Normal completion (without external abort) must still remove its abort listener under Object.prototype.capture = true.
      const normalExt=new AbortController();
      const normalRun=s.runner.run(s.consent(),async()=>new Uint8Array([2]),normalExt.signal);
      await turn();
      const activePort=ports.at(-1);
      activePort.reply('ready');
      activePort.reply('result',{result:new Uint8Array([7])});
      assert.deepEqual([...good(await normalRun).bytes],[7]);
      const depSym=Reflect.ownKeys(normalExt.signal).find(k=>typeof k==='symbol'&&String(k).includes('kDependantSignals'));
      if(depSym){
        const deps=normalExt.signal[depSym];
        for(const ref of deps){
          const linked=ref.deref?.();
          if(!linked)continue;
          const evSym=Reflect.ownKeys(linked).find(k=>typeof k==='symbol'&&String(k).includes('kEvents'));
          const events=evSym?linked[evSym]:undefined;
          assert.equal(events?.get?.('abort')?.size??0,0,'normal completion must remove linked abort listener');
        }
      }
    }finally{
      held.resolve(new Uint8Array([1]));
      delete proto.signal;
      delete proto.capture;
    }

    // H1c: Object.prototype.value pollution must not bypass accessor rejection in record() or linkExternalSignal().
    const symGetterSig=new AbortController().signal;
    Object.defineProperty(symGetterSig,Symbol('hostile'),{get(){return 1;}});
    const getterScope={...scope()};
    Object.defineProperty(getterScope,'generation',{enumerable:true,get(){return 1;}});
    try{
      Object.defineProperty(proto,'value',{configurable:true,writable:true,value:1});
      assert.equal(s.runner.consent(getterScope).ok,false);
      await code(s.runner.run(s.consent(),async()=>new Uint8Array([1]),symGetterSig),'INVALID_INPUT');
    }finally{
      delete proto.value;
    }

    // C1d: Prototype Proxy attempting re-entrant dispose() must reject with zero spawned workers (0 traps on Node 24).
    const workersBeforeDispose=workersSpawned;
    const tokenDispose=s.consent();
    const acDispose=new AbortController();
    let disposedInTrap=false;
    Object.setPrototypeOf(acDispose.signal,new Proxy(AbortSignal.prototype,{
      get(target,prop,receiver){
        if(!disposedInTrap){disposedInTrap=true;void s.runner.dispose();}
        return Reflect.get(target,prop,receiver);
      },
    }));
    const disposeOutcome=await s.runner.run(tokenDispose,async()=>new Uint8Array([1]),acDispose.signal);
    assert.equal(disposeOutcome.ok,false);
    assert.ok(['INVALID_INPUT','LOCKED'].includes(disposeOutcome.error.code));
    await turn();
    assert.equal(workersSpawned,workersBeforeDispose);
  }finally{await s.runner.dispose();}
});

test('stuck, swapped-cross-collision, undersized, or oversized RNG and negative-zero scope/clock fail closed',async()=>{
  // Stuck constant RNG: jobId === challenge on very first consent call must fail UNAVAILABLE.
  const stuck=setup({entropy:length=>new Uint8Array(length).fill(7)});
  try{
    const first=stuck.runner.consent(scope());
    assert.equal(first.ok,false);
    assert.equal(first.error.code,'UNAVAILABLE');
  }finally{await stuck.runner.dispose();}

  // True swapped cross-collision: [1,2] -> [2,3] (jobId===previousChallenge) & [3,1] (challenge===previousId) fail,
  // and previousId/previousChallenge remain uncorrupted so [3,4] succeeds afterwards.
  const seq=[1,2, 2,3, 3,1, 3,4];
  let idx=0;
  const swapped=setup({entropy:length=>new Uint8Array(length).fill(seq[idx++])});
  try{
    good(swapped.runner.consent(scope()));
    const hitJobPrevChallenge=swapped.runner.consent(scope());
    assert.equal(hitJobPrevChallenge.ok,false);
    assert.equal(hitJobPrevChallenge.error.code,'UNAVAILABLE');
    const hitChallengePrevJob=swapped.runner.consent(scope());
    assert.equal(hitChallengePrevJob.ok,false);
    assert.equal(hitChallengePrevJob.error.code,'UNAVAILABLE');
    good(swapped.runner.consent(scope()));
  }finally{await swapped.runner.dispose();}

  // Undersized entropy fails UNAVAILABLE and wipes generated buffer; oversized fails UNAVAILABLE; -0 generation fails INVALID_INPUT.
  const shortBuf=new Uint8Array(16).fill(9);
  const shortRng=setup({entropy:()=>shortBuf});
  try{
    const r=shortRng.runner.consent(scope());
    assert.equal(r.ok,false);assert.equal(r.error.code,'UNAVAILABLE');
    assert.ok(shortBuf.every(b=>b===0),'undersized generated entropy must be wiped');
  }finally{await shortRng.runner.dispose();}

  const oversized=setup({entropy:length=>new Uint8Array(length+1).fill(3)});
  try{
    const badEntropy=oversized.runner.consent(scope());
    assert.equal(badEntropy.ok,false);
    assert.equal(badEntropy.error.code,'UNAVAILABLE');
    const negZero=oversized.runner.consent({...scope(),generation:-0});
    assert.equal(negZero.ok,false);
    assert.equal(negZero.error.code,'INVALID_INPUT');
  }finally{await oversized.runner.dispose();}

  // M2: clock returning -0 cancels cleanly.
  const negClock=setup({clock:()=>-0});
  try{
    await code(negClock.runner.run(negClock.consent(),async()=>new Uint8Array([1])),'CANCELLED');
  }finally{await negClock.runner.dispose();}
});
