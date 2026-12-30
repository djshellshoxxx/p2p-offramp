import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {CoreSchemaError} from '../../schemas/index.ts';
import {createProofInputParsers,LOCAL_DEFAULT_BOUNDS} from '../index.ts';
import {view} from '../src/boundary.ts';
const enc=new TextEncoder();
const good=r=>{assert.equal(r.ok,true,JSON.stringify(r));return r.value;};
const bad=(r,code)=>{assert.equal(r.ok,false);if(code)assert.equal(r.error.code,code);assert.doesNotMatch(JSON.stringify(r),/PRIVATE|SECRET|stack|bank-response/);};
const parsers=()=>good(createProofInputParsers());
const binding=()=>({chain:'evm',networkId:'local-evm',deploymentId:'escrow-local-v1',tradeId:'1'.repeat(64)});
const request=()=>({v:1,binding:binding(),termsHash:'opaque-terms',sourcePolicyId:'source-v1',statementVersion:1,challenge:'opaque-challenge',disclosureHash:'opaque-disclosure'});
const policy=()=>({id:'source-v1',version:1,httpsOrigin:'https://bank.example',pathPatternId:'path-v1',redirects:'reject',notaryKeyId:'notary-v1',verifierProfileId:'verifier-v1',maxResponseBytes:1048576,maxAgeSeconds:300});
const source=()=>({policyId:'source-v1',hostname:'bank.example',responseCommitment:'opaque-response',observedAtSeconds:'0',attestationHash:'opaque-attestation'});
const statement=()=>({v:1,binding:binding(),termsHash:'opaque-terms',sourcePolicyId:'source-v1',parserVersion:'parser-v1',challenge:'opaque-challenge',currency:'USD',minorUnits:'1',currencyScale:2,beneficiaryCommitment:'opaque-beneficiary',referenceCommitment:'opaque-reference',transactionTimeSeconds:'0',observedAtSeconds:'0',status:'posted',responseCommitment:'opaque-response',verifierProfileId:'verifier-v1'});
const advisory=()=>({mode:'advisory',termsHash:'opaque-terms',sourcePolicyIds:['source-v1'],maxAgeSeconds:300,autoRelease:false,retention:'discard-after-session'});
const witness=()=>({v:1,sourcePolicyId:'source-v1',parserVersion:'parser-v1',authenticatedResponse:enc.encode('éabcdef'),fieldSpans:{a:{start:0,end:2},b:{start:2,end:3}},rawAmount:'1',currency:'USD',rawStatus:'posted',rawTimestamp:'2026',beneficiary:'a',reference:'b',beneficiarySalt:new Uint8Array(16).fill(8),referenceSalt:new Uint8Array(16).fill(9)});
const methods=[['parseRequest',request],['parseWitness',witness],['parseSourcePolicy',policy],['parseSourceRecord',source],['parseStatement',statement],['parseAdvisoryPolicy',advisory]];
function flags(result){for(const key of ['compatibilityAvailable','sourceAuthenticated','semanticCoverage','proofVerified','receiptAuthority','economicPreparationAllowed'])assert.equal(result[key],false);assert.equal(result.kind,'unverified-proof-input');assert.ok(Object.isFrozen(result)&&Object.isFrozen(result.data));}

test('exact structural schemas return unverified detached data; catalog cannot enable anything',()=>{
 const p=parsers();assert.ok(Object.isFrozen(p)&&Object.isFrozen(p.catalogs));assert.deepEqual(Object.keys(p.catalogs),['sources','parsers','verifiers','rails']);
 for(const catalog of Object.values(p.catalogs)){assert.deepEqual(catalog,[]);assert.ok(Object.isFrozen(catalog));}
 assert.equal('requestUse'in p,false);assert.equal('register'in p,false);
 for(const[name,make]of methods){const original=make(),out=good(p[name](original));flags(out);if(original.binding){original.binding.tradeId='2'.repeat(64);assert.equal(out.data.binding.tradeId,'1'.repeat(64));assert.ok(Object.isFrozen(out.data.binding));}}
 const raw=advisory(),out=good(p.parseAdvisoryPolicy(raw));raw.sourcePolicyIds[0]='changed';assert.deepEqual(out.data.sourcePolicyIds,['source-v1']);assert.ok(Object.isFrozen(out.data.sourcePolicyIds));
});

