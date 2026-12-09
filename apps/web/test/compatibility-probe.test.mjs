import test from 'node:test';
import assert from 'node:assert/strict';
import { CompatibilityError } from '../src/compatibility/model.ts';
import { probeStartupCapabilities } from '../src/compatibility/probe.ts';

const required=['secure-context','webcrypto','bounded-worker','indexeddb','file-import','file-export'];
const optional=['camera','share','clipboard'];
const ports=()=>Object.fromEntries([...required,...optional].map(key=>[key,()=>true]));

test('pure local startup snapshot distinguishes API eligibility from measured wallet/device support',()=>{
  const snapshot=probeStartupCapabilities(ports());
  assert.equal(snapshot.mode,'runtime-candidate');assert.equal(snapshot.evidence,'local-api-presence');
  assert.equal(snapshot.compatibilityStatus,'untested');assert.equal(snapshot.certified,false);assert.equal(snapshot.economicActionsAllowed,false);
  for(const key of required)assert.equal(snapshot.required[key],'present');
  for(const key of optional)assert.equal(snapshot.optional[key],'present');
  assert.equal(snapshot.storageAccess,'unverified');
  for(const warning of ['storage-access-not-tested','storage-may-be-evicted','private-browsing-may-limit-storage','worker-execution-not-tested','file-import-export-not-tested','optional-permissions-not-requested'])assert.ok(snapshot.limitations.includes(warning));
  assert.ok(Object.isFrozen(snapshot)&&Object.isFrozen(snapshot.required)&&Object.isFrozen(snapshot.optional)&&Object.isFrozen(snapshot.limitations));
});

test('each missing required API forces read-only while optional denials retain manual/file possibilities',()=>{
  for(const key of required){const snapshot=probeStartupCapabilities({...ports(),[key]:()=>false});assert.equal(snapshot.mode,'read-only',key);assert.equal(snapshot.required[key],'missing');}
  for(const key of optional){const snapshot=probeStartupCapabilities({...ports(),[key]:()=>false});assert.equal(snapshot.mode,'runtime-candidate',key);assert.equal(snapshot.optional[key],'missing');}
});

test('blocked IndexedDB/private-browsing observations remain explicit without detecting or fingerprinting private mode',()=>{
  const blocked=probeStartupCapabilities(ports(),'unavailable');assert.equal(blocked.required.indexeddb,'unavailable');assert.equal(blocked.mode,'read-only');
  assert.equal(blocked.storageAccess,'unavailable');assert.ok(blocked.limitations.includes('storage-may-be-evicted'));
  const available=probeStartupCapabilities(ports(),'available');assert.equal(available.mode,'runtime-candidate');
  assert.equal(available.limitations.includes('storage-access-not-tested'),false);
  assert.equal(available.limitations.includes('private-browsing-may-limit-storage'),true,'one successful access is not durable-storage qualification');
});

test('a throwing or nonboolean local probe fails only that observation without copying hostile errors',()=>{
  const thrown=new Proxy({}, {get(){throw Error('PRIVATE');}});
  const unavailable=probeStartupCapabilities({...ports(),camera:()=>{throw thrown;}});assert.equal(unavailable.optional.camera,'unavailable');assert.equal(unavailable.mode,'runtime-candidate');
  const invalid=probeStartupCapabilities({...ports(),webcrypto:()=>({supported:true})});assert.equal(invalid.required.webcrypto,'unavailable');assert.equal(invalid.mode,'read-only');
  assert.equal(JSON.stringify(invalid).includes('PRIVATE'),false);
});

test('malformed injected ports/accessors are rejected before any observation executes',()=>{
  let called=0;const p=ports();p.camera=()=>{called++;return true;};Object.defineProperty(p,'share',{enumerable:true,get(){called++;return ()=>true;}});
  assert.throws(()=>probeStartupCapabilities(p),e=>e instanceof CompatibilityError&&e.code==='INVALID_INPUT');assert.equal(called,0);
  for(const input of [{}, {...ports(),unknown:()=>true},Object.create(ports())])assert.throws(()=>probeStartupCapabilities(input),CompatibilityError);
  assert.throws(()=>probeStartupCapabilities(ports(),'private'),CompatibilityError);
});

