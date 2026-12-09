// Local policy fixtures only: no production provider, privacy coverage approval or G14→G16 commitment.
import test from 'node:test';import assert from 'node:assert/strict';
import {parsePolicy,diffPolicy,createPolicyRuntime,evaluatePolicy,createModeController} from '../index.ts';
import {createExtensionRegistry} from '../../extensions/index.ts';
import {makeBroker} from '../../relay/test/support/harness.mjs';
const hash='a'.repeat(64),ref={name:'local:display',protocolVersion:1,schemaHash:hash};
const policy=(extra={})=>({format:'p2p-offramp-feature-policy',version:1,policyId:'local-test',revision:0,required:[],optional:[],disabled:[],mode:'ordinary',profileIds:[],...extra});
const node=(extra={})=>({...ref,moduleId:'local-display',profileId:null,mandatory:false,dependencies:[],conflicts:[],channels:[],unbrokeredPaths:[],dataClasses:['private'],...extra});
const bytes=p=>new TextEncoder().encode(JSON.stringify(p)),val=r=>{assert.equal(r.ok,true,JSON.stringify(r));return r.value},bad=(r,code)=>{assert.equal(r.ok,false);assert.equal(r.error.code,code);assert.doesNotMatch(JSON.stringify(r),/PRIVATE|https:/)};
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve}},tick=()=>new Promise(r=>setImmediate(r));
const manifest={format:'p2p-offramp-extension',version:1,id:'local-display',protocolVersion:1,coreApiVersion:1,capabilities:[ref.name],schemaHashes:[hash]};
const instance=(extra={})=>({manifest,initialize:async()=>({ok:true,value:undefined}),dispose:async()=>{},...extra});
const registry=(entries=[],extra={})=>val(createExtensionRegistry({entries:entries.map(instance=>({instance})),registeredCapabilities:[ref.name],...extra}));
test('strict bounded policy parser snapshots exact inert input and enforces 32 TOTAL entries',()=>{
 const parsed=val(parsePolicy(bytes(policy({required:[ref]}))));assert.ok(Object.isFrozen(parsed.required[0]));assert.equal(parsed.required[0].name,ref.name);
 const refs=Array.from({length:32},(_,i)=>({...ref,name:`feature:${i}`}));val(parsePolicy(bytes(policy({required:refs.slice(0,16),optional:refs.slice(16)}))));bad(parsePolicy(bytes(policy({required:refs,optional:[{...ref,name:'overflow'}]}))),'LIMIT_EXCEEDED');
 for(const change of [{required:[ref],disabled:[ref]},{optional:[ref,ref]}])bad(parsePolicy(bytes(policy(change))),'CONFLICT');
 for(const change of [{revision:-1},{revision:1.5},{profileIds:['https://PRIVATE']},{unknown:true},{required:[{...ref,schemaHash:'A'.repeat(64)}]}])bad(parsePolicy(bytes(policy(change))),'INVALID_INPUT');
 bad(parsePolicy(bytes(policy({version:2}))),'UNSUPPORTED_VERSION');bad(parsePolicy(new Uint8Array(32769)),'LIMIT_EXCEEDED');
 const original=bytes(policy());const exact=new Uint8Array(32768).fill(32);exact.set(original);val(parsePolicy(exact));
 bad(parsePolicy(new TextEncoder().encode('{"format":"p2p-offramp-feature-policy","format":"PRIVATE"}')),'INVALID_INPUT');
});
test('policy diff identifies role/hash/mode changes without granting imported status authority',()=>{
 const change=val(diffPolicy(policy({required:[ref]}),policy({optional:[ref],mode:'strict-private'})));assert.deepEqual(change.changedCapabilities,[ref.name]);assert.equal(change.modeChanged,true);
 const fake={kind:'native-policy-runtime',available:true,coverage:'verified-private'};bad(evaluatePolicy(policy(),fake),'INVALID_INPUT');let touched=0;bad(diffPolicy(Object.defineProperty(policy(),'required',{get(){touched++;throw Error('PRIVATE')}}),policy()),'INVALID_INPUT');assert.equal(touched,0);
});
test('native G14 availability, exact identity, mandatory invariants and dependency cycles are independent predicates',async()=>{
 const {broker}=makeBroker({mode:'ordinary',coverage:'direct'}),native=registry();try{
  const runtime=val(createPolicyRuntime({broker,registry:native,catalog:[node()],unbrokeredPaths:[]}));assert.equal(val(evaluatePolicy(policy({required:[ref]}),runtime)).canPrepare,false);assert.equal(val(evaluatePolicy(policy({optional:[ref]}),runtime)).canPrepare,true);
  bad(evaluatePolicy(policy({required:[{...ref,schemaHash:'b'.repeat(64)}]}),runtime),'UNSUPPORTED_PROVIDER');bad(evaluatePolicy(policy(),structuredClone(runtime)),'INVALID_INPUT');
  const mandatory=val(createPolicyRuntime({broker,registry:native,catalog:[node({mandatory:true})]}));bad(evaluatePolicy(policy({disabled:[ref]}),mandatory),'UNAUTHORIZED');
  bad(createPolicyRuntime({broker,registry:native,catalog:[node({dependencies:[ref.name]})]}),'CONFLICT');bad(createPolicyRuntime({broker,registry:native,catalog:Array.from({length:65},(_,i)=>node({name:`f:${i}`}))}),'LIMIT_EXCEEDED');
 }finally{await native.disposeAll();broker.dispose()}
});
test('strict conjunction rejects unknown wallet and unbrokered static paths without activating an optional provider',async()=>{
 const {broker,registry:issuer}=makeBroker(),native=registry([instance()]);try{
  const n=node({channels:['relay','wallet'],profileId:'local-fixture'}),p=policy({required:[ref],profileIds:['local-fixture'],mode:'strict-private'});
  const runtime=val(createPolicyRuntime({broker,registry:native,catalog:[n]}));assert.equal(val(evaluatePolicy(p,runtime)).canPrepare,false,'actual browser static loading is unbrokered');
  const scoped=val(createPolicyRuntime({broker,registry:native,catalog:[n],unbrokeredPaths:[]}));assert.equal(val(evaluatePolicy(p,scoped)).canPrepare,true,'fixture-only source coverage is not a production privacy claim');
  const read=issuer.inspect.bind(issuer);issuer.inspect=channel=>channel==='wallet'?{channel,coverage:'unknown',adapterId:'fixture-adapter',expiresAt:null}:read(channel);const rejected=val(evaluatePolicy(p,scoped));assert.equal(rejected.canPrepare,false);assert.equal(rejected.nodes[0].routes.find(route=>route.channel==='wallet').coverage,'unknown');
  assert.equal(val(evaluatePolicy(policy({optional:[ref],profileIds:['local-fixture'],mode:'strict-private'}),scoped)).nodes[0].state,'blocked');
 }finally{await native.disposeAll();broker.dispose()}
});
test('same-mode replacement freezes and revokes native permits BEFORE old G14 disposal, then initializes a fresh registry',async()=>{
 const {broker}=makeBroker({mode:'ordinary',coverage:'direct'});const held=deferred(),entered=deferred();let factories=0,starts=0,stops=0,controller;
 controller=createModeController({broker,catalog:[node()],unbrokeredPaths:[],createRegistry:(generation,isCurrent)=>{factories++;const number=factories;return createExtensionRegistry({generation,isCurrent,registeredCapabilities:[ref.name],entries:[{instance:instance({initialize:async()=>{starts++;return{ok:true,value:undefined}},dispose:async()=>{stops++;if(number===1){entered.resolve();await held.promise}}})}]})}});
 try{
  val(await controller.requestMode(policy({required:[ref]})));assert.equal(starts,1);
  const permit=broker.authorize({channel:'relay',endpointId:'relay-a',method:'read'});assert.equal(typeof permit,'object');let frozenAtReentry=false;const live=broker.capture(permit,{onRevoked:()=>{frozenAtReentry=controller.inspectMode().preparationFrozen}});
  const replacement=controller.requestMode(policy({required:[ref],revision:1}));assert.equal(live.current(),false);assert.equal(live.signal.aborted,true);assert.equal(frozenAtReentry,true);await entered.promise;assert.equal(factories,1);assert.equal(starts,1);bad(await controller.requestMode(policy()),'LIMIT_EXCEEDED');held.resolve();val(await replacement);assert.equal(factories,2);assert.equal(starts,2);assert.equal(controller.inspectMode().state,'active');
 }finally{held.resolve();await controller.dispose();broker.dispose()}
});
test('cancel/dispose retain physical transition admission until an abort-ignoring actual G14 initializer drains',async()=>{
 const {broker}=makeBroker({mode:'ordinary'}),held=deferred(),entered=deferred();let starts=0;
 const controller=createModeController({broker,catalog:[node()],unbrokeredPaths:[],createRegistry:(generation,isCurrent)=>createExtensionRegistry({generation,isCurrent,registeredCapabilities:[ref.name],entries:[{instance:instance({initialize:async()=>{starts++;entered.resolve();await held.promise;return{ok:true,value:undefined}}})}]})});
 const pending=controller.requestMode(policy({required:[ref]}));await entered.promise;controller.cancelTransition(controller.inspectMode().policyGeneration);bad(await controller.requestMode(policy()),'LIMIT_EXCEEDED');let disposed=false;const disposal=controller.dispose().then(()=>disposed=true);await tick();assert.equal(disposed,false);assert.equal(starts,1);held.resolve();bad(await pending,'CANCELLED');await disposal;assert.equal(disposed,true);assert.equal(controller.inspectMode().state,'inactive');bad(await controller.requestMode(policy()),'LOCKED');broker.dispose();
});
test('strict cannot silently downgrade, expiry/revocation blocks stale activation, empty ordinary preserves core-only behavior',async()=>{
 const {broker,registry:issuer}=makeBroker();const controller=createModeController({broker,unbrokeredPaths:[]});
 try{bad(await controller.requestMode(policy()),'UNAUTHORIZED');assert.equal(broker.mode,'strict');val(await controller.requestMode(policy(),{ordinaryConsent:true}));assert.equal(controller.inspectMode().state,'active');assert.equal(controller.inspectMode().evaluation.economicAuthority,false);
  const strict=await controller.requestMode(policy({mode:'strict-private'}));val(strict);broker.invalidate();assert.equal(controller.inspectMode().state,'blocked');assert.equal(broker.mode,'strict');bad(await controller.requestMode(policy()),'LIMIT_EXCEEDED');await tick();bad(await controller.requestMode(policy()),'UNAUTHORIZED');
 }finally{await controller.dispose();broker.dispose()}
 const empty=makeBroker({mode:'ordinary',empty:true});const noAdvanced=createModeController({broker:empty.broker});try{val(await noAdvanced.requestMode(policy()));assert.equal(noAdvanced.inspectMode().preparationFrozen,false);bad(await noAdvanced.requestMode(policy({mode:'strict-private'})),'UNSUPPORTED_PROVIDER');assert.equal(empty.broker.mode,'strict')}finally{await noAdvanced.dispose();empty.broker.dispose()}
});
test('an absent optional root never initializes an available dependency or blocks core-only preparation',async()=>{
 const {broker}=makeBroker({mode:'ordinary'});let starts=0;const dependency=node({name:'local:dependency',moduleId:'dependency'});
 const controller=createModeController({broker,catalog:[node({dependencies:[dependency.name]}),dependency],unbrokeredPaths:[],createRegistry:(generation,isCurrent)=>createExtensionRegistry({generation,isCurrent,registeredCapabilities:[ref.name,dependency.name],entries:[{instance:instance({manifest:{...manifest,id:'dependency',capabilities:[dependency.name]},initialize:async()=>{starts++;return{ok:true,value:undefined}}})}]})});
 try{const state=val(await controller.requestMode(policy({optional:[ref]})));assert.equal(state.preparationFrozen,false);assert.equal(starts,0);assert.equal(state.evaluation.nodes.find(n=>n.name===dependency.name).state,'disabled');controller.onEvidenceChanged();assert.equal(controller.inspectMode().state,'active')}finally{await controller.dispose();broker.dispose()}
});
test('native G14 atomic manifests cannot initialize a disabled companion capability or an unmapped schema',async()=>{
 const {broker}=makeBroker({mode:'ordinary'});let starts=0;const companion={...ref,name:'local:companion'};
 const controller=createModeController({broker,catalog:[node(),node({name:companion.name})],unbrokeredPaths:[],createRegistry:(generation,isCurrent)=>createExtensionRegistry({generation,isCurrent,registeredCapabilities:[ref.name,companion.name],entries:[{instance:instance({manifest:{...manifest,capabilities:[ref.name,companion.name]},initialize:async()=>{starts++;return{ok:true,value:undefined}}})}]})});
 try{bad(await controller.requestMode(policy({required:[ref],disabled:[companion]})),'UNSUPPORTED_PROVIDER');assert.equal(starts,0);assert.equal(controller.inspectMode().preparationFrozen,true)}finally{await controller.dispose();broker.dispose()}
 const next=makeBroker({mode:'ordinary'}),native=registry([instance({manifest:{...manifest,schemaHashes:[hash,'b'.repeat(64)]}})]);try{const source=val(createPolicyRuntime({broker:next.broker,registry:native,catalog:[node()],unbrokeredPaths:[]}));assert.equal(val(evaluatePolicy(policy({required:[ref]}),source)).canPrepare,false)}finally{await native.disposeAll();next.broker.dispose()}
});
test('policy and consent reflection cannot overlap native G14 physical mode transitions',async()=>{
 for(const boundary of ['policy','consent']){
  const {broker}=makeBroker({mode:'ordinary'}),held=deferred(),entered=deferred();let starts=0,nested,once=false,controller;
  controller=createModeController({broker,catalog:[node()],unbrokeredPaths:[],createRegistry:(generation,isCurrent)=>createExtensionRegistry({generation,isCurrent,registeredCapabilities:[ref.name],entries:[{instance:instance({initialize:async()=>{starts++;entered.resolve();await held.promise;return{ok:true,value:undefined}}})}]})});
  const p=policy({required:[ref]}),reenter=()=>{if(!once){once=true;nested=controller.requestMode(p)}};
  const input=boundary==='policy'?new Proxy(p,{ownKeys(target){reenter();return Reflect.ownKeys(target)}}):p;
  const consent=boundary==='consent'?new Proxy({ordinaryConsent:true},{getOwnPropertyDescriptor(target,key){reenter();return Reflect.getOwnPropertyDescriptor(target,key)}}):undefined;
  try{
   const outer=controller.requestMode(input,consent);await entered.promise;
   for(let i=0;i<5;i++)await tick();
   const third=controller.requestMode(p);for(let i=0;i<5;i++)await tick();
   assert.equal(starts,1,boundary+' reflection must retain one physical initializer');
   held.resolve();val(await outer);bad(await nested,'LIMIT_EXCEEDED');bad(await third,'LIMIT_EXCEEDED');
  }finally{held.resolve();await controller.dispose();broker.dispose()}
 }
});
test('disposal during policy reflection refuses activation and drains its admission',async()=>{
 const {broker}=makeBroker({mode:'ordinary'});let starts=0,disposal,controller;
 controller=createModeController({broker,createRegistry:(generation,isCurrent)=>{starts++;return createExtensionRegistry({generation,isCurrent})}});
 const input=new Proxy(policy(),{ownKeys(target){disposal=controller.dispose();return Reflect.ownKeys(target)}});
 try{bad(await controller.requestMode(input),'CANCELLED');await disposal;assert.equal(starts,0);bad(await controller.requestMode(policy()),'LOCKED')}finally{await controller.dispose();broker.dispose()}
});