test('unknown/accessor/inherited fields and poisoned reflection never escape or execute getters',()=>{
 const p=parsers();let touched=0;
 for(const[name,make]of methods){bad(p[name]({...make(),enabled:true}));const input=make();Object.defineProperty(input,Object.keys(input)[0],{get(){touched++;throw Error('PRIVATE_SECRET');},enumerable:true});bad(p[name](input));bad(p[name](Object.create(make())));bad(p[name](new Proxy({},{getPrototypeOf(){throw Error('PRIVATE_SECRET');}})));}
 assert.equal(touched,0);
 bad(p.parseRequest({...request(),binding:{...binding(),account:'PRIVATE_SECRET'}}));bad(p.parseRequest({...request(),v:2}),'UNSUPPORTED_VERSION');bad(p.parseRequest({...request(),statementVersion:2}),'UNSUPPORTED_VERSION');
 const r=request();Object.defineProperty(r,'hidden',{value:1});bad(p.parseRequest(r));bad(p.parseRequest({...request(),[Symbol('secret')]:true}));
});

test('request expected comparison rejects all full-binding/context substitutions',()=>{
 const p=parsers();flags(good(p.parseRequest(request(),request())));
 for(const key of ['termsHash','sourcePolicyId','challenge','disclosureHash'])bad(p.parseRequest({...request(),[key]:'changed'},request()),'INTEGRITY_FAILURE');
 for(const[key,value]of [['chain','solana'],['networkId','other'],['deploymentId','other'],['tradeId','2'.repeat(64)]])bad(p.parseRequest({...request(),binding:{...binding(),[key]:value}},request()));
 const input=request();Object.defineProperty(input.binding,'tradeId',{get(){throw Error('PRIVATE_SECRET');},enumerable:true});bad(p.parseRequest(input));
});

test('proof hash/challenge/commitment strings stay opaque with no extrapolated wire encoding',()=>{
 const p=parsers();assert.equal(good(p.parseRequest(request())).data.challenge,'opaque-challenge');
 for(const key of ['termsHash','challenge','disclosureHash']){good(p.parseRequest({...request(),[key]:'a'.repeat(512)}));bad(p.parseRequest({...request(),[key]:'a'.repeat(513)}));bad(p.parseRequest({...request(),[key]:' a'}));bad(p.parseRequest({...request(),[key]:'\nSECRET'}));}
 good(p.parseRequest({...request(),sourcePolicyId:'a'.repeat(128)}));bad(p.parseRequest({...request(),sourcePolicyId:'a'.repeat(129)}));
 for(const id of ['__proto__','constructor','prototype','UpperCase','', 'é'])bad(p.parseRequest({...request(),sourcePolicyId:id}));
});

test('strict JSON byte entry reuses duplicate/prototype/UTF8/BOM/depth bounds without binary witness codec',()=>{
 const p=parsers();const cases=[['request',request],['source-policy',policy],['source-record',source],['statement',statement],['advisory-policy',advisory]];
 for(const[kind,make]of cases)flags(good(p.parseJson(kind,enc.encode(JSON.stringify(make())))));
 for(const raw of ['{"v":1,"v":1}','{"__proto__":{}}','{"constructor":1}','{"prototype":1}','{"v":1.1}','{"v":-1}','{"x":9007199254740992}','[ [[[[[[]]]]]]]'])bad(p.parseJson('request',enc.encode(raw)));
 bad(p.parseJson('request',new Uint8Array([0xc0,0xaf])));bad(p.parseJson('request',enc.encode('\ufeff'+JSON.stringify(request()))));bad(p.parseJson('request',new Uint8Array(32769)),'LIMIT_EXCEEDED');bad(p.parseJson('witness',enc.encode('{}')));
});

test('source origin local normalization rejects credentials, redirects, IDN and alternate representations',()=>{
 const p=parsers();for(const httpsOrigin of ['http://bank.example','https://BANK.example','https://bank.example/','https://bank.example:443','https://bank.example.','https://bank.example/path','https://bank.example?x','https://bank.example#x','https://user:secret@bank.example','https://bänk.example','https://xn--bnk-qla.example','https://127.0.0.1','https://[::1]','https://localhost'])bad(p.parseSourcePolicy({...policy(),httpsOrigin}));
 good(p.parseSourcePolicy({...policy(),httpsOrigin:'https://bank.example:8443'}));
 for(const patch of [{redirects:'follow'},{maxResponseBytes:1048575},{maxAgeSeconds:301},{version:2}])bad(p.parseSourcePolicy({...policy(),...patch}));
 flags(good(p.parseSourceRecord(source(),policy())));bad(p.parseSourceRecord({...source(),policyId:'other'},policy()),'INTEGRITY_FAILURE');bad(p.parseSourceRecord({...source(),hostname:'other.example'},policy()),'INTEGRITY_FAILURE');
 for(const hostname of ['BANK.example','bank.example.','xn--bnk-qla.example'])bad(p.parseSourceRecord({...source(),hostname}));
});

