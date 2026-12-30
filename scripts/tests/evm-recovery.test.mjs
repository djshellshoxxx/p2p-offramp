import test from 'node:test';
import assert from 'node:assert/strict';
import fsPromises, { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { registryFixture } from '../../packages/security/test/lib/release-registry-fixture.mjs';
import { sha } from '../../packages/security/test/lib/release-fixture.mjs';
import { verifyRelease } from '../../packages/security/src/release-manifest.ts';
const api = await import('../recovery/evm-recovery.mjs').catch(() => ({}));
const builder = await import('../recovery/build-evm.mjs').catch(() => ({}));
const temporary = await mkdtemp(resolve(tmpdir(), 'evm-recovery-unit-'));
test.after(() => rm(temporary, { recursive: true, force: true }));
const abiPath = 'contracts/evm/abi/BasicEscrow.json', abiBytes = new Uint8Array(await readFile(new URL('../../contracts/evm/abi/BasicEscrow.json', import.meta.url)));
const word = value => BigInt(value).toString(16).padStart(64, '0');
const H = '0x'+'12'.repeat(32), L = '0x'+'13'.repeat(32), SELLER = '0x'+'31'.repeat(20), BUYER = '0x'+'32'.repeat(20), ZERO = '0x'+'0'.repeat(40);
let built;
async function fixture() {
  assert.equal(typeof builder.buildEvmRecoveryPackage, 'function');
  if (built) return built;
  const f = registryFixture({ editManifest: m => { m.assets.push({ path: abiPath, bytes: abiBytes.length, sha256: sha(abiBytes) }); m.assets.sort((a,b)=>a.path < b.path ? -1 : 1); } });
  f.assets.push({ path: abiPath, bytes: abiBytes });
  const checked = await verifyRelease(f.bytes, f.envelope, [f.key], 0, f.options);
  assert.equal(checked.ok, true, JSON.stringify(checked));
  const options = { verifiedRelease: checked.value, registryPath: f.registryPath, registryBytes: f.registryBytes, abiPath, abiBytes,
    networkId: 'local-evm', deploymentId: 'escrow-fixture', outDir: resolve(temporary, 'package') };
  built = { ...(await builder.buildEvmRecoveryPackage(options)), options }; return built;
}
function rpc(profile, patch = {}) {
  const registry = JSON.parse(Buffer.from(profile.registry.bytes, 'base64url')), network = registry.networks[0];
  const calls = [], state = { phase: 1, timestamp: 1500, code: '0x6000', anchor: L, ...patch };
  const request = async ({ method, params = [] }) => {
    calls.push({ method, params });
    if (state.intercept) { const answer = state.intercept(method, params, state); if (answer !== undefined) return answer; }
    if (method === 'eth_chainId') return '0x7a69';
    if (method === 'eth_getBlockByNumber') return params[0] === '0x0' ? { number: '0x0', hash: network.genesisHash, timestamp: '0x0' } :
      params[0] === 'latest' || params[0] === '0x11' ? { number: '0x11', hash: state.anchor, timestamp: `0x${state.timestamp.toString(16)}` } : { number: '0x10', hash: H, timestamp: '0x500' };
    if (method === 'eth_getCode') return state.code;
    if (method === 'eth_call') return params[0].data.startsWith('0x'+state.pendingSelector) ? '0x'+word(state.credit ?? 0) :
      '0x'+[SELLER, 2000, state.phase, BUYER, ZERO, 1000].map(word).join('');
    throw Error('PRIVATE provider error');
  };
  return { request, calls, state };
}

test('recovery never combines majority headers with fork-only settlement state or withdrawal credit', async () => {
  const f=await fixture(), {keccak256}=await import('../../packages/wallet/src/evm-terms.ts');
  const {buildPendingWithdrawals}=await import('../../packages/wallet/src/evm-escrow.ts');
  const profile=structuredClone(f.profile),raw=JSON.parse(Buffer.from(profile.registry.bytes,'base64url'));
  raw.networks[0].deployments[0].runtime.keccak256=Buffer.from(keccak256(Buffer.from('6000','hex'))).toString('hex');
  const bytes=Buffer.from(JSON.stringify(raw));profile.registry.bytes=bytes.toString('base64url');profile.registry.sha256=sha(bytes);
  const options={profile,binding:{chain:'evm',networkId:'local-evm',deploymentId:'escrow-fixture',tradeId:'ab'.repeat(32)},endpointId:'loopback-fixture'};
  const selector=buildPendingWithdrawals(raw.networks[0].deployments[0].address,BUYER,ZERO).data.slice(2,10);
  for(const target of ['trade','credit']){
    const p=rpc(profile,{phase:target==='credit'?2:1,pendingSelector:selector});let forkReads=0;
    p.state.intercept=(method,params)=>{
      if(method!=='eth_call')return undefined;
      const pending=params[0].data.startsWith('0x'+selector);
      if((target==='credit')!==pending)return undefined;
      forkReads++;
      // The other node has a different canonical block at 0x11. Its terminal state/credit cannot
      // establish a recovery snapshot under L, even when the final header check returns L again.
      const at=params[1];
      if(typeof at==='object'&&at.blockHash!=='0x'+'fa'.repeat(32))throw Object.assign(new Error('PRIVATE unknown canonical block'),{code:-32001});
      return target==='credit'?'0x'+word(1000):'0x'+[SELLER,2000,2,BUYER,ZERO,1000].map(word).join('');
    };
    await assert.rejects(api.inspectEvmRecovery({...options,request:p.request}),error=>error.code==='UNAVAILABLE',target);
    assert.equal(forkReads,1,'recovery must not retry by block number');
  }
});
test('builder requires original live proof and exact authenticated canonical ABI before emitting a package', async () => {
  const f = await fixture();
  assert.ok(f.files.some(file => file.path === 'recover.mjs'));
  for (const change of [{ verifiedRelease: { ...f.options.verifiedRelease } }, { registryBytes: new Uint8Array([1]) }, { abiBytes: new Uint8Array([1]) }, { abiPath: 'other.json' }])
    await assert.rejects(builder.buildEvmRecoveryPackage({ ...f.options, ...change, outDir: resolve(temporary, 'bad') }));
});
test('only a missing accepted-release file permits an empty rollback floor', async () => {
  assert.equal(typeof builder.readAcceptedEvmRecoveryRelease,'function');
  const root=resolve(temporary,'accepted-policy'), directory=resolve(root,'registry/testnet'), path=resolve(directory,'sepolia.accepted.json');
  await mkdir(directory,{recursive:true});
  assert.equal(await builder.readAcceptedEvmRecoveryRelease(root),null);
  for(const raw of ['null','false','0','""','true','1','[]','{}','{"sequence":2}',
    '{"sequence":0,"manifestSha256":"'+'a'.repeat(64)+'"}',
    '{"sequence":2,"manifestSha256":"wrong"}',
    '{"sequence":2,"manifestSha256":"'+'a'.repeat(64)+'","extra":true}',
    '{"sequence":2,"sequence":3,"manifestSha256":"'+'a'.repeat(64)+'"}',
    '{', ' '.repeat(8193)]) {
    await writeFile(path,raw);
    await assert.rejects(builder.readAcceptedEvmRecoveryRelease(root),error=>error.code==='RELEASE_ROLLBACK',raw.slice(0,120));
  }
  await rm(path); await mkdir(path);
  await assert.rejects(builder.readAcceptedEvmRecoveryRelease(root),error=>error.code==='RELEASE_ROLLBACK');
  await rm(path,{recursive:true});
});
test('accepted sequence and digest preserve the signature verifier rollback floor and exact resume', async () => {
  assert.equal(typeof builder.readAcceptedEvmRecoveryRelease,'function');
  const root=resolve(temporary,'accepted-resume'), directory=resolve(root,'registry/testnet'), path=resolve(directory,'sepolia.accepted.json');
  await mkdir(directory,{recursive:true});
  const f=registryFixture();
  for(const [sequence,manifestSha256,allowed] of [[3,'a'.repeat(64),false],[2,'a'.repeat(64),false],[2,f.envelope.manifestSha256,true],[1,'a'.repeat(64),true]]) {
    await writeFile(path,JSON.stringify({sequence,manifestSha256}));
    const accepted=await builder.readAcceptedEvmRecoveryRelease(root);
    assert.deepEqual(accepted,{sequence,manifestSha256}); assert.equal(Object.isFrozen(accepted),true);
    const proof=await verifyRelease(f.bytes,f.envelope,[f.key],accepted.sequence,{...f.options,installedManifestSha256:accepted.manifestSha256});
    assert.equal(proof.ok,allowed); if(!allowed)assert.equal(proof.error.code,'RELEASE_ROLLBACK');
  }
});
test('accepted-release rollback state rejects symlinks instead of inheriting another file floor', async () => {
  const root=resolve(temporary,'accepted-symlink'), directory=resolve(root,'registry/testnet'), path=resolve(directory,'sepolia.accepted.json');
  await mkdir(directory,{recursive:true});
  const target=resolve(temporary,'accepted-target.json'); await writeFile(target,JSON.stringify({sequence:9,manifestSha256:'a'.repeat(64)}));
  await symlink(target,path);
  await assert.rejects(builder.readAcceptedEvmRecoveryRelease(root),error=>error.code==='RELEASE_ROLLBACK');
});
test('accepted-release FIFO is refused promptly without waiting for a writer or configured trust pin', async () => {
  const root=resolve(temporary,'accepted-fifo'), directory=resolve(root,'registry/testnet'), path=resolve(directory,'sepolia.accepted.json'), run=promisify(execFile);
  await mkdir(directory,{recursive:true});await run('mkfifo',[path]);
  // Loading the builder imports Vite and its dependency graph. That startup can
  // exceed a second on busy CI; measure the FIFO deadline only after import.
  const body=`import {readAcceptedEvmRecoveryRelease} from ${JSON.stringify(new URL('../recovery/build-evm.mjs',import.meta.url).href)};process.send({ready:true});try{await readAcceptedEvmRecoveryRelease(process.argv[1]);process.send({ok:true});}catch(error){process.send({ok:false,error:{code:error.code}});process.exitCode=1;}`;
  const child=spawn(process.execPath,['--input-type=module','--eval',body,root],{
    stdio:['ignore','ignore','ignore','ipc'],env:{PATH:process.env.PATH??'',TZ:'UTC'},
  });
  let ready=false, timedOut=null, reply;
  const deadline=stage=>setTimeout(()=>{timedOut=stage;child.kill('SIGKILL');},stage==='startup'?10000:1000);
  let timer=deadline('startup');
  try {
    child.on('message',message=>{
      if(message?.ready===true&&!ready){ready=true;clearTimeout(timer);timer=deadline('FIFO read');}
      else reply=message;
    });
    const result=await new Promise((resolve,reject)=>{
      child.once('error',reject);
      child.once('close',(code,signal)=>resolve({code,signal}));
    });
    assert.equal(timedOut,null,`${timedOut} deadline exceeded`);
    assert.equal(ready,true,'the builder must load before exercising FIFO refusal');
    assert.equal(result.signal,null);assert.equal(result.code,1);
    assert.deepEqual(reply,{ok:false,error:{code:'RELEASE_ROLLBACK'}});
  } finally {clearTimeout(timer);if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');}
});
test('oversized accepted-release file is refused before any whole-file allocation', async () => {
  const root=resolve(temporary,'accepted-oversize'), directory=resolve(root,'registry/testnet'), path=resolve(directory,'sepolia.accepted.json');
  await mkdir(directory,{recursive:true});await writeFile(path,' '.repeat(8193));
  const original=fsPromises.readFile;let wholeFileReads=0;
  fsPromises.readFile=async function(file,...args){if(file===path)wholeFileReads++;return original.call(this,file,...args);};syncBuiltinESMExports();
  try {
    await assert.rejects(builder.readAcceptedEvmRecoveryRelease(root),error=>error.code==='RELEASE_ROLLBACK');
    assert.equal(wholeFileReads,0,'the size guard must precede whole-file allocation');
  } finally {fsPromises.readFile=original;syncBuiltinESMExports();}
});
test('accepted-release inspection rejects file replacement between lstat and open', async () => {
  const root=resolve(temporary,'accepted-replaced'), directory=resolve(root,'registry/testnet'), path=resolve(directory,'sepolia.accepted.json');
  const record=JSON.stringify({sequence:9,manifestSha256:'a'.repeat(64)});
  await mkdir(directory,{recursive:true});await writeFile(path,record);
  const original=fsPromises.open;let replaced=false;
  fsPromises.open=async function(file,...args){
    if(file===path&&!replaced){replaced=true;await rename(path,path+'.old');await writeFile(path,record);}
    return original.call(this,file,...args);
  };syncBuiltinESMExports();
  try {await assert.rejects(builder.readAcceptedEvmRecoveryRelease(root),error=>error.code==='RELEASE_ROLLBACK');assert.equal(replaced,true);}
  finally {fsPromises.open=original;syncBuiltinESMExports();}
});
test('accepted-release reader closes its file and wipes its bounded owned read buffer', async () => {
  const root=resolve(temporary,'accepted-wipe'), directory=resolve(root,'registry/testnet'), path=resolve(directory,'sepolia.accepted.json');
  const record={sequence:9,manifestSha256:'a'.repeat(64)};
  await mkdir(directory,{recursive:true});await writeFile(path,JSON.stringify(record));
  const original=fsPromises.open;let captured,closed=false;
  fsPromises.open=async function(file,...args){
    const handle=await original.call(this,file,...args);if(file!==path)return handle;
    return {stat:handle.stat.bind(handle),read:async(buffer,...readArgs)=>{captured=buffer;return handle.read(buffer,...readArgs);},close:async()=>{await handle.close();closed=true;}};
  };syncBuiltinESMExports();
  try {
    assert.deepEqual(await builder.readAcceptedEvmRecoveryRelease(root),record);
    assert.equal(closed,true);assert.ok(captured);assert.ok(captured.length<=8193);assert.equal(captured.every(byte=>byte===0),true);
  } finally {fsPromises.open=original;syncBuiltinESMExports();}
});
test('recovery uses stored latest immutable fields and creates only bound unsigned exits', async () => {
  assert.equal(typeof api.prepareEvmRecovery, 'function');
  const f = await fixture(), { keccak256 } = await import('../../packages/wallet/src/evm-terms.ts');
  // The signed synthetic profile pins the small controlled runtime used below.
  const profile = structuredClone(f.profile), raw = JSON.parse(Buffer.from(profile.registry.bytes, 'base64url'));
  raw.networks[0].deployments[0].runtime.keccak256 = Buffer.from(keccak256(Buffer.from('6000','hex'))).toString('hex');
  const bytes = Buffer.from(JSON.stringify(raw)); profile.registry.bytes = bytes.toString('base64url'); profile.registry.sha256 = sha(bytes);
  const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-fixture', tradeId: 'ab'.repeat(32) };
  const options = { profile, binding, endpointId: 'loopback-fixture' };
  const p = rpc(profile), release = await api.prepareEvmRecovery({ ...options, request: p.request, action: 'release', from: SELLER });
  assert.equal(release.trade.buyer, BUYER); assert.equal(release.trade.amount, '1000'); assert.equal(release.transaction.from, SELLER);
  assert.equal(release.transaction.to, raw.networks[0].deployments[0].address); assert.equal(release.transaction.value, '0x0');
  assert.equal(release.transaction.data, '0x67d42a8b'+'ab'.repeat(32));
  assert.equal(release.historicalOnly, true); assert.equal(release.releaseEnabled, false);
  await assert.rejects(api.prepareEvmRecovery({ ...options, request: p.request, action: 'release', from: BUYER }));
  p.state.timestamp = 2000;
  await assert.rejects(api.prepareEvmRecovery({ ...options, request: p.request, action: 'release', from: SELLER }));
  const refund = await api.prepareEvmRecovery({ ...options, request: p.request, action: 'refund', from: BUYER });
  assert.equal(refund.transaction.data, '0x7249fbb6'+'ab'.repeat(32));
  assert.ok(p.calls.every(call => ['eth_chainId','eth_getBlockByNumber','eth_getCode','eth_call'].includes(call.method)));
  await assert.rejects(api.inspectEvmRecovery({ ...options, request: p.request, endpointId: 'unregistered' }));
  await assert.rejects(api.inspectEvmRecovery({ ...options, request: p.request, binding: { ...binding, deploymentId: 'other' } }));
  p.state.intercept = (method, params, state) => { if (method === 'eth_call') state.anchor = H; };
  await assert.rejects(api.inspectEvmRecovery({ ...options, request: p.request }));
});
test('asynchronous caller mutation cannot replace the deployment, binding or release sender after native inspection', async () => {
  const f = await fixture(), { keccak256 } = await import('../../packages/wallet/src/evm-terms.ts');
  const profile = structuredClone(f.profile), raw = JSON.parse(Buffer.from(profile.registry.bytes, 'base64url'));
  raw.networks[0].deployments[0].runtime.keccak256 = Buffer.from(keccak256(Buffer.from('6000','hex'))).toString('hex');
  const setRegistry = () => { const bytes=Buffer.from(JSON.stringify(raw)); profile.registry.bytes=bytes.toString('base64url'); profile.registry.sha256=sha(bytes); };
  setRegistry();
  const binding = { chain:'evm',networkId:'local-evm',deploymentId:'escrow-fixture',tradeId:'ab'.repeat(32) }, original=raw.networks[0].deployments[0].address;
  const p=rpc(profile), options={profile,binding,endpointId:'loopback-fixture',request:p.request,action:'release',from:SELLER};
  let mutated=false;
  p.state.intercept = method => {
    if (method === 'eth_call' && !mutated) {
      mutated=true; raw.networks[0].deployments[0].address='0x'+'42'.repeat(20); setRegistry();
      binding.tradeId='cd'.repeat(32); options.from=BUYER; options.action='refund';
    }
  };
  const value = await api.prepareEvmRecovery(options);
  assert.equal(mutated,true); assert.equal(value.transaction.to,original); assert.equal(value.transaction.from,SELLER);
  assert.equal(value.transaction.data,'0x67d42a8b'+'ab'.repeat(32)); assert.equal(value.binding.tradeId,'ab'.repeat(32));
});
test('cancellation during the latest native read rejects promptly and never continues late reads', async () => {
  const f=await fixture(), {keccak256}=await import('../../packages/wallet/src/evm-terms.ts');
  const profile=structuredClone(f.profile), raw=JSON.parse(Buffer.from(profile.registry.bytes,'base64url'));
  raw.networks[0].deployments[0].runtime.keccak256=Buffer.from(keccak256(Buffer.from('6000','hex'))).toString('hex');
  const bytes=Buffer.from(JSON.stringify(raw));profile.registry.bytes=bytes.toString('base64url');profile.registry.sha256=sha(bytes);
  const p=rpc(profile), controller=new AbortController(); let entered, release;
  const held=new Promise(done=>release=done), started=new Promise(done=>entered=done);
  p.state.intercept=(method,params)=>{if(method==='eth_getBlockByNumber'&&params[0]==='latest'){entered();return held;}};
  const pending=api.inspectEvmRecovery({profile,binding:{chain:'evm',networkId:'local-evm',deploymentId:'escrow-fixture',tradeId:'ab'.repeat(32)},endpointId:'loopback-fixture',request:p.request,signal:controller.signal});
  await started; const before=p.calls.length; controller.abort();
  let timer;
  try {
    await assert.rejects(Promise.race([pending,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('cancellation did not stop the owned read')),100);})]),error=>error.code==='CANCELLED');
  } finally { clearTimeout(timer); release({number:'0x11',hash:L,timestamp:'0x5dc'}); }
  await pending.catch(()=>undefined); await new Promise(done=>setImmediate(done)); assert.equal(p.calls.length,before);
});
test('portable CLI refuses a FIFO reference without waiting for a writer', async () => {
  const f=await fixture(), fifo=resolve(temporary,'reference.fifo'), run=promisify(execFile);
  await run('mkfifo',[fifo]);
  let result;
  try { result=await run(process.execPath,[f.executable,'inspect','--endpoint','loopback-fixture','--reference',fifo,'--item','0'],{timeout:1000,env:{PATH:process.env.PATH??'',TZ:'UTC'}}); }
  catch(error){result=error;}
  assert.notEqual(result.killed,true,'bounded input must reject non-regular files before waiting on them');
  assert.equal(result.code,1); assert.equal(JSON.parse(result.stdout).ok,false);
  assert.doesNotMatch(result.stdout,/reference\.fifo|PRIVATE/);
});

