// Actual G05/G14 lifecycle with synthetic local operations; no network or privacy approval.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createModeController} from '../index.ts';
import {createExtensionRegistry} from '../../extensions/index.ts';
import {makeBroker} from '../../relay/test/support/harness.mjs';

const ref={name:'local:display',protocolVersion:1,schemaHash:'a'.repeat(64)};
const manifest={format:'p2p-offramp-extension',version:1,id:'local-display',protocolVersion:1,coreApiVersion:1,capabilities:[ref.name],schemaHashes:[ref.schemaHash]};
const node={...ref,moduleId:manifest.id,profileId:null,mandatory:false,dependencies:[],conflicts:[],channels:[],unbrokeredPaths:[],dataClasses:['private']};
const policy=(mode='ordinary')=>({format:'p2p-offramp-feature-policy',version:1,policyId:'local-test',revision:0,required:[ref],optional:[],disabled:[],mode,profileIds:[]});
const ok=result=>{assert.equal(result.ok,true,JSON.stringify(result));return result.value;};
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function scope(broker,endpointId,options={}) {
  const permit=broker.authorize({channel:'relay',endpointId,method:'read'});
  assert.equal(typeof permit,'object');
  const captured=broker.capture(permit,options);assert.equal(typeof captured,'object');return captured;
}
function fixture({holdInitialize=false,reenterDispose=false,mode='ordinary'}={}) {
  const {broker}=makeBroker({mode:mode==='ordinary'?'ordinary':'strict',coverage:mode==='ordinary'?'direct':'verified-private'});
  const entered=deferred(),initialized=deferred(),stopped=deferred();
  let native,optional,stops=0,joined,joinedDone=false,controller;
  controller=createModeController({broker,catalog:[node],unbrokeredPaths:[],createRegistry:(generation,isCurrent)=>{
    const result=createExtensionRegistry({generation,isCurrent,registeredCapabilities:[ref.name],entries:[{instance:{
      manifest,
      async initialize(_context,signal) {
        optional=scope(broker,'relay-b',{signal});entered.resolve();
        if(holdInitialize)await initialized.promise;
        return{ok:true,value:undefined};
      },
      async dispose() {
        stops++;
        if(reenterDispose)joined=controller.dispose().then(()=>{joinedDone=true;});
        await stopped.promise;
      },
    }}]});
    native=ok(result);return result;
  }});
  return{broker,controller,entered,initialized,stopped,native:()=>native,optional:()=>optional,stats:()=>({stops,joined,joinedDone}),mode};
}

for(const mode of ['ordinary','strict-private'])for(const event of ['evidence','dispose','cancel','evidence-reentrant']) {
  test(`${mode}: optional ${event} cancels owned scopes without revoking an unrelated core operation`,{timeout:10000},async()=>{
    const f=fixture({holdInitialize:event==='cancel',reenterDispose:event==='evidence-reentrant',mode});
    const held=deferred();let request,disposal,read,revocations=0,core;
    try {
      request=f.controller.requestMode(policy(mode));await f.entered.promise;
      if(event!=='cancel')ok(await request);
      assert.equal(f.optional().current(),true);
      core=scope(f.broker,'relay-a',{onRevoked:()=>{revocations++;}});
      read=core.run(async signal=>{await held.promise;assert.equal(signal.aborted,false);return'core-completed';});
      const generation=f.broker.generation;
      if(event.startsWith('evidence')) {
        void f.native().disposeAll();
        assert.equal(f.optional().signal.aborted,true);
        assert.equal(core.current(),true);
        f.controller.onEvidenceChanged();
      } else if(event==='dispose')disposal=f.controller.dispose();
      else f.controller.cancelTransition(f.controller.inspectMode().policyGeneration);
      assert.equal(f.optional().signal.aborted,true);
      assert.equal(f.optional().current(),false);
      assert.equal(f.controller.inspectMode().preparationFrozen,true);
      assert.equal(f.broker.generation,generation,'optional cleanup must not advance the shared broker');
      assert.equal(core.current(),true);
      assert.equal(core.signal.aborted,false);
      assert.equal(revocations,0);
      held.resolve();assert.deepEqual(await read,{ok:true,value:'core-completed'});
      await tick();assert.equal(f.stats().stops,1);
      if(event==='evidence-reentrant') {
        assert.ok(f.stats().joined,'optional cleanup reentered controller disposal');
        assert.equal(f.stats().joinedDone,false,'reentrant caller still awaits owned cleanup');
      }
      if(event==='cancel') {
        const overlapping=await f.controller.requestMode(policy(mode));
        assert.equal(overlapping.ok,false);assert.equal(overlapping.error.code,'LIMIT_EXCEEDED');
      }
      f.initialized.resolve();f.stopped.resolve();
      const result=await request;
      if(event==='cancel'){assert.equal(result.ok,false);assert.equal(result.error.code,'CANCELLED');}
      await Promise.all([disposal,f.stats().joined].filter(Boolean));
      assert.equal(f.stats().stops,1);
      assert.equal(f.broker.mode,mode==='ordinary'?'ordinary':'strict');
    } finally {
      held.resolve();f.initialized.resolve();f.stopped.resolve();
      await Promise.allSettled([request,read,disposal,f.stats().joined].filter(Boolean));
      await f.controller.dispose();core?.dispose();f.broker.dispose();
    }
  });
}