test('statement amounts/time canonical uint128/uint64 boundaries and currency scales',()=>{
 const p=parsers();const max128=((1n<<128n)-1n).toString(),max64=((1n<<64n)-1n).toString();
 good(p.parseStatement({...statement(),minorUnits:max128,transactionTimeSeconds:max64,observedAtSeconds:max64,currencyScale:6},request()));
 for(const minorUnits of ['0','01','-1','1.0','1e2','+1',' 1',(1n<<128n).toString(),1])bad(p.parseStatement({...statement(),minorUnits}));
 for(const time of ['01','-1','1.0','1e2',(1n<<64n).toString(),1])for(const key of ['transactionTimeSeconds','observedAtSeconds'])bad(p.parseStatement({...statement(),[key]:time}));
 for(const currency of ['usd','US','USDD','€UR'])bad(p.parseStatement({...statement(),currency}));for(const currencyScale of [-1,1.1,7,NaN])bad(p.parseStatement({...statement(),currencyScale}));
});

test('statement expected request bindings and statuses are preserved, never upgraded to posted',()=>{
 const p=parsers();for(const status of ['initiated','pending','posted','reversed','unknown'])assert.equal(good(p.parseStatement({...statement(),status},request())).data.status,status);
 bad(p.parseStatement({...statement(),status:'paid'}));for(const key of ['termsHash','sourcePolicyId','challenge'])bad(p.parseStatement({...statement(),[key]:'changed'},request()),'INTEGRITY_FAILURE');
 bad(p.parseStatement({...statement(),binding:{...binding(),tradeId:'2'.repeat(64)}},request()),'INTEGRITY_FAILURE');
 // Structural parsing does not assert chronological freshness or rail membership.
 flags(good(p.parseStatement({...statement(),currency:'ZZZ',transactionTimeSeconds:'9',observedAtSeconds:'0'})));
});

test('advisory policy constants/retention/list shape and local sixteen-ID bound',()=>{
 const p=parsers();good(p.parseAdvisoryPolicy({...advisory(),retention:'encrypted-user-retained'}));good(p.parseAdvisoryPolicy({...advisory(),sourcePolicyIds:[]}));good(p.parseAdvisoryPolicy({...advisory(),sourcePolicyIds:Array.from({length:16},(_,i)=>'source-'+i)}));
 for(const patch of [{mode:'automatic'},{autoRelease:true},{maxAgeSeconds:301},{retention:'plaintext'},{sourcePolicyIds:['source-v1','source-v1']},{sourcePolicyIds:Array.from({length:17},(_,i)=>'source-'+i)},{sourcePolicyIds:new Array(1)}])bad(p.parseAdvisoryPolicy({...advisory(),...patch}));
 let touched=0;const ids=['source-v1'];Object.defineProperty(ids,'0',{enumerable:true,get(){touched++;throw Error('PRIVATE_SECRET');}});bad(p.parseAdvisoryPolicy({...advisory(),sourcePolicyIds:ids}));assert.equal(touched,0);
});

test('witness owns detached private byte copies, fixed metadata, and does not wipe caller input',()=>{
 const p=parsers(),input=witness(),out=good(p.parseWitness(input));flags(out);assert.equal(input.beneficiarySalt[0],8);
 input.authenticatedResponse.fill(0);input.beneficiarySalt.fill(0);input.referenceSalt.fill(0);input.fieldSpans.a.start=99;
 assert.equal(out.data.authenticatedResponse[0],0xc3);assert.equal(out.data.beneficiarySalt[0],8);assert.equal(out.data.referenceSalt[0],9);assert.deepEqual(out.data.fieldSpans.a,{start:0,end:2});assert.ok(Object.isFrozen(out.data.fieldSpans)&&Object.isFrozen(out.data.fieldSpans.a));
 out.data.authenticatedResponse.fill(0);out.data.beneficiarySalt.fill(0);out.data.referenceSalt.fill(0);
});

