import test from 'node:test';
import assert from 'node:assert/strict';
import {encodeAbiParameters,encodeEventTopics,encodeFunctionData} from 'viem';
import {keccak_256} from '@noble/hashes/sha3.js';
import {readFile} from 'node:fs/promises';
import {EvmChainReader,MAX_ANCESTOR_WALK} from '../src/reader.ts';
const {abi}=await readFile(new URL('../../../contracts/evm/abi/BasicEscrow.json',import.meta.url),'utf8').then(text=>{const raw=JSON.parse(text);return Array.isArray(raw)?{abi:raw}:raw;});
const hx=n=>'0x'+n.repeat(64),addr=n=>'0x'+n.repeat(20);
const recipient=addr('22'),caller=addr('77'),contract=addr('33'),token=addr('44'),zero=addr('00'),router=addr('88');
const code='0x60006000',codehash=Buffer.from(keccak_256(Buffer.from(code.slice(2),'hex'))).toString('hex');
const genesis={number:'0x0',hash:hx('a'),timestamp:'0x1'},finalized={number:'0xa',hash:hx('b'),timestamp:'0x64'};
const txhash=hx('d'),tradeId='55'.repeat(32);
const network={id:'local',chain:'evm',chainIdentity:'31337',genesisHash:genesis.hash,finality:{kind:'evm-finalized-tag'},
 assets:[{id:'native',kind:'native',address:null},{id:'token',kind:'erc20',address:token},{id:'unlisted',kind:'erc20',address:addr('45')}]};
const deployment={id:'escrow',address:contract,runtime:{kind:'evm-code',keccak256:codehash,upgradeable:false},supportedAssetIds:['native','token']};
const canonical={escrowLayouts:{[codehash]:'canonical-get-trade-v1'}};
// Calldata and log encodings come from viem and the committed ABI, not from the reader's own encoder.
const input=(to,asset)=>encodeFunctionData({abi,functionName:'withdraw',args:[to,asset]}).toLowerCase();
const event=(name,args,values)=>({topics:encodeEventTopics({abi,eventName:name,args}),data:encodeAbiParameters([{type:'address'},{type:'uint256'}],values)});
const withdrawn=(to=recipient,by=caller,asset=zero,amount=2000n)=>event('Withdrawn',{recipient:to,caller:by},[asset,amount]);
const place=(log,index='0x4',at={})=>({address:contract,...log,transactionHash:txhash,transactionIndex:'0x2',blockHash:finalized.hash,blockNumber:'0xa',removed:false,logIndex:index,...at});
const ok=result=>{assert.equal(result.ok,true,JSON.stringify(result));return result.value;};
const error=(result,code,label)=>{assert.equal(result.ok,false,label);assert.equal(result.error.code,code,label);assert.doesNotMatch(JSON.stringify(result),/SECRET|rpc\.invalid/);};
async function inspect({request={},receipt={},tx={},logs,options=canonical,handle,signal}={}) {
 const asset=request.token??zero,calls=[];
 const rpc={async request(call){calls.push(call);const value=await handle?.(call);if(value!==undefined)return value;
  switch(call.method){
   case'eth_chainId':return'0x7a69';
   case'eth_getBlockByNumber':return call.params[0]==='0x0'?genesis:finalized;
   case'eth_getCode':return code;
   case'eth_getTransactionReceipt':return receipt===null?null:{transactionHash:txhash,blockHash:finalized.hash,blockNumber:'0xa',from:caller,to:contract,status:'0x1',
     transactionIndex:'0x2',effectiveGasPrice:'0x2',gasUsed:'0x5208',logs:logs??[place(withdrawn(recipient,caller,asset))],...receipt};
   case'eth_getTransactionByHash':return{hash:txhash,from:caller,to:contract,blockHash:finalized.hash,blockNumber:'0xa',nonce:'0x9',input:input(recipient,asset),value:'0x0',
     transactionIndex:'0x2',chainId:'0x7a69',gas:'0x6000',gasPrice:'0x2',...tx};
   default:throw Error('SECRET provider diagnostics https://rpc.invalid');
  }}};
 const reader=new EvmChainReader({rpc,registry:{network:id=>id==='local'?network:null,deployment:(_n,id)=>id==='escrow'?deployment:null},...options});
 try{return{result:await reader.withdrawal({networkId:'local',deploymentId:'escrow',hash:txhash,recipient,token:zero,...request},signal),calls};}
 finally{reader.dispose();}
}