/** Actual G05 policy and G14 registry; provider and extension are the maintained local fixtures. */
function drainCancellationFixture(){
 const {broker}=makeBroker({mode:'ordinary',coverage:'direct'});
 const held=deferred();let factories=0,starts=0,stops=0,drained=false,revocations=0,frozenAtRevocation=false;
 const controller=createModeController({broker,catalog:[node()],unbrokeredPaths:[],createRegistry:(generation,isCurrent)=>{
  const number=++factories;
  return createExtensionRegistry({generation,isCurrent,registeredCapabilities:[ref.name],entries:[{instance:instance({
   initialize:async()=>{starts++;return{ok:true,value:undefined}},
   dispose:async()=>{stops++;if(number===1){await held.promise;drained=true}}
  })}]});
 }});
 const activate=async()=>{
  val(await controller.requestMode(policy({required:[ref]})));assert.equal(starts,1);
  const permit=broker.authorize({channel:'relay',endpointId:'relay-a',method:'read'});assert.equal(typeof permit,'object');
  const live=broker.capture(permit,{onRevoked:()=>{
   revocations++;const snapshot=controller.inspectMode();frozenAtRevocation=snapshot.preparationFrozen;
   controller.cancelTransition(snapshot.policyGeneration);
  }});
  assert.equal(typeof live,'object');assert.equal(live.current(),true);return live;
 };
 return {broker,controller,held,activate,stats:()=>({factories,starts,stops,drained,revocations,frozenAtRevocation})};
}
test('synchronous G05 revocation cancellation retains admission until detached G14 registry drains',{timeout:10000},async()=>{
 const f=drainCancellationFixture();let replacement,other,settled=false;
 try{
  const live=await f.activate();
  replacement=f.controller.requestMode(policy({required:[ref],revision:1})).then(result=>{settled=true;return result});
  assert.equal(live.current(),false);assert.equal(live.signal.aborted,true);
  await tick();
  assert.deepEqual(f.stats(),{factories:1,starts:1,stops:1,drained:false,revocations:1,frozenAtRevocation:true});
  other=f.controller.requestMode(policy({required:[ref],revision:2}));
  bad(await other,'LIMIT_EXCEEDED');assert.equal(settled,false);
  assert.equal(f.stats().factories,1);assert.equal(f.stats().starts,1);
  assert.equal(f.controller.inspectMode().preparationFrozen,true);
  f.held.resolve();bad(await replacement,'CANCELLED');assert.equal(f.stats().drained,true);assert.equal(f.stats().stops,1);
  assert.equal(f.controller.inspectMode().state,'blocked');
  val(await f.controller.requestMode(policy({required:[ref],revision:2})));
  assert.equal(f.stats().factories,2);assert.equal(f.stats().starts,2);
  assert.equal(f.controller.inspectMode().state,'active');
 }finally{f.held.resolve();await Promise.allSettled([replacement,other].filter(Boolean));await f.controller.dispose();f.broker.dispose()}
});
test('controller disposal awaits detached actual G14 registry after synchronous G05 cancellation',{timeout:10000},async()=>{
 const f=drainCancellationFixture();let replacement,disposal,disposed=false;
 try{
  const live=await f.activate();
  replacement=f.controller.requestMode(policy({required:[ref],revision:1}));
  assert.equal(live.current(),false);assert.equal(live.signal.aborted,true);
  await tick();assert.equal(f.stats().stops,1);assert.equal(f.stats().drained,false);assert.equal(f.stats().revocations,1);
  disposal=f.controller.dispose().then(()=>{disposed=true});
  await tick();assert.equal(disposed,false);assert.equal(f.stats().drained,false);
  assert.equal(f.stats().factories,1);assert.equal(f.stats().starts,1);
  f.held.resolve();bad(await replacement,'CANCELLED');await disposal;
  assert.equal(disposed,true);assert.equal(f.stats().drained,true);assert.equal(f.stats().stops,1);
  assert.equal(f.controller.inspectMode().state,'inactive');bad(await f.controller.requestMode(policy()),'LOCKED');
 }finally{f.held.resolve();await Promise.allSettled([replacement,disposal].filter(Boolean));await f.controller.dispose();f.broker.dispose()}
});