test('witness response/salt exact byte bounds and native backing validation',()=>{
 const p=parsers();const max={...witness(),authenticatedResponse:new Uint8Array(1048576).fill(65),fieldSpans:{a:{start:0,end:1048576}},beneficiarySalt:new Uint8Array(64),referenceSalt:new Uint8Array(64)};good(p.parseWitness(max));
 bad(p.parseWitness({...max,authenticatedResponse:new Uint8Array(1048577)}),'LIMIT_EXCEEDED');for(const size of [0,15,65])bad(p.parseWitness({...witness(),beneficiarySalt:new Uint8Array(size)}));
 for(const field of ['authenticatedResponse','beneficiarySalt','referenceSalt']){bad(p.parseWitness({...witness(),[field]:new Uint8Array(new SharedArrayBuffer(32))}));const bytes=new Uint8Array(32);structuredClone(bytes,{transfer:[bytes.buffer]});bad(p.parseWitness({...witness(),[field]:bytes}));bad(p.parseWitness({...witness(),[field]:new Proxy(new Uint8Array(32),{})}));}
 const bytes=new Uint8Array(40).fill(65),logical=bytes.subarray(2,10);Object.defineProperty(logical,'byteLength',{get(){throw Error('PRIVATE_SECRET');}});assert.equal(good(p.parseWitness({...witness(),authenticatedResponse:logical})).data.authenticatedResponse.byteLength,8);
});

test('witness strings enforce UTF8 byte rather than UTF16 bounds, reject lone surrogates and malformed responses',()=>{
 const p=parsers();good(p.parseWitness({...witness(),rawStatus:'é'.repeat(256),beneficiary:'é'.repeat(128)}));bad(p.parseWitness({...witness(),rawStatus:'é'.repeat(257)}));bad(p.parseWitness({...witness(),beneficiary:'é'.repeat(129)}));bad(p.parseWitness({...witness(),reference:'\ud800'}));
 for(const authenticatedResponse of [new Uint8Array([0xc0,0xaf]),new Uint8Array([0xed,0xa0,0x80]),enc.encode('\ufeffabc'),new Uint8Array()])bad(p.parseWitness({...witness(),authenticatedResponse}));
});

test('local half-open disjoint span convention enforces UTF8 boundaries, containment and sixteen spans',()=>{
 const p=parsers();for(const fieldSpans of [{a:{start:0,end:1}},{a:{start:1,end:2}},{a:{start:0,end:3},b:{start:2,end:4}},{a:{start:3,end:2}},{a:{start:2,end:2}},{a:{start:-1,end:2}},{a:{start:0.5,end:2}},{a:{start:0,end:9}},{a:{start:0,end:Number.MAX_SAFE_INTEGER}},{a:{start:0,end:2,verified:true}}])bad(p.parseWitness({...witness(),fieldSpans}));
 const spans=Object.fromEntries(Array.from({length:16},(_,i)=>['field-'+i,{start:i,end:i+1}]));good(p.parseWitness({...witness(),authenticatedResponse:enc.encode('a'.repeat(17)),fieldSpans:spans}));bad(p.parseWitness({...witness(),authenticatedResponse:enc.encode('a'.repeat(17)),fieldSpans:{...spans,extra:{start:16,end:17}}}),'LIMIT_EXCEEDED');
 // No invented span-name to semantic-path mapping: coverage stays explicitly false.
 flags(good(p.parseWitness({...witness(),fieldSpans:{},rawAmount:'PRIVATE_UNAUTHENTICATED_LABEL'})));
});

test('constructor local bounds only tighten, total witness budget includes all owned bytes/strings before copy',()=>{
 assert.ok(Object.isFrozen(LOCAL_DEFAULT_BOUNDS));for(const options of [{maxSaltBytes:15},{maxSaltBytes:65},{maxIdBytes:129},{maxOpaqueBytes:513},{maxOwnedWitnessBytes:LOCAL_DEFAULT_BOUNDS.maxOwnedWitnessBytes+1},{maxIdBytes:0},{enabled:true}])bad(createProofInputParsers(options));
 const input=witness();const total=input.authenticatedResponse.length+32+2+['sourcePolicyId','parserVersion','rawAmount','currency','rawStatus','rawTimestamp','beneficiary','reference'].reduce((n,key)=>n+enc.encode(input[key]).length,0);
 good(good(createProofInputParsers({maxOwnedWitnessBytes:total})).parseWitness(input));bad(good(createProofInputParsers({maxOwnedWitnessBytes:total-1})).parseWitness(input),'LIMIT_EXCEEDED');
 const bounds={maxSaltBytes:16};const p=good(createProofInputParsers(bounds));bounds.maxSaltBytes=64;bad(p.parseWitness({...witness(),referenceSalt:new Uint8Array(17)}));
});

 test('full expected statement comparison rejects all predicate substitutions without asserting verification',()=>{
 const p=parsers();flags(good(p.parseStatement(statement(),request(),statement())));
 for(const [key,value]of [['currency','EUR'],['minorUnits','2'],['currencyScale',3],['beneficiaryCommitment','other'],['referenceCommitment','other'],['transactionTimeSeconds','1'],['observedAtSeconds','1'],['status','reversed'],['responseCommitment','other'],['parserVersion','parser-other'],['verifierProfileId','verifier-other']])bad(p.parseStatement({...statement(),[key]:value},request(),statement()),'INTEGRITY_FAILURE');
});

