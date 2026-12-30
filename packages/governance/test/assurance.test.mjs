import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,realpath,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve,sep} from 'node:path';
import {isOwned,MANIFEST_FORMAT,COMMIT_PATTERN}from'../../../scripts/governance/evidence.mjs';
import {validateRoleFacts,validateJurisdictionAssessment,validateJurisdictionMatrix,validateAttackCase,validateIncidentRecord,diffRoleFacts,buildAssuranceReviewPacket} from '../index.ts';
const hash='a'.repeat(64),path='docs/execution/assurance/README.md';
const facts=()=>({version:1,id:'synthetic-publisher',role:'publisher',controlsSpendingKeys:false,canRedirectEscrow:false,canChangeExistingTerms:false,handlesFiat:false,holdsPhysicalCash:false,receivesFees:false,setsCounterpartyTerms:false,selectsCounterparties:false,deploymentIds:[],jurisdictionsClaimed:[],evidencePaths:[path],revision:1});
const source=()=>({url:'https://example.invalid/public-synthetic-source',title:'Synthetic public fixture only',retrievedAt:'2026-11-02',effectiveDate:null,sourceDigest:hash});
const assessment=()=>({version:1,jurisdiction:'SYNTHETIC',roleAssessmentId:'synthetic-publisher',activity:'software-publication',operationProfile:'local-only',requirementClass:'privacy',sources:[source()],status:'approved-profile',reviewer:'Synthetic claimed reviewer',rationalePath:path,reviewedAt:'2026-11-01',nextReviewAt:'2026-12-01'});
const attack=()=>({id:'C-01',capability:'local-reference',preconditions:['Public synthetic fixture'],invariant:'No authority is granted.',fixturePaths:[path],evidencePaths:[path],status:'specified',rationale:'A source mapping is not attack coverage or execution evidence.'});
const incident=()=>({incidentId:'a'.repeat(32),severity:'low',reportedAt:'2026-11-02T00:00:00Z',affectedManifestDigests:[],affectedDeploymentIds:[],impact:'Synthetic fixture only; no actual incident.',hypothesis:'No operational claim.',containment:'No action performed.',recovery:'Local checklist only.',reviewer:null,status:'detected',advisoryDigest:null});
const good=r=>{assert.equal(r.ok,true,JSON.stringify(r));return r.value;};
const bad=(r,code='INVALID_INPUT')=>{assert.equal(r.ok,false);assert.equal(r.error.code,code);assert.doesNotMatch(JSON.stringify(r),/PRIVATE|password|stack/);};
test('complete exact role facts detach claims; unknown facts never default false',()=>{
 const raw=facts(),r=good(validateRoleFacts(raw));raw.deploymentIds.push('changed');assert.equal(r.deploymentIds.length,0);assert.ok(Object.isFrozen(r)&&Object.isFrozen(r.evidencePaths));
 for(const patch of [{controlsSpendingKeys:null},{receivesFees:undefined},{role:'licensed-exempt'},{revision:1.5},{revision:Number.MAX_SAFE_INTEGER+1},{evidencePaths:[]},{evidencePaths:['../private']},{jurisdictionsClaimed:Array.from({length:33},(_,i)=>`scope-${i}`)}])bad(validateRoleFacts({...facts(),...patch}),patch.jurisdictionsClaimed?'LIMIT_EXCEEDED':'INVALID_INPUT');
 bad(validateRoleFacts({...facts(),version:2}),'UNSUPPORTED_VERSION');bad(validateRoleFacts({...facts(),license:'approved'}));
});
test('descriptors, duplicate arrays and hostile proxies have fixed errors and never execute getters',()=>{
 let touched=0;const raw=facts();Object.defineProperty(raw,'handlesFiat',{enumerable:true,get(){touched++;throw Error('PRIVATE');}});bad(validateRoleFacts(raw));assert.equal(touched,0);
 bad(validateRoleFacts({...facts(),evidencePaths:[path,path]}));bad(validateRoleFacts(new Proxy(facts(),{getPrototypeOf(){throw new Proxy({},{getPrototypeOf(){throw Error('PRIVATE');}});}})));
 const sparse=[];sparse.length=1;bad(validateRoleFacts({...facts(),deploymentIds:sparse}));
});
test('jurisdiction sources, exact dates, review bounds and matrix identities remain checked claims',()=>{
 good(validateJurisdictionAssessment(assessment()));good(validateJurisdictionMatrix([]));
 for(const patch of [{reviewer:null},{sources:[]},{reviewedAt:'2026-02-30'},{nextReviewAt:'2027-02-01'},{nextReviewAt:'2026-11-01'},{jurisdiction:''}])bad(validateJurisdictionAssessment({...assessment(),...patch}));
 for(const url of ['http://example.invalid/','https://name:password@example.invalid/','file:///tmp/private'])bad(validateJurisdictionAssessment({...assessment(),sources:[{...source(),url}]}));
 bad(validateJurisdictionAssessment({...assessment(),sources:[source(),source()]}));bad(validateJurisdictionMatrix([assessment(),assessment()]));
 bad(validateJurisdictionMatrix(Array(257).fill(assessment())),'LIMIT_EXCEEDED');
 good(validateJurisdictionAssessment({...assessment(),status:'unassessed',sources:[],reviewer:null,rationalePath:null,reviewedAt:null,nextReviewAt:null}));
});
test('role revisions expose operational changes without legal classification',()=>{
 const next={...facts(),revision:2,holdsPhysicalCash:true,receivesFees:true};const diff=good(diffRoleFacts(facts(),next));assert.deepEqual(diff.changedFields,['holdsPhysicalCash','receivesFees']);assert.equal(diff.requiresAssessmentReview,true);assert.equal(diff.legalAuthorization,false);
 assert.equal(good(diffRoleFacts(facts(),{...facts(),revision:2})).invalidatesAssessmentBindings,true);assert.equal(good(diffRoleFacts(facts(),{...facts(),revision:2})).requiresAssessmentReview,true);bad(diffRoleFacts(facts(),facts()));bad(diffRoleFacts(facts(),{...next,id:'other'}));
});
test('attack and incident status/reviewer labels confer no privileges or authenticated provenance',()=>{
 good(validateAttackCase(attack()));good(validateIncidentRecord(incident()));
 bad(validateAttackCase({...attack(),status:'verified',fixturePaths:[]}));bad(validateAttackCase({...attack(),rationale:''}));bad(validateIncidentRecord({...incident(),severity:'approved'}));bad(validateIncidentRecord({...incident(),incidentId:'trade-derived-id'}));bad(validateIncidentRecord({...incident(),reportedAt:'2026-11-02T24:00:00Z'}));bad(validateIncidentRecord({...incident(),affectedManifestDigests:[hash,hash]}));
 const r=good(buildAssuranceReviewPacket({roles:[facts()],assessments:[assessment()],attacks:[attack()],incidents:[{...incident(),status:'closed',reviewer:'Claim only'}],asOf:'2026-11-02'}));
 for(const k of ['legalAuthorization','releaseAuthorization','custodyAuthorization','evidenceIntegrityVerified'])assert.equal(r[k],false);assert.equal(r.assessmentClaims[0].statusClaim,'approved-profile');assert.equal(r.assessmentClaims[0].reviewFreshness,'within-claimed-window');
 assert.equal(good(buildAssuranceReviewPacket({roles:[facts()],assessments:[],attacks:[],incidents:[],asOf:'2026-11-02'})).jurisdictions[0].state,'unassessed');
 assert.equal(good(buildAssuranceReviewPacket({roles:[facts()],assessments:[assessment()],attacks:[],incidents:[],asOf:'2026-12-01'})).assessmentClaims[0].reviewFreshness,'stale');
 bad(buildAssuranceReviewPacket({roles:[],assessments:[assessment()],attacks:[],incidents:[],asOf:'2026-11-02'}));bad(buildAssuranceReviewPacket({roles:[facts(),facts()],assessments:[],attacks:[],incidents:[],asOf:'2026-11-02'}));
});
test('review claims retain the full matrix identity and required descriptions cannot be blank',()=>{
 const first={...assessment(),operationProfile:'profile-a'},second={...assessment(),activity:'fiat-processing',operationProfile:'profile-b',requirementClass:'financial-services',status:'unsupported'};
 const claims=good(buildAssuranceReviewPacket({roles:[facts()],assessments:[first,second],attacks:[],incidents:[],asOf:'2026-11-02'})).assessmentClaims;
 assert.deepEqual(claims.map(c=>[c.roleAssessmentId,c.jurisdiction,c.activity,c.operationProfile,c.requirementClass]),[[first.roleAssessmentId,first.jurisdiction,first.activity,first.operationProfile,first.requirementClass],[second.roleAssessmentId,second.jurisdiction,second.activity,second.operationProfile,second.requirementClass]]);
 bad(validateAttackCase({...attack(),status:'not-applicable',rationale:'   '}));bad(validateJurisdictionAssessment({...assessment(),reviewer:'   '}));bad(validateIncidentRecord({...incident(),impact:'\u00a0'}));
});
test('public source packet has exact current evidence bytes and explicitly unassessed jurisdiction intake',async()=>{
 const root=await realpath(new URL('../../../',import.meta.url)),base=resolve(root,'docs/execution/assurance');
 const manifest=JSON.parse(await readFile(resolve(base,'evidence-manifest.json')));assert.equal(manifest.format,MANIFEST_FORMAT);assert.match(manifest.sourceCommit,COMMIT_PATTERN);assert.ok(manifest.files.length>5&&manifest.files.length<=64);
 const seen=new Set();for(const row of manifest.files){assert.match(row.path,/^[A-Za-z0-9_./-]+$/);assert.ok(!row.path.split('/').includes('..'));assert.ok(!seen.has(row.path));seen.add(row.path);assert.match(row.sha256,/^[0-9a-f]{64}$/);
  // Structure, containment and size need no git. Only rows this packet owns are hashed against the working tree; other rows bind
  // sourceCommit bytes (checked by check:governance with history) and may drift without failing this test.
  const owned=isOwned(row.path);let target;try{target=await realpath(resolve(root,row.path));}catch(error){if(owned)throw error;continue;}
  assert.ok(target.startsWith(root+sep));assert.equal((await stat(target)).isFile(),true);assert.ok((await stat(target)).size<=2*1024*1024);
  if(owned)assert.equal(createHash('sha256').update(await readFile(target)).digest('hex'),row.sha256,row.path);}
 const roles=JSON.parse(await readFile(resolve(base,'role-facts.json'))),assessments=JSON.parse(await readFile(resolve(base,'jurisdiction-matrix.json'))),attacks=JSON.parse(await readFile(resolve(base,'attack-cases.json')));assert.deepEqual(roles,[]);assert.deepEqual(assessments,[]);for(const a of attacks)good(validateAttackCase(a));assert.ok(attacks.every(a=>a.status==='specified'));assert.equal(good(buildAssuranceReviewPacket({roles,assessments,attacks,incidents:[],asOf:'2026-11-02'})).intakeState,'unassessed');
 const contract=await readFile(resolve(root,'contracts/evm/test/BasicEscrow.t.sol'),'utf8');for(const selector of ['test_reentrancy_buyerReentersRefundDuringReleasePush','test_reentrancy_sellerReentersReleaseDuringRefundPush','test_reentrancy_callbackTokenDuringPayoutBlocked','test_fund_rejectsSellerNonceReuseAcrossOrders','test_tradeId_isDeploymentAndChainBound','test_fundToken_rejectsFeeOnTransfer','test_reentrancy_callbackTokenDuringFundingBlocked','test_refund_atDeadlineByStrangerPaysSellerOnly','test_release_rejectsAtDeadline'])assert.ok(contract.includes('function '+selector+'('),selector);
});
test('proxies, non-enumerable properties, and prototype tampering are refused without trap execution or value leaks',()=>{
 let proxyTraps=0;
 const objectProxy=new Proxy(facts(),{
  getOwnPropertyDescriptor(target,key){proxyTraps++;return Reflect.getOwnPropertyDescriptor(target,key);},
  ownKeys(target){proxyTraps++;return Reflect.ownKeys(target);},
 });
 bad(validateRoleFacts(objectProxy));
 assert.equal(proxyTraps,0,'object Proxy must be rejected before ownKeys/getOwnPropertyDescriptor traps execute');

 let arrayTraps=0;
 const arrayProxy=new Proxy([path],{
  getOwnPropertyDescriptor(target,key){arrayTraps++;return Reflect.getOwnPropertyDescriptor(target,key);},
  ownKeys(target){arrayTraps++;return Reflect.ownKeys(target);},
 });
 bad(validateRoleFacts({...facts(),evidencePaths:arrayProxy}));
 assert.equal(arrayTraps,0,'array Proxy must be rejected before traps execute');

 const nonEnum=facts();
 Object.defineProperty(nonEnum,'handlesFiat',{value:false,enumerable:false,writable:true,configurable:true});
 bad(validateRoleFacts(nonEnum));

 // Prototype pollution / intrinsic tampering must not break validation, dedup, date parsing, or leak parsed array elements.
 const leaked=[];
 const origArrayPush=Array.prototype.push,origArrayMap=Array.prototype.map,origArraySome=Array.prototype.some,origArrayFilter=Array.prototype.filter,origArrayIncludes=Array.prototype.includes;
 const origJsonStringify=JSON.stringify,origDateParse=Date.parse,origDateToIso=Date.prototype.toISOString,origSetHas=Set.prototype.has,origSplit=String.prototype.split;
 Object.defineProperty(Array.prototype,'0',{configurable:true,set(v){leaked.push(v);},get(){return undefined;}});
 Array.prototype.push=function(){throw new Error('TAMPERED_PUSH');};
 Array.prototype.map=function(){throw new Error('TAMPERED_MAP');};
 Array.prototype.some=function(){throw new Error('TAMPERED_SOME');};
 Array.prototype.filter=function(){throw new Error('TAMPERED_FILTER');};
 Array.prototype.includes=function(){throw new Error('TAMPERED_INCLUDES');};
 JSON.stringify=()=>{throw new Error('TAMPERED_JSON');};
 Date.parse=()=>Number.NaN;
 Date.prototype.toISOString=()=>{throw new Error('TAMPERED_DATE');};
 Set.prototype.has=()=>{throw new Error('TAMPERED_SET');};
 String.prototype.split=()=>{throw new Error('TAMPERED_SPLIT');};
 try{
  const checked=validateRoleFacts(facts());
  assert.equal(checked.ok,true);
  assert.equal(checked.value.evidencePaths[0],path);
  const diff=diffRoleFacts(facts(),{...facts(),revision:2,receivesFees:true,evidencePaths:[path,'docs/execution/assurance/attack-cases.json']});
  assert.equal(diff.ok,true);
  assert.equal(diff.value.changedFields.length,2);
  assert.equal(diff.value.changedFields[0],'receivesFees');
  assert.equal(diff.value.changedFields[1],'evidencePaths');
  const packet=buildAssuranceReviewPacket({roles:[facts()],assessments:[assessment()],attacks:[attack()],incidents:[incident()],asOf:'2026-11-02'});
  assert.equal(packet.ok,true);
  assert.equal(packet.value.assessmentClaims[0].reviewFreshness,'within-claimed-window');
  const dupMatrix=validateJurisdictionMatrix([assessment(),assessment()]);
  assert.equal(dupMatrix.ok,false);
  assert.equal(leaked.length,0,'Array.prototype[0] setter must never observe parsed elements');
 }finally{
  delete Array.prototype['0'];
  Array.prototype.push=origArrayPush;Array.prototype.map=origArrayMap;Array.prototype.some=origArraySome;Array.prototype.filter=origArrayFilter;Array.prototype.includes=origArrayIncludes;
  JSON.stringify=origJsonStringify;Date.parse=origDateParse;Date.prototype.toISOString=origDateToIso;Set.prototype.has=origSetHas;String.prototype.split=origSplit;
 }
});
test('source URL validation blocks whitespace, backslashes, fragments, empty userinfo, malformed schemes, and canonical duplicates',()=>{
 for(const badUrl of [
  ' https://example.invalid/public-synthetic-source',
  'https://example.invalid/public-synthetic-source ',
  'https://example.invalid/public synthetic',
  'https://example.invalid\\public-synthetic-source',
  'https://example.invalid/public-synthetic-source#',
  'https://example.invalid/public-synthetic-source#frag',
  'https://@example.invalid/public-synthetic-source',
  'https://:@example.invalid/public-synthetic-source',
  'https:///public-synthetic-source',
  'https:example.invalid/public-synthetic-source',
  'HTTPS://example.invalid/public-synthetic-source',
 ])bad(validateJurisdictionAssessment({...assessment(),sources:[{...source(),url:badUrl}]}));
 // Valid '@' inside path or query remains permitted.
 good(validateJurisdictionAssessment({...assessment(),sources:[{...source(),url:'https://example.invalid/@regulator/notice?ref=a@b'}]}));
 // Canonical URL duplicates must be refused even when casing, default port, trailing slash, or dot-segments differ.
 for(const dupUrl of [
  'https://EXAMPLE.INVALID/public-synthetic-source',
  'https://example.invalid:443/public-synthetic-source',
  'https://example.invalid/dir/../public-synthetic-source',
 ])bad(validateJurisdictionAssessment({...assessment(),sources:[source(),{...source(),url:dupUrl}]}));
 bad(validateJurisdictionAssessment({...assessment(),sources:[{...source(),url:'https://example.invalid'},{...source(),url:'https://example.invalid/'}]}));
});
test('text guards reject invisible format/separator/noncharacter spoofing and report LIMIT_EXCEEDED for over-limit strings',()=>{
 for(const spoof of ['\u200B','\u200C','\u200D','\u2060','\u180E','\uFEFF','a\u2028b','a\u2029b','\uFEFFReviewer','a\uFDD0b','a\uFFFDb']){
  bad(validateJurisdictionAssessment({...assessment(),reviewer:spoof}));
  bad(validateAttackCase({...attack(),rationale:spoof}));
 }
 bad(validateAttackCase({...attack(),rationale:'a'.repeat(2049)}),'LIMIT_EXCEEDED');
 // Multi-byte UTF-8 overflow (683 * 3 = 2049 bytes > 2048 bytes while code-unit length 683 <= 2048).
 bad(validateAttackCase({...attack(),rationale:'\u20ac'.repeat(683)}),'LIMIT_EXCEEDED');
 bad(validateJurisdictionAssessment({...assessment(),reviewer:'r'.repeat(129)}),'LIMIT_EXCEEDED');
 bad(validateRoleFacts({...facts(),evidencePaths:['a/'.repeat(257)+'x']}),'LIMIT_EXCEEDED');
});
test('forward-incompatible versions return UNSUPPORTED_VERSION without executing getters, and contradictory review/closure states fail closed',()=>{
 bad(validateRoleFacts({version:2,id:'future-role',newV2Field:true}),'UNSUPPORTED_VERSION');
 bad(validateJurisdictionAssessment({version:2,jurisdiction:'SYNTHETIC',newV2Field:true}),'UNSUPPORTED_VERSION');
 let v2Reads=0;
 const hostileV2={version:2};
 Object.defineProperty(hostileV2,'trap',{enumerable:true,get(){v2Reads++;throw Error('PRIVATE');}});
 bad(validateRoleFacts(hostileV2),'INVALID_INPUT');
 assert.equal(v2Reads,0);
 // Contradictory assessment review states: reviewedAt without reviewer, or unassessed with review dates.
 bad(validateJurisdictionAssessment({...assessment(),status:'needs-review',reviewer:null,reviewedAt:'2026-11-01',nextReviewAt:'2026-12-01'}));
 bad(validateJurisdictionAssessment({...assessment(),status:'unassessed',sources:[],reviewer:null,rationalePath:null,reviewedAt:'2026-11-01',nextReviewAt:null}));
 bad(validateJurisdictionAssessment({...assessment(),status:'unassessed',sources:[],reviewer:'Claimed',rationalePath:null,reviewedAt:'2026-11-01',nextReviewAt:'2026-12-01'}));
 // Contradictory incident closure/review without reviewer.
 bad(validateIncidentRecord({...incident(),status:'reviewed',reviewer:null}));
 bad(validateIncidentRecord({...incident(),status:'closed',reviewer:null}));
 // Leap year calendar math verification (2024 & 2000 valid; 2100 & 2026 Feb 29 invalid; 90-day boundary exact).
 good(validateIncidentRecord({...incident(),reportedAt:'2024-02-29T23:59:59.999Z'}));
 good(validateIncidentRecord({...incident(),reportedAt:'2000-02-29'}));
 bad(validateIncidentRecord({...incident(),reportedAt:'2100-02-29'}));
 bad(validateIncidentRecord({...incident(),reportedAt:'2026-02-29'}));
 good(validateJurisdictionAssessment({...assessment(),reviewedAt:'2026-01-01',nextReviewAt:'2026-04-01'})); // exact 90 days
 bad(validateJurisdictionAssessment({...assessment(),reviewedAt:'2026-01-01',nextReviewAt:'2026-04-01T00:00:00.001Z'})); // 90 days + 1ms
});
test('Round 1 audit regressions: RegExp.exec, Object.prototype.{value,get}, Uint8Array.length, global String, -0, revoked proxies, and Unicode tags/noncharacters',()=>{
 // M3: negative zero must be rejected in integer fields.
 bad(validateRoleFacts({...facts(),revision:-0}));
 // L1: revoked object and array proxies fail closed cleanly.
 const revObj=Proxy.revocable(facts(),{});revObj.revoke();
 bad(validateRoleFacts(revObj.proxy));
 const revArr=Proxy.revocable([path],{});revArr.revoke();
 bad(validateRoleFacts({...facts(),evidencePaths:revArr.proxy}));
 // L2: additional invisible/filler/tag/supplementary-noncharacter code points must be refused.
 for(const extra of ['\u00ad','\u034f','\u115f','\u1160','\u206a','\u3164','\uffa0','\u{e0020}','a\u{1fffe}b','a\u{10ffff}b']){
  bad(validateAttackCase({...attack(),rationale:extra}));
 }
 // H1: tampering RegExp.prototype.exec must not bypass regex guards.
 const origExec=RegExp.prototype.exec;
 RegExp.prototype.exec=function(){return this.source.includes('0000')||this.source.includes('\\.{1,2}')||this.source.includes('\\s')?null:['ok'];};
 try{
  bad(validateAttackCase({...attack(),rationale:'bad\u0000\u202ebad'}));
  bad(validateRoleFacts({...facts(),id:'evil!!',evidencePaths:['../../etc/passwd']}));
  bad(validateJurisdictionAssessment({...assessment(),sources:[{...source(),url:'https://example.invalid/a b'}]}));
  bad(validateJurisdictionAssessment({...assessment(),sources:[{...source(),url:'https://example.invalid\\a'}]}));
 }finally{
  RegExp.prototype.exec=origExec;
 }
 // H2: Object.prototype.value pollution must not turn accessors into accepted data properties.
 const getterObj=facts();
 Object.defineProperty(getterObj,'handlesFiat',{enumerable:true,get(){return true;}});
 const getterArr=[path];
 Object.defineProperty(getterArr,'0',{enumerable:true,get(){return '../evil';}});
 Object.defineProperty(Object.prototype,'value',{configurable:true,writable:true,value:false});
 try{
  bad(validateRoleFacts(getterObj));
  Object.prototype.value=path;
  bad(validateRoleFacts({...facts(),evidencePaths:getterArr}));
 }finally{
  delete Object.prototype.value;
 }
 // M1: Object.prototype.get/set pollution must not trigger getters or break null-prototype data descriptors.
 let protoGetHits=0;
 Object.defineProperty(Object.prototype,'get',{configurable:true,get(){protoGetHits++;return()=>{};}});
 try{
  const checked=validateRoleFacts(facts());
  assert.equal(checked.ok,true);
  assert.equal(protoGetHits,0);
 }finally{
  delete Object.prototype.get;
 }
 // M2: Uint8Array.prototype.length tampering must not bypass UTF-8 byte caps.
 const origUint8Len=Object.getOwnPropertyDescriptor(Uint8Array.prototype,'length');
 Object.defineProperty(Uint8Array.prototype,'length',{configurable:true,get(){return 0;}});
 try{
  bad(validateAttackCase({...attack(),rationale:'\u20ac'.repeat(2048)}),'LIMIT_EXCEEDED');
 }finally{
  if(origUint8Len)Object.defineProperty(Uint8Array.prototype,'length',origUint8Len);
  else delete Uint8Array.prototype.length;
 }
 // M4: global String tampering must not break list descriptor indexing.
 const origGlobalString=globalThis.String;
 globalThis.String=()=>'999';
 try{
  const checked=validateRoleFacts(facts());
  assert.equal(checked.ok,true);
  assert.equal(checked.value.evidencePaths[0],path);
 }finally{
  globalThis.String=origGlobalString;
 }
});


