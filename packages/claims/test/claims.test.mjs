import test from 'node:test';
import assert from 'node:assert/strict';
import{parsePrivacyClaim,parseClaimsBytes,canDisplayTestedClaim,claimFor}from'../index.ts';
const claim={version:1,id:'vault-at-rest',capability:'vault',exactCopy:'Selected local records are encrypted at rest.',preconditions:['Supported browser and locked vault'],exclusions:['Unlocked origin and backups remain exposed'],evidencePaths:['packages/storage/test/vault-crypto.test.mjs'],status:'tested-scoped',reviewedAt:'2026-11-02'};
const scope={sourceCommit:'a'.repeat(40),evidenceDigest:'b'.repeat(64),runtimeProfile:'local-v1',coverage:'matched'};
test('imported reviewed fields never confer tested authority; maintained scope is rechecked',()=>{assert.equal(canDisplayTestedClaim(claim,scope,undefined,[],[]),false);
  assert.equal(claimFor([claim],'vault',scope,undefined,[],[]).status,'proposed');
  let current=true;
  const trust={current:()=>current,verify:(c,s)=>c.id===claim.id&&s.sourceCommit===scope.sourceCommit&&s.runtimeProfile==='local-v1'&&s.evidenceDigest===scope.evidenceDigest};
  assert.equal(canDisplayTestedClaim(claim,scope,trust,[],[]),true);
  assert.equal(canDisplayTestedClaim(claim,{...scope,runtimeProfile:'other'},trust,[],[]),false);
  assert.equal(canDisplayTestedClaim(claim,{...scope,coverage:'unknown'},trust,[],[]),false);
  trust.verify=()=>{current=false;
    return true;
  };
  assert.equal(canDisplayTestedClaim(claim,scope,trust,[],[]),false);
});
test('unknown keys duplicate IDs and hostile getters fail without invoking accessors',()=>{assert.throws(()=>parsePrivacyClaim({...claim,reviewer:'self'}));
  let calls=0;
  const c={...claim};
  Object.defineProperty(c,'exactCopy',{get( ) {
      calls++;
      return'private';
    }});
  assert.throws(()=>parsePrivacyClaim(c));
  assert.equal(calls,0);
  const bytes=s=>new TextEncoder().encode(s);
  assert.throws(()=>parseClaimsBytes(bytes('{"version":1,"version":1,"claims":[]}')));
  assert.throws(()=>parseClaimsBytes(bytes(JSON.stringify({version:1,claims:[claim,claim]}))));
  assert.throws(()=>parsePrivacyClaim({...claim,evidencePaths:['../secret']}));
  assert.throws(()=>parsePrivacyClaim({...claim,exactCopy:'x'.repeat(513)}));
  assert.throws(()=>parseClaimsBytes(new Uint8Array(65537)));
});
test('exact canonical content participates in maintained verification; date and UTF-8 are strict',()=>{
  const expected=JSON.stringify(parsePrivacyClaim(claim));
  const trust={current:()=>true,verify:(c,s)=>JSON.stringify(c)===expected&&JSON.stringify(s)===JSON.stringify(scope)};
  assert.equal(canDisplayTestedClaim(claim,scope,trust,[],[]),true);
  assert.equal(canDisplayTestedClaim({...claim,exactCopy:'Everything is anonymous.'},scope,trust,[],[]),false);
  assert.equal(canDisplayTestedClaim({...claim,exclusions:[]},scope,trust,[],[]),false);
  assert.throws(()=>parsePrivacyClaim({...claim,reviewedAt:'2026-02-30'}));
  assert.throws(()=>parsePrivacyClaim({...claim,exactCopy:'\ud800'}));
});
test('lookup detaches registry and never evaluates array accessors or trusts duplicates',()=>{
  let calls=0;
  const hostile=[];
  Object.defineProperty(hostile,'0',{get( ) {
      calls++;
      return claim;
    },configurable:true});
  assert.equal(claimFor(hostile,'vault',scope,undefined,[],[]),null);
  assert.equal(calls,0);
  assert.equal(claimFor([claim,claim],'vault',scope,undefined,[],[]),null);
  assert.equal(claimFor([claim],'missing',scope,undefined,[],[]),null);
  const returned=claimFor([claim],'vault',scope,undefined,[],[]);
  assert.ok(Object.isFrozen(returned));
  assert.ok(Object.isFrozen(returned.exclusions));
});
test('byte parser enforces depth, UTF-8 and intrinsic byte length; projection retains only canonical fields',async()=>{
  const {projectClaimsRegister}=await import('../index.ts');
  const bytes=s=>new TextEncoder().encode(s);
  assert.throws(()=>parseClaimsBytes(bytes('{"version":1,"claims":[[[[[[[[]]]]]]]]}')));
  assert.throws(()=>parseClaimsBytes(new Uint8Array([255])));
  const oversized=new Uint8Array(65537);
  Object.defineProperty(oversized,'byteLength',{get:()=>0});
  assert.throws(()=>parseClaimsBytes(oversized));
  const row=projectClaimsRegister(claim,'b'.repeat(64));
  assert.equal(row.text,claim.exactCopy);
  assert.deepEqual(row.limitations,claim.exclusions);
  assert.equal(row.reviewer,null);
  assert.equal(row.approvedRelease,null);
  assert.ok(Object.isFrozen(row));
});
test('actual copy reader refuses unknown keys, wrong entry IDs and accessors without evaluation',async()=>{
  const {claimCopyText}=await import('../index.ts');
  const entry={key:'privacy.authenticated',source:'Authenticated encryption observed',context:'local test',severity:'information',variables:{},reviewRequired:true,docsAnchor:'draft'};
  assert.equal(claimCopyText({'privacy.authenticated':entry},entry.key),entry.source);
  assert.throws(()=>claimCopyText({'privacy.authenticated':entry},'privacy.invented'));
  assert.throws(()=>claimCopyText({'privacy.authenticated':{...entry,key:'privacy.other'}},entry.key));
  let calls=0;const hostile={...entry};Object.defineProperty(hostile,'source',{get(){calls++;return'anonymous';}});
  assert.throws(()=>claimCopyText({'privacy.authenticated':hostile},entry.key));
  const catalog={};Object.defineProperty(catalog,entry.key,{get(){calls++;return entry;}});
  assert.throws(()=>claimCopyText(catalog,entry.key));assert.equal(calls,0);
});
test('a claim whose evidence is stale is never current even with matching trust and scope',()=>{
  const tested={...claim,status:'tested-scoped',reviewedAt:'2026-11-01'};
  const trust={current:()=>true,verify:()=>true};
  assert.equal(canDisplayTestedClaim(tested,scope,trust,[],[]),true);
  assert.equal(canDisplayTestedClaim(tested,scope,trust,[tested.evidencePaths[0]],[]),false);
  assert.equal(canDisplayTestedClaim(tested,scope,trust,['unrelated/path.ts'],[]),true);
  assert.equal(canDisplayTestedClaim(tested,scope,trust,'not-a-list',[]),false);
  const shown=claimFor([tested],tested.capability,scope,trust,[tested.evidencePaths[0]],[]);
  assert.equal(shown.status,'proposed');assert.equal(shown.reviewedAt,null);
  assert.equal(claimFor([tested],tested.capability,scope,trust,[],[]).status,'tested-scoped');
});