test('integer fields reject negative zero, NaN, Infinity, floats and unsafe integers',()=>{
 const p=parsers();
 bad(p.parseStatement({...statement(),currencyScale:-0}));
 bad(p.parseWitness({...witness(),fieldSpans:{a:{start:-0,end:2}}}));
 bad(p.parseWitness({...witness(),fieldSpans:{a:{start:0,end:-0}}}));
 for(const value of [-0,NaN,Infinity,-Infinity,0.5,-1,Number.MAX_SAFE_INTEGER+1]){
  bad(p.parseStatement({...statement(),currencyScale:value}));
  bad(p.parseWitness({...witness(),fieldSpans:{a:{start:value,end:2}}}));
  bad(createProofInputParsers({maxIdBytes:value}));
  bad(createProofInputParsers({maxOwnedWitnessBytes:value}));
 }
});

test('source origin rejects port 0 while accepting canonical nondefault ports',()=>{
 const p=parsers();
 bad(p.parseSourcePolicy({...policy(),httpsOrigin:'https://bank.example:0'}));
 bad(p.parseJson('source-policy',enc.encode(JSON.stringify({...policy(),httpsOrigin:'https://bank.example:0'}))));
 bad(p.parseSourcePolicy({...policy(),httpsOrigin:'https://bank.example:08443'}));
 bad(p.parseSourcePolicy({...policy(),httpsOrigin:'https://bank.example:65536'}));
 good(p.parseSourcePolicy({...policy(),httpsOrigin:'https://bank.example:65535'}));
});

test('hostile mutated-prototype arrays, Buffers, subclasses, prototype pollution, resizable buffers, and 4-byte UTF-8 spans fail closed',()=>{
 const p=parsers();
 const mutatedArr=[];Object.setPrototypeOf(mutatedArr,Object.prototype);
 bad(p.parseRequest(mutatedArr));
 bad(p.parseWitness({...witness(),fieldSpans:mutatedArr}));
 bad(createProofInputParsers(mutatedArr));
 class SubUint8Array extends Uint8Array {}
 for(const badBytes of [Buffer.from('{"v":1}'),new SubUint8Array(32)]){
  bad(p.parseJson('request',badBytes));
  bad(p.parseWitness({...witness(),authenticatedResponse:badBytes}));
  bad(p.parseWitness({...witness(),beneficiarySalt:badBytes}));
  bad(p.parseWitness({...witness(),referenceSalt:badBytes}));
 }
 Object.defineProperty(Object.prototype,'enabled',{value:true,configurable:true});
 try{
  for(const [name,make] of methods){
   const out=good(p[name](make()));
   flags(out);
   assert.equal(Object.getOwnPropertyDescriptor(out.data,'enabled'),undefined);
  }
 }finally{delete Object.prototype.enabled;}
 const rab=new ArrayBuffer(32,{maxByteLength:64});
 new Uint8Array(rab).set(new Uint8Array(32).fill(7));
 const rabView=new Uint8Array(rab,0,16);
 const wOut=good(p.parseWitness({...witness(),beneficiarySalt:rabView}));
 rab.resize(0);
 assert.equal(wOut.data.beneficiarySalt.byteLength,16);
 assert.equal(wOut.data.beneficiarySalt[0],7);
 assert.equal(wOut.data.beneficiarySalt.buffer.resizable,false);
 const emojiBytes=enc.encode('😀a');
 good(p.parseWitness({...witness(),authenticatedResponse:emojiBytes,fieldSpans:{e:{start:0,end:4},a:{start:4,end:5}}}));
 for(const badSpan of [{start:0,end:1},{start:0,end:2},{start:0,end:3},{start:1,end:4},{start:2,end:4},{start:3,end:4}]){
  bad(p.parseWitness({...witness(),authenticatedResponse:emojiBytes,fieldSpans:{e:badSpan}}));
 }
 const trapProxy=new Proxy({},{getPrototypeOf(){throw Error('PRIVATE_SECRET');}});
 bad(p.parseRequest(request(),null));
 bad(p.parseRequest(request(),trapProxy));
 bad(p.parseSourceRecord(source(),null));
 bad(p.parseSourceRecord(source(),trapProxy));
 bad(p.parseStatement(statement(),null));
 bad(p.parseStatement(statement(),request(),null));
 bad(p.parseStatement(statement(),trapProxy));
});