for(const reentrant of [false,true])test(reentrant?'reentrant disposal joins active G14 registry drain during owned G05 revocation':'concurrent disposal joins active G14 registry drain',{timeout:10000},async()=>{
 const {broker}=makeBroker({mode:'ordinary',coverage:'direct'});
 const held=deferred();let starts=0,stops=0,drained=false,first,second,firstDone=false,secondDone=false,ownedSignal;
 const controller=createModeController({broker,catalog:[node()],unbrokeredPaths:[],createRegistry:(generation,isCurrent)=>createExtensionRegistry({
  generation,isCurrent,registeredCapabilities:[ref.name],entries:[{instance:instance({
   initialize:async(_context,signal)=>{starts++;ownedSignal=signal;return{ok:true,value:undefined}},
   dispose:async()=>{stops++;await held.promise;drained=true}
  })}]
 })});
 try{
  val(await controller.requestMode(policy({required:[ref]})));assert.equal(starts,1);
  const join=()=>{second=controller.dispose().then(()=>{secondDone=true})};
  const permit=broker.authorize({channel:'relay',endpointId:'relay-a',method:'read'});assert.equal(typeof permit,'object');
  const live=broker.capture(permit,{signal:ownedSignal,onRevoked:()=>{if(reentrant)join()}});assert.equal(typeof live,'object');assert.equal(live.current(),true);
  first=controller.dispose().then(()=>{firstDone=true});if(!reentrant)join();
  assert.ok(second,'second disposal was invoked');assert.equal(live.current(),false);assert.equal(live.signal.aborted,true);
  await tick();assert.equal(stops,1);assert.equal(drained,false);assert.equal(firstDone,false);
  assert.equal(secondDone,false,'every caller must await physical completion');
  assert.equal(controller.inspectMode().state,'inactive');bad(await controller.requestMode(policy()),'LOCKED');
  held.resolve();await Promise.all([first,second]);
  assert.equal(firstDone,true);assert.equal(secondDone,true);assert.equal(drained,true);assert.equal(stops,1);
  await controller.dispose();assert.equal(stops,1);
 }finally{held.resolve();await Promise.allSettled([first,second].filter(Boolean));await controller.dispose();broker.dispose()}
});