test('claim arrays use a bounded own-data length without evaluating dynamic proxy getters',()=>{
  let reads=0;
  const guarded=values=>new Proxy(values,{get(target,key,receiver){
    if(key==='length'){reads++;throw Error('dynamic length must not execute');}
    return Reflect.get(target,key,receiver);
  }});
  assert.deepEqual(parsePrivacyClaim({...claim,preconditions:guarded(['bounded fixture'])}).preconditions,['bounded fixture']);
  assert.equal(claimFor(guarded([claim]),claim.capability,scope,undefined,[],[]).id,claim.id);
  assert.equal(reads,0);
  // A changing get trap formerly admitted forty entries despite the declared thirty-two limit.
  let dynamicReads=0;
  const injected=new Proxy([],{
    get(target,key,receiver){if(key==='length')return ++dynamicReads<=2?0:40;return Reflect.get(target,key,receiver);},
    getOwnPropertyDescriptor(target,key){
      if(/^\d+$/.test(String(key)))return{value:`precondition-${key}`,configurable:true,enumerable:true,writable:true};
      return Reflect.getOwnPropertyDescriptor(target,key);
    },
  });
  assert.deepEqual(parsePrivacyClaim({...claim,preconditions:injected}).preconditions,[]);
  assert.equal(dynamicReads,0);
  assert.throws(()=>parsePrivacyClaim({...claim,preconditions:Array.from({length:33},(_,i)=>`condition-${i}`)}));
  const throwing=new Proxy([],{getOwnPropertyDescriptor(){throw Error('descriptor unavailable');}});
  assert.throws(()=>parsePrivacyClaim({...claim,preconditions:throwing}),/CLAIM_UNSUPPORTED/);
  assert.equal(claimFor(throwing,claim.capability,scope,undefined,[],[]),null);
});