test('recovery CLI rejects symlinked reference files without opening their targets', async () => {
  const { runRecoveryCli } = await import('../recovery/evm-cli.mjs');
  const target=resolve(temporary,'reference-symlink-target.json'), link=resolve(temporary,'reference-symlink.json');
  await writeFile(target,'{"format":"PRIVATE_UNTRUSTED"}'); await symlink(target,link);
  const actualOpen=fsPromises.open; let openedTarget=0;
  fsPromises.open=async function(file,...args) {
    if (file === link) openedTarget++;
    return actualOpen.call(this,file,...args);
  }; syncBuiltinESMExports();
  try {
    const config={expected:{},profile:{networkId:'local-evm',deploymentId:'escrow-fixture'}};
    await assert.rejects(runRecoveryCli(['inspect','--endpoint','loopback-fixture','--reference',link,'--item','0'],config,temporary),
      error=>error.code==='INVALID_INPUT');
    assert.equal(openedTarget,0,'a symlink must be refused before opening or reading its target');
  } finally { fsPromises.open=actualOpen;syncBuiltinESMExports(); }
});
test('recovery CLI refuses reference inode replacement between lstat and open', async () => {
  const { runRecoveryCli } = await import('../recovery/evm-cli.mjs');
  const path=resolve(temporary,'reference-race.json');
  await writeFile(path,'{"format":"ORIGINAL"}');
  const actualOpen=fsPromises.open; let swapped=false,readReplaced=0;
  fsPromises.open=async function(file,...args) {
    if (file===path&&!swapped) {
      swapped=true;
      await rename(path,path+'.old'); await writeFile(path,'{"format":"REPLACED"}');
      const handle=await actualOpen.call(this,file,...args);
      return { stat:handle.stat.bind(handle),read:async (...args)=>{readReplaced++;return handle.read(...args);},close:handle.close.bind(handle) };
    }
    return actualOpen.call(this,file,...args);
  }; syncBuiltinESMExports();
  try {
    const config={expected:{},profile:{networkId:'local-evm',deploymentId:'escrow-fixture'}};
    await assert.rejects(runRecoveryCli(['inspect','--endpoint','loopback-fixture','--reference',path,'--item','0'],config,temporary),
      error=>error.code==='INVALID_INPUT');
    assert.equal(swapped,true,'exercise the identity check against a replacement inode');
    assert.equal(readReplaced,0,'replacement file contents must not be read after the inode mismatch');
  } finally { fsPromises.open=actualOpen;syncBuiltinESMExports(); }
});