test('genuine shared-broker revocation still cancels core and optional scopes and freezes preparation',{timeout:10000},async()=>{
  const f=fixture({mode:'strict-private'});let core;
  try {
    ok(await f.controller.requestMode(policy('strict-private')));
    core=scope(f.broker,'relay-a');
    assert.equal(core.current(),true);assert.equal(f.optional().current(),true);
    const generation=f.broker.generation;
    assert.equal(f.broker.invalidate(),undefined);
    assert.equal(f.broker.generation,generation+1);
    assert.equal(core.current(),false);assert.equal(core.signal.aborted,true);
    assert.equal(f.optional().current(),false);assert.equal(f.optional().signal.aborted,true);
    const snapshot=f.controller.inspectMode();
    assert.equal(snapshot.state,'blocked');assert.equal(snapshot.preparationFrozen,true);
    assert.equal(f.broker.mode,'strict');
    let calls=0;
    assert.deepEqual(await core.run(async()=>{calls++;return'forbidden';}),{ok:false,error:'CANCELLED'});
    assert.equal(calls,0);
  } finally {f.initialized.resolve();f.stopped.resolve();await f.controller.dispose();core?.dispose();f.broker.dispose();}
});

for(const mode of ['ordinary','strict-private']) {
  test(`${mode}: coverage-driven retirement affecting only optional requirement aborts owned scope without disrupting live core operation`,{timeout:10000},async()=>{
    const expectedCoverage=mode==='ordinary'?'direct':'verified-private';
    const {broker,registry:issuer}=makeBroker({mode:mode==='ordinary'?'ordinary':'strict',coverage:expectedCoverage});
    let mapCoverage=expectedCoverage,stops=0,drained=false,revocations=0,optional,core,read;
    const baseInspect=issuer.inspect.bind(issuer);
    issuer.inspect=channel=>channel==='map'?{channel,coverage:mapCoverage,adapterId:'fixture-adapter',expiresAt:mapCoverage==='unknown'?null:1e15}:baseInspect(channel);
    const held=deferred(),stopped=deferred();
    const mapNode={...ref,moduleId:manifest.id,profileId:'local-fixture',mandatory:false,dependencies:[],conflicts:[],channels:['map'],unbrokeredPaths:[],dataClasses:['private']};
    const controller=createModeController({broker,catalog:[mapNode],unbrokeredPaths:[],createRegistry:(generation,isCurrent)=>createExtensionRegistry({
      generation,isCurrent,registeredCapabilities:[ref.name],entries:[{instance:{
        manifest,
        async initialize(_context,signal){optional=scope(broker,'relay-b',{signal});return{ok:true,value:undefined};},
        async dispose(){stops++;await stopped.promise;drained=true;},
      }}]
    })});
    try {
      const p={...policy(mode),profileIds:['local-fixture']};
      ok(await controller.requestMode(p));
      assert.equal(optional.current(),true);assert.equal(optional.signal.aborted,false);
      core=scope(broker,'relay-a',{onRevoked:()=>{revocations++;}});
      read=core.run(async signal=>{await held.promise;assert.equal(signal.aborted,false);return'core-completed';});
      const brokerGeneration=broker.generation;
      mapCoverage='unknown';
      assert.equal(optional.current(),true,'optional scope must remain live before controller evidence handling');
      assert.equal(optional.signal.aborted,false);
      assert.equal(stops,0);
      controller.onEvidenceChanged();
      assert.equal(optional.signal.aborted,true,'controller must abort owned optional scope on coverage loss');
      assert.equal(optional.current(),false);
      const snapshot=controller.inspectMode();
      assert.equal(snapshot.state,mode==='strict-private'?'blocked':'degraded');
      assert.equal(snapshot.preparationFrozen,true);
      assert.equal(snapshot.reason,'UNAVAILABLE');
      assert.equal(broker.generation,brokerGeneration,'coverage-driven optional retirement must not advance shared broker');
      assert.equal(core.current(),true);assert.equal(core.signal.aborted,false);assert.equal(revocations,0);
      held.resolve();assert.deepEqual(await read,{ok:true,value:'core-completed'});
      await tick();assert.equal(stops,1);assert.equal(drained,false);
      let disposed=false;const disposal=controller.dispose().then(()=>{disposed=true;});
      await tick();assert.equal(disposed,false);assert.equal(stops,1);
      stopped.resolve();await disposal;
      assert.equal(disposed,true);assert.equal(drained,true);assert.equal(stops,1);
      assert.equal(broker.mode,mode==='ordinary'?'ordinary':'strict');
    } finally {
      held.resolve();stopped.resolve();
      await Promise.allSettled([read].filter(Boolean));
      await controller.dispose();core?.dispose();broker.dispose();
    }
  });
}

