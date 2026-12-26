/** Explicit local EIP-1271 read verification, never an EOA fallback or durable acceptance authority. */
import {createCoreError,createOperationId,type CoreResult,type CoreErrorCode,type RegistryService} from '../../domain/index.ts';
import {intentData} from '../../schemas/index.ts';
import {snapshotEvmDomain,snapshotEvmTerms,evmTermsHash,keccak256,type EvmDomainInput,type EvmTermsInput} from './evm-terms.ts';
import type {Eip1193Request} from './evm-submit.ts';
export const ERC1271_MAGIC_VALUE='0x1626ba7e';
export const ERC1271_MAGIC_WORD=`${ERC1271_MAGIC_VALUE}${'0'.repeat(56)}`;
export const EIP7702_DELEGATION_PREFIX='0xef0100';
export const ERC6492_MAGIC_SUFFIX='6492'.repeat(16);
export const CONTRACT_ACCEPTANCE_LIMITS=Object.freeze({signatureBytes:2048,runtimeBytes:24576,gas:100000,pending:2,timeoutMs:10000,maxAnchorAgeSeconds:900,maxAnchorFutureSeconds:300});
export interface ContractAcceptanceScope {readonly account:string;readonly generation:number;}
export interface ContractAcceptanceInput {readonly domain:EvmDomainInput;readonly terms:EvmTermsInput;readonly role:'seller'|'buyer';readonly walletAccount:string;readonly signature:Uint8Array;readonly sessionGeneration:number;}
export interface ContractAcceptanceObservation {
 readonly testOnly:true;readonly economicPreparationAllowed:false;readonly evidence:'native-eip1271';readonly termsHash:string;
 readonly role:'seller'|'buyer';readonly account:string;readonly sessionGeneration:number;readonly chainId:string;
 readonly anchor:Readonly<{height:string;hash:string}>;readonly anchorTimestamp:string;readonly walletCodeKeccak256:string;
}
export interface ContractAcceptanceRecheckOptions {
 /** Require the recheck anchor height to strictly advance beyond the prior observation height. */
 readonly requireAdvancingBlock?:boolean;
 /** Refuse when the wallet runtime code hash changed since the prior observation. */
 readonly rejectWalletCodeChange?:boolean;
}
export interface ContractAcceptanceOptions {
 readonly registry:Pick<RegistryService,'network'|'deployment'>;readonly request:Eip1193Request;readonly isCurrent:(scope:ContractAcceptanceScope)=>boolean;
 readonly monotonicNow?:()=>number;readonly timeoutMs?:number;
 /** Optional trusted local unix clock (seconds) enabling stale/future latest-block refusal before eth_call. */
 readonly nowSeconds?:()=>string|number;readonly maxAnchorAgeSeconds?:number;readonly maxAnchorFutureSeconds?:number;
}
export interface ContractAcceptanceFreshnessContext {
 readonly nowSeconds:string|number;readonly latestBlockHeight?:string;readonly latestBlockHash?:string;
 readonly maxAnchorAgeSeconds?:number;readonly maxBlockLag?:string|number;
}
export type ContractAcceptanceFreshnessReason='fresh'|'stale-age'|'stale-block-lag'|'clock-regressed'|'block-regressed'|'anchor-hash-mismatch';
export interface ContractAcceptanceFreshness {
 readonly fresh:boolean;readonly recheckRequired:boolean;readonly reason:ContractAcceptanceFreshnessReason;readonly economicPreparationAllowed:false;
}
const abortedGetter=Object.getOwnPropertyDescriptor(AbortSignal.prototype,'aborted')!.get!;
const addListener=EventTarget.prototype.addEventListener,removeListener=EventTarget.prototype.removeEventListener;
const HASH=/^0x[0-9a-f]{64}$/,DIGEST=/^[0-9a-f]{64}$/,ADDRESS=/^0x[0-9a-f]{40}$/,ZERO='0x'+'0'.repeat(40);
const U64=(1n<<64n)-1n,U256=(1n<<256n)-1n;
const errors=new WeakMap<object,CoreErrorCode>();
class Refusal extends Error {constructor(code:CoreErrorCode){super('Contract acceptance unavailable.');errors.set(this,code);}}
const stop=(code:CoreErrorCode):never=>{throw new Refusal(code);};
const field=(value:unknown,key:string):unknown=>{try{if(typeof value!=='object'||value===null)return stop('INTEGRITY_FAILURE');const d=Object.getOwnPropertyDescriptor(value,key);if(!d||!('value'in d))return stop('INTEGRITY_FAILURE');return d.value;}catch{return stop('INTEGRITY_FAILURE');}};
const hash=(value:unknown):string=>typeof value==='string'&&HASH.test(value)?value:stop('INTEGRITY_FAILURE');
const quantity=(value:unknown):bigint=>typeof value==='string'&&value.length<=66&&/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(value)?BigInt(value):stop('INTEGRITY_FAILURE');
const hex=(bytes:Uint8Array)=>Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
function code(value:unknown):string {if(typeof value!=='string'||value.length>2+CONTRACT_ACCEPTANCE_LIMITS.runtimeBytes*2||!/^0x(?:[0-9a-f]{2})+$/.test(value))return stop('UNSUPPORTED_PROVIDER');return value;}
function walletContractCode(value:unknown):string {
 const bytecode=code(value);
 // Refuse EIP-7702 delegated EOAs (0xef0100 || 20-byte target) and EIP-3541 reserved 0xef-prefixed bytecode.
 if(bytecode.startsWith(EIP7702_DELEGATION_PREFIX)||bytecode.startsWith('0xef'))return stop('UNSUPPORTED_PROVIDER');
 return bytecode;
}
function isErc6492Signature(signature:Uint8Array):boolean {
 return signature.byteLength>=32&&hex(signature.subarray(signature.byteLength-32))===ERC6492_MAGIC_SUFFIX;
}
function parseU64Seconds(value:unknown):bigint|null {
 if(typeof value==='number'){if(!Number.isSafeInteger(value)||value<0)return null;return BigInt(value);}
 if(typeof value==='string'&&/^(?:0|[1-9][0-9]{0,19})$/.test(value)){const parsed=BigInt(value);return parsed<=U64?parsed:null;}
 return null;
}
function parseU256Decimal(value:unknown):bigint|null {
 if(typeof value==='number'){if(!Number.isSafeInteger(value)||value<0)return null;return BigInt(value);}
 if(typeof value==='string'&&/^(?:0|[1-9][0-9]{0,77})$/.test(value)){const parsed=BigInt(value);return parsed<=U256?parsed:null;}
 return null;
}
const codeHash=(value:string)=>hex(keccak256(Uint8Array.from(value.slice(2).match(/../g)!,v=>parseInt(v,16))));
function header(raw:unknown){
 const timestamp=quantity(field(raw,'timestamp'));
 if(timestamp>U64)return stop('INTEGRITY_FAILURE');
 return Object.freeze({height:quantity(field(raw,'number')).toString(),hash:hash(field(raw,'hash')),timestamp:timestamp.toString()});
}
function snapshotObservation(input:unknown):Readonly<ContractAcceptanceObservation>|null {
 try{
  const raw=intentData(input,['testOnly','economicPreparationAllowed','evidence','termsHash','role','account','sessionGeneration','chainId','anchor','anchorTimestamp','walletCodeKeccak256']);
  const anchor=intentData(raw.anchor,['height','hash']);
  if(raw.testOnly!==true||raw.economicPreparationAllowed!==false||raw.evidence!=='native-eip1271')return null;
  if(typeof raw.termsHash!=='string'||!DIGEST.test(raw.termsHash)||(raw.role!=='seller'&&raw.role!=='buyer'))return null;
  if(typeof raw.account!=='string'||!ADDRESS.test(raw.account)||raw.account===ZERO)return null;
  if(typeof raw.sessionGeneration!=='number'||!Number.isSafeInteger(raw.sessionGeneration)||raw.sessionGeneration<0)return null;
  const chainId=parseU256Decimal(raw.chainId),height=parseU256Decimal(anchor.height),ts=parseU64Seconds(raw.anchorTimestamp);
  if(chainId===null||chainId===0n||height===null||ts===null||typeof anchor.hash!=='string'||!HASH.test(anchor.hash))return null;
  if(typeof raw.walletCodeKeccak256!=='string'||!DIGEST.test(raw.walletCodeKeccak256))return null;
  return Object.freeze({
   testOnly:true as const,economicPreparationAllowed:false as const,evidence:'native-eip1271' as const,
   termsHash:raw.termsHash,role:raw.role,account:raw.account,sessionGeneration:raw.sessionGeneration,
   chainId:chainId.toString(),anchor:Object.freeze({height:height.toString(),hash:anchor.hash}),
   anchorTimestamp:ts.toString(),walletCodeKeccak256:raw.walletCodeKeccak256,
  });
 }catch{return null;}
}
/** Evaluates whether a point-in-time ERC-1271 observation requires a fresh on-chain recheck. */
export function evaluateContractAcceptanceFreshness(observation:ContractAcceptanceObservation,context:ContractAcceptanceFreshnessContext):CoreResult<Readonly<ContractAcceptanceFreshness>> {
 const fail=(c:CoreErrorCode):CoreResult<never>=>Object.freeze({ok:false,error:createCoreError(c,{operationId:createOperationId(),readOnly:true})});
 const prior=snapshotObservation(observation);
 if(prior===null)return fail('INVALID_INPUT');
 if(typeof context!=='object'||context===null||Array.isArray(context))return fail('INVALID_INPUT');
 const readField=(key:string):unknown=>{try{const d=Object.getOwnPropertyDescriptor(context,key);return d&&d.enumerable&&'value'in d?d.value:undefined;}catch{return Symbol('bad');}};
 const nowRaw=readField('nowSeconds'),latestHeightRaw=readField('latestBlockHeight'),latestHashRaw=readField('latestBlockHash');
 const maxAgeRaw=readField('maxAnchorAgeSeconds'),maxLagRaw=readField('maxBlockLag');
 const nowSec=parseU64Seconds(nowRaw);
 if(nowSec===null)return fail('INVALID_INPUT');
 const maxAge=maxAgeRaw===undefined?CONTRACT_ACCEPTANCE_LIMITS.maxAnchorAgeSeconds:maxAgeRaw;
 if(typeof maxAge!=='number'||!Number.isSafeInteger(maxAge)||maxAge<1||maxAge>86400)return fail('INVALID_INPUT');
 const priorTs=BigInt(prior.anchorTimestamp),priorHeight=BigInt(prior.anchor.height);
 const finish=(reason:ContractAcceptanceFreshnessReason):CoreResult<Readonly<ContractAcceptanceFreshness>>=>
  Object.freeze({ok:true,value:Object.freeze({fresh:reason==='fresh',recheckRequired:reason!=='fresh',reason,economicPreparationAllowed:false as const})});
 if(nowSec<priorTs)return finish('clock-regressed');
 if(nowSec-priorTs>=BigInt(maxAge))return finish('stale-age');
 if(latestHeightRaw!==undefined){
  const latestHeight=parseU256Decimal(latestHeightRaw);
  if(latestHeight===null)return fail('INVALID_INPUT');
  if(latestHeight<priorHeight)return finish('block-regressed');
  if(latestHashRaw!==undefined){
   if(typeof latestHashRaw!=='string'||!HASH.test(latestHashRaw))return fail('INVALID_INPUT');
   if(latestHeight===priorHeight&&latestHashRaw!==prior.anchor.hash)return finish('anchor-hash-mismatch');
  }
  if(maxLagRaw!==undefined){
   const maxLag=parseU256Decimal(maxLagRaw);
   if(maxLag===null)return fail('INVALID_INPUT');
   if(latestHeight-priorHeight>maxLag)return finish('stale-block-lag');
  }
 } else if(latestHashRaw!==undefined){
  return fail('INVALID_INPUT');
 }
 return finish('fresh');
}
/** Each call revalidates current state. Proxy code identity cannot freeze its mutable signing policy.
 * Request results are bounded after allocation by the injected provider; this is not a streaming transport cap.
 */
