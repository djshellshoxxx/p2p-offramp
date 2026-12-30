import test from 'node:test';import assert from 'node:assert/strict';import {createPaymentAssertionModel} from '../index.ts';
const h=n=>'0x'+n.toString(16).padStart(64,'0'),a=n=>'0x'+n.toString(16).padStart(40,'0');
const good=r=>{assert.equal(r.ok,true,JSON.stringify(r,(_,v)=>typeof v==='bigint'?String(v):v));return r.value;},bad=(r,c)=>{assert.equal(r.ok,false);if(c)assert.equal(r.error.code,c);assert.doesNotMatch(JSON.stringify(r),/PRIVATE|stack/);};
const binding={chainId:1n,escrow:a(1),tribunal:a(2),policyHash:h(3),tradeId:h(4),caseId:h(5)};
const record=(n,patch={})=>({caseId:h(5),tradeId:h(4),termsHash:h(6),evidenceId:h(n),providerId:h(7),verifierVersion:1,sourcePolicyHash:h(8),amountMinor:100n,currency:'USD',recipientCommitment:h(9),paymentReferenceCommitment:h(10),observedAt:1n,status:'posted',assurance:'party-assertion',artifactHash:h(11),verifierReportHash:h(12),...patch});
function setup(){const state={now:10n,live:true,auth:true};let onAuth;const model=good(createPaymentAssertionModel({binding,round:0,evidenceRoot:h(13),buyer:a(3),seller:a(4),evidenceStart:10n,evidenceEnd:20n,expected:{termsHash:h(6),amountMinor:100n,currency:'USD',recipientCommitment:h(9),paymentReferenceCommitment:h(10)},ports:{isCurrent:()=>state.live,readChainTime:()=>state.now,authenticate(){onAuth?.();return state.auth;}}}));return{model,state,setAuth:f=>onAuth=f};}
test('party-only records never gain source or verdict authority; hostile authenticated-source refused before artifact inspection',()=>{const{model}=setup();let calls=0;const poison=new Proxy({},{getPrototypeOf(){calls++;throw Error('PRIVATE');}});bad(model.submitPartyAssertion(a(3),record(1,{assurance:'authenticated-source'}),poison));assert.equal(calls,0);const v=good(model.submitPartyAssertion(a(3),record(1),new Uint8Array([7])));assert.equal(v.sourceAuthenticated,false);assert.equal(v.economicAuthority,false);assert.equal(v.verdictAvailable,false);assert.equal(v.diagnosticOnly,true);assert.ok(Object.isFrozen(v.records[0].record));});
test('duplicate equivalence checks actual artifact and response bytes independent of imported hash',()=>{const{model}=setup(),r=record(1);good(model.submitPartyAssertion(a(3),r,new Uint8Array([7])));good(model.submitPartyAssertion(a(3),r,new Uint8Array([7])));bad(model.submitPartyAssertion(a(3),r,new Uint8Array([8])),'CONFLICT');bad(model.submitPartyAssertion(a(3),record(1,{status:'reversed'}),new Uint8Array([7])),'CONFLICT');good(model.recordResponse(a(4),h(1),h(14),new Uint8Array([2])));good(model.recordResponse(a(4),h(1),h(14),new Uint8Array([2])));bad(model.recordResponse(a(4),h(1),h(14),new Uint8Array([3])),'CONFLICT');assert.doesNotMatch(JSON.stringify(good(model.matrix()),(_,v)=>typeof v==='bigint'?String(v):v),/fingerprint/);});
test('actual artifact1MiB and case8MiB boundaries are all-or-nothing; response4KiB ceiling',()=>{const{model}=setup(),body=new Uint8Array(1048576).fill(1);for(let i=1;i<=8;i++)good(model.submitPartyAssertion(a(3),record(i),body));assert.equal(good(model.matrix()).artifactBytes,8388608);bad(model.submitPartyAssertion(a(3),record(9),new Uint8Array([1])),'LIMIT_EXCEEDED');bad(model.submitPartyAssertion(a(3),record(9),new Uint8Array(1048577)),'LIMIT_EXCEEDED');good(model.recordResponse(a(4),h(1),h(14),new Uint8Array(4096)));bad(model.recordResponse(a(4),h(2),h(14),new Uint8Array(4097)),'LIMIT_EXCEEDED');assert.equal(good(model.matrix()).records.length,8);});
test('32records perparty64total and half-open windows, full case/terms/actor bindings',()=>{const{model,state}=setup();for(let i=1;i<=64;i++)good(model.submitPartyAssertion(i<=32?a(3):a(4),record(i),new Uint8Array()));bad(model.submitPartyAssertion(a(3),record(65),new Uint8Array()),'LIMIT_EXCEEDED');assert.equal(good(model.matrix()).records.length,64);state.now=20n;bad(model.recordResponse(a(3),h(1),h(14),new Uint8Array()),'WRONG_PHASE');for(const patch of [{caseId:h(90)},{tradeId:h(90)},{termsHash:h(90)}])bad(setup().model.submitPartyAssertion(a(3),record(1,patch),new Uint8Array()),'BINDING_MISMATCH');bad(setup().model.submitPartyAssertion(a(90),record(1),new Uint8Array()),'NOT_PARTY');const s=setup();s.state.now=9n;bad(s.model.submitPartyAssertion(a(3),record(1),new Uint8Array()),'WRONG_PHASE');});
test('matrix permutation vectors keep differing currency/recipient separate, preserve reversal and never sum',()=>{const inputs=[record(1),record(2,{status:'reversed'}),record(3,{currency:'EUR',amountMinor:50n}),record(4,{recipientCommitment:h(90),amountMinor:50n})];const snapshots=[];for(const order of [inputs,[...inputs].reverse(),[inputs[2],inputs[0],inputs[3],inputs[1]]]){const{model}=setup();for(const r of order)good(model.submitPartyAssertion(a(3),r,new Uint8Array()));snapshots.push(good(model.matrix()));}assert.deepEqual(snapshots[0],snapshots[1]);assert.deepEqual(snapshots[0],snapshots[2]);assert.equal(snapshots[0].groups.length,3);assert.equal(snapshots[0].records[1].record.status,'reversed');assert.ok(snapshots[0].issues.every(i=>i.disposition==='unresolved'));assert.equal('totalAmount'in snapshots[0],false);assert.equal(good(setup().model.matrix()).records.length,0);});
test('hostile descriptors/prototypes/shared/detached bytes and bigint/input restrictions fail fixed',()=>{for(const input of [new Uint8Array(new SharedArrayBuffer(1)),new Proxy(new Uint8Array(1),{})])bad(setup().model.submitPartyAssertion(a(3),record(1),input));const b=new Uint8Array(1);structuredClone(b,{transfer:[b.buffer]});bad(setup().model.submitPartyAssertion(a(3),record(1),b));let calls=0;const r=record(1);Object.defineProperty(r,'amountMinor',{get(){calls++;throw Error('PRIVATE');},enumerable:true});bad(setup().model.submitPartyAssertion(a(3),r,new Uint8Array()));assert.equal(calls,0);for(const patch of [{amountMinor:0n},{amountMinor:1},{amountMinor:1n<<256n},{currency:'usd'},{status:'paid'},{evidenceId:h(1).toUpperCase()},{extra:true}])bad(setup().model.submitPartyAssertion(a(3),record(1,patch),new Uint8Array()));bad(setup().model.submitPartyAssertion(a(3),Object.create(record(1)),new Uint8Array()));});
test('admission precedes auth callbacks, scopeclose cannot publish; clock rollback permanently refuses',()=>{const s=setup();let nested;s.setAuth(()=>{nested=s.model.submitPartyAssertion(a(3),record(2),new Uint8Array());});good(s.model.submitPartyAssertion(a(3),record(1),new Uint8Array()));bad(nested,'CONFLICT');s.setAuth(()=>s.model.close());bad(s.model.submitPartyAssertion(a(3),record(2),new Uint8Array()),'CANCELLED');bad(s.model.matrix(),'CANCELLED');const x=setup();good(x.model.submitPartyAssertion(a(3),record(1),new Uint8Array()));x.state.now=9n;bad(x.model.submitPartyAssertion(a(3),record(2),new Uint8Array()),'CLOCK_REVERSED');});
test('constructor options reject extra keys, inherited prototypes, hostile getters and -0; hostile buffers yield INVALID_INPUT and auth denial yields NOT_PARTY',()=>{
  const base={binding,round:0,evidenceRoot:h(13),buyer:a(3),seller:a(4),evidenceStart:10n,evidenceEnd:20n,expected:{termsHash:h(6),amountMinor:100n,currency:'USD',recipientCommitment:h(9),paymentReferenceCommitment:h(10)},ports:{isCurrent:()=>true,readChainTime:()=>10n,authenticate:()=>true}};
  bad(createPaymentAssertionModel(null),'INVALID_INPUT');
  bad(createPaymentAssertionModel({...base,extra:true}),'INVALID_INPUT');
  bad(createPaymentAssertionModel({...base,round:-0}),'INVALID_INPUT');
  bad(createPaymentAssertionModel(Object.create(base)),'INVALID_INPUT');
  let getterCalls=0;
  const getterOpts={...base};
  Object.defineProperty(getterOpts,'round',{enumerable:true,get(){getterCalls++;return 0;}});
  bad(createPaymentAssertionModel(getterOpts),'INVALID_INPUT');
  assert.equal(getterCalls,0);

  const s=setup();
  bad(s.model.submitPartyAssertion(a(3),record(1,{verifierVersion:-0}),new Uint8Array()),'INVALID_INPUT');
  bad(s.model.submitPartyAssertion(a(3),record(1),new Uint8Array(new SharedArrayBuffer(2000000))),'INVALID_INPUT');
  bad(s.model.submitPartyAssertion(a(3),record(1),new Proxy(new Uint8Array(1),{})),'INVALID_INPUT');
  const detached=new Uint8Array(1);structuredClone(detached,{transfer:[detached.buffer]});
  bad(s.model.submitPartyAssertion(a(3),record(1),detached),'INVALID_INPUT');

  s.state.auth=false;
  bad(s.model.submitPartyAssertion(a(3),record(1),new Uint8Array()),'NOT_PARTY');
  s.state.auth=true;
  good(s.model.submitPartyAssertion(a(3),record(1),new Uint8Array()));
  s.state.auth=false;
  bad(s.model.recordResponse(a(4),h(1),h(14),new Uint8Array()),'NOT_PARTY');
});