test('a withdrawal is proven by its own finalized receipt and reported for the recipient and asset only',async()=>{
 const {result,calls}=await inspect(),value=ok(result);
 assert.deepEqual(value,{scope:'recipient-asset-bucket',transactionHash:txhash,caller,recipient,token:zero,amount:'2000',
  feeWei:'42000',blockHash:finalized.hash,height:'10',anchor:{height:'10',hash:finalized.hash,timestampSeconds:'100',codeKeccak256:codehash}});
 assert.equal(Object.isFrozen(value),true);
 assert.doesNotMatch(JSON.stringify(value),/trade/i);
 // No credit or balance is read, so no difference between two of them can be mistaken for a withdrawal.
 assert.deepEqual([...new Set(calls.map(call=>call.method))].sort(),['eth_chainId','eth_getBlockByNumber','eth_getCode','eth_getTransactionByHash','eth_getTransactionReceipt']);
 assert.equal(calls.length,8);
});

test('an ERC-20 withdrawal tolerates the token transfer log but only one escrow log',async()=>{
 const transfer=place({address:token,topics:[hx('9'),hx('0'),hx('1')],data:'0x'+'0'.repeat(64)},'0x5');
 const own=place(withdrawn(recipient,caller,token,7n));
 assert.equal(ok((await inspect({request:{token},logs:[own,transfer]})).result).amount,'7');
 for(const extra of [withdrawn(recipient,caller,token,7n),withdrawn(caller,caller,token,7n),event('PayoutDeferred',{tradeId:'0x'+tradeId,recipient},[token,7n])])
  error((await inspect({request:{token},logs:[own,place(extra,'0x5')]})).result,'INTEGRITY_FAILURE');
 error((await inspect({request:{token},logs:[transfer]})).result,'INTEGRITY_FAILURE','a token transfer alone is not a withdrawal');
});

test('another call, party, asset, route or malformed event is refused',async()=>{
 const release=encodeFunctionData({abi,functionName:'release',args:['0x'+tradeId]});
 const dirty=withdrawn();
 for(const [label,patch] of Object.entries({
  'release hash':{tx:{input:release},logs:[place(event('Released',{tradeId:'0x'+tradeId,buyer:recipient},[zero,1000n]))]},
  'other recipient called':{tx:{input:input(caller,zero)},logs:[place(withdrawn(caller))]},
  'other token called':{tx:{input:input(recipient,token)},logs:[place(withdrawn(recipient,caller,token))]},
  'trailing calldata':{tx:{input:input(recipient,zero)+'00'}},
  'value attached':{tx:{value:'0x1'}},
  'routed through a contract':{receipt:{to:router},tx:{to:router}},
  'contract creation':{receipt:{to:null},tx:{to:null}},
  'event recipient':{logs:[place(withdrawn(caller))]},
  'event caller':{logs:[place(withdrawn(recipient,router))]},
  'event token':{logs:[place(withdrawn(recipient,caller,token))]},
  'zero amount':{logs:[place(withdrawn(recipient,caller,zero,0n))]},
  'look-alike emitter':{logs:[place({...withdrawn(),address:router})]},
  'no logs':{logs:[]},
  'wrong event with the same shape':{logs:[place(event('Released',{tradeId:'0x'+recipient.slice(2).padStart(64,'0'),buyer:caller},[zero,2000n]))]},
  'missing topic':{logs:[place({...dirty,topics:dirty.topics.slice(0,2)})]},
  'dirty address word':{logs:[place({...dirty,topics:[dirty.topics[0],dirty.topics[1].replace('0x00','0x01'),dirty.topics[2]]})]},
  'other transaction log':{logs:[place(withdrawn(),'0x4',{transactionHash:hx('1')})]},
  'removed log':{logs:[place(withdrawn(),'0x4',{removed:true})]},
  'receipt for another hash':{receipt:{transactionHash:hx('e')}},
  'other sender':{tx:{from:recipient}},
  'other chain':{tx:{chainId:'0x1'}},
  'gas price mismatch':{tx:{gasPrice:'0x3'}},
 })) error((await inspect(patch)).result,'INTEGRITY_FAILURE',label);
});

test('missing, unfinalized, reorged and reverted withdrawals stay distinct and never verify',async()=>{
 const later={blockNumber:'0xb',blockHash:hx('c')},at=block=>call=>call.method==='eth_getBlockByNumber'&&call.params[0]===later.blockNumber?block:undefined;
 const header={number:'0xb',hash:hx('c'),timestamp:'0x65'};
 error((await inspect({receipt:null})).result,'UNAVAILABLE','unknown hash');
 error((await inspect({receipt:later,tx:later,logs:[place(withdrawn(),'0x4',later)],handle:at(header)})).result,'UNAVAILABLE','not finalized');
 error((await inspect({receipt:{...later,status:'0x0'},tx:later,logs:[],handle:at(header)})).result,'UNAVAILABLE','a revert that is not finalized is still uncertain');
 const orphan={blockHash:hx('c')};
 error((await inspect({receipt:orphan,tx:orphan,logs:[place(withdrawn(),'0x4',orphan)]})).result,'INTEGRITY_FAILURE','reorged');
 const old={blockNumber:'0x9',blockHash:hx('c')};
 error((await inspect({receipt:old,tx:old,logs:[place(withdrawn(),'0x4',old)],handle:call=>call.method==='eth_getBlockByNumber'&&call.params[0]==='0x9'?{number:'0x9',hash:hx('9'),timestamp:'0x5a'}:undefined})).result,'INTEGRITY_FAILURE','reorged below the finalized head');
 error((await inspect({receipt:{status:'0x0'},logs:[]})).result,'CONFLICT','finalized revert');
 error((await inspect({receipt:{status:'0x0'},tx:{input:input(caller,zero)},logs:[]})).result,'INTEGRITY_FAILURE','a revert of another call');
 let finalReads=0;
 error((await inspect({handle:call=>call.method==='eth_getBlockByNumber'&&call.params[0]==='0xa'&&++finalReads===2?{...finalized,hash:hx('c')}:undefined})).result,'INTEGRITY_FAILURE','anchor changed during the read');
});