// ---------- receipt verification: settlement, credit creation and withdrawal are three separate facts ----------
const { encodeAbiParameters, encodeEventTopics, encodeFunctionData } = await import('viem');
const parsedAbi = JSON.parse(Buffer.from(abiBytes)), abi = Array.isArray(parsedAbi) ? parsedAbi : parsedAbi.abi;
const TRADE = 'ab'.repeat(32), SECOND = 'cd'.repeat(32), PAYER = '0x'+'77'.repeat(20), TOKEN = '0x'+'44'.repeat(20), ROUTER = '0x'+'88'.repeat(20);
const RELEASE = '0x'+'d1'.repeat(32), SECOND_RELEASE = '0x'+'d2'.repeat(32), REFUND = '0x'+'d3'.repeat(32), WITHDRAW = '0x'+'e1'.repeat(32);
const B1 = '0x'+'01'.repeat(32), B2 = '0x'+'02'.repeat(32), B3 = '0x'+'03'.repeat(32);
const calldata = (functionName, args) => encodeFunctionData({ abi, functionName, args }).toLowerCase();
const escrowLog = (eventName, args, token, amount) => ({ topics: encodeEventTopics({ abi, eventName, args }),
  data: encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [token, amount]) });
const released = (id, token = ZERO) => escrowLog('Released', { tradeId: '0x'+id, buyer: BUYER }, token, 1000n);
const deferredLog = (id, token = ZERO, recipient = BUYER) => escrowLog('PayoutDeferred', { tradeId: '0x'+id, recipient }, token, 1000n);
const withdrawnLog = (amount, { token = ZERO, recipient = BUYER, caller = PAYER } = {}) => escrowLog('Withdrawn', { recipient, caller }, token, amount);
async function verificationProfile() {
  const f = await fixture(), { keccak256 } = await import('../../packages/wallet/src/evm-terms.ts');
  const profile = structuredClone(f.profile), raw = JSON.parse(Buffer.from(profile.registry.bytes, 'base64url'));
  raw.networks[0].assets.push({ id: 'token', kind: 'erc20', address: TOKEN, decimals: 6, transferPolicy: 'exact-transfer' });
  raw.networks[0].deployments[0].supportedAssetIds.push('token');
  raw.networks[0].deployments[0].runtime.keccak256 = Buffer.from(keccak256(Buffer.from('6000','hex'))).toString('hex');
  const bytes = Buffer.from(JSON.stringify(raw)); profile.registry.bytes = bytes.toString('base64url'); profile.registry.sha256 = sha(bytes);
  return { profile, escrow: raw.networks[0].deployments[0].address, genesis: raw.networks[0].genesisHash };
}
/** Finalized blocks 1 (exits), 2 (withdrawal) and 3 (later exits) below a parent-linked finalized head, 0x10 by default. */
async function history({ token = ZERO, credit = 0n, top = 0x10, edit = () => {} } = {}) {
  const { profile, escrow, genesis } = await verificationProfile(), calls = [];
  const finalized = '0x'+top.toString(16), blocks = {};
  for (let n = 0, parentHash = '0x'+word(0); n <= top; n++) {
    const number = '0x'+n.toString(16), hash = n === top ? H : [genesis, B1, B2, B3][n] ?? '0x'+word(0xb10c0000 + n);
    blocks[number] = { number, hash, parentHash, timestamp: n === top ? '0xa00' : ['0x0', '0x100', '0x200'][n] ?? '0x900' }; parentHash = hash;
  }
  const tx = (hash, from, input, block, logs) => ({ hash, from, to: escrow, input, value: '0x0', status: '0x1', block, logs: logs.map(log => ({ address: escrow, ...log })) });
  const chain = { finalized, blocks, credit, trades: { [TRADE]: [2, token], [SECOND]: [2, token] }, txs: Object.fromEntries([
    tx(RELEASE, SELLER, calldata('release', ['0x'+TRADE]), '0x1', [released(TRADE, token), deferredLog(TRADE, token)]),
    tx(SECOND_RELEASE, SELLER, calldata('release', ['0x'+SECOND]), '0x1', [released(SECOND, token), deferredLog(SECOND, token)]),
    tx(WITHDRAW, PAYER, calldata('withdraw', [BUYER, token]), '0x2', [withdrawnLog(2000n, { token })]),
  ].map(value => [value.hash, value])) };
  edit(chain, { tx, escrow });
  const request = async ({ method, params = [] }) => {
    calls.push({ method, params });
    if (method === 'eth_chainId') return '0x7a69';
    if (method === 'eth_getCode') return '0x6000';
    if (method === 'eth_getBlockByNumber') return chain.blocks[params[0] === 'finalized' ? chain.finalized : params[0]] ?? null;
    if (method === 'eth_call') {
      assert.deepEqual(params[1], { blockHash: chain.blocks[chain.finalized].hash, requireCanonical: true });
      if (params[0].data.startsWith(calldata('pendingWithdrawals', [BUYER, token]).slice(0, 10))) return '0x'+word(chain.credit);
      const [phase, asset] = chain.trades[params[0].data.slice(10)] ?? [0];
      return '0x'+(phase ? [SELLER, 2000, phase, BUYER, asset, 1000] : [0,0,0,0,0,0]).map(word).join('');
    }
    const found = chain.txs[params[0]];
    if (!found) return null;
    const at = { blockNumber: found.block, blockHash: found.blockHash ?? chain.blocks[found.block].hash, transactionIndex: '0x0' };
    if (method === 'eth_getTransactionReceipt') return { transactionHash: found.hash, from: found.from, to: found.to, status: found.status, gasUsed: '0x5208', effectiveGasPrice: '0x2', ...at,
      logs: found.logs.map((log, index) => ({ ...log, ...at, transactionHash: found.hash, logIndex: `0x${index}`, removed: false })) };
    if (method === 'eth_getTransactionByHash') return { hash: found.hash, from: found.from, to: found.to, input: found.input, value: found.value, nonce: '0x0', gas: '0x7a120', gasPrice: '0x2', chainId: '0x7a69', ...at };
    throw Error('PRIVATE provider error');
  };
  const common = { profile, endpointId: 'loopback-fixture', request };
  return { calls, chain, common,
    settlement: (hash, tradeId = TRADE) => api.verifyEvmSettlement({ ...common, hash, binding: { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-fixture', tradeId } }),
    withdrawal: (hash = WITHDRAW, recipient = BUYER, asset = token) => api.verifyEvmWithdrawal({ ...common, hash, recipient, token: asset }) };
}
const refuses = (promise, code, label) => assert.rejects(promise, error => { assert.equal(error.code, code, label); return true; }, label);

test('settlement verification keeps the exit, the credit it created and the aggregate credit apart', async () => {
  const c = await history(), value = await c.settlement(RELEASE), bucket = { recipient: BUYER, token: ZERO };
  assert.deepEqual(JSON.parse(JSON.stringify(value)), { kind: 'settlement', binding: { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-fixture', tradeId: TRADE },
    settlement: { state: 'released', caller: SELLER, ...bucket, amount: '1000' }, creditCreated: { ...bucket, amount: '1000' },
    aggregateCredit: { scope: 'recipient-asset-bucket', ...bucket, amount: '0' },
    transaction: { hash: RELEASE, block: { number: '1', hash: B1 }, feeWei: '42000' }, anchor: value.anchor, historicalOnly: true, releaseEnabled: false });
  assert.equal(value.anchor.hash, H);
  // The credit is already zero here, yet nothing in a settlement result claims a withdrawal.
  assert.doesNotMatch(JSON.stringify(value), /withdraw/i);
  assert.ok(c.calls.length <= 20 + 0x10 - 1, `${c.calls.length} reads: 20 plus one per ancestor header`);
  const direct = await history({ credit: 5000n, edit: chain => { chain.txs[RELEASE].logs.pop(); } }), paid = await direct.settlement(RELEASE);
  assert.equal(paid.creditCreated, null); assert.equal(paid.aggregateCredit.amount, '5000', 'another trade may own the shared credit');
});
test('a third-party refund reports its caller separately from the bound seller', async () => {
  const edit = (chain, { tx }) => { chain.trades[TRADE] = [3, ZERO];
    chain.txs[REFUND] = tx(REFUND, PAYER, calldata('refund', ['0x'+TRADE]), '0x3', [escrowLog('Refunded', { tradeId: '0x'+TRADE, seller: SELLER, caller: PAYER }, ZERO, 1000n)]); };
  const c = await history({ edit }), value = await c.settlement(REFUND);
  assert.equal(value.settlement.state, 'refunded'); assert.equal(value.settlement.caller, PAYER); assert.equal(value.settlement.recipient, SELLER); assert.equal(value.creditCreated, null);
  await refuses(c.settlement(RELEASE), 'INTEGRITY_FAILURE', 'a release hash cannot explain a refunded trade');
  const early = await history({ edit: (chain, tools) => { edit(chain, tools); chain.txs[REFUND].block = '0x2'; } });
  await refuses(early.settlement(REFUND), 'INTEGRITY_FAILURE', 'refund before the deadline');
});
test('settlement verification refuses an exit or credit event with another party, token or amount', async () => {
  const exitLog = (buyer, token, amount) => escrowLog('Released', { tradeId: '0x'+TRADE, buyer }, token, amount);
  const creditLog = (token, amount) => escrowLog('PayoutDeferred', { tradeId: '0x'+TRADE, recipient: BUYER }, token, amount);
  const refundLog = (seller, caller, token = ZERO, amount = 1000n) => escrowLog('Refunded', { tradeId: '0x'+TRADE, seller, caller }, token, amount);
  const good = exitLog(BUYER, ZERO, 1000n);
  const release = logs => history({ edit: (chain, { escrow }) => { chain.txs[RELEASE].logs = logs.map(log => ({ address: escrow, ...log })); } });
  const refund = log => history({ edit: (chain, { tx }) => { chain.trades[TRADE] = [3, ZERO]; chain.txs[REFUND] = tx(REFUND, PAYER, calldata('refund', ['0x'+TRADE]), '0x3', [log]); } });
  assert.equal((await (await release([good, creditLog(ZERO, 1000n)])).settlement(RELEASE)).creditCreated.amount, '1000');
  assert.equal((await (await refund(refundLog(SELLER, PAYER))).settlement(REFUND)).settlement.caller, PAYER);
  for (const [label, logs] of Object.entries({
    'released to another buyer': [exitLog(PAYER, ZERO, 1000n)], 'released token': [exitLog(BUYER, TOKEN, 1000n)], 'released amount': [exitLog(BUYER, ZERO, 999n)],
    'credit token': [good, creditLog(TOKEN, 1000n)], 'credit amount': [good, creditLog(ZERO, 999n)],
  })) await refuses((await release(logs)).settlement(RELEASE), 'INTEGRITY_FAILURE', label);
  for (const [label, log] of Object.entries({
    'refunded to another seller': refundLog(PAYER, PAYER), 'refunded by another caller': refundLog(SELLER, BUYER),
    'refunded token': refundLog(SELLER, PAYER, TOKEN), 'refunded amount': refundLog(SELLER, PAYER, ZERO, 1001n),
  })) await refuses((await refund(log)).settlement(REFUND), 'INTEGRITY_FAILURE', label);
});
test('a finalized reverted exit of a still-funded trade is a conflict, never an uncertain or successful settlement', async () => {
  const funded = edit => history({ edit: (chain, tools) => { chain.trades[TRADE][0] = 1; edit?.(chain, tools); } });
  const reverted = (hash, from, action, block = '0x3', id = TRADE) => funded((chain, { tx }) => { chain.txs[hash] = { ...tx(hash, from, calldata(action, ['0x'+id]), block, []), status: '0x0' }; });
  await refuses((await reverted(RELEASE, SELLER, 'release')).settlement(RELEASE), 'CONFLICT', 'late release');
  await refuses((await reverted(RELEASE, PAYER, 'release')).settlement(RELEASE), 'CONFLICT', 'release by another account');
  await refuses((await reverted(REFUND, PAYER, 'refund', '0x2')).settlement(REFUND), 'CONFLICT', 'early refund');
  // Uncertain evidence stays uncertain, including a success that the observed finalized state does not show.
  await refuses((await funded()).settlement('0x'+'ff'.repeat(32)), 'UNAVAILABLE', 'unknown');
  await refuses((await funded()).settlement(RELEASE), 'UNAVAILABLE', 'finalized success against a funded read');
  const pending = await funded(chain => { chain.blocks['0x11'] = { number: '0x11', hash: L, parentHash: H, timestamp: '0xa01' }; Object.assign(chain.txs[RELEASE], { block: '0x11', status: '0x0', logs: [] }); });
  await refuses(pending.settlement(RELEASE), 'UNAVAILABLE', 'a revert that is not finalized');
  // A block that lost a reorganization above the finalized head is ordinary uncertainty, as it is for verify-withdrawal.
  const lostBlock = await funded(chain => { chain.blocks['0x11'] = { number: '0x11', hash: L, parentHash: H, timestamp: '0xa01' }; Object.assign(chain.txs[RELEASE], { block: '0x11', blockHash: B3, status: '0x0', logs: [] }); });
  await refuses(lostBlock.settlement(RELEASE), 'UNAVAILABLE', 'an unfinalized exit in a block that is no longer canonical');
  // Only a call to this escrow for this trade can explain it.
  await refuses((await reverted(RELEASE, SELLER, 'release', '0x3', SECOND)).settlement(RELEASE), 'INTEGRITY_FAILURE', 'another trade');
  await refuses((await funded()).settlement(WITHDRAW), 'INTEGRITY_FAILURE', 'withdrawal hash');
  await refuses((await funded(chain => { Object.assign(chain.txs[RELEASE], { status: '0x0', logs: [], to: ROUTER }); })).settlement(RELEASE), 'INTEGRITY_FAILURE', 'routed');
  await refuses((await funded(chain => { Object.assign(chain.txs[RELEASE], { status: '0x0', logs: [], blockHash: B3 }); })).settlement(RELEASE), 'INTEGRITY_FAILURE', 'reorged');
  await refuses((await funded(chain => { Object.assign(chain.txs[RELEASE], { status: '0x0', logs: [] }); chain.blocks['0x2'].parentHash = L; })).settlement(RELEASE), 'INTEGRITY_FAILURE', 'not an ancestor of the finalized head');
});
/** A still-funded trade whose exit reverted at `block`. The finalized head is `first` for the trade read and `second` for the receipt read. */
async function movingHead({ first, second, block, blockHash, replaced = false }) {
  const c = await history({ top: 0x13, edit: chain => {
    chain.trades[TRADE][0] = 1; chain.finalized = first;
    Object.assign(chain.txs[RELEASE], { block, status: '0x0', logs: [], ...(blockHash ? { blockHash } : {}) });
  } });
  let moved = 0;
  const request = async call => {
    const answer = await c.common.request(call);
    // The tool's own lookup of the transaction is the last read before the receipt job takes its own finalized head.
    if (call.method === 'eth_getTransactionByHash' && !moved++) {
      c.chain.finalized = second;
      if (replaced) c.chain.blocks[second] = { ...c.chain.blocks[second], hash: L };
    }
    return answer;
  };
  const result = api.verifyEvmSettlement({ ...c.common, request, hash: RELEASE, binding: { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-fixture', tradeId: TRADE } });
  return { result, moved: () => moved };
}
test('an exit of a still-funded trade is judged against the finalized head that classified its receipt', async () => {
  const other = '0x'+'fa'.repeat(32);
  const cases = [
    // label, first head, head of the receipt read, receipt height, receipt block hash (default: canonical), expected code
    ['revert exactly at an unmoved head', '0x10', '0x10', '0x10', undefined, 'CONFLICT'],
    ['revert one above an unmoved head', '0x10', '0x10', '0x11', undefined, 'UNAVAILABLE'],
    ['another block exactly at an unmoved head', '0x10', '0x10', '0x10', other, 'INTEGRITY_FAILURE'],
    ['another block one above an unmoved head', '0x10', '0x10', '0x11', other, 'UNAVAILABLE'],
    // The head advanced: heights up to the new head are final for this receipt although the first head was lower.
    ['revert exactly at an advanced head', '0x10', '0x12', '0x12', undefined, 'CONFLICT'],
    ['another block exactly at an advanced head', '0x10', '0x12', '0x12', other, 'INTEGRITY_FAILURE'],
    ['another block between the two heads', '0x10', '0x12', '0x11', other, 'INTEGRITY_FAILURE'],
    ['another block one above an advanced head', '0x10', '0x12', '0x13', other, 'UNAVAILABLE'],
    // A lagging backend answered: what lies above its own head is uncertain, never a contradiction.
    ['another block exactly at a regressed head', '0x12', '0x10', '0x10', other, 'INTEGRITY_FAILURE'],
    ['another block one above a regressed head', '0x12', '0x10', '0x11', other, 'UNAVAILABLE'],
    ['revert one above a regressed head', '0x12', '0x10', '0x11', undefined, 'UNAVAILABLE'],
  ];
  for (const [label, first, second, block, blockHash, code] of cases) {
    const run = await movingHead({ first, second, block, blockHash });
    await refuses(run.result, code, label); assert.ok(run.moved() >= 1, `${label}: reached the receipt read`);
  }
});
test('two finalized blocks at one height contradict each other, whatever the receipt says', async () => {
  for (const [label, block] of [['at the replaced head', '0x10'], ['below it', '0x3'], ['above it', '0x11']]) {
    const run = await movingHead({ first: '0x10', second: '0x10', block, replaced: true });
    await refuses(run.result, 'INTEGRITY_FAILURE', label); assert.ok(run.moved() >= 1);
  }
});
test('one withdrawal of a bucket shared by two trades names neither trade, before and after a new credit', async () => {
  for (const token of [ZERO, TOKEN]) for (const credit of [0n, 1000n]) {
    const c = await history({ token, credit });
    for (const [hash, id] of [[RELEASE, TRADE], [SECOND_RELEASE, SECOND]]) assert.equal((await c.settlement(hash, id)).creditCreated.amount, '1000');
    c.calls.length = 0;
    const value = await c.withdrawal();
    assert.deepEqual(JSON.parse(JSON.stringify(value)), { kind: 'withdrawal', scope: 'recipient-asset-bucket', networkId: 'local-evm', deploymentId: 'escrow-fixture',
      withdrawal: { caller: PAYER, recipient: BUYER, token, amount: '2000' }, transaction: { hash: WITHDRAW, block: { number: '2', hash: B2 }, feeWei: '42000' },
      anchor: value.anchor, historicalOnly: true, releaseEnabled: false });
    assert.doesNotMatch(JSON.stringify(value), new RegExp(`trade|${TRADE}|${SECOND}`, 'i'));
    assert.ok(c.calls.length <= 20 + 0x10 - 2); assert.equal(c.calls.some(call => call.method === 'eth_call'), false, 'a balance is never evidence of a withdrawal');
  }
});
test('verification refuses wrong hash types, terms, buckets, logs and uncertain inclusion', async () => {
  const c = await history();
  await refuses(c.withdrawal(RELEASE), 'INTEGRITY_FAILURE', 'release hash'); await refuses(c.settlement(WITHDRAW), 'INTEGRITY_FAILURE', 'withdrawal hash');
  await refuses(c.settlement(SECOND_RELEASE), 'INTEGRITY_FAILURE', 'other trade release'); await refuses(c.settlement(RELEASE, 'ef'.repeat(32)), 'UNAVAILABLE', 'absent trade');
  await refuses(c.withdrawal(WITHDRAW, SELLER), 'INTEGRITY_FAILURE', 'other recipient'); await refuses(c.withdrawal(WITHDRAW, BUYER, TOKEN), 'INTEGRITY_FAILURE', 'other token');
  await refuses(c.withdrawal(WITHDRAW, BUYER, ROUTER), 'UNSUPPORTED_PROVIDER', 'unregistered token');
  const unknown = '0x'+'ff'.repeat(32);
  await refuses(c.withdrawal(unknown), 'UNAVAILABLE', 'unknown'); await refuses(c.settlement(unknown), 'UNAVAILABLE', 'unknown');
  const cases = {
    'not yet terminal': ['settlement', 'UNAVAILABLE', chain => { chain.trades[TRADE][0] = 1; }],
    'pending withdrawal': ['withdrawal', 'UNAVAILABLE', chain => { chain.blocks['0x11'] = { number: '0x11', hash: L, timestamp: '0xa01' }; chain.txs[WITHDRAW].block = '0x11'; }],
    'reverted withdrawal': ['withdrawal', 'CONFLICT', chain => { Object.assign(chain.txs[WITHDRAW], { status: '0x0', logs: [] }); }],
    'reverted release': ['settlement', 'INTEGRITY_FAILURE', chain => { Object.assign(chain.txs[RELEASE], { status: '0x0', logs: [] }); }],
    'reorged withdrawal': ['withdrawal', 'INTEGRITY_FAILURE', chain => { chain.txs[WITHDRAW].blockHash = B3; }],
    'reorged release': ['settlement', 'INTEGRITY_FAILURE', chain => { chain.txs[RELEASE].blockHash = B3; }],
    'routed withdrawal': ['withdrawal', 'INTEGRITY_FAILURE', chain => { chain.txs[WITHDRAW].to = ROUTER; }],
    'second withdrawal event': ['withdrawal', 'INTEGRITY_FAILURE', chain => { chain.txs[WITHDRAW].logs.push(chain.txs[WITHDRAW].logs[0]); }],
    'event for another recipient': ['withdrawal', 'INTEGRITY_FAILURE', (chain, { escrow }) => { chain.txs[WITHDRAW].logs = [{ address: escrow, ...withdrawnLog(2000n, { recipient: SELLER }) }]; }],
    'credit without an exit': ['settlement', 'INTEGRITY_FAILURE', chain => { chain.txs[RELEASE].logs.shift(); }],
    'credit before its exit': ['settlement', 'INTEGRITY_FAILURE', chain => { chain.txs[RELEASE].logs.reverse(); }],
    'credit for another trade': ['settlement', 'INTEGRITY_FAILURE', (chain, { escrow }) => { chain.txs[RELEASE].logs[1] = { address: escrow, ...deferredLog(SECOND) }; }],
    'credit for another recipient': ['settlement', 'INTEGRITY_FAILURE', (chain, { escrow }) => { chain.txs[RELEASE].logs[1] = { address: escrow, ...deferredLog(TRADE, ZERO, SELLER) }; }],
    'exit event for another trade': ['settlement', 'INTEGRITY_FAILURE', (chain, { escrow }) => { chain.txs[RELEASE].logs[0] = { address: escrow, ...released(SECOND) }; }],
    'withdrawal beside the exit': ['settlement', 'INTEGRITY_FAILURE', (chain, { escrow }) => { chain.txs[RELEASE].logs[1] = { address: escrow, ...withdrawnLog(1000n, { caller: SELLER }) }; }],
    'unknown escrow event': ['settlement', 'INTEGRITY_FAILURE', (chain, { escrow }) => { chain.txs[RELEASE].logs[1] = { address: escrow, topics: [H], data: '0x'+word(0)+word(1) }; }],
  };
  for (const [label, [command, code, edit]] of Object.entries(cases)) await refuses((await history({ edit }))[command](command === 'settlement' ? RELEASE : WITHDRAW), code, label);
});
test('verification binds a receipt to the finalized head through every parent hash, up to the reader bound', async () => {
  const { MAX_ANCESTOR_WALK } = await import('../../packages/chain-evm/src/reader.ts');
  for (const [command, height] of [['settlement', 1], ['withdrawal', 2]]) {
    const hash = command === 'settlement' ? RELEASE : WITHDRAW;
    const edge = await history({ top: height + MAX_ANCESTOR_WALK });
    assert.equal((await edge[command](hash)).transaction.block.number, String(height), `${command} at the bound`);
    const over = await history({ top: height + MAX_ANCESTOR_WALK + 1 });
    await refuses(over[command](hash), 'UNAVAILABLE', `${command} beyond the bound`);
    assert.equal(over.calls.some(call => call.params[0] === '0x'+height.toString(16)), false, 'no height-only header lookup');
    // The header at the receipt's own height agrees with the receipt, but the finalized head does not descend from it.
    for (const broken of ['0x10', '0xa', '0x3']) {
      const fork = await history({ edit: chain => { chain.blocks[broken] = { ...chain.blocks[broken], parentHash: L }; } });
      await refuses(fork[command](hash), 'INTEGRITY_FAILURE', `${command} with a broken link at ${broken}`);
    }
  }
});
test('verification checks its inputs before networking, honours cancellation and only ever reads', async () => {
  const c = await history(), { common } = c;
  for (const hash of [undefined, '', 'ab'.repeat(32), RELEASE.toUpperCase(), RELEASE+'00']) { await refuses(c.settlement(hash), 'INVALID_INPUT'); await refuses(c.withdrawal(hash ?? null), 'INVALID_INPUT'); }
  for (const [recipient, token] of [[ZERO, ZERO], [undefined, ZERO], [BUYER, undefined], [BUYER, 'native'], [BUYER.slice(2), ZERO]])
    await refuses(api.verifyEvmWithdrawal({ ...common, hash: WITHDRAW, recipient, token }), 'INVALID_INPUT');
  const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'other', tradeId: TRADE };
  await refuses(api.verifyEvmSettlement({ ...common, hash: RELEASE, binding }), 'WRONG_CHAIN');
  await refuses(api.verifyEvmWithdrawal({ ...common, hash: WITHDRAW, recipient: BUYER, token: ZERO, endpointId: 'unregistered' }), 'UNSUPPORTED_PROVIDER');
  await refuses(api.verifyEvmWithdrawal({ ...common, hash: WITHDRAW, recipient: BUYER, token: ZERO, signal: AbortSignal.abort() }), 'CANCELLED');
  assert.equal(c.calls.length, 0);
  await c.settlement(RELEASE); await c.withdrawal();
  assert.deepEqual([...new Set(c.calls.map(call => call.method))].sort(),
    ['eth_call', 'eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_getTransactionByHash', 'eth_getTransactionReceipt']);
});
test('the CLI accepts a hash only for verification and never links a withdrawal to a trade', async () => {
  const { runRecoveryCli } = await import('../recovery/evm-cli.mjs');
  const { profile } = await verificationProfile(), config = { expected: {}, profile }, endpoint = ['--endpoint', 'unregistered'];
  const trade = ['--trade-id', TRADE], hash = ['--hash', RELEASE], bucket = ['--recipient', BUYER, '--token', ZERO];
  const attempt = args => runRecoveryCli(args, config, temporary);
  await refuses(attempt(['verify-settlement', ...endpoint, ...trade, ...hash]), 'UNSUPPORTED_PROVIDER', 'reaches endpoint selection');
  await refuses(attempt(['verify-withdrawal', ...endpoint, ...hash, ...bucket]), 'UNSUPPORTED_PROVIDER', 'reaches endpoint selection');
  for (const args of [
    ['verify-settlement', ...endpoint, ...trade], ['verify-settlement', ...endpoint, ...hash], ['verify-settlement', ...trade, ...hash],
    ['verify-settlement', ...endpoint, ...trade, ...hash, '--from', SELLER], ['verify-settlement', ...endpoint, ...trade, ...hash, ...bucket],
    ['verify-settlement', ...endpoint, ...trade, ...hash, ...hash], ['verify-settlement', ...endpoint, ...trade, '--hash', ''],
    ['verify-withdrawal', ...endpoint, ...bucket], ['verify-withdrawal', ...endpoint, ...hash], ['verify-withdrawal', ...hash, ...bucket],
    ['verify-withdrawal', ...endpoint, ...hash, '--recipient', BUYER], ['verify-withdrawal', ...endpoint, ...hash, '--token', ZERO],
    ['verify-withdrawal', ...endpoint, ...hash, ...bucket, ...trade], ['verify-withdrawal', ...endpoint, ...hash, ...bucket, '--from', SELLER],
    ['verify-withdrawal', ...endpoint, ...hash, ...bucket, '--reference', 'a', '--item', '0'], ['verify-withdrawal', 'extra', ...endpoint, ...hash, ...bucket],
    ['inspect', ...endpoint, ...trade, ...hash], ['prepare-withdraw', ...endpoint, ...trade, '--from', SELLER, '--recipient', PAYER], ['prepare-release', ...endpoint, ...trade, '--from', SELLER, ...hash],
  ]) await refuses(attempt(args), 'INVALID_INPUT', args.join(' '));
});

test('recovery CLI prints usage for --help and -h without trust context, sidecars, or networking', async () => {
  const { runRecoveryCli } = await import('../recovery/evm-cli.mjs');
  const f = await fixture();
  const sourceCli = fileURLToPath(new URL('../recovery/evm-cli.mjs', import.meta.url));
  const registerTsx = fileURLToPath(new URL('../test-support/register-tsx.mjs', import.meta.url));
  const isolatedEnv = { PATH: process.env.PATH ?? '', TZ: 'UTC' };
  const expectUsage = text => {
    assert.match(text, /^Usage:/);
    for (const token of ['inspect', 'prepare-release', 'prepare-refund', 'prepare-withdraw', 'verify-settlement', 'verify-withdrawal',
      '--endpoint', '--trade-id', '--reference', '--item', '--from', '--hash', '--recipient', '--token', '--help']) {
      assert.ok(text.includes(token), `usage should mention ${token}`);
    }
  };

  for (const args of [['--help'], ['-h'], ['inspect', '--help']]) {
    const value = await runRecoveryCli(args, null, temporary);
    assert.equal(value.kind, 'help', args.join(' '));
    expectUsage(value.usage);
  }

  for (const args of [['--help'], ['-h'], ['inspect', '--help']]) {
    const builtRun = spawnSync(process.execPath, [f.executable, ...args], { encoding: 'utf8', timeout: 5000, env: isolatedEnv });
    assert.ifError(builtRun.error);
    assert.equal(builtRun.status, 0, `${args.join(' ')}: ${builtRun.stdout} ${builtRun.stderr}`);
    assert.equal(builtRun.stderr, '');
    expectUsage(builtRun.stdout);
  }

  for (const args of [['--help'], ['-h']]) {
    const sourceRun = spawnSync(process.execPath, ['--import', registerTsx, sourceCli, ...args], { encoding: 'utf8', timeout: 5000, env: isolatedEnv });
    assert.ifError(sourceRun.error);
    assert.equal(sourceRun.status, 0, `source ${args.join(' ')}: ${sourceRun.stdout} ${sourceRun.stderr}`);
    assert.equal(sourceRun.stderr, '');
    expectUsage(sourceRun.stdout);
  }

  const noArgs = spawnSync(process.execPath, ['--import', registerTsx, sourceCli], { encoding: 'utf8', timeout: 5000, env: isolatedEnv });
  assert.ifError(noArgs.error);
  assert.equal(noArgs.status, 1);
  assert.deepEqual(JSON.parse(noArgs.stdout), { ok: false, error: { code: 'TRUST_CONTEXT_REQUIRED' } });

  const config = { expected: {}, profile: f.profile };
  for (const bad of [
    ['--help', '--help'], ['--help', '-h'], ['--help', '--endpoint', 'loopback-fixture'],
    ['--help=1'], ['bogus', '--help'], ['inspect', 'extra', '--help'],
  ]) await refuses(runRecoveryCli(bad, config, temporary), 'INVALID_INPUT', bad.join(' '));
});

test('recovery CLI classifies parseArgs syntax errors as INVALID_INPUT instead of UNAVAILABLE', async () => {
  const { runRecoveryCli } = await import('../recovery/evm-cli.mjs');
  const f = await fixture(), config = { expected: {}, profile: f.profile };
  const badArgLists = [
    ['inspect', '--unknown', 'value', '--endpoint', 'loopback-fixture', '--trade-id', TRADE],
    ['inspect', '--tradeid', TRADE, '--endpoint', 'loopback-fixture'],
    ['inspect', '-x'],
    ['inspect', '--endpoint'],
    ['inspect', '--endpoint', '--trade-id', TRADE],
    ['--help=true'],
  ];
  for (const args of badArgLists) {
    await refuses(runRecoveryCli(args, config, temporary), 'INVALID_INPUT', `direct: ${args.join(' ')}`);
    const result = spawnSync(process.execPath, [f.executable, ...args], { encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH ?? '', TZ: 'UTC' } });
    assert.ifError(result.error);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), { ok: false, error: { code: 'INVALID_INPUT' } }, `cli: ${args.join(' ')}`);
  }
});

test('recovery CLI refuses missing, non-regular, or tampered sidecars (including >2 MiB) as ASSET_MISMATCH', async () => {
  const { runRecoveryCli } = await import('../recovery/evm-cli.mjs');
  const f = await fixture(), sidecarDir = resolve(temporary, 'sidecar-cases');
  await mkdir(sidecarDir, { recursive: true });
  const args = ['inspect', '--endpoint', 'unregistered', '--trade-id', TRADE];

  // Missing sidecar -> ASSET_MISMATCH (not UNAVAILABLE from ENOENT)
  await refuses(
    runRecoveryCli(args, { expected: { 'missing.json': { bytes: 2, sha256: sha('{}') } }, profile: f.profile }, sidecarDir),
    'ASSET_MISMATCH', 'missing sidecar'
  );

  // Directory or symlink sidecar -> ASSET_MISMATCH
  const dirSidecar = resolve(sidecarDir, 'dir-sidecar');
  await mkdir(dirSidecar, { recursive: true });
  await refuses(
    runRecoveryCli(args, { expected: { 'dir-sidecar': { bytes: 2, sha256: sha('{}') } }, profile: f.profile }, sidecarDir),
    'ASSET_MISMATCH', 'directory sidecar'
  );
  const targetFile = resolve(sidecarDir, 'target.json'), linkSidecar = resolve(sidecarDir, 'link.json');
  await writeFile(targetFile, '{}');
  await symlink(targetFile, linkSidecar);
  await refuses(
    runRecoveryCli(args, { expected: { 'link.json': { bytes: 2, sha256: sha('{}') } }, profile: f.profile }, sidecarDir),
    'ASSET_MISMATCH', 'symlink sidecar'
  );

  // Wrong digest -> ASSET_MISMATCH
  await refuses(
    runRecoveryCli(args, { expected: { 'target.json': { bytes: 2, sha256: '0'.repeat(64) } }, profile: f.profile }, sidecarDir),
    'ASSET_MISMATCH', 'digest mismatch'
  );

  // Oversized tampered sidecar (> 2 MiB) -> ASSET_MISMATCH before any >2 MiB allocation
  const hugeSidecar = resolve(sidecarDir, 'huge.json');
  await writeFile(hugeSidecar, Buffer.alloc(2 * 1024 * 1024 + 1, 0x20));
  await refuses(
    runRecoveryCli(args, { expected: { 'huge.json': { bytes: 2, sha256: sha('{}') } }, profile: f.profile }, sidecarDir),
    'ASSET_MISMATCH', 'oversized tampered sidecar'
  );
  await refuses(
    runRecoveryCli(args, { expected: { 'huge.json': { bytes: 2 * 1024 * 1024 + 1, sha256: '0'.repeat(64) } }, profile: f.profile }, sidecarDir),
    'ASSET_MISMATCH', 'oversized sidecar exceeds read bound'
  );

  // Built portable CLI with missing sidecar -> ASSET_MISMATCH
  const brokenCopy = resolve(temporary, 'broken-package-copy');
  await cp(f.directory, brokenCopy, { recursive: true });
  await rm(resolve(brokenCopy, 'profile.json'));
  const result = spawnSync(process.execPath, [resolve(brokenCopy, 'recover.mjs'), ...args],
    { encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH ?? '', TZ: 'UTC' } });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), { ok: false, error: { code: 'ASSET_MISMATCH' } });
});