test('default browser probes inspect API presence without constructing workers, opening storage, permissions or files',()=>{
  const names=['isSecureContext','crypto','Worker','indexedDB','File','Blob','URL','HTMLAnchorElement','navigator'];
  const descriptors=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));let calls=0;
  const forbidden=()=>{calls++;throw Error('No action is authorized by a capability probe');};
  function Worker() {forbidden();}Worker.prototype.postMessage=forbidden;Worker.prototype.terminate=forbidden;
  function File(){forbidden();}function Blob(){forbidden();}Blob.prototype.arrayBuffer=forbidden;
  function URL(){forbidden();}URL.createObjectURL=forbidden;URL.revokeObjectURL=forbidden;
  function Anchor(){forbidden();}Object.defineProperty(Anchor.prototype,'download',{value:''});
  const values={isSecureContext:true,crypto:{subtle:{digest:forbidden,importKey:forbidden,deriveKey:forbidden,encrypt:forbidden,decrypt:forbidden},getRandomValues:forbidden},Worker,indexedDB:{open:forbidden},File,Blob,URL,HTMLAnchorElement:Anchor,navigator:{mediaDevices:{getUserMedia:forbidden},share:forbidden,clipboard:{writeText:forbidden},permissions:{query:forbidden}}};
  try{
    for(const name of names)Object.defineProperty(globalThis,name,{configurable:true,value:values[name]});
    const snapshot=probeStartupCapabilities();assert.equal(snapshot.mode,'runtime-candidate');assert.equal(calls,0);
    assert.equal(snapshot.storageAccess,'unverified');assert.equal(snapshot.compatibilityStatus,'untested');
  }finally{for(const name of names){const descriptor=descriptors.get(name);if(descriptor)Object.defineProperty(globalThis,name,descriptor);else delete globalThis[name];}}
});

test('missing Blob or prototype-less constructors report missing rather than throwing TypeError as unavailable',()=>{
  const names=['isSecureContext','crypto','Worker','indexedDB','File','Blob','URL','HTMLAnchorElement','navigator'];
  const descriptors=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
  const noop=()=>{};
  function FakeFile(){}
  function FakeUrl(){}
  FakeUrl.createObjectURL=noop;FakeUrl.revokeObjectURL=noop;
  const arrowWorker=()=>undefined;
  const arrowAnchor=()=>undefined;
  const values={
    isSecureContext:true,
    crypto:{getRandomValues:noop,subtle:{digest:noop,importKey:noop,deriveKey:noop,encrypt:noop,decrypt:noop}},
    Worker:arrowWorker,
    indexedDB:{open:noop},
    File:FakeFile,
    Blob:undefined,
    URL:FakeUrl,
    HTMLAnchorElement:arrowAnchor,
    navigator:{},
  };
  try{
    for(const name of names)Object.defineProperty(globalThis,name,{configurable:true,value:values[name]});
    const snapshot=probeStartupCapabilities();
    assert.equal(snapshot.required['file-import'],'missing');
    assert.equal(snapshot.required['bounded-worker'],'missing');
    assert.equal(snapshot.required['file-export'],'missing');
    assert.equal(snapshot.mode,'read-only');
  }finally{for(const name of names){const descriptor=descriptors.get(name);if(descriptor)Object.defineProperty(globalThis,name,descriptor);else delete globalThis[name];}}
});