export function createContractAcceptanceVerifier(options:ContractAcceptanceOptions){
 const request=options.request,registry=options.registry,isCurrent=options.isCurrent,clock=options.monotonicNow??(()=>performance.now()),timeout=options.timeoutMs??CONTRACT_ACCEPTANCE_LIMITS.timeoutMs;
 const nowSeconds=options.nowSeconds,maxAnchorAge=options.maxAnchorAgeSeconds??CONTRACT_ACCEPTANCE_LIMITS.maxAnchorAgeSeconds,maxAnchorFuture=options.maxAnchorFutureSeconds??CONTRACT_ACCEPTANCE_LIMITS.maxAnchorFutureSeconds;
 if(typeof request!=='function'||typeof isCurrent!=='function'||!Number.isSafeInteger(timeout)||timeout<1||timeout>30000)throw Error('Invalid contract acceptance configuration.');
 if((nowSeconds!==undefined&&typeof nowSeconds!=='function')||!Number.isSafeInteger(maxAnchorAge)||maxAnchorAge<1||maxAnchorAge>86400||!Number.isSafeInteger(maxAnchorFuture)||maxAnchorFuture<0||maxAnchorFuture>3600)throw Error('Invalid contract acceptance configuration.');
 const jobs=new Set<AbortController>();let disposed=false;
 const verify=async(input:ContractAcceptanceInput,signal?:AbortSignal):Promise<CoreResult<Readonly<ContractAcceptanceObservation>>>=>{
   const failure=(c:CoreErrorCode):CoreResult<never>=>({ok:false,error:createCoreError(c,{operationId:createOperationId(),readOnly:true})});
   let signalAborted=false;try{if(signal!==undefined)signalAborted=abortedGetter.call(signal);}catch{return failure('INVALID_INPUT');}
   if(disposed||signalAborted)return failure('CANCELLED');if(jobs.size>=CONTRACT_ACCEPTANCE_LIMITS.pending)return failure('LIMIT_EXCEEDED');
   let signature:Uint8Array;let domain:Readonly<EvmDomainInput>,terms:Readonly<EvmTermsInput>,scope:Readonly<ContractAcceptanceScope>,role:'seller'|'buyer',digest:string;
   try{
    const raw=intentData(input,['domain','terms','role','walletAccount','signature','sessionGeneration']);domain=snapshotEvmDomain(raw.domain as EvmDomainInput);terms=snapshotEvmTerms(raw.terms as EvmTermsInput);
    if(raw.role!=='seller'&&raw.role!=='buyer')return failure('INVALID_INPUT');role=raw.role;
    if(typeof raw.walletAccount!=='string'||!ADDRESS.test(raw.walletAccount)||raw.walletAccount===ZERO||raw.walletAccount!==terms[role]||!Number.isSafeInteger(raw.sessionGeneration)||(raw.sessionGeneration as number)<0)return failure('INVALID_INPUT');
    scope=Object.freeze({account:raw.walletAccount,generation:raw.sessionGeneration as number});
    const size=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype),'byteLength')!.get!.call(raw.signature) as number;
    if(!(raw.signature instanceof Uint8Array)||size<1||size>CONTRACT_ACCEPTANCE_LIMITS.signatureBytes)return failure('LIMIT_EXCEEDED');
    digest=evmTermsHash(domain,terms);signature=new Uint8Array(size);Uint8Array.prototype.set.call(signature,raw.signature);
   }catch{return failure('INVALID_INPUT');}
   if(isErc6492Signature(signature)){signature.fill(0);return failure('UNSUPPORTED_PROVIDER');}
   if(disposed||jobs.size>=CONTRACT_ACCEPTANCE_LIMITS.pending){signature.fill(0);return failure(disposed?'CANCELLED':'LIMIT_EXCEEDED');}
   const controller=new AbortController();jobs.add(controller);let reason:CoreErrorCode='CANCELLED',started:number;
   const onAbort=()=>controller.abort();try{if(signal!==undefined){addListener.call(signal,'abort',onAbort,{once:true});if(abortedGetter.call(signal))onAbort();}}catch{signature.fill(0);jobs.delete(controller);return failure('INVALID_INPUT');}
   const timer=setTimeout(()=>{reason='TIMEOUT';controller.abort();},timeout);
   const guard=()=>{if(disposed||controller.signal.aborted)return stop(reason);const now=clock();if(!Number.isFinite(now)||now<started)return stop('UNAVAILABLE');if(now-started>=timeout)return stop('TIMEOUT');if(!isCurrent(scope))return stop('LOCKED');if(disposed||controller.signal.aborted)return stop(reason);};
   const call=async(method:string,params:readonly unknown[]=[])=>{guard();const result=await request({method,params});guard();return result;};
   const work=async():Promise<CoreResult<Readonly<ContractAcceptanceObservation>>>=>{
    try{
     started=clock();if(!Number.isFinite(started)||started<0)return failure('UNAVAILABLE');guard();
     const network=registry.network(terms.networkId),deployment=registry.deployment(terms.networkId,terms.deploymentId);
     if(!network||!deployment||network.chain!=='evm'||deployment.runtime.kind!=='evm-code'||deployment.runtime.upgradeable!==false||deployment.protocolVersion!==1)return failure('UNSUPPORTED_PROVIDER');
     if(network.chainIdentity!==domain.chainId||deployment.address!==domain.verifyingContract)return failure('WRONG_CHAIN');
     if(quantity(await call('eth_chainId')).toString()!==domain.chainId)return failure('WRONG_CHAIN');
     const genesis=header(await call('eth_getBlockByNumber',['0x0',false]));if(genesis.height!=='0'||genesis.hash!==network.genesisHash)return failure('WRONG_CHAIN');
     const anchor=header(await call('eth_getBlockByNumber',['latest',false])),tag='0x'+BigInt(anchor.height).toString(16);
     if(nowSeconds!==undefined){
      let wallSec:bigint|null;try{wallSec=parseU64Seconds(nowSeconds());}catch{return failure('UNAVAILABLE');}
      if(wallSec===null)return failure('UNAVAILABLE');
      const anchorTs=BigInt(anchor.timestamp);
      if(anchorTs+BigInt(maxAnchorAge)<wallSec||anchorTs>wallSec+BigInt(maxAnchorFuture))return failure('UNAVAILABLE');
     }
     // Mutable wallet policy and runtime must be read from the same canonical block, even behind a load balancer.
     const stateAt=Object.freeze({blockHash:anchor.hash,requireCanonical:true});
     if(codeHash(code(await call('eth_getCode',[deployment.address,stateAt])))!==deployment.runtime.keccak256)return failure('INTEGRITY_FAILURE');
     const walletCode=walletContractCode(await call('eth_getCode',[scope.account,stateAt]));
     const data=ERC1271_MAGIC_VALUE+digest+'40'.padStart(64,'0')+signature.length.toString(16).padStart(64,'0')+hex(signature).padEnd(Math.ceil(signature.length/32)*64,'0');
     const returned=await call('eth_call',[{to:scope.account,data,gas:'0x186a0'},stateAt]);
     if(typeof returned!=='string'||returned.length!==66||returned!==ERC1271_MAGIC_WORD)return failure('UNAUTHORIZED');
     if(walletContractCode(await call('eth_getCode',[scope.account,stateAt]))!==walletCode)return failure('INTEGRITY_FAILURE');
     const repeated=header(await call('eth_getBlockByNumber',[tag,false]));if(JSON.stringify(repeated)!==JSON.stringify(anchor))return failure('INTEGRITY_FAILURE');
     if(quantity(await call('eth_chainId')).toString()!==domain.chainId)return failure('WRONG_CHAIN');
     const finalGenesis=header(await call('eth_getBlockByNumber',['0x0',false]));if(JSON.stringify(genesis)!==JSON.stringify(finalGenesis))return failure('WRONG_CHAIN');
     if(registry.network(terms.networkId)!==network||registry.deployment(terms.networkId,terms.deploymentId)!==deployment)return failure('CONFLICT');guard();
     return{ok:true,value:Object.freeze({testOnly:true,economicPreparationAllowed:false,evidence:'native-eip1271',termsHash:digest,role,account:scope.account,sessionGeneration:scope.generation,chainId:domain.chainId,anchor:Object.freeze({height:anchor.height,hash:anchor.hash}),anchorTimestamp:anchor.timestamp,walletCodeKeccak256:codeHash(walletCode)})};
    }catch(error){return failure(typeof error==='object'&&error!==null?errors.get(error)??'UNAVAILABLE':'UNAVAILABLE');}
    finally{signature.fill(0);jobs.delete(controller);clearTimeout(timer);if(signal!==undefined)removeListener.call(signal,'abort',onAbort);}
   };
   let abortListener:()=>void=()=>{};const cancelled=new Promise<CoreResult<never>>(resolve=>{abortListener=()=>{signature.fill(0);resolve(failure(reason));};controller.signal.addEventListener('abort',abortListener,{once:true});if(controller.signal.aborted)abortListener();});
   try{return await Promise.race([work(),cancelled]);}finally{controller.signal.removeEventListener('abort',abortListener);}
 };
 const recheck=async(input:ContractAcceptanceInput,priorObservation:ContractAcceptanceObservation,recheckOptions?:ContractAcceptanceRecheckOptions,signal?:AbortSignal):Promise<CoreResult<Readonly<ContractAcceptanceObservation>>>=>{
   const failure=(c:CoreErrorCode):CoreResult<never>=>({ok:false,error:createCoreError(c,{operationId:createOperationId(),readOnly:true})});
   const prior=snapshotObservation(priorObservation);
   if(prior===null)return failure('INVALID_INPUT');
   let requireAdvancingBlock=false,rejectWalletCodeChange=false;
   if(recheckOptions!==undefined){
    if(typeof recheckOptions!=='object'||recheckOptions===null||Array.isArray(recheckOptions))return failure('INVALID_INPUT');
    try{
     const adv=Object.getOwnPropertyDescriptor(recheckOptions,'requireAdvancingBlock');
     const rej=Object.getOwnPropertyDescriptor(recheckOptions,'rejectWalletCodeChange');
     if(adv!==undefined){if(!adv.enumerable||!('value'in adv)||typeof adv.value!=='boolean')return failure('INVALID_INPUT');requireAdvancingBlock=adv.value;}
     if(rej!==undefined){if(!rej.enumerable||!('value'in rej)||typeof rej.value!=='boolean')return failure('INVALID_INPUT');rejectWalletCodeChange=rej.value;}
    }catch{return failure('INVALID_INPUT');}
   }
   const fresh=await verify(input,signal);
   if(!fresh.ok)return fresh;
   const next=fresh.value;
   if(next.termsHash!==prior.termsHash||next.role!==prior.role||next.account!==prior.account||next.chainId!==prior.chainId)return failure('CONFLICT');
   const priorHeight=BigInt(prior.anchor.height),nextHeight=BigInt(next.anchor.height);
   if(nextHeight<priorHeight)return failure('INTEGRITY_FAILURE');
   if(nextHeight===priorHeight&&next.anchor.hash!==prior.anchor.hash)return failure('INTEGRITY_FAILURE');
   if(BigInt(next.anchorTimestamp)<BigInt(prior.anchorTimestamp))return failure('INTEGRITY_FAILURE');
   if(requireAdvancingBlock&&nextHeight<=priorHeight)return failure('UNAVAILABLE');
   if(rejectWalletCodeChange&&next.walletCodeKeccak256!==prior.walletCodeKeccak256)return failure('INTEGRITY_FAILURE');
   return fresh;
 };
 return Object.freeze({
  verify,
  recheck,
  dispose(){disposed=true;for(const controller of jobs)controller.abort();},
 });
}