test('reentrant disposal joins evidence retirement while an unused actual G14 registration drains',{timeout:10000},async()=>{
 const {broker,registry:issuer}=makeBroker({mode:'ordinary',coverage:'direct'});
 const held=deferred(),unused={...ref,name:'local:unused'};
 let activeStarts=0,activeStops=0,idleStarts=0,idleStops=0,drained=false,joined,done=false;
 const controller=createModeController({broker,catalog:[node({channels:['relay'],profileId:'local-fixture'}),node({...unused,moduleId:'unused'})],unbrokeredPaths:[],
  createRegistry:(generation,isCurrent)=>createExtensionRegistry({generation,isCurrent,registeredCapabilities:[ref.name,unused.name],entries:[
   {instance:instance({initialize:async()=>{activeStarts++;return{ok:true,value:undefined}},dispose:async()=>{activeStops++}})},
   {instance:instance({manifest:{...manifest,id:'unused',capabilities:[unused.name]},initialize:async()=>{idleStarts++;return{ok:true,value:undefined}},
    dispose:async()=>{idleStops++;joined=controller.dispose().then(()=>{done=true});await held.promise;drained=true}})}
  ]})
 });
 try{
  val(await controller.requestMode(policy({required:[ref],profileIds:['local-fixture']})));
  assert.equal(activeStarts,1);assert.equal(idleStarts,0);assert.equal(controller.inspectMode().state,'active');
  const before=broker.generation;issuer.coverage='unknown';assert.equal(broker.generation,before);
  controller.onEvidenceChanged();assert.ok(joined,'unused G14 cleanup synchronously reentered disposal');
  await tick();assert.equal(activeStops,1);assert.equal(idleStops,1);assert.equal(drained,false);
  assert.equal(done,false,'reentrant disposal must await evidence retirement drain');
  assert.equal(controller.inspectMode().state,'inactive');bad(await controller.requestMode(policy()),'LOCKED');
  held.resolve();await joined;assert.equal(done,true);assert.equal(drained,true);assert.equal(idleStops,1);
  await controller.dispose();assert.equal(activeStops,1);assert.equal(idleStops,1);assert.equal(idleStarts,0);
 }finally{held.resolve();await Promise.allSettled([joined].filter(Boolean));await controller.dispose();broker.dispose()}
});

