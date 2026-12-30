import test from 'node:test';
import assert from 'node:assert/strict';
import {keccak_256} from '@noble/hashes/sha3.js';
import {EvmChainReader,MAX_ANCESTOR_WALK} from '../src/reader.ts';
import {buildPendingWithdrawals,buildRelease,buildWithdraw} from '../../wallet/src/evm-escrow.ts';

// Characterization of the parent-hash walk over every reader function that reports an execution. One honest chain ends in the
// finalized head H; a fork backend answers with its own consistent receipt, transaction and headers. These tests record today's
// behaviour, also beyond the walk bound. They choose no rule for receipts deeper than MAX_ANCESTOR_WALK: that is an owner decision.
const keccakHex=text=>'0x'+Buffer.from(keccak_256(Buffer.from(text))).toString('hex');
const at=n=>`0x${n.toString(16)}`,word=v=>BigInt(v).toString(16).padStart(64,'0'),name=(n,fork='')=>keccakHex(`${fork}:${n}`);
const seller='0x'+'11'.repeat(20),buyer='0x'+'22'.repeat(20),contract='0x'+'33'.repeat(20),zero='0x'+'00'.repeat(20),tradeId='55'.repeat(32),txhash='0x'+'d'.repeat(64);
const code='0x60006000',codehash=Buffer.from(keccak_256(Buffer.from('60006000','hex'))).toString('hex');
const binding={chain:'evm',networkId:'local',deploymentId:'escrow',tradeId};
const terms={seller,buyer,asset:zero,amountBaseUnits:'1000',expirySeconds:'2000'};
const release=buildRelease(contract,tradeId),withdraw=buildWithdraw(contract,buyer,zero),credit=buildPendingWithdrawals(contract,buyer,zero);
const topic=address=>'0x'+address.slice(2).padStart(64,'0'),TOP=12,FORK=5;
/** Blocks below FORK are shared; the fork re-links every block from there on. */
const block=(n,fork)=>{const own=m=>name(m,fork&&m>=FORK?'fork':'');return{number:at(n),hash:own(n),parentHash:n?own(n-1):'0x'+'0'.repeat(64),timestamp:at(n+1)};};
const OPS={
 receipt:{call:release,run:reader=>reader.receipt(binding,{hash:txhash,from:seller,to:contract,data:release.data,value:'0'})},
 withdrawal:{call:withdraw,run:reader=>reader.withdrawal({networkId:'local',deploymentId:'escrow',hash:txhash,recipient:buyer,token:zero})},
 settlement:{call:release,run:(reader,observed)=>reader.settlement(binding,terms,{state:'released',hash:txhash,to:contract,data:release.data,creditData:credit.data,observed,previous:observed})},
};
const anchorAt=(n,fork=false)=>({height:String(n),hash:block(n,fork).hash,timestampSeconds:String(n+1),codeKeccak256:codehash});
/** `served(n, read)` says whether the fork backend answers the read-th request for the header at height n. */
async function run(op,{height,top=TOP,forkReceipt=true,served=()=>false,status='0x1',observed=anchorAt(top)}) {
 const {call,run:invoke}=OPS[op],reads=new Map(),where={blockNumber:at(height),blockHash:block(height,forkReceipt).hash,transactionIndex:'0x0'},requested=[];
 const topics=op==='withdrawal'?[keccakHex('Withdrawn(address,address,address,uint256)'),topic(buyer),topic(seller)]:['0x'+'1'.repeat(64)];
 const rpc={async request({method,params}){
  switch(method){
   case'eth_chainId':return'0x7a69';
   case'eth_getCode':return code;
   case'eth_getBlockByNumber':{
    requested.push(params[0]);if(params[0]==='finalized')return block(top,false);
    const n=Number(BigInt(params[0])),count=(reads.get(n)??0)+1;reads.set(n,count);return block(n,served(n,count));
   }
   case'eth_call':return params[0].data===credit.data?'0x'+word(0):'0x'+[seller,2000,2,buyer,zero,1000].map(word).join('');
   case'eth_getTransactionReceipt':return{transactionHash:txhash,from:seller,to:contract,status,gasUsed:'0x5208',effectiveGasPrice:'0x2',...where,
     logs:status==='0x1'?[{address:contract,topics,data:'0x'+word(zero)+word(1000),transactionHash:txhash,logIndex:'0x0',removed:false,...where}]:[]};
   case'eth_getTransactionByHash':return{hash:txhash,from:seller,to:contract,input:call.data,value:'0x0',nonce:'0x0',gas:'0x6000',gasPrice:'0x2',chainId:'0x7a69',...where};
   default:throw Error('unexpected read');
  }
 }};
 const network={id:'local',chain:'evm',chainIdentity:'31337',genesisHash:name(0),finality:{kind:'evm-finalized-tag'},assets:[{id:'native',kind:'native',address:null}]};
 const deployment={id:'escrow',address:contract,runtime:{kind:'evm-code',keccak256:codehash,upgradeable:false},supportedAssetIds:['native']};
 const reader=new EvmChainReader({rpc,registry:{network:()=>network,deployment:()=>deployment},escrowLayouts:{[codehash]:'canonical-get-trade-v1'}});
 try{return{result:await invoke(reader,observed),requested};}finally{reader.dispose();}
}
const label=(...parts)=>parts.join(' ');