test('recovery CLI classifies missing, directory, and corrupt --reference files as INVALID_INPUT while preserving LIMIT_EXCEEDED', async () => {
  const { runRecoveryCli } = await import('../recovery/evm-cli.mjs');
  const f = await fixture(), config = { expected: {}, profile: f.profile }, refDir = resolve(temporary, 'ref-cases');
  await mkdir(refDir, { recursive: true });
  const runCase = async (refPath, expectedCode, label) => {
    const args = ['inspect', '--endpoint', 'unregistered', '--reference', refPath, '--item', '0'];
    await refuses(runRecoveryCli(args, config, temporary), expectedCode, `direct: ${label}`);
    const result = spawnSync(process.execPath, [f.executable, ...args],
      { encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH ?? '', TZ: 'UTC' } });
    assert.ifError(result.error);
    assert.equal(result.status, 1, label);
    assert.deepEqual(JSON.parse(result.stdout), { ok: false, error: { code: expectedCode } }, `cli: ${label}`);
  };

  await runCase(resolve(refDir, 'does-not-exist.json'), 'INVALID_INPUT', 'missing reference');
  const asDir = resolve(refDir, 'a-directory');
  await mkdir(asDir, { recursive: true });
  await runCase(asDir, 'INVALID_INPUT', 'directory reference');

  const corruptCases = [
    ['truncated.json', '{'],
    ['wrong-schema.json', JSON.stringify({ format: 'wrong', authority: 'unverified-offline-reference', localSnapshotRevision: 1, items: [] })],
    ['empty-items.json', JSON.stringify({ format: 'p2p-offramp/offline-recovery-references/v1', authority: 'unverified-offline-reference', localSnapshotRevision: 1, items: [] })],
    ['invalid-utf8.json', Buffer.from([0xff, 0xfe, 0xfd])],
  ];
  for (const [name, content] of corruptCases) {
    const filePath = resolve(refDir, name);
    await writeFile(filePath, content);
    await runCase(filePath, 'INVALID_INPUT', name);
  }

  const oversized = resolve(refDir, 'oversized.json');
  await writeFile(oversized, Buffer.alloc(128 * 1024 + 1, 0x20));
  await runCase(oversized, 'LIMIT_EXCEEDED', 'oversized reference (>128 KiB)');
});