test('evidence improvement on an uninitialized optional module never publishes it as enabled without initialization',{timeout:10000},async()=>{
 const {broker,registry:issuer}=makeBroker({mode:'ordinary',coverage:'direct'});
 let mapCoverage='unknown',reqStarts=0,optStarts=0;
 const baseInspect=issuer.inspect.bind(issuer);
 issuer.inspect=channel=>channel==='map'?{channel,coverage:mapCoverage,adapterId:'fixture-adapter',expiresAt:mapCoverage==='unknown'?null:1e15}:baseInspect(channel);
 const opt={...ref,name:'local:optional'};
 const optNode=node({name:opt.name,moduleId:'opt-mod',channels:['map'],profileId:'local-fixture'});
 const controller=createModeController({broker,catalog:[node(),optNode],unbrokeredPaths:[],createRegistry:(generation,isCurrent)=>createExtensionRegistry({
  generation,isCurrent,registeredCapabilities:[ref.name,opt.name],entries:[
   {instance:instance({initialize:async()=>{reqStarts++;return{ok:true,value:undefined}}})},
   {instance:instance({manifest:{...manifest,id:'opt-mod',capabilities:[opt.name]},initialize:async()=>{optStarts++;return{ok:true,value:undefined}}})}
  ]
 })});
 try{
  const p=policy({required:[ref],optional:[opt],profileIds:['local-fixture']});
  const active=val(await controller.requestMode(p));
  assert.equal(reqStarts,1);assert.equal(optStarts,0);
  assert.equal(active.evaluation.nodes.find(n=>n.name===opt.name).state,'blocked');
  mapCoverage='direct';
  controller.onEvidenceChanged();
  const after=controller.inspectMode();
  assert.equal(after.state,'active');assert.equal(after.preparationFrozen,false);assert.equal(optStarts,0);
  assert.notEqual(after.evaluation.nodes.find(n=>n.name===opt.name).state,'enabled');
 }finally{await controller.dispose();broker.dispose()}
});