test('control: every function accepts the honest execution at, just below and well below the finalized head',async()=>{
 for(const op of Object.keys(OPS))for(const height of [TOP,TOP-1,8]){
  const {result}=await run(op,{height,forkReceipt:false});assert.equal(result.ok,true,label(op,height,JSON.stringify(result)));
  assert.equal(result.value.blockHash??result.value.anchor.hash,block(height,false).hash);
  if(op==='receipt')assert.equal(result.value.kind,'finalized');
 }
});

test('no function reports a consistent fork execution as final, whichever ancestor headers the fork backend answers',async()=>{
 let refused=0,reorged=0;
 for(const op of Object.keys(OPS))for(const height of [8,TOP-1,TOP])for(const status of ['0x1','0x0']){
  // Every subset of the heights from the receipt up to and including the head.
  const heights=Array.from({length:TOP-height+1},(_,i)=>height+i);
  for(let mask=0;mask<2**heights.length;mask++){
   const {result}=await run(op,{height,status,served:n=>heights.includes(n)&&(mask>>(n-height)&1)===1}),what=label(op,height,status,mask.toString(2));
   if(!result.ok){refused++;assert.equal(result.error.code,'INTEGRITY_FAILURE',what);continue;}
   assert.equal(op,'receipt',`${what}: settlement and withdrawal evidence is never produced`);
   assert.deepEqual([result.value.kind,result.value.succeeded],['reorged',null],what);reorged++;
  }
 }
 assert.ok(refused>0);assert.ok(reorged>0,'an honest header source shows the fork receipt as reorged');
});

test('above the finalized head a fork execution is at most pending, and never settlement or withdrawal evidence',async()=>{
 for(const served of [false,true]){
  const seen=(await run('receipt',{height:TOP+1,served:n=>served&&n===TOP+1})).result;
  assert.equal(seen.value.kind,served?'pending':'reorged');
  for(const op of ['settlement','withdrawal']){const {result}=await run(op,{height:TOP+1,served:n=>served&&n===TOP+1});assert.equal(result.error.code,'UNAVAILABLE',op);}
 }
});

test('beyond the walk bound every function is unavailable for honest and fork receipts alike and reads no header at that height',async()=>{
 const height=6,top=height+MAX_ANCESTOR_WALK+1;
 for(const op of Object.keys(OPS))for(const forkReceipt of [false,true]){
  const {result,requested}=await run(op,{height,top,forkReceipt,served:()=>false});
  assert.equal(result.error?.code,'UNAVAILABLE',label(op,forkReceipt));assert.equal(requested.includes(at(height)),false,'nothing is accepted by height alone');
 }
});

test('known limit: settlement() matches its earlier observation by height only, while its own evidence stays on the finalized chain',async()=>{
 // The earlier observation names a fork block at 10. One backend confirms it once; the walk then reads the honest header at 10.
 const {result}=await run('settlement',{height:8,forkReceipt:false,observed:anchorAt(10,true),served:(n,read)=>n===10&&read===1});
 assert.equal(result.ok,true,JSON.stringify(result));
 assert.equal(result.value.blockHash,block(8,false).hash);assert.equal(result.value.anchor.hash,block(TOP,false).hash);
 // Without that one answer the same observation is refused, and a fork receipt stays refused either way.
 assert.equal((await run('settlement',{height:8,forkReceipt:false,observed:anchorAt(10,true)})).result.error.code,'INTEGRITY_FAILURE');
 assert.equal((await run('settlement',{height:8,observed:anchorAt(10,true),served:(n,read)=>n===10&&read===1})).result.error.code,'INTEGRITY_FAILURE');
});