test('Object.prototype.value and non-enumerable own properties cannot bypass descriptor checks or invoke getters',async()=>{
  const {claimCopyText}=await import('../index.ts');
  let getterCalls=0;
  const getterClaim={...claim};
  Object.defineProperty(getterClaim,'exactCopy',{enumerable:true,configurable:true,get(){getterCalls++;return'spoofed';}});
  const getterArr=[];
  Object.defineProperty(getterArr,'0',{enumerable:true,configurable:true,get(){getterCalls++;return'spoofed';}});
  const getterCatalog={};
  Object.defineProperty(getterCatalog,'privacy.authenticated',{enumerable:true,configurable:true,get(){getterCalls++;return{key:'privacy.authenticated',source:'x',context:'c',severity:'i',variables:{},reviewRequired:true,docsAnchor:'d'};}});

  const nonEnumClaim={...claim};
  Object.defineProperty(nonEnumClaim,'exactCopy',{value:claim.exactCopy,enumerable:false,writable:true,configurable:true});
  const nonEnumArr=[];
  Object.defineProperty(nonEnumArr,'0',{value:'hidden',enumerable:false,writable:true,configurable:true});
  const validEntry={key:'privacy.authenticated',source:'Authentic copy',context:'c',severity:'i',variables:{},reviewRequired:true,docsAnchor:'d'};
  const nonEnumCatalog={};
  Object.defineProperty(nonEnumCatalog,'privacy.authenticated',{value:validEntry,enumerable:false,writable:true,configurable:true});

  Object.defineProperty(Object.prototype,'value',{configurable:true,writable:true,value:'POLLUTED'});
  try{
    assert.throws(()=>parsePrivacyClaim(getterClaim),/CLAIM_UNSUPPORTED/);
    assert.throws(()=>parsePrivacyClaim({...claim,preconditions:getterArr}),/CLAIM_UNSUPPORTED/);
    assert.equal(claimFor(getterArr,'vault',scope,undefined,[],[]),null);
    assert.equal(canDisplayTestedClaim(claim,scope,{current:()=>true,verify:()=>true},[],getterArr),false);
    assert.throws(()=>claimCopyText(getterCatalog,'privacy.authenticated'),/CLAIM_UNSUPPORTED/);

    assert.throws(()=>parsePrivacyClaim(nonEnumClaim),/CLAIM_UNSUPPORTED/);
    assert.throws(()=>parsePrivacyClaim({...claim,preconditions:nonEnumArr}),/CLAIM_UNSUPPORTED/);
    assert.throws(()=>claimCopyText(nonEnumCatalog,'privacy.authenticated'),/CLAIM_UNSUPPORTED/);
  }finally{
    delete Object.prototype.value;
  }
  assert.equal(getterCalls,0);
});

test('lying Proxy ownKeys in records and arrays are rejected cleanly',()=>{
  const baseKeys=['version','id','capability','exactCopy','preconditions','exclusions','evidencePaths','status','reviewedAt'];
  const dupKeysProxy=new Proxy(claim,{
    ownKeys(){return['version','version',...baseKeys.slice(2)];},
  });
  assert.throws(()=>parsePrivacyClaim(dupKeysProxy),/CLAIM_UNSUPPORTED/);
  const lyingArray=new Proxy(['only-one'],{
    ownKeys(){return['sneaky','length'];},
  });
  assert.throws(()=>parsePrivacyClaim({...claim,preconditions:lyingArray}),/CLAIM_UNSUPPORTED/);
  assert.equal(canDisplayTestedClaim(claim,scope,{current:()=>true,verify:()=>true},[],lyingArray),false);
});