test('mid-initialization evidence drift on an unselected optional module never publishes active without initialization',{timeout:10000},async()=>{
 const {broker,registry:issuer}=makeBroker({mode:'ordinary',coverage:'direct'});
 let mapCoverage='unknown',reqStarts=0,optStarts=0;
 const baseInspect=issuer.inspect.bind(issuer);
 issuer.inspect=channel=>channel==='map'?{channel,coverage:mapCoverage,adapterId:'fixture-adapter',expiresAt:mapCoverage==='unknown'?null:1e15}:baseInspect(channel);
 const opt={...ref,name:'local:optional'};
 const optNode=node({name:opt.name,moduleId:'opt-mod',channels:['map'],profileId:'local-fixture'});
 const controller=createModeController({broker,catalog:[node(),optNode],unbrokeredPaths:[],createRegistry:(generation,isCurrent)=>createExtensionRegistry({
  generation,isCurrent,registeredCapabilities:[ref.name,opt.name],entries:[
   {instance:instance({initialize:async()=>{reqStarts++;mapCoverage='direct';return{ok:true,value:undefined}}})},
   {instance:instance({manifest:{...manifest,id:'opt-mod',capabilities:[opt.name]},initialize:async()=>{optStarts++;return{ok:true,value:undefined}}})}
  ]
 })});
 try{
  const res=await controller.requestMode(policy({required:[ref],optional:[opt],profileIds:['local-fixture']}));
  assert.equal(reqStarts,1);assert.equal(optStarts,0);
  if(res.ok){assert.notEqual(res.value.evaluation.nodes.find(n=>n.name===opt.name).state,'enabled');}
  else{assert.equal(res.error.code,'UNAVAILABLE');assert.equal(controller.inspectMode().preparationFrozen,true);}
 }finally{await controller.dispose();broker.dispose()}
});