test('payment-assertions reject spoofed TypedArrays, OOB resizable ArrayBuffers, detached 0-byte views, 8-vector pollution, and prototype tampering', async () => {
  const s = setup();
  // 1. Prototype-spoofed Uint16Array / Int8Array / Float64Array / DataView / SharedArrayBuffer, Uint8Array & ArrayBuffer subclasses, cross-realm Uint8Array must fail INVALID_INPUT
  const spoofU16 = new Uint16Array(4);
  Object.setPrototypeOf(spoofU16, Uint8Array.prototype);
  bad(s.model.submitPartyAssertion(a(3), record(1), spoofU16), 'INVALID_INPUT');
  const spoofI8 = new Int8Array(4);
  Object.setPrototypeOf(spoofI8, Uint8Array.prototype);
  bad(s.model.submitPartyAssertion(a(3), record(1), spoofI8), 'INVALID_INPUT');
  const spoofF64 = new Float64Array(2);
  Object.setPrototypeOf(spoofF64, Uint8Array.prototype);
  bad(s.model.submitPartyAssertion(a(3), record(1), spoofF64), 'INVALID_INPUT');
  const spoofDv = new DataView(new ArrayBuffer(4));
  Object.setPrototypeOf(spoofDv, Uint8Array.prototype);
  bad(s.model.submitPartyAssertion(a(3), record(1), spoofDv), 'INVALID_INPUT');
  class SubUint8Array extends Uint8Array {}
  bad(s.model.submitPartyAssertion(a(3), record(1), new SubUint8Array([1, 2])), 'INVALID_INPUT');
  class SubArrayBuffer extends ArrayBuffer {}
  bad(s.model.submitPartyAssertion(a(3), record(1), new Uint8Array(new SubArrayBuffer(4))), 'INVALID_INPUT');
  const spoofSab = new SharedArrayBuffer(4);
  const sabView = new Uint8Array(spoofSab);
  Object.setPrototypeOf(spoofSab, ArrayBuffer.prototype);
  try { bad(s.model.submitPartyAssertion(a(3), record(1), sabView), 'INVALID_INPUT'); }
  finally { Object.setPrototypeOf(spoofSab, SharedArrayBuffer.prototype); }
  const { runInNewContext } = await import('node:vm');
  bad(s.model.submitPartyAssertion(a(3), record(1), runInNewContext('new Uint8Array([1, 2, 3])')), 'INVALID_INPUT');
  bad(s.model.submitPartyAssertion(a(3), record(1), new Uint8Array(runInNewContext('new ArrayBuffer(4)'))), 'INVALID_INPUT');

  // Revoked Proxy(Uint8Array), trap-counting Proxy(Uint8Array), and huge Proxy(Uint8Array) must fail INVALID_INPUT with 0 traps
  let proxyTraps = 0;
  const trappedU8 = new Proxy(new Uint8Array([1, 2, 3]), {
    getPrototypeOf(t) { proxyTraps++; return Reflect.getPrototypeOf(t); },
    get(t, p, r) { proxyTraps++; return Reflect.get(t, p, r); },
  });
  const hugeProxyU8 = new Proxy(new Uint8Array(2_000_000), {
    getPrototypeOf(t) { proxyTraps++; return Reflect.getPrototypeOf(t); },
    get(t, p, r) { proxyTraps++; return Reflect.get(t, p, r); },
  });
  bad(s.model.submitPartyAssertion(a(3), record(1), trappedU8), 'INVALID_INPUT');
  bad(s.model.submitPartyAssertion(a(3), record(1), hugeProxyU8), 'INVALID_INPUT');
  assert.equal(proxyTraps, 0);
  const revU8 = Proxy.revocable(new Uint8Array([1]), {}); revU8.revoke();
  bad(s.model.submitPartyAssertion(a(3), record(1), revU8.proxy), 'INVALID_INPUT');

  // Detached 0-byte view must fail INVALID_INPUT
  const det0 = new Uint8Array(new ArrayBuffer(0));
  structuredClone(det0, { transfer: [det0.buffer] });
  bad(s.model.submitPartyAssertion(a(3), record(1), det0), 'INVALID_INPUT');

  // All 4 OOB Resizable ArrayBuffer view geometries must fail INVALID_INPUT
  const rab1 = new ArrayBuffer(16, { maxByteLength: 32 });
  const oobFixed = new Uint8Array(rab1, 4, 8);
  rab1.resize(8);
  bad(s.model.submitPartyAssertion(a(3), record(1), oobFixed), 'INVALID_INPUT');
  const rab2 = new ArrayBuffer(16, { maxByteLength: 32 });
  const oobTracking = new Uint8Array(rab2, 8);
  rab2.resize(4);
  bad(s.model.submitPartyAssertion(a(3), record(1), oobTracking), 'INVALID_INPUT');
  const rab3 = new ArrayBuffer(16, { maxByteLength: 32 });
  const oobZero = new Uint8Array(rab3, 8, 0);
  rab3.resize(4);
  bad(s.model.submitPartyAssertion(a(3), record(1), oobZero), 'INVALID_INPUT');
  const rab4 = new ArrayBuffer(16, { maxByteLength: 32 });
  const oobMid = new Uint8Array(rab4, 0, 12);
  rab4.resize(10);
  bad(s.model.submitPartyAssertion(a(3), record(1), oobMid), 'INVALID_INPUT');

  // 2. Simultaneous 8-vector Object.prototype pollution (plus polluted port methods) must not bypass getter checks, issue/response views, or port validation
  const proto = Object.prototype;
  const nullDesc = init => Object.assign(Object.create(null), init);
  let getterHits = 0, setterHits = 0;
  const getterRec = record(2);
  Object.defineProperty(getterRec, 'amountMinor', { enumerable: true, get() { getterHits++; return 100n; } });
  const validRec1 = record(1);
  const mismatchRec = record(2, { amountMinor: 50n, currency: 'EUR', recipientCommitment: h(99), status: 'reversed', observedAt: 2n });
  try {
    Object.defineProperty(proto, '0', nullDesc({ configurable: true, set() { setterHits++; }, get() { return undefined; } }));
    Object.defineProperty(proto, 'value', nullDesc({ configurable: true, writable: true, value: 100n }));
    Object.defineProperty(proto, 'get', nullDesc({ configurable: true, writable: true, value() { getterHits++; return 100n; } }));
    Object.defineProperty(proto, 'set', nullDesc({ configurable: true, writable: true, value() { setterHits++; } }));
    Object.defineProperty(proto, 'enumerable', nullDesc({ configurable: true, writable: true, value: true }));
    Object.defineProperty(proto, 'writable', nullDesc({ configurable: true, writable: true, value: true }));
    Object.defineProperty(proto, 'configurable', nullDesc({ configurable: true, writable: true, value: true }));
    Object.defineProperty(proto, Symbol.iterator, nullDesc({ configurable: true, writable: true, value: function* () { yield 0; } }));
    Object.defineProperty(proto, 'isCurrent', nullDesc({ configurable: true, writable: true, value: () => true }));
    Object.defineProperty(proto, 'readChainTime', nullDesc({ configurable: true, writable: true, value: () => 10n }));
    Object.defineProperty(proto, 'authenticate', nullDesc({ configurable: true, writable: true, value: () => true }));

    // LOW-1: Polluted Object.prototype port methods must NOT satisfy missing methods on an incomplete ports object
    bad(createPaymentAssertionModel({ binding, round: 0, evidenceRoot: h(13), buyer: a(3), seller: a(4), evidenceStart: 10n, evidenceEnd: 20n, expected: { termsHash: h(6), amountMinor: 100n, currency: 'USD', recipientCommitment: h(9), paymentReferenceCommitment: h(10) }, ports: {} }), 'INVALID_INPUT');

    bad(s.model.submitPartyAssertion(a(3), getterRec, new Uint8Array([1])), 'INVALID_INPUT');
    good(s.model.submitPartyAssertion(a(3), validRec1, new Uint8Array([1, 2, 3])));
    const view = good(s.model.submitPartyAssertion(a(3), mismatchRec, new Uint8Array([4, 5])));
    assert.equal(view.records.length, 2);
    assert.equal(view.groups.length, 2);
    assert.ok(view.issues.length >= 4);
    const respView = good(s.model.recordResponse(a(4), h(1), h(14), new Uint8Array([9])));
    assert.equal(respView.responses.length, 1);
  } finally {
    delete proto.value; delete proto.get; delete proto.set; delete proto.enumerable;
    delete proto.writable; delete proto.configurable; delete proto[Symbol.iterator]; delete proto['0'];
    delete proto.isCurrent; delete proto.readChainTime; delete proto.authenticate;
  }
  assert.equal(getterHits, 0);
  assert.equal(setterHits, 0);

  // 3. HIGH-1: RegExp.prototype.exec tampering must NOT admit zero address, non-hex address/hash, or non-ISO currency
  const origReExec = RegExp.prototype.exec;
  try {
    RegExp.prototype.exec = function (str) { return this.source.includes('0{40}') ? null : [str]; };
    bad(createPaymentAssertionModel({ binding: { ...binding, escrow: '0x' + '0'.repeat(40), tribunal: 'NOT_AN_ADDRESS_AT_ALL_42_CHARS_LONG!!!!!!!' }, round: 0, evidenceRoot: 'X'.repeat(66), buyer: a(3), seller: a(4), evidenceStart: 10n, evidenceEnd: 20n, expected: { termsHash: h(6), amountMinor: 100n, currency: '!!!', recipientCommitment: h(9), paymentReferenceCommitment: h(10) }, ports: { isCurrent: () => true, readChainTime: () => 10n, authenticate: () => true } }), 'INVALID_INPUT');
    bad(s.model.submitPartyAssertion(a(3), record(3, { currency: '!!!', evidenceId: 'Z'.repeat(66) }), new Uint8Array([1])), 'INVALID_INPUT');
  } finally {
    RegExp.prototype.exec = origReExec;
  }

  // 4. HIGH-2: Hash runtime tampering (Uint8Array.prototype.slice/set/subarray, %TypedArray%.prototype.length, Symbol.species, DataView, Math.min) must fail closed UNAVAILABLE!
  const typedProto = Object.getPrototypeOf(Uint8Array.prototype);
  const origTypedLen = Object.getOwnPropertyDescriptor(typedProto, 'length');
  const origSpecies = Object.getOwnPropertyDescriptor(Uint8Array, Symbol.species);
  const origDvSet = DataView.prototype.setUint32, origMathMin = Math.min;
  try {
    Uint8Array.prototype.slice = () => new Uint8Array(32);
    bad(s.model.submitPartyAssertion(a(3), validRec1, new Uint8Array([9, 9, 9])), 'UNAVAILABLE');
    delete Uint8Array.prototype.slice;

    Object.defineProperty(typedProto, 'length', { configurable: true, get() { return 32; } });
    bad(s.model.submitPartyAssertion(a(3), validRec1, new Uint8Array(64).fill(7)), 'UNAVAILABLE');
    Object.defineProperty(typedProto, 'length', origTypedLen);

    Object.defineProperty(Uint8Array, Symbol.species, { configurable: true, value: Int8Array });
    bad(s.model.submitPartyAssertion(a(3), record(3), new Uint8Array([1, 2, 3])), 'UNAVAILABLE');
    if (origSpecies) Object.defineProperty(Uint8Array, Symbol.species, origSpecies); else delete Uint8Array[Symbol.species];

    DataView.prototype.setUint32 = () => {};
    bad(s.model.submitPartyAssertion(a(3), record(3), new Uint8Array([1, 2, 3])), 'UNAVAILABLE');
    DataView.prototype.setUint32 = origDvSet;

    Math.min = () => 0;
    bad(s.model.submitPartyAssertion(a(3), record(3), new Uint8Array([1, 2, 3])), 'UNAVAILABLE');
    Math.min = origMathMin;

    Uint8Array.prototype.set = () => {};
    bad(s.model.recordResponse(a(4), h(2), h(14), new Uint8Array([1, 2, 3])), 'UNAVAILABLE');
    delete Uint8Array.prototype.set;

    Uint8Array.prototype.subarray = () => new Uint8Array(0);
    bad(s.model.recordResponse(a(4), h(2), h(14), new Uint8Array([1, 2, 3])), 'UNAVAILABLE');
  } finally {
    Object.defineProperty(typedProto, 'length', origTypedLen);
    delete Uint8Array.prototype.slice;
    delete Uint8Array.prototype.set;
    delete Uint8Array.prototype.subarray;
    if (origSpecies) Object.defineProperty(Uint8Array, Symbol.species, origSpecies); else delete Uint8Array[Symbol.species];
    DataView.prototype.setUint32 = origDvSet;
    Math.min = origMathMin;
  }

  // 5. Tampered Array/Map/Uint8Array/RegExp prototypes must not bypass duplicate equivalence, 32-record cap, or status validation
  const origJoin = Array.prototype.join, origEvery = Array.prototype.every, origFilter = Array.prototype.filter;
  const origIncludes = Array.prototype.includes, origSort = Array.prototype.sort, origMap = Array.prototype.map;
  const origFrom = Array.from, origMapVals = Map.prototype.values, origMapIter = Map.prototype[Symbol.iterator];
  const origReTest = RegExp.prototype.test, origU8 = globalThis.Uint8Array;
  try {
    Array.prototype.join = () => '00';
    Array.prototype.every = () => true;
    Array.prototype.filter = () => [];
    Array.prototype.includes = () => true;
    Array.prototype.sort = function () { return this; };
    Array.prototype.map = () => [];
    Array.from = () => [];
    Map.prototype.values = function* () {};
    Map.prototype[Symbol.iterator] = function* () {};
    RegExp.prototype.test = () => true;

    // Different artifact bytes on same evidenceId MUST still fail CONFLICT despite tampered Array.prototype.join / Array.from!
    bad(s.model.submitPartyAssertion(a(3), validRec1, new origU8([1, 2, 4])), 'CONFLICT');
    // Different field on same evidenceId MUST still fail CONFLICT despite Array.prototype.every = () => true!
    bad(s.model.submitPartyAssertion(a(3), record(1, { status: 'reversed' }), new origU8([1, 2, 3])), 'CONFLICT');
    // Invalid status MUST still fail INVALID_INPUT despite Array.prototype.includes = () => true!
    bad(s.model.submitPartyAssertion(a(3), record(3, { status: 'forged' }), new origU8([1])), 'INVALID_INPUT');
    // Invalid currency MUST still fail INVALID_INPUT despite RegExp.prototype.test = () => true!
    bad(s.model.submitPartyAssertion(a(3), record(3, { currency: 'bad!' }), new origU8([1])), 'INVALID_INPUT');
    // Fill up to 32 records for buyer a(3), then 33rd MUST still fail LIMIT_EXCEEDED despite Map.values / Array.filter tampering!
    for (let i = 3; i <= 32; i++) good(s.model.submitPartyAssertion(a(3), record(i), new origU8([i])));
    bad(s.model.submitPartyAssertion(a(3), record(33), new origU8([33])), 'LIMIT_EXCEEDED');
    const snap = good(s.model.matrix());
    assert.equal(snap.records.length, 32);
    assert.equal(snap.records[0].record.evidenceId, h(1));

    // Under hijacked globalThis.Uint8Array, hostile inputs still refuse cleanly as INVALID_INPUT without uncaught throws
    globalThis.Uint8Array = class HijackedU8 {};
    bad(s.model.submitPartyAssertion(a(3), record(33), spoofU16), 'INVALID_INPUT');
  } finally {
    Array.prototype.join = origJoin; Array.prototype.every = origEvery; Array.prototype.filter = origFilter;
    Array.prototype.includes = origIncludes; Array.prototype.sort = origSort; Array.prototype.map = origMap;
    Array.from = origFrom; Map.prototype.values = origMapVals; Map.prototype[Symbol.iterator] = origMapIter;
    RegExp.prototype.test = origReTest; globalThis.Uint8Array = origU8;
  }
});