test('Array.prototype[i] setters cannot drop stale entries or strip parsed claims',()=>{
  let setterHits=0;
  const trust={current:()=>true,verify:()=>true};
  const payloadBytes=new TextEncoder().encode(JSON.stringify({version:1,claims:[claim]}));
  Object.defineProperty(Array.prototype,'0',{configurable:true,get(){},set(){setterHits++;}});
  Object.defineProperty(Array.prototype,'1',{configurable:true,get(){},set(){setterHits++;}});
  let parsedOne,parsedMany,stalePathResult,staleClaimResult,lookupResult;
  try{
    parsedOne=parsePrivacyClaim(claim);
    parsedMany=parseClaimsBytes(payloadBytes);
    stalePathResult=canDisplayTestedClaim(claim,scope,trust,['unrelated/a.ts',claim.evidencePaths[0]],[]);
    staleClaimResult=canDisplayTestedClaim(claim,scope,trust,[],['other-claim',claim.id]);
    lookupResult=claimFor([claim],'vault',scope,trust,['unrelated/a.ts',claim.evidencePaths[0]],[]);
  }finally{
    delete Array.prototype['0'];
    delete Array.prototype['1'];
  }
  assert.equal(setterHits,0);
  assert.deepEqual(parsedOne.preconditions,claim.preconditions);
  assert.equal(parsedMany.length,1);
  assert.equal(parsedMany[0].id,claim.id);
  assert.equal(stalePathResult,false);
  assert.equal(staleClaimResult,false);
  assert.equal(lookupResult.status,'proposed');
  assert.equal(lookupResult.reviewedAt,null);
});

test('hostile trust objects (prototype-inherited, getters, non-enumerable) cannot forge tested display',()=>{
  let getterCalls=0;
  const getterTrust={};
  Object.defineProperty(getterTrust,'current',{enumerable:true,configurable:true,get(){getterCalls++;return()=>true;}});
  Object.defineProperty(getterTrust,'verify',{enumerable:true,configurable:true,get(){getterCalls++;return()=>true;}});
  assert.equal(canDisplayTestedClaim(claim,scope,getterTrust,[],[]),false);
  assert.equal(getterCalls,0);

  const nonEnumTrust={};
  Object.defineProperty(nonEnumTrust,'current',{enumerable:false,value:()=>true});
  Object.defineProperty(nonEnumTrust,'verify',{enumerable:false,value:()=>true});
  assert.equal(canDisplayTestedClaim(claim,scope,nonEnumTrust,[],[]),false);

  Object.defineProperty(Object.prototype,'current',{configurable:true,writable:true,value:()=>true});
  Object.defineProperty(Object.prototype,'verify',{configurable:true,writable:true,value:()=>true});
  try{
    assert.equal(canDisplayTestedClaim(claim,scope,{},[],[]),false);
  }finally{
    delete Object.prototype.current;
    delete Object.prototype.verify;
  }
});