test('prototype pollution on Object.prototype and Function.prototype cannot forge API presence or inject throwing getters',()=>{
  const names=['isSecureContext','crypto','Worker','indexedDB','File','Blob','URL','HTMLAnchorElement','navigator'];
  const descriptors=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
  const pollutedKeys=['isSecureContext','getRandomValues','subtle','digest','importKey','deriveKey','encrypt','decrypt','postMessage','terminate','open','arrayBuffer','createObjectURL','revokeObjectURL','download','mediaDevices','getUserMedia','share','clipboard','writeText'];
  const priorObj=new Map(pollutedKeys.map(k=>[k,Object.getOwnPropertyDescriptor(Object.prototype,k)]));
  const priorFnCreate=Object.getOwnPropertyDescriptor(Function.prototype,'createObjectURL');
  const priorFnRevoke=Object.getOwnPropertyDescriptor(Function.prototype,'revokeObjectURL');
  const noop=()=>{};
  function EmptyWorker(){}
  function EmptyFile(){}
  function EmptyBlob(){}
  function EmptyUrl(){}
  function EmptyAnchor(){}
  try{
    Object.defineProperty(Object.prototype,'isSecureContext',{configurable:true,value:true});
    Object.defineProperty(Object.prototype,'getRandomValues',{configurable:true,value:noop});
    Object.defineProperty(Object.prototype,'subtle',{configurable:true,value:{digest:noop,importKey:noop,deriveKey:noop,encrypt:noop,decrypt:noop}});
    for(const k of ['digest','importKey','deriveKey','encrypt','decrypt','postMessage','terminate','open','arrayBuffer','createObjectURL','revokeObjectURL','getUserMedia','writeText']){
      Object.defineProperty(Object.prototype,k,{configurable:true,value:noop});
    }
    Object.defineProperty(Object.prototype,'download',{configurable:true,value:''});
    Object.defineProperty(Object.prototype,'mediaDevices',{configurable:true,value:{getUserMedia:noop}});
    Object.defineProperty(Object.prototype,'clipboard',{configurable:true,value:{writeText:noop}});
    Object.defineProperty(Object.prototype,'share',{configurable:true,get(){throw Error('PRIVATE_PROTO_POLLUTION');}});
    Object.defineProperty(Function.prototype,'createObjectURL',{configurable:true,value:noop});
    Object.defineProperty(Function.prototype,'revokeObjectURL',{configurable:true,value:noop});
    const hostGlobal=Object.assign(Object.create(null),{crypto:{},Worker:EmptyWorker,indexedDB:{},File:EmptyFile,Blob:EmptyBlob,URL:EmptyUrl,HTMLAnchorElement:EmptyAnchor,navigator:{}});
    for(const name of names){if(name in hostGlobal)Object.defineProperty(globalThis,name,{configurable:true,value:hostGlobal[name]});else delete globalThis[name];}
    const snapshot=probeStartupCapabilities();
    assert.equal(snapshot.mode,'read-only');
    for(const key of required)assert.equal(snapshot.required[key],'missing',key);
    for(const key of optional)assert.equal(snapshot.optional[key],'missing',key);
    assert.equal(JSON.stringify(snapshot).includes('PRIVATE_PROTO_POLLUTION'),false);
  }finally{
    for(const name of names){const descriptor=descriptors.get(name);if(descriptor)Object.defineProperty(globalThis,name,descriptor);else delete globalThis[name];}
    for(const [k,d] of priorObj){if(d)Object.defineProperty(Object.prototype,k,d);else delete Object.prototype[k];}
    if(priorFnCreate)Object.defineProperty(Function.prototype,'createObjectURL',priorFnCreate);else delete Function.prototype.createObjectURL;
    if(priorFnRevoke)Object.defineProperty(Function.prototype,'revokeObjectURL',priorFnRevoke);else delete Function.prototype.revokeObjectURL;
  }
});

test('hostile throwing globals and cyclic prototype proxies fail closed to unavailable without hanging or leaking errors',()=>{
  const names=['isSecureContext','crypto','Worker','indexedDB','File','Blob','URL','HTMLAnchorElement','navigator'];
  const descriptors=new Map(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
  const cyclic=new Proxy({},{getPrototypeOf(){return cyclic;}});
  const fail=()=>{throw Error('PRIVATE_HOSTILE_DETAIL');};
  const noop=()=>{};
  function FakeWorker(){} FakeWorker.prototype={};
  Object.defineProperty(FakeWorker.prototype,'postMessage',{get:fail});
  function FakeFile(){} function FakeBlob(){} FakeBlob.prototype.arrayBuffer=noop;
  function FakeUrl(){} FakeUrl.createObjectURL=noop; FakeUrl.revokeObjectURL=noop;
  function FakeAnchor(){} Object.defineProperty(FakeAnchor.prototype,'download',{value:''});
  const hostGlobal={
    isSecureContext:true,
    crypto:{getRandomValues:noop,get subtle(){throw Error('PRIVATE_SUBTLE_DETAIL');}},
    Worker:FakeWorker,
    indexedDB:cyclic,
    File:FakeFile,
    Blob:FakeBlob,
    URL:FakeUrl,
    HTMLAnchorElement:FakeAnchor,
    navigator:{
      get clipboard(){throw Error('PRIVATE_CLIPBOARD_DETAIL');},
      get mediaDevices(){throw Error('PRIVATE_CAMERA_DETAIL');},
      get share(){throw Error('PRIVATE_SHARE_DETAIL');},
    },
  };
  try{
    for(const name of names)Object.defineProperty(globalThis,name,{configurable:true,value:hostGlobal[name]});
    const snapshot=probeStartupCapabilities();
    assert.equal(snapshot.mode,'read-only');
    assert.equal(snapshot.required.webcrypto,'unavailable');
    assert.equal(snapshot.required['bounded-worker'],'unavailable');
    assert.equal(snapshot.required.indexeddb,'unavailable');
    assert.equal(snapshot.optional.clipboard,'unavailable');
    assert.equal(snapshot.optional.camera,'unavailable');
    assert.equal(snapshot.optional.share,'unavailable');
    assert.doesNotMatch(JSON.stringify(snapshot),/PRIVATE_/);
  }finally{for(const name of names){const descriptor=descriptors.get(name);if(descriptor)Object.defineProperty(globalThis,name,descriptor);else delete globalThis[name];}}
});