test('mid-initialization evidence loss on an initialized optional module aborts and drains candidate instead of publishing active',{timeout:10000},async()=>{
 const {broker,registry:issuer}=makeBroker({mode:'ordinary',coverage:'direct'});
 let mapCoverage='direct',reqStarts=0,reqStops=0,optStarts=0,optStops=0,optSignal;
 const baseInspect=issuer.inspect.bind(issuer);
 issuer.inspect=channel=>channel==='map'?{channel,coverage:mapCoverage,adapterId:'fixture-adapter',expiresAt:mapCoverage==='unknown'?null:1e15}:baseInspect(channel);
 const opt={...ref,name:'local:optional'};
 const optNode=node({name:opt.name,moduleId:'opt-mod',channels:['map'],profileId:'local-fixture'});
 const controller=createModeController({broker,catalog:[optNode,node()],unbrokeredPaths:[],createRegistry:(generation,isCurrent)=>createExtensionRegistry({
  generation,isCurrent,registeredCapabilities:[ref.name,opt.name],entries:[
   {instance:instance({manifest:{...manifest,id:'opt-mod',capabilities:[opt.name]},initialize:async(_c,signal)=>{optStarts++;optSignal=signal;return{ok:true,value:undefined}},dispose:async()=>{optStops++}})},
   {instance:instance({initialize:async()=>{reqStarts++;mapCoverage='unknown';return{ok:true,value:undefined}},dispose:async()=>{reqStops++}})}
  ]
 })});
 try{
  const res=await controller.requestMode(policy({required:[ref],optional:[opt],profileIds:['local-fixture']}));
  assert.equal(optStarts,1);assert.equal(reqStarts,1);
  bad(res,'UNAVAILABLE');
  assert.equal(controller.inspectMode().state,'blocked');
  assert.equal(controller.inspectMode().preparationFrozen,true);
  assert.equal(optSignal.aborted,true);
  assert.equal(optStops,1);
  assert.equal(reqStops,1);
 }finally{await controller.dispose();broker.dispose()}
});