test('reentrant disposal during replacement previous-abort skips global broker invalidation and preserves live core operation',{timeout:10000},async()=>{
  const {broker}=makeBroker({mode:'ordinary',coverage:'direct'});
  const held=deferred(),stopped=deferred();
  let optional,core,read,revocations=0,stops=0,disposal,disarm=false,replacement;
  const controller=createModeController({broker,catalog:[node],unbrokeredPaths:[],createRegistry:(generation,isCurrent)=>createExtensionRegistry({
    generation,isCurrent,registeredCapabilities:[ref.name],entries:[{instance:{
      manifest,
      async initialize(_context,signal){
        optional=scope(broker,'relay-b',{signal,onRevoked:()=>{if(disarm)disposal=controller.dispose();}});
        return{ok:true,value:undefined};
      },
      async dispose(){stops++;await stopped.promise;},
    }}]
  })});
  try {
    ok(await controller.requestMode(policy('ordinary')));
    core=scope(broker,'relay-a',{onRevoked:()=>{revocations++;}});
    read=core.run(async signal=>{await held.promise;assert.equal(signal.aborted,false);return'core-completed';});
    const brokerGeneration=broker.generation;
    disarm=true;
    replacement=controller.requestMode({...policy('ordinary'),revision:1});
    assert.ok(disposal,'previous-generation abort triggered reentrant controller disposal');
    assert.equal(broker.generation,brokerGeneration,'disposed replacement must not invalidate shared broker');
    assert.equal(core.current(),true);assert.equal(core.signal.aborted,false);assert.equal(revocations,0);
    let replacementDone=false,disposalDone=false;
    const trackedReplacement=replacement.then(res=>{replacementDone=true;return res;});
    const trackedDisposal=disposal.then(()=>{disposalDone=true;});
    held.resolve();assert.deepEqual(await read,{ok:true,value:'core-completed'});
    await tick();assert.equal(replacementDone,false);assert.equal(disposalDone,false);assert.equal(stops,1);
    stopped.resolve();
    const res=await trackedReplacement;assert.equal(res.ok,false);assert.equal(res.error.code,'CANCELLED');
    await trackedDisposal;assert.equal(replacementDone,true);assert.equal(disposalDone,true);assert.equal(stops,1);
  } finally {
    held.resolve();stopped.resolve();
    await Promise.allSettled([replacement,read,disposal].filter(Boolean));
    await controller.dispose();core?.dispose();broker.dispose();
  }
});
