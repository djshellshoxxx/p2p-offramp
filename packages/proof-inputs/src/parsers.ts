import {parseTradeBinding} from '../../schemas/index.ts';
import type {CoreResult,TradeBinding} from '../../schemas/index.ts';
import {checked,copy,integer,json,list,record,reject,text,unverified,utf8,utf8Length,view,wipe} from './boundary.ts';
import type {AdvisoryPolicy,JsonInput,JsonInputKind,LocalBounds,ProofInputParsers,ProofRequest,ReceiptStatement,ReceiptWitness,SourcePolicy,SourceRecord} from './types.ts';
const nativeReflectApply=Reflect.apply,nativeOwnKeys=Reflect.ownKeys;
const nativeHasOwn=Object.hasOwn,nativeDefineProperty=Object.defineProperty,nativeGetPrototypeOf=Object.getPrototypeOf;
const nativeGetOwnPropertyDescriptor=Object.getOwnPropertyDescriptor,nativeCreate=Object.create,nativeFreeze=Object.freeze;
const nativeObjectProto=Object.prototype,nativeIsArray=Array.isArray,nativeValues=Object.values;
const NativeArray=Array,NativeNumber=Number,NativeURL=URL,NativeBigInt=BigInt;
const nativeArraySort=Array.prototype.sort,nativeRegExpTest=RegExp.prototype.test;
const nativeStringSplit=String.prototype.split,nativeStartsWith=String.prototype.startsWith;
const UINT_RE=/^(0|[1-9][0-9]*)$/,LABEL_RE=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,TLD_RE=/^[a-z]{2,63}$/;
const PORT_RE=/^[1-9][0-9]{0,4}$/,ID_RE=/^[a-z0-9][a-z0-9._:-]*$/,OPAQUE_RE=/^[\x21-\x7e]+$/,CURRENCY_RE=/^[A-Z]{3}$/;
export const LOCAL_DEFAULT_BOUNDS:Readonly<LocalBounds>=nativeFreeze({maxIdBytes:128,maxOpaqueBytes:512,maxSaltBytes:64,maxOwnedWitnessBytes:1_048_576+8192});
const requestKeys=['v','binding','termsHash','sourcePolicyId','statementVersion','challenge','disclosureHash'] as const;
const statementKeys=['v','binding','termsHash','sourcePolicyId','parserVersion','challenge','currency','minorUnits','currencyScale','beneficiaryCommitment','referenceCommitment','transactionTimeSeconds','observedAtSeconds','status','responseCommitment','verifierProfileId'] as const;
const witnessKeys=['v','sourcePolicyId','parserVersion','authenticatedResponse','fieldSpans','rawAmount','currency','rawStatus','rawTimestamp','beneficiary','reference','beneficiarySalt','referenceSalt'] as const;
const sourceKeys=['id','version','httpsOrigin','pathPatternId','redirects','notaryKeyId','verifierProfileId','maxResponseBytes','maxAgeSeconds'] as const;
const bindingKeys=['chain','networkId','deploymentId','tradeId'] as const;
function one(input:unknown):1{if(input!==1)return reject('UNSUPPORTED_VERSION');return 1;}
function uint(input:unknown,bits:64|128,positive=false):string{
  if(typeof input!=='string'||input.length>(bits===64?20:39)||!nativeReflectApply(nativeRegExpTest,UINT_RE,[input]))return reject();
  const number=NativeBigInt(input);if(number>=(1n<<NativeBigInt(bits))||positive&&number===0n)return reject();return input;
}
function hostname(input:unknown):string{
  const host=text(input,253),labels=nativeReflectApply(nativeStringSplit,host,['.']);
  if(labels.length<2)return reject();
  for(let i=0;i<labels.length;i++){
    const label=labels[i]!;
    if(!nativeReflectApply(nativeRegExpTest,LABEL_RE,[label])||nativeReflectApply(nativeStartsWith,label,['xn--']))return reject();
  }
  if(!nativeReflectApply(nativeRegExpTest,TLD_RE,[labels[labels.length-1]!]))return reject();
  return host;
}
function origin(input:unknown):string{
  const value=text(input,512);let url:URL;try{url=new NativeURL(value);}catch{return reject();}
  if(url.protocol!=='https:'||url.origin!==value||url.username||url.password||url.pathname!=='/'||url.search||url.hash)return reject();
  if(url.port!==''&&(!nativeReflectApply(nativeRegExpTest,PORT_RE,[url.port])||NativeNumber(url.port)>65535))return reject();
  hostname(url.hostname);return value;
}
function tradeBinding(input:unknown):TradeBinding{
  const clean=record(input,bindingKeys);
  try{return parseTradeBinding(clean);}
  catch(error){
    if(typeof error==='object'&&error!==null){
      const d=nativeGetOwnPropertyDescriptor(error,'code');
      if(d&&nativeHasOwn(d,'value')&&(d.value==='LIMIT_EXCEEDED'||d.value==='UNSUPPORTED_VERSION'))return reject(d.value);
    }
    return reject();
  }
}
function bindingEqual(a:ProofRequest['binding'],b:ProofRequest['binding']):boolean{
  return a.chain===b.chain&&a.networkId===b.networkId&&a.deploymentId===b.deploymentId&&a.tradeId===b.tradeId;
}
export function createProofInputParsers(options:unknown=undefined):CoreResult<ProofInputParsers>{return checked(()=>{
  const keys=['maxIdBytes','maxOpaqueBytes','maxSaltBytes','maxOwnedWitnessBytes'] as const;
  const config=options===undefined?nativeCreate(null) as Record<string,unknown>:record(options,[],keys);
  const take=(key:typeof keys[number]):number=>nativeHasOwn(config,key)?integer(config[key],LOCAL_DEFAULT_BOUNDS[key]):LOCAL_DEFAULT_BOUNDS[key];
  const bounds=nativeFreeze({maxIdBytes:take('maxIdBytes'),maxOpaqueBytes:take('maxOpaqueBytes'),maxSaltBytes:take('maxSaltBytes'),maxOwnedWitnessBytes:take('maxOwnedWitnessBytes')});
  if(!bounds.maxIdBytes||!bounds.maxOpaqueBytes||bounds.maxSaltBytes<16||!bounds.maxOwnedWitnessBytes)return reject();
  const id=(input:unknown):string=>{
    const value=text(input,bounds.maxIdBytes);
    if(!nativeReflectApply(nativeRegExpTest,ID_RE,[value])||value==='__proto__'||value==='constructor'||value==='prototype')return reject();
    return value;
  };
  // These are opaque draft values, NOT selected hash/challenge/commitment encodings.
  const opaque=(input:unknown):string=>{const value=text(input,bounds.maxOpaqueBytes);if(!nativeReflectApply(nativeRegExpTest,OPAQUE_RE,[value]))return reject();return value;};
  const request=(input:unknown):ProofRequest=>{const r=record(input,requestKeys);return nativeFreeze({v:one(r.v),binding:tradeBinding(r.binding),termsHash:opaque(r.termsHash),sourcePolicyId:id(r.sourcePolicyId),statementVersion:one(r.statementVersion),challenge:opaque(r.challenge),disclosureHash:opaque(r.disclosureHash)});};
  const sameRequest=(a:ProofRequest,b:ProofRequest):void=>{
    if(!bindingEqual(a.binding,b.binding)||a.termsHash!==b.termsHash||a.sourcePolicyId!==b.sourcePolicyId||a.challenge!==b.challenge||a.disclosureHash!==b.disclosureHash)return reject('INTEGRITY_FAILURE');
  };
  const sourcePolicy=(input:unknown):SourcePolicy=>{const r=record(input,sourceKeys);
    if(r.redirects!=='reject'||r.maxResponseBytes!==1048576||r.maxAgeSeconds!==300)return reject();
    return nativeFreeze({id:id(r.id),version:one(r.version),httpsOrigin:origin(r.httpsOrigin),pathPatternId:id(r.pathPatternId),redirects:'reject',notaryKeyId:id(r.notaryKeyId),verifierProfileId:id(r.verifierProfileId),maxResponseBytes:1048576,maxAgeSeconds:300});
  };
  const sourceRecord=(input:unknown):SourceRecord=>{const r=record(input,['policyId','hostname','responseCommitment','observedAtSeconds','attestationHash']);return nativeFreeze({policyId:id(r.policyId),hostname:hostname(r.hostname),responseCommitment:opaque(r.responseCommitment),observedAtSeconds:uint(r.observedAtSeconds,64),attestationHash:opaque(r.attestationHash)});};
  const statement=(input:unknown):ReceiptStatement=>{const r=record(input,statementKeys);
    const currency=text(r.currency,3);if(!nativeReflectApply(nativeRegExpTest,CURRENCY_RE,[currency]))return reject();
    if(r.status!=='initiated'&&r.status!=='pending'&&r.status!=='posted'&&r.status!=='reversed'&&r.status!=='unknown')return reject();
    return nativeFreeze({v:one(r.v),binding:tradeBinding(r.binding),termsHash:opaque(r.termsHash),sourcePolicyId:id(r.sourcePolicyId),parserVersion:id(r.parserVersion),challenge:opaque(r.challenge),currency,minorUnits:uint(r.minorUnits,128,true),currencyScale:integer(r.currencyScale,6),beneficiaryCommitment:opaque(r.beneficiaryCommitment),referenceCommitment:opaque(r.referenceCommitment),transactionTimeSeconds:uint(r.transactionTimeSeconds,64),observedAtSeconds:uint(r.observedAtSeconds,64),status:r.status,responseCommitment:opaque(r.responseCommitment),verifierProfileId:id(r.verifierProfileId)});
  };
  const advisory=(input:unknown):AdvisoryPolicy=>{const r=record(input,['mode','termsHash','sourcePolicyIds','maxAgeSeconds','autoRelease','retention']);
    if(r.mode!=='advisory'||r.maxAgeSeconds!==300||r.autoRelease!==false||r.retention!=='discard-after-session'&&r.retention!=='encrypted-user-retained')return reject();
    const rawIds=list(r.sourcePolicyIds,16),ids:string[]=new NativeArray<string>(rawIds.length),seen:Record<string,true>=nativeCreate(null);
    for(let i=0;i<rawIds.length;i++){
      const item=id(rawIds[i]);
      if(seen[item])return reject();
      seen[item]=true;
      const desc=nativeCreate(null) as PropertyDescriptor;desc.value=item;desc.enumerable=true;desc.writable=true;desc.configurable=true;
      nativeDefineProperty(ids,i,desc);
    }
    return nativeFreeze({mode:'advisory',termsHash:opaque(r.termsHash),sourcePolicyIds:nativeFreeze(ids),maxAgeSeconds:300,autoRelease:false,retention:r.retention});
  };
  const witness=(input:unknown):ReceiptWitness=>{
    const r=record(input,witnessKeys),v=one(r.v),sourcePolicyId=id(r.sourcePolicyId),parserVersion=id(r.parserVersion);
    const rawAmount=text(r.rawAmount,512),currency=text(r.currency,512),rawStatus=text(r.rawStatus,512),rawTimestamp=text(r.rawTimestamp,512),beneficiary=text(r.beneficiary,256),reference=text(r.reference,256);
    const spanInput=r.fieldSpans;
    if(typeof spanInput!=='object'||spanInput===null||nativeIsArray(spanInput))return reject();
    const spanProto=nativeGetPrototypeOf(spanInput);if(spanProto!==nativeObjectProto&&spanProto!==null)return reject();
    const spanKeys=nativeOwnKeys(spanInput);if(spanKeys.length>16)return reject('LIMIT_EXCEEDED');
    const fieldSpans:Record<string,Readonly<{start:number;end:number}>>=nativeCreate(null);let idBytes=0;
    for(let i=0;i<spanKeys.length;i++){
      const name=id(spanKeys[i]),d=nativeGetOwnPropertyDescriptor(spanInput,name);if(!d||!d.enumerable||!nativeHasOwn(d,'value'))return reject();
      const s=record(d.value,['start','end']),start=integer(s.start,1048576),end=integer(s.end,1048576);if(start>=end)return reject();
      fieldSpans[name]=nativeFreeze({start,end});idBytes+=utf8Length(name);
    }
    // All foreign reflection is complete before borrowing buffers or copying any owned bytes.
    const response=view(r.authenticatedResponse,1048576),beneficiaryBytes=view(r.beneficiarySalt,bounds.maxSaltBytes),referenceBytes=view(r.referenceSalt,bounds.maxSaltBytes);
    if(!response.byteLength||beneficiaryBytes.byteLength<16||referenceBytes.byteLength<16)return reject();
    const total=response.byteLength+beneficiaryBytes.byteLength+referenceBytes.byteLength+idBytes+
      utf8Length(sourcePolicyId)+utf8Length(parserVersion)+utf8Length(rawAmount)+utf8Length(currency)+
      utf8Length(rawStatus)+utf8Length(rawTimestamp)+utf8Length(beneficiary)+utf8Length(reference);
    if(total>bounds.maxOwnedWitnessBytes)return reject('LIMIT_EXCEEDED');
    utf8(response);let previousEnd=0;
    const spans=nativeValues(fieldSpans);
    nativeReflectApply(nativeArraySort,spans,[(a:Readonly<{start:number;end:number}>,b:Readonly<{start:number;end:number}>)=>a.start-b.start]);
    for(let i=0;i<spans.length;i++){
      const span=spans[i]!;
      if(span.end>response.byteLength||span.start<previousEnd||span.start>0&&(response[span.start]!&192)===128||span.end<response.byteLength&&(response[span.end]!&192)===128)return reject();
      previousEnd=span.end;
    }
    let ownedResponse:Uint8Array<ArrayBuffer>|undefined,ownedBeneficiary:Uint8Array<ArrayBuffer>|undefined,ownedReference:Uint8Array<ArrayBuffer>|undefined;
    try{ownedResponse=copy(response);ownedBeneficiary=copy(beneficiaryBytes);ownedReference=copy(referenceBytes);
      return nativeFreeze({v,sourcePolicyId,parserVersion,authenticatedResponse:ownedResponse,fieldSpans:nativeFreeze(fieldSpans),rawAmount,currency,rawStatus,rawTimestamp,beneficiary,reference,beneficiarySalt:ownedBeneficiary,referenceSalt:ownedReference});
    }catch(error){wipe(ownedResponse);wipe(ownedBeneficiary);wipe(ownedReference);throw error;}
  };
  const empty=nativeFreeze([]) as readonly never[];
  const parsers:ProofInputParsers=nativeFreeze({localBounds:bounds,catalogs:nativeFreeze({sources:empty,parsers:empty,verifiers:empty,rails:empty}),
    parseRequest(input:unknown,expected?:unknown){return checked(()=>{const parsed=request(input);if(expected!==undefined)sameRequest(parsed,request(expected));return unverified(parsed);});},
    parseWitness(input:unknown){return checked(()=>unverified(witness(input)));},
    parseSourcePolicy(input:unknown){return checked(()=>unverified(sourcePolicy(input)));},
    parseSourceRecord(input:unknown,expectedPolicy?:unknown){return checked(()=>{const parsed=sourceRecord(input);if(expectedPolicy!==undefined){const policy=sourcePolicy(expectedPolicy);if(parsed.policyId!==policy.id||parsed.hostname!==new NativeURL(policy.httpsOrigin).hostname)return reject('INTEGRITY_FAILURE');}return unverified(parsed);});},
    parseStatement(input:unknown,expectedRequest?:unknown,expectedStatement?:unknown){return checked(()=>{const parsed=statement(input);if(expectedRequest!==undefined){const expected=request(expectedRequest);if(!bindingEqual(parsed.binding,expected.binding)||parsed.termsHash!==expected.termsHash||parsed.sourcePolicyId!==expected.sourcePolicyId||parsed.challenge!==expected.challenge)return reject('INTEGRITY_FAILURE');}
      if(expectedStatement!==undefined){const expected=statement(expectedStatement);for(let i=0;i<statementKeys.length;i++){const key=statementKeys[i]!;if(key==='binding'?!bindingEqual(parsed.binding,expected.binding):parsed[key]!==expected[key])return reject('INTEGRITY_FAILURE');}}
      return unverified(parsed);});},
    parseAdvisoryPolicy(input:unknown){return checked(()=>unverified(advisory(input)));},
    parseJson(kind:JsonInputKind,bytes:unknown){return checked(()=>{const raw=json(bytes);let data:JsonInput;
      switch(kind){case'request':data=request(raw);break;case'source-policy':data=sourcePolicy(raw);break;case'source-record':data=sourceRecord(raw);break;case'statement':data=statement(raw);break;case'advisory-policy':data=advisory(raw);break;default:return reject();}
      return unverified(data);});},
  });return parsers;
});}