test('simultaneous intrinsic tampering cannot bypass or crash claims validators and parsers',async()=>{
  const {safeClaimPath,projectClaimsRegister,claimCopyText}=await import('../index.ts');
  const entry={key:'privacy.authenticated',source:'Authenticated local vault',context:'c',severity:'i',variables:{},reviewRequired:true,docsAnchor:'d'};
  const saved=[];
  const patch=(target,key,desc)=>{
    saved[saved.length]=[target,key,Object.getOwnPropertyDescriptor(target,key)];
    Object.defineProperty(target,key,desc);
  };
  const restore=()=>{
    for(let i=saved.length-1;i>=0;i--){
      const item=saved[i];
      if(item[2])Object.defineProperty(item[0],item[1],item[2]);
      else delete item[0][item[1]];
    }
  };
  const OrigError=Error;
  const payloadBytes=new TextEncoder().encode(JSON.stringify({version:1,claims:[claim]}));
  const trust={current:()=>true,verify:(c,s)=>c.id===claim.id&&s.sourceCommit===scope.sourceCommit};
  patch(RegExp.prototype,'test',{configurable:true,writable:true,value(){return true;}});
  patch(Array.prototype,'includes',{configurable:true,writable:true,value(){return false;}});
  patch(Array.prototype,'some',{configurable:true,writable:true,value(){return false;}});
  patch(Array.prototype,'every',{configurable:true,writable:true,value(){return true;}});
  patch(Array.prototype,'push',{configurable:true,writable:true,value(){throw new OrigError('TAMPERED_PUSH');}});
  patch(Array.prototype,'map',{configurable:true,writable:true,value(){throw new OrigError('TAMPERED_MAP');}});
  patch(Array.prototype,'find',{configurable:true,writable:true,value(){return undefined;}});
  patch(String.prototype,'split',{configurable:true,writable:true,value(){return['safe'];}});
  patch(String.prototype,'includes',{configurable:true,writable:true,value(){return false;}});
  patch(String.prototype,'slice',{configurable:true,writable:true,value(){return'2026-02-30';}});
  patch(globalThis,'TextEncoder',{configurable:true,writable:true,value:class{encode(){return new Uint8Array(1);}}});
  patch(globalThis,'TextDecoder',{configurable:true,writable:true,value:class{decode(){return'{"version":1,"claims":[]}';}}});
  patch(JSON,'parse',{configurable:true,writable:true,value(){throw new OrigError('TAMPERED_JSON_PARSE');}});
  patch(globalThis,'Date',{configurable:true,writable:true,value:class{static parse(){return 0;}toISOString(){return'2026-02-30T00:00:00.000Z';}}});
  patch(globalThis,'Set',{configurable:true,writable:true,value:class{get size(){return 0;}}});
  patch(globalThis,'Error',{configurable:true,writable:true,value:function(){throw new OrigError('TAMPERED_ERROR');}});
  let safeOk,badPathThrew=false,badDateThrew=false,staleBlocked,validShown,lookupFound,projected,copyOut,badCopyKeyThrew=false,parsedBytesOut;
  try{
    safeOk=safeClaimPath('packages/storage/test/vault-crypto.test.mjs');
    try{safeClaimPath('../escape');}catch{badPathThrew=true;}
    try{parsePrivacyClaim({...claim,reviewedAt:'2026-02-30'});}catch{badDateThrew=true;}
    parsedBytesOut=parseClaimsBytes(payloadBytes);
    staleBlocked=canDisplayTestedClaim(claim,scope,trust,[claim.evidencePaths[0]],[]);
    validShown=canDisplayTestedClaim(claim,scope,trust,[],[]);
    lookupFound=claimFor([claim],'vault',scope,trust,[],[]);
    projected=projectClaimsRegister(claim,'b'.repeat(64));
    copyOut=claimCopyText({'privacy.authenticated':entry},'privacy.authenticated');
    try{claimCopyText({'bad_seg.k':{...entry,key:'bad_seg.k'}},'bad_seg.k');}catch{badCopyKeyThrew=true;}
  }finally{
    restore();
  }
  assert.equal(safeOk,'packages/storage/test/vault-crypto.test.mjs');
  assert.equal(badPathThrew,true);
  assert.equal(badDateThrew,true);
  assert.equal(parsedBytesOut.length,1);
  assert.equal(parsedBytesOut[0].id,claim.id);
  assert.equal(staleBlocked,false);
  assert.equal(validShown,true);
  assert.equal(lookupFound.status,'tested-scoped');
  assert.equal(projected.claimId,claim.id);
  assert.equal(copyOut,entry.source);
  assert.equal(badCopyKeyThrew,true);
});

test('strict Gregorian calendar, UTF-8 byte ceiling, surrogates, control chars, and TypedArray brand checks',()=>{
  assert.equal(parsePrivacyClaim({...claim,reviewedAt:'2024-02-29'}).reviewedAt,'2024-02-29');
  assert.equal(parsePrivacyClaim({...claim,reviewedAt:'2000-02-29'}).reviewedAt,'2000-02-29');
  for(const badDate of ['1900-02-29','2026-02-29','2026-04-31','2026-00-01','2026-13-01','2026-1-01']){
    assert.throws(()=>parsePrivacyClaim({...claim,reviewedAt:badDate}),/CLAIM_UNSUPPORTED/);
  }
  // 128 four-byte emoji = 512 UTF-8 bytes (exact limit), 129 = 516 UTF-8 bytes (over limit).
  assert.equal(parsePrivacyClaim({...claim,exactCopy:'😀'.repeat(128)}).exactCopy.length,256);
  assert.throws(()=>parsePrivacyClaim({...claim,exactCopy:'😀'.repeat(129)}),/CLAIM_UNSUPPORTED/);
  // Surrogates & control chars
  assert.throws(()=>parsePrivacyClaim({...claim,exactCopy:'\udc00'}),/CLAIM_UNSUPPORTED/);
  assert.throws(()=>parsePrivacyClaim({...claim,exactCopy:'abc\u0000def'}),/CLAIM_UNSUPPORTED/);
  assert.equal(parsePrivacyClaim({...claim,exactCopy:'line1\t\n\rline2'}).exactCopy,'line1\t\n\rline2');
  // Forged Uint8Array[Symbol.hasInstance] / non-Uint8Array views
  const savedHasInst=Object.getOwnPropertyDescriptor(Uint8Array,Symbol.hasInstance);
  Object.defineProperty(Uint8Array,Symbol.hasInstance,{configurable:true,value(){return true;}});
  try{
    assert.throws(()=>parseClaimsBytes(new Int8Array([123,125])),/CLAIM_UNSUPPORTED/);
    assert.throws(()=>parseClaimsBytes({byteLength:2}),/CLAIM_UNSUPPORTED/);
  }finally{
    if(savedHasInst)Object.defineProperty(Uint8Array,Symbol.hasInstance,savedHasInst);
    else delete Uint8Array[Symbol.hasInstance];
  }
});