test('TypedArray prototype spoofs, Proxy(Uint8Array) zero-trap rejection, Object.prototype pollution, and global tampering fail closed',()=>{
 const p=parsers();

 // 1. Non-Uint8Array TypedArrays and DataView with spoofed Uint8Array.prototype must be rejected via internal [[TypedArrayName]] slot.
 const spoof16=new Uint16Array(16).fill(0x4141);
 Object.setPrototypeOf(spoof16,Uint8Array.prototype);
 const spoof8=new Int8Array(16).fill(65);
 Object.setPrototypeOf(spoof8,Uint8Array.prototype);
 const spoofF64=new Float64Array(4);
 Object.setPrototypeOf(spoofF64,Uint8Array.prototype);
 const spoofDv=new DataView(new ArrayBuffer(16));
 Object.setPrototypeOf(spoofDv,Uint8Array.prototype);
 for(const spoofed of [spoof16,spoof8,spoofF64,spoofDv]){
  bad(p.parseJson('request',spoofed),'INVALID_INPUT');
  bad(p.parseWitness({...witness(),authenticatedResponse:spoofed}),'INVALID_INPUT');
  bad(p.parseWitness({...witness(),beneficiarySalt:spoofed}),'INVALID_INPUT');
  bad(p.parseWitness({...witness(),referenceSalt:spoofed}),'INVALID_INPUT');
 }

 // L-2: ArrayBuffer subclass and cross-realm ArrayBuffer backing a local Uint8Array must be rejected by view().
 class SubArrayBuffer extends ArrayBuffer {}
 const subAbView=new Uint8Array(new SubArrayBuffer(16));
 const crossRealmAb=vm.runInNewContext('new ArrayBuffer(16)');
 const crossRealmView=new Uint8Array(crossRealmAb);
 for(const foreignBacking of [subAbView,crossRealmView]){
  assert.throws(()=>view(foreignBacking,100));
  bad(p.parseWitness({...witness(),beneficiarySalt:foreignBacking}),'INVALID_INPUT');
 }

 // M-1: All 4 out-of-bounds resizable ArrayBuffer view geometries must be rejected by view() (never treated as valid 0-byte views).
 const oobRab=new ArrayBuffer(32,{maxByteLength:64});
 const fixedOob=new Uint8Array(oobRab,8,16);
 const trackOob=new Uint8Array(oobRab,16);
 const zeroOob=new Uint8Array(oobRab,16,0);
 const offset0Oob=new Uint8Array(oobRab,0,16);
 oobRab.resize(8);
 for(const oob of [fixedOob,trackOob,zeroOob,offset0Oob]){
  assert.throws(()=>view(oob,100));
  bad(p.parseJson('request',oob),'INVALID_INPUT');
  bad(p.parseWitness({...witness(),authenticatedResponse:oob}),'INVALID_INPUT');
 }
 // Valid 0-byte view on a non-OOB resizable ArrayBuffer still works in view().
 const validRab=new ArrayBuffer(16,{maxByteLength:32});
 assert.equal(view(new Uint8Array(validRab,8,0),100).byteLength,0);

 // 2. Active and revoked Proxy(Uint8Array) must be rejected with ZERO Proxy trap invocations (including getPrototypeOf).
 let proxyTraps=0;
 const countingHandler=new Proxy({},{get(_t,trap){return(...args)=>{proxyTraps++;return Reflect[trap](...args);};}});
 const proxiedBytes=new Proxy(new Uint8Array(16).fill(65),countingHandler);
 const revBytes=Proxy.revocable(new Uint8Array(16).fill(65),countingHandler);revBytes.revoke();
 for(const badProxy of [proxiedBytes,revBytes.proxy]){
  bad(p.parseJson('request',badProxy),'INVALID_INPUT');
  bad(p.parseWitness({...witness(),authenticatedResponse:badProxy}),'INVALID_INPUT');
  bad(p.parseWitness({...witness(),beneficiarySalt:badProxy}),'INVALID_INPUT');
  bad(p.parseWitness({...witness(),referenceSalt:badProxy}),'INVALID_INPUT');
 }
 assert.equal(proxyTraps,0,'Proxy(Uint8Array) must fail brand check with zero trap invocations');

 // 3. Detached 0-byte ArrayBuffer view fails closed cleanly.
 const ab0=new ArrayBuffer(16);
 const detachedZero=new Uint8Array(ab0,0,0);
 structuredClone(ab0,{transfer:[ab0]});
 assert.throws(()=>view(detachedZero,100));
 bad(p.parseJson('request',detachedZero),'INVALID_INPUT');
 bad(p.parseWitness({...witness(),authenticatedResponse:detachedZero}),'INVALID_INPUT');

 // H-1: Hostile Proxy throwing nested throwing-Proxy or forged CoreSchemaError must never leak uncaught exceptions or forge error codes.
 const nestedThrowProxy=new Proxy({},{getPrototypeOf(){throw new Proxy({},{getPrototypeOf(){throw new Error('PRIVATE_SECRET_LEAKED_FROM_CHECKED');}});}});
 const getterCodeErr=Object.create(CoreSchemaError.prototype);
 Object.defineProperty(getterCodeErr,'code',{get(){throw new Error('PRIVATE_SECRET_FROM_CODE_GETTER');}});
 const getterThrowProxy=new Proxy({},{getPrototypeOf(){throw getterCodeErr;}});
 const forgedTimeoutErr=Object.assign(Object.create(CoreSchemaError.prototype),{code:'TIMEOUT'});
 const forgedThrowProxy=new Proxy({},{getPrototypeOf(){throw forgedTimeoutErr;}});
 for(const hostile of [nestedThrowProxy,getterThrowProxy,forgedThrowProxy]){
  bad(p.parseRequest(hostile),'INVALID_INPUT');
  bad(p.parseStatement(hostile),'INVALID_INPUT');
  bad(p.parseRequest({...request(),binding:hostile}),'INVALID_INPUT');
  bad(p.parseStatement({...statement(),binding:hostile}),'INVALID_INPUT');
 }

 // 4. Simultaneous 8-vector Object.prototype pollution must not bypass accessor rejection or trigger setters across inputs or expected args.
 const proto=Object.prototype;
 let getterHits=0,setterHits=0;
 const getterReq=request();
 Object.defineProperty(getterReq,'termsHash',{enumerable:true,get(){getterHits++;return 'opaque-terms';}});
 const getterBindingReq=request();
 Object.defineProperty(getterBindingReq.binding,'tradeId',{enumerable:true,get(){getterHits++;return '1'.repeat(64);}});
 const getterAdv=advisory();
 Object.defineProperty(getterAdv.sourcePolicyIds,'0',{enumerable:true,get(){getterHits++;return 'source-v1';}});
 const getterWitness=witness();
 Object.defineProperty(getterWitness.fieldSpans,'a',{enumerable:true,get(){getterHits++;return {start:0,end:2};}});
 const getterOpts={};
 Object.defineProperty(getterOpts,'maxIdBytes',{enumerable:true,get(){getterHits++;return 64;}});
 const getterPolicy=policy();
 Object.defineProperty(getterPolicy,'id',{enumerable:true,get(){getterHits++;return 'source-v1';}});
 const getterStmt=statement();
 Object.defineProperty(getterStmt,'currency',{enumerable:true,get(){getterHits++;return 'USD';}});
 const prebuiltMethods=methods.map(([name,make])=>[name,make()]);
 try{
  const nullDesc=(init)=>Object.assign(Object.create(null),init);
  Object.defineProperty(proto,'0',nullDesc({configurable:true,set(){setterHits++;},get(){return undefined;}}));
  Object.defineProperty(proto,'value',nullDesc({configurable:true,writable:true,value:'polluted'}));
  Object.defineProperty(proto,'get',nullDesc({configurable:true,writable:true,value(){getterHits++;return 'polluted';}}));
  Object.defineProperty(proto,'set',nullDesc({configurable:true,writable:true,value(){setterHits++;}}));
  Object.defineProperty(proto,'enumerable',nullDesc({configurable:true,writable:true,value:true}));
  Object.defineProperty(proto,'writable',nullDesc({configurable:true,writable:true,value:true}));
  Object.defineProperty(proto,'configurable',nullDesc({configurable:true,writable:true,value:true}));
  Object.defineProperty(proto,Symbol.iterator,nullDesc({configurable:true,writable:true,value:function*(){yield 0;}}));
  bad(p.parseRequest(getterReq),'INVALID_INPUT');
  bad(p.parseRequest(request(),getterReq),'INVALID_INPUT');
  bad(p.parseRequest(getterBindingReq),'INVALID_INPUT');
  bad(p.parseSourceRecord(source(),getterPolicy),'INVALID_INPUT');
  bad(p.parseStatement(statement(),getterReq),'INVALID_INPUT');
  bad(p.parseStatement(statement(),request(),getterStmt),'INVALID_INPUT');
  bad(p.parseAdvisoryPolicy(getterAdv),'INVALID_INPUT');
  bad(p.parseWitness(getterWitness),'INVALID_INPUT');
  bad(createProofInputParsers(getterOpts),'INVALID_INPUT');
  // Legitimate inputs must still succeed with 0 setter hits.
  good(createProofInputParsers({maxIdBytes:64}));
  for(const [name,val] of prebuiltMethods)flags(good(p[name](val)));
 }finally{
  delete proto.value;
  delete proto.get;
  delete proto.set;
  delete proto.enumerable;
  delete proto.writable;
  delete proto.configurable;
  delete proto[Symbol.iterator];
  delete proto['0'];
 }
 assert.equal(getterHits,0);
 assert.equal(setterHits,0);

 // 5 (M-2 & M-3). Post-load global and Array.prototype tampering must not bypass validation, intercept witness bytes, or crash checked() error paths.
 // (Note: parseJson delegates JSON decoding to core packages/schemas, which is Tier C and outside this optional package's boundary.)
 const origU8=globalThis.Uint8Array,origURL=globalThis.URL,origReflectApply=Reflect.apply;
 const origObjIs=Object.is,origIsSafe=Number.isSafeInteger;
 const origSort=Array.prototype.sort,origReduce=Array.prototype.reduce,origMap=Array.prototype.map,origIncludes=Array.prototype.includes;
 const prebuiltWitness=witness();
 const tightParsers=good(createProofInputParsers({maxOwnedWitnessBytes:50}));
 let intercepted=false;
 try{
  globalThis.Uint8Array=class HijackedU8 {};
  globalThis.URL=class HijackedURL {};
  Reflect.apply=(...args)=>{intercepted=true;return origReflectApply(...args);};
  Object.is=()=>false;
  Number.isSafeInteger=()=>true;
  Array.prototype.sort=()=>[];
  Array.prototype.reduce=()=>-1e7;
  Array.prototype.map=()=>['bypass'];
  flags(good(p.parseSourcePolicy(policy())));
  flags(good(p.parseSourceRecord(source(),policy())));
  flags(good(p.parseWitness(prebuiltWitness)));
  // Error paths under hijacked Uint8Array must still return clean CoreResult (no uncaught TypeError).
  bad(p.parseRequest(null),'INVALID_INPUT');
  // Tampered Object.is / Number.isSafeInteger must not allow -0 or floats (tested without includes tampering so parseTradeBinding succeeds).
  flags(good(p.parseStatement(statement())));
  bad(p.parseStatement({...statement(),currencyScale:-0}),'INVALID_INPUT');
  bad(p.parseStatement({...statement(),currencyScale:0.5}),'INVALID_INPUT');
  // Tampered Array.prototype.{sort, reduce, map} must not bypass spans, budget, or advisory IDs.
  bad(p.parseWitness({...prebuiltWitness,fieldSpans:{a:{start:0,end:1},b:{start:0,end:999999}}}),'INVALID_INPUT');
  bad(tightParsers.parseWitness(prebuiltWitness),'LIMIT_EXCEEDED');
  bad(p.parseAdvisoryPolicy({...advisory(),sourcePolicyIds:[12345]}),'INVALID_INPUT');
  // Isolated Array.prototype.includes tampering must not bypass reserved ID rejection in sourcePolicy (which does not use parseTradeBinding).
  Array.prototype.includes=()=>false;
  flags(good(p.parseSourcePolicy(policy())));
  bad(p.parseSourcePolicy({...policy(),id:'constructor'}),'INVALID_INPUT');
 }finally{
  globalThis.Uint8Array=origU8;
  globalThis.URL=origURL;
  Reflect.apply=origReflectApply;
  Object.is=origObjIs;
  Number.isSafeInteger=origIsSafe;
  Array.prototype.sort=origSort;
  Array.prototype.reduce=origReduce;
  Array.prototype.map=origMap;
  Array.prototype.includes=origIncludes;
 }
 assert.equal(intercepted,false,'cached Reflect.apply must not allow post-load interception of witness bytes');

 // 6. CoreSchemaError LIMIT_EXCEEDED from TradeBinding propagates cleanly through tradeBinding() without weakening checked().
 bad(p.parseRequest({...request(),binding:{...binding(),networkId:'a'.repeat(257)}}),'LIMIT_EXCEEDED');
 bad(p.parseStatement({...statement(),binding:{...binding(),networkId:'a'.repeat(257)}}),'LIMIT_EXCEEDED');
});