test('cancelTransition ignores retirement drains so degraded UNAVAILABLE state is preserved',{timeout:10000},async()=>{
 const {broker,registry:issuer}=makeBroker({mode:'ordinary',coverage:'direct'});
 let ownedSignal,stops=0;const stopped=deferred();
 const controller=createModeController({broker,catalog:[node({channels:['relay'],profileId:'local-fixture'})],unbrokeredPaths:[],createRegistry:(generation,isCurrent)=>createExtensionRegistry({
  generation,isCurrent,registeredCapabilities:[ref.name],entries:[{instance:instance({
   initialize:async(_c,signal)=>{ownedSignal=signal;signal.addEventListener('abort',()=>{controller.cancelTransition(controller.inspectMode().policyGeneration);},{once:true});return{ok:true,value:undefined}},
   dispose:async()=>{stops++;await stopped.promise;}
  })}]
 })});
 try{
  val(await controller.requestMode(policy({required:[ref],profileIds:['local-fixture']})));
  issuer.coverage='unknown';
  controller.onEvidenceChanged();
  const snap=controller.inspectMode();
  assert.equal(snap.state,'degraded');assert.equal(snap.reason,'UNAVAILABLE');
  assert.equal(ownedSignal.aborted,true);
  stopped.resolve();await tick();assert.equal(stops,1);
 }finally{stopped.resolve();await controller.dispose();broker.dispose()}
});

test('cancelTransition during post-failure cleanup preserves genuine failure reason',{timeout:10000},async()=>{
 const {broker}=makeBroker({mode:'ordinary',coverage:'direct'});
 const second={...ref,name:'local:second'};
 const controller=createModeController({broker,catalog:[node(),node({name:second.name,moduleId:'second-mod'})],unbrokeredPaths:[],createRegistry:(generation,isCurrent)=>createExtensionRegistry({
  generation,isCurrent,registeredCapabilities:[ref.name,second.name],entries:[
   {instance:instance({dispose:async()=>{controller.cancelTransition(controller.inspectMode().policyGeneration);}})},
   {instance:instance({manifest:{...manifest,id:'second-mod',capabilities:[second.name]},initialize:async()=>({ok:false,error:{code:'UNSUPPORTED_PROVIDER'}})})}
  ]
 })});
 try{
  bad(await controller.requestMode(policy({required:[ref,second]})),'UNSUPPORTED_PROVIDER');
  const snap=controller.inspectMode();
  assert.equal(snap.state,'blocked');assert.equal(snap.reason,'UNSUPPORTED_PROVIDER');
 }finally{await controller.dispose();broker.dispose()}
});

test('cancelTransition during pre-transition reflection does not disrupt active generation',{timeout:10000},async()=>{
 {
  const {broker}=makeBroker({mode:'ordinary',coverage:'direct'});
  let firstSignal,stops=0;
  const controller=createModeController({broker,catalog:[node()],unbrokeredPaths:[],createRegistry:(generation,isCurrent)=>createExtensionRegistry({
   generation,isCurrent,registeredCapabilities:[ref.name],entries:[{instance:instance({
    initialize:async(_c,signal)=>{if(!firstSignal)firstSignal=signal;return{ok:true,value:undefined}},
    dispose:async()=>{stops++;}
   })}]
  })});
  try{
   const active=val(await controller.requestMode(policy({required:[ref]})));
   const proxy=new Proxy(policy({required:[ref],revision:1}),{ownKeys(t){controller.cancelTransition(active.policyGeneration);return Reflect.ownKeys(t)}});
   val(await controller.requestMode(proxy));
   assert.equal(stops,1);assert.equal(firstSignal.aborted,true);
   assert.equal(controller.inspectMode().state,'active');
  }finally{await controller.dispose();broker.dispose()}
 }
 {
  const {broker}=makeBroker({mode:'ordinary',coverage:'direct'});
  let ownedSignal,stops=0;
  const controller=createModeController({broker,catalog:[node()],unbrokeredPaths:[],createRegistry:(generation,isCurrent)=>createExtensionRegistry({
   generation,isCurrent,registeredCapabilities:[ref.name],entries:[{instance:instance({
    initialize:async(_c,signal)=>{ownedSignal=signal;return{ok:true,value:undefined}},
    dispose:async()=>{stops++;}
   })}]
  })});
  try{
   const active=val(await controller.requestMode(policy({required:[ref]})));
   const badProxy=new Proxy(policy({required:[ref],revision:1}),{ownKeys(){controller.cancelTransition(active.policyGeneration);throw new Error('boom')}});
   bad(await controller.requestMode(badProxy),'INVALID_INPUT');
   assert.equal(stops,0);assert.equal(ownedSignal.aborted,false);
   assert.equal(controller.inspectMode().state,'active');assert.equal(controller.inspectMode().preparationFrozen,false);
  }finally{await controller.dispose();broker.dispose()}
 }
});