test('a withdrawal below the anchor is proven only through the parent hashes from the finalized head',async()=>{
 const at=n=>'0x'+n.toString(16),name=(n,fork='')=>'0x'+Buffer.from(keccak_256(Buffer.from(`${fork}${n}`))).toString('hex');
 const chain=(top,edit=block=>block)=>tag=>{const n=tag==='finalized'?top:Number(BigInt(tag));return edit(n?{number:at(n),hash:name(n),parentHash:n===1?genesis.hash:name(n-1),timestamp:at(n+1)}:genesis);};
 const run=({top,height=5,block=name(height),edit,status='0x1'})=>{
  const where={blockNumber:at(height),blockHash:block},headers=chain(top,edit);
  return inspect({receipt:{...where,status},tx:where,logs:status==='0x1'?[place(withdrawn(),'0x4',where)]:[],handle:call=>call.method==='eth_getBlockByNumber'?headers(call.params[0]):undefined});
 };
 const read=calls=>calls.filter(call=>call.method==='eth_getBlockByNumber').map(call=>call.params[0]);
 const near=await run({top:8}),value=ok(near.result);
 assert.deepEqual([value.height,value.blockHash,value.anchor.hash,value.amount],['5',name(5),name(8),'2000']);
 assert.deepEqual(read(near.calls),['0x0','finalized','0x7','0x6','0x5','0x8']);
 error((await run({top:8,status:'0x0'})).result,'CONFLICT','finalized revert below the head');
 error((await run({top:8,block:name(5,'fork')})).result,'INTEGRITY_FAILURE','the finalized chain has another block at that height');
 // A fork backend answers the receipt, the transaction and the header at that height consistently with each other.
 for(const status of ['0x1','0x0'])error((await run({top:8,status,block:name(5,'fork'),edit:b=>b.number==='0x5'?{...b,hash:name(5,'fork')}:b})).result,'INTEGRITY_FAILURE','consistent fork');
 for(const broken of ['0x8','0x7','0x6'])error((await run({top:8,edit:b=>b.number===broken?{...b,parentHash:hx('f')}:b})).result,'INTEGRITY_FAILURE',`broken link at ${broken}`);
 ok((await run({top:5+MAX_ANCESTOR_WALK})).result);
 const deep=await run({top:6+MAX_ANCESTOR_WALK});
 error(deep.result,'UNAVAILABLE','too deep to bind');assert.deepEqual(read(deep.calls),['0x0','finalized']);
});

test('request, deployment policy, asset and provider failures are refused with fixed codes',async()=>{
 for(const request of [{hash:txhash.toUpperCase()},{hash:tradeId},{hash:undefined},{recipient:zero},{recipient:'0x22'},{recipient:recipient+'00'},{token:null},{token:'native'},{networkId:7}])
  {const {result,calls}=await inspect({request});error(result,'INVALID_INPUT',JSON.stringify(request));assert.equal(calls.length,0);}
 error((await inspect({request:{deploymentId:'other'}})).result,'UNSUPPORTED_PROVIDER');
 for(const unsupported of [addr('45'),addr('46')])error((await inspect({request:{token:unsupported}})).result,'UNSUPPORTED_PROVIDER');
 for(const options of [{},{escrowLayouts:{}},{escrowLayouts:{[codehash]:'legacy-escrows-v1'}}])error((await inspect({options})).result,'UNSUPPORTED_PROVIDER');
 error((await inspect({handle:call=>call.method==='eth_chainId'?'0x1':undefined})).result,'WRONG_CHAIN');
 error((await inspect({handle:call=>{if(call.method==='eth_getTransactionReceipt')throw Error('SECRET https://rpc.invalid');}})).result,'UNAVAILABLE');
 const stop=new AbortController();stop.abort();
 const {result,calls}=await inspect({signal:stop.signal});error(result,'CANCELLED');assert.equal(calls.length,0);
});