test('malformed trade IDs refuse as INVALID_INPUT while wrong chain, network, or deployment remain WRONG_CHAIN', async () => {
  const { runRecoveryCli } = await import('../recovery/evm-cli.mjs');
  const c = await history(), { common } = c;
  const f = await fixture(), config = { expected: {}, profile: f.profile };

  // Direct API: malformed trade ID syntax (including 0x-prefixed 64-hex) -> INVALID_INPUT
  for (const badTradeId of ['0x' + TRADE, TRADE.toUpperCase(), 'abcd', 'zz'.repeat(32), '', 'bad trade id']) {
    const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-fixture', tradeId: badTradeId };
    await refuses(api.inspectEvmRecovery({ ...common, binding }), 'INVALID_INPUT', `inspect ${badTradeId}`);
    await refuses(api.prepareEvmRecovery({ ...common, binding, action: 'refund', from: SELLER }), 'INVALID_INPUT', `prepare ${badTradeId}`);
    await refuses(api.verifyEvmSettlement({ ...common, binding, hash: RELEASE }), 'INVALID_INPUT', `verify ${badTradeId}`);
  }
  for (const badBinding of [null, undefined, 'not-an-object', {}, { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-fixture' }]) {
    await refuses(api.inspectEvmRecovery({ ...common, binding: badBinding }), 'INVALID_INPUT', `bad binding ${String(badBinding)}`);
    await refuses(api.verifyEvmSettlement({ ...common, binding: badBinding, hash: RELEASE }), 'INVALID_INPUT', `verify bad binding ${String(badBinding)}`);
  }

  // Direct API: wrong network, deployment, or chain -> still WRONG_CHAIN
  for (const [label, binding] of [
    ['wrong networkId', { chain: 'evm', networkId: 'other-net', deploymentId: 'escrow-fixture', tradeId: TRADE }],
    ['wrong deploymentId', { chain: 'evm', networkId: 'local-evm', deploymentId: 'other-deployment', tradeId: TRADE }],
    ['wrong chain (solana)', { chain: 'solana', networkId: 'solana-devnet', deploymentId: 'escrow-sol', tradeId: 'So1anaTradeIdBase58' }],
  ]) {
    await refuses(api.inspectEvmRecovery({ ...common, binding }), 'WRONG_CHAIN', `inspect ${label}`);
    await refuses(api.prepareEvmRecovery({ ...common, binding, action: 'refund', from: SELLER }), 'WRONG_CHAIN', `prepare ${label}`);
    await refuses(api.verifyEvmSettlement({ ...common, binding, hash: RELEASE }), 'WRONG_CHAIN', `verify ${label}`);
  }
  assert.equal(c.calls.length, 0, 'invalid trade IDs and wrong-chain bindings must refuse before networking');

  // CLI --trade-id: malformed trade ID refuses immediately as INVALID_INPUT
  for (const badTradeId of ['0x' + TRADE, TRADE.toUpperCase(), 'abcd', 'zz'.repeat(32), '']) {
    const args = ['inspect', '--endpoint', 'unregistered', '--trade-id', badTradeId];
    await refuses(runRecoveryCli(args, config, temporary), 'INVALID_INPUT', `cli trade-id ${badTradeId}`);
    const result = spawnSync(process.execPath, [f.executable, ...args],
      { encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH ?? '', TZ: 'UTC' } });
    assert.ifError(result.error);
    assert.equal(result.status, 1, `cli trade-id ${badTradeId}`);
    assert.deepEqual(JSON.parse(result.stdout), { ok: false, error: { code: 'INVALID_INPUT' } }, `cli trade-id ${badTradeId}`);
  }
  await refuses(runRecoveryCli(['prepare-release', '--endpoint', 'unregistered', '--trade-id', '0x' + TRADE, '--from', SELLER], config, temporary), 'INVALID_INPUT', 'cli prepare-release 0x trade-id');
  await refuses(runRecoveryCli(['verify-settlement', '--endpoint', 'unregistered', '--trade-id', '0x' + TRADE, '--hash', RELEASE], config, temporary), 'INVALID_INPUT', 'cli verify-settlement 0x trade-id');

  // CLI --reference: 0x-prefixed EVM trade ID -> INVALID_INPUT; wrong deployment/network/solana -> WRONG_CHAIN
  const refDir = resolve(temporary, 'ref-bindings');
  await mkdir(refDir, { recursive: true });
  const writeRef = async (name, item) => {
    const path = resolve(refDir, name);
    await writeFile(path, JSON.stringify({
      format: 'p2p-offramp/offline-recovery-references/v1',
      authority: 'unverified-offline-reference',
      localSnapshotRevision: 1,
      items: [{ recordId: 'aa'.repeat(16), intentId: Buffer.alloc(32, 7).toString('base64url'), ...item }],
    }));
    return path;
  };
  const ref0x = await writeRef('prefixed.json', {
    binding: { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-fixture', tradeId: '0x' + TRADE },
    account: SELLER, action: 'refund', storedState: 'finalized', chainReference: RELEASE, nonce: '1',
  });
  const refWrongDep = await writeRef('wrong-dep.json', {
    binding: { chain: 'evm', networkId: 'local-evm', deploymentId: 'other-deployment', tradeId: TRADE },
    account: SELLER, action: 'refund', storedState: 'finalized', chainReference: RELEASE, nonce: '1',
  });
  const refWrongNet = await writeRef('wrong-net.json', {
    binding: { chain: 'evm', networkId: 'other-net', deploymentId: 'escrow-fixture', tradeId: TRADE },
    account: SELLER, action: 'refund', storedState: 'finalized', chainReference: RELEASE, nonce: '1',
  });
  const refSolana = await writeRef('solana.json', {
    binding: { chain: 'solana', networkId: 'solana-devnet', deploymentId: 'escrow-sol', tradeId: 'So1anaTradeIdBase58' },
    account: '11111111111111111111111111111111', action: 'refund', storedState: 'finalized', chainReference: null, nonce: null,
  });
  await refuses(runRecoveryCli(['inspect', '--endpoint', 'unregistered', '--reference', ref0x, '--item', '0'], config, temporary), 'INVALID_INPUT', 'reference 0x tradeId');
  await refuses(runRecoveryCli(['inspect', '--endpoint', 'unregistered', '--reference', refWrongDep, '--item', '0'], config, temporary), 'WRONG_CHAIN', 'reference wrong deployment');
  await refuses(runRecoveryCli(['inspect', '--endpoint', 'unregistered', '--reference', refWrongNet, '--item', '0'], config, temporary), 'WRONG_CHAIN', 'reference wrong network');
  await refuses(runRecoveryCli(['inspect', '--endpoint', 'unregistered', '--reference', refSolana, '--item', '0'], config, temporary), 'WRONG_CHAIN', 'reference solana');
  await refuses(runRecoveryCli(['inspect', '--endpoint', 'unregistered', '--trade-id', '', '--reference', refWrongDep, '--item', '0'], config, temporary), 'INVALID_INPUT', 'empty trade-id alongside reference');
});