test('detached buffers, hostile TypedArrays, strict JSON boundaries, enumerable pollution, and trust mutation stay fail-closed',()=>{
  const enc=s=>new TextEncoder().encode(s);
  const ab=new ArrayBuffer(4);
  const detachedView=new Uint8Array(ab);
  ab.transfer();
  assert.throws(()=>parseClaimsBytes(detachedView),/CLAIM_UNSUPPORTED/);
  assert.throws(()=>parseClaimsBytes(new Proxy(enc('{"version":1,"claims":[]}'),{})),/CLAIM_UNSUPPORTED/);
  assert.throws(()=>parseClaimsBytes(new DataView(new ArrayBuffer(4))),/CLAIM_UNSUPPORTED/);
  assert.throws(()=>parseClaimsBytes(new Uint8ClampedArray(enc('{"version":1,"claims":[]}'))),/CLAIM_UNSUPPORTED/);
  // BOM, trailing bytes, escaped duplicate/prototype keys, lone surrogate escape, non-integer/overflow numbers, 33 keys, 257 items
  const validBytes=enc('{"version":1,"claims":[]}');
  const bomBytes=new Uint8Array(validBytes.length+3);
  bomBytes.set([0xef,0xbb,0xbf],0);
  bomBytes.set(validBytes,3);
  assert.throws(()=>parseClaimsBytes(bomBytes),/CLAIM_UNSUPPORTED/);
  for(const badJson of [
    '{"version":1,"claims":[]} trailing',
    '{"version":1,"\\u0076ersion":1,"claims":[]}',
    '{"version":1,"\\u005f_proto__":{},"claims":[]}',
    `{"version":1,"claims":[${JSON.stringify({...claim,exactCopy:'PLACEHOLDER'}).replace('"PLACEHOLDER"','"\\uD800"')}]}`,
    '{"version":01,"claims":[]}',
    '{"version":-1,"claims":[]}',
    '{"version":1.5,"claims":[]}',
    '{"version":9007199254740992,"claims":[]}',
    `{${Array.from({length:33},(_,i)=>`"k${i}":1`).join(',')}}`,
    `{"version":1,"claims":[${Array.from({length:257},()=>'1').join(',')}]}`,
  ]){
    assert.throws(()=>parseClaimsBytes(enc(badJson)),/CLAIM_UNSUPPORTED/,badJson.slice(0,40));
  }
  // Object.prototype.enumerable pollution must not admit non-enumerable properties
  const nonEnum={...claim};
  Object.defineProperty(nonEnum,'id',{value:claim.id,enumerable:false,writable:true,configurable:true});
  Object.defineProperty(Object.prototype,'enumerable',{configurable:true,writable:true,value:true});
  try{
    assert.throws(()=>parsePrivacyClaim(nonEnum),/CLAIM_UNSUPPORTED/);
  }finally{
    delete Object.prototype.enumerable;
  }
  // Mid-verification mutation of scope, claims, freshness arrays, or trust.current cannot alter detached verification
  const mutScope={...scope};
  const mutClaims=[{...claim}];
  const mutStale=[];
  let active=true;
  const mutTrust={
    current(){return active;},
    verify(_c,detachedScope){
      assert.ok(Object.isFrozen(detachedScope));
      mutScope.coverage='unknown';
      mutClaims[0].status='withdrawn';
      mutStale.push(claim.id);
      active=false;
      mutTrust.current=()=>true; // Captured original currentFn must still run and see active===false
      return true;
    },
  };
  assert.equal(canDisplayTestedClaim(claim,mutScope,mutTrust,[],mutStale),false);
});


