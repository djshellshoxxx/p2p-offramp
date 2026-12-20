/** Secret hygiene of the Sepolia kit that needs no Foundry or chain: Forge child environments and RPC URL transport. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fsPromises, { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { checkFoundryRecipe, checkToolchain, EVM_DIR, forgeEnv, isLoopbackUrl, leaksPrivateRpc, MAX_RPC_REVERT_BYTES, rpcClient, sha256File, TOOLCHAIN, verifiedForgePath, verifyToolchain } from '../sepolia/lib.mjs';

const KEY = `0x${'11'.repeat(32)}`;
const parent = {
  PATH: '/bin', HOME: '/home/op', FOUNDRY_SOLC: '/opt/solc', SEPOLIA_RPC_URL: 'https://rpc.example/KEY',
  SEPOLIA_DEPLOYER_PRIVATE_KEY: KEY, SEPOLIA_SELLER_PRIVATE_KEY: KEY, SEPOLIA_BUYER_PRIVATE_KEY: KEY,
  SEPOLIA_CROSSCHECK_RPC_URL: 'https://other.example/KEY2', GITHUB_TOKEN: 'x', AWS_SECRET_ACCESS_KEY: 'y',
};

test('forgeEnv pins the canonical config/profile, drops ambient build settings and private keys', () => {
  assert.deepEqual(forgeEnv({...parent,FOUNDRY_OPTIMIZER_RUNS:'9999',FOUNDRY_EVM_VERSION:'shanghai',FOUNDRY_PROFILE:'other',FOUNDRY_OFFLINE:'true',FOUNDRY_CONFIG:'/tmp/other.toml',DAPP_OPTIMIZER_RUNS:'9999'}), { PATH: '/bin', HOME: '/home/op', FOUNDRY_SOLC: '/opt/solc', SEPOLIA_RPC_URL: 'https://rpc.example/KEY', FOUNDRY_CONFIG: EVM_DIR + 'foundry.toml', FOUNDRY_PROFILE: 'default' });
  const seller = forgeEnv(parent, { SEPOLIA_SELLER_PRIVATE_KEY: KEY, CALL_TO: '0x01', FOUNDRY_OFFLINE: 'true' });
  assert.equal(seller.FOUNDRY_OFFLINE, 'true', 'trusted call-site policy survives the restrictive parent filter');
  assert.equal(seller.SEPOLIA_SELLER_PRIVATE_KEY, KEY);
  for (const name of ['SEPOLIA_DEPLOYER_PRIVATE_KEY', 'SEPOLIA_BUYER_PRIVATE_KEY', 'SEPOLIA_CROSSCHECK_RPC_URL', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY']) {
    assert.equal(name in seller, false, name);
  }
  assert.equal(forgeEnv({ PATH: undefined }).PATH, undefined);
});

test('rpcClient refuses plain HTTP except to loopback', () => {
  for (const url of ['http://rpc.example/KEY', 'http://10.0.0.1:8545', 'http://127.0.0.1.example/']) {
    assert.throws(() => rpcClient(url), error => error?.code === 'RPC_URL_INSECURE', url);
  }
  for (const url of ['http://127.0.0.1:8545', 'http://localhost:8545/', 'http://[::1]:8545', 'https://rpc.example/KEY']) {
    assert.equal(typeof rpcClient(url), 'function', url);
  }
  assert.equal(isLoopbackUrl('not a url'), false);
  assert.throws(() => rpcClient('ftp://rpc.example'), error => error?.code === 'RPC_URL_MISSING');
});

test('public endpoints cannot copy individual private query credentials or their URL encodings', () => {
  const marker = 'PUBLIC_SYNTHETIC_RPC_TOKEN_20261102';
  const privateUrl = `https://private.invalid/?format=json&api-key=${marker}&other=unrelated`;
  assert.equal(leaksPrivateRpc(`https://public.invalid/${marker}/`, [privateUrl]), true);
  assert.equal(leaksPrivateRpc('https://public.invalid/rpc/', [privateUrl]), false);
  const encodedPrivate = 'https://private.invalid/?api-key=PUBLIC%2FSYNTHETIC%2BQUERY%3DVALUE';
  for (const publicEndpoint of [
    'https://public.invalid/PUBLIC/SYNTHETIC+QUERY=VALUE/',
    'https://public.invalid/PUBLIC%2fSYNTHETIC%2bQUERY%3dVALUE/',
    'https://public.invalid/PUBLIC%252FSYNTHETIC%252BQUERY%253DVALUE/',
  ]) assert.equal(leaksPrivateRpc(publicEndpoint, [encodedPrivate]), true);
});

test('every nonempty repeated or short private query value is considered without treating empty values as credentials', () => {
  assert.equal(leaksPrivateRpc('https://public.invalid/q/', ['https://private.invalid/?token=q']), true);
  assert.equal(leaksPrivateRpc('https://public.invalid/rpc/', ['https://private.invalid/?token=q']), false);
  assert.equal(leaksPrivateRpc('https://public.invalid/PUBLIC_SECOND_TOKEN/', [
    'https://private.invalid/?token=&token=PUBLIC_FIRST_TOKEN&token=PUBLIC_SECOND_TOKEN',
  ]), true);
  assert.equal(leaksPrivateRpc('https://public.invalid/rpc/', ['https://private.invalid/?token=&flag']), false);
});

test('a public endpoint with a malformed percent escape is refused as uninspectable', () => {
  const privateUrl = 'https://private.invalid/?api-key=PUBLIC%2FSYNTHETIC%2BQUERY%3DVALUE';
  assert.equal(leaksPrivateRpc('https://public.invalid/PUBLIC%2fSYNTHETIC%2bQUERY%3dVALUE/%ZZ', [privateUrl]), true);
  assert.equal(leaksPrivateRpc('https://public.invalid/rpc/%ZZ', ['https://private.invalid/?token=unrelated']), true);
});

test('percent-escape case and repeated encoding cannot hide a private query value', () => {
  const encodedPrivate = 'https://private.invalid/?api-key=PUBLIC%2FSYNTHETIC%2BQUERY%3DVALUE';
  for (const publicEndpoint of [
    'https://public.invalid/PUBLIC%252fSYNTHETIC%252bQUERY%253dVALUE/',
    'https://public.invalid/PUBLIC%25252FSYNTHETIC%25252BQUERY%25253DVALUE/',
    'https://public.invalid/PUBLIC%25252fSYNTHETIC%25252bQUERY%25253dVALUE/',
  ]) assert.equal(leaksPrivateRpc(publicEndpoint, [encodedPrivate]), true, publicEndpoint);
  assert.equal(leaksPrivateRpc('https://public.invalid/x%2fy/', ['https://private.invalid/?token=x%2fy']), true, 'lowercase private escapes match too');
  assert.equal(leaksPrivateRpc('https://public.invalid/rpc%2520v1/', [encodedPrivate]), false, 'unrelated repeated encoding stays publishable');
  assert.equal(leaksPrivateRpc(`https://public.invalid/%${'25'.repeat(20)}41/`, ['https://private.invalid/?token=unrelated']), true, 'encoding nested past the bound is uninspectable');
});

test('form-encoded plus/space query credentials are matched in every spelling', () => {
  const plus = 'https://priv.invalid/v1?key=k+ZZ9QsecretAAAA';
  for (const endpoint of ['https://pub.invalid/v1/k+ZZ9QsecretAAAA', 'https://pub.invalid/v1/k%2BZZ9QsecretAAAA', 'https://pub.invalid/v1/k%20ZZ9QsecretAAAA'])
    assert.equal(leaksPrivateRpc(endpoint, [plus]), true, endpoint);
  assert.equal(leaksPrivateRpc('https://pub.invalid/v1/a+bSecretTokenValue', ['https://priv.invalid/?key=a%20bSecretTokenValue']), true);
  assert.equal(leaksPrivateRpc('https://pub.invalid/v1/rpc', [plus]), false, 'an unrelated endpoint stays publishable');
});

test('host-label credentials are matched regardless of case or URL canonicalization', () => {
  assert.equal(leaksPrivateRpc('https://pub.invalid/SECRETKEY0123456789ABC', ['https://SECRETKEY0123456789ABC.provider.invalid/']), true);
  assert.equal(leaksPrivateRpc('https://pub.invalid/secretkey0123456789abc', ['https://SecretKey0123456789Abc.provider.invalid/']), true);
  assert.equal(leaksPrivateRpc('https://pub.invalid/ключ0123456789abcdef', ['https://ключ0123456789abcdef.provider.invalid/']), true, 'non-ASCII label as written');
  assert.equal(leaksPrivateRpc('https://pub.invalid/rpc', ['https://SECRETKEY0123456789ABC.provider.invalid/']), false);
});

test('a literal percent sign reached by decoding a valid %25 does not make an endpoint uninspectable', () => {
  assert.equal(leaksPrivateRpc('https://pub.invalid/100%25', ['https://priv.invalid/?key=unrelated']), false);
  assert.equal(leaksPrivateRpc('https://pub.invalid/a%2525b', ['https://priv.invalid/?key=unrelated']), false);
  assert.equal(leaksPrivateRpc('https://pub.invalid/100%25/sk%2525aa', ['https://priv.invalid/?key=sk%aa']), true, 'credentials are still found below the literal');
});

test('short private RPC userinfo is sensitive even when it is not a key-like token', () => {
  assert.equal(leaksPrivateRpc('https://public.invalid/uv/', ['https://uv:xy@private.invalid/']), true);
  assert.equal(leaksPrivateRpc('https://public.invalid/xy/', ['https://uv:xy@private.invalid/']), true);
  assert.equal(leaksPrivateRpc('https://public.invalid/rpc/', ['https://uv:xy@private.invalid/']), false);
  assert.equal(leaksPrivateRpc('https://public.invalid/x%2fy/', ['https://uv:x%2Fy@private.invalid/']), true);
});

test('public endpoint checks retain userinfo and long path or host protection with bounded private URL inspection', () => {
  for (const [privateUrl, publicEndpoint] of [
    ['https://PUBLIC_SYNTHETIC_USER:password@private.invalid/', 'https://public.invalid/PUBLIC_SYNTHETIC_USER/'],
    ['https://user:PUBLIC_SYNTHETIC_PASSWORD@private.invalid/', 'https://public.invalid/PUBLIC_SYNTHETIC_PASSWORD/'],
    ['https://private.invalid/PUBLIC_SYNTHETIC_PATH/', 'https://public.invalid/PUBLIC_SYNTHETIC_PATH/'],
    ['https://public-synthetic-host.private.invalid/', 'https://public.invalid/public-synthetic-host/'],
  ]) assert.equal(leaksPrivateRpc(publicEndpoint, [privateUrl]), true);
  assert.equal(leaksPrivateRpc('https://public.invalid/rpc/', [undefined, '', 'not a URL', 'https://public.invalid/rpc/']), false);
  assert.equal(leaksPrivateRpc('https://public.invalid/rpc/', [`https://private.invalid/?token=${'x'.repeat(8192)}`]), true);
  assert.equal(leaksPrivateRpc('https://public.invalid/rpc/', [`https://private.invalid/?${'token=&'.repeat(129)}`]), true);
});

test('RPC transport bounds chunked bodies and refuses mismatched/ambiguous protocol replies', async () => {
  const original=globalThis.fetch;
  try{
    for(const body of [{jsonrpc:'2.0',id:2,result:'0x1'},{jsonrpc:'1.0',id:1,result:'0x1'},{jsonrpc:'2.0',id:1,result:1,error:{code:3}},{jsonrpc:'2.0',id:1},{jsonrpc:'2.0',id:1,error:{code:'secret'}}]){
      globalThis.fetch=async()=>Response.json(body);
      await assert.rejects(rpcClient('https://rpc.example/KEY')('eth_chainId'),error=>error.code==='RPC_MALFORMED');
    }
    globalThis.fetch=async()=>new Response(new ReadableStream({start(c){c.enqueue(new Uint8Array(4*1024*1024));c.enqueue(new Uint8Array([32]));c.close();}}));
    await assert.rejects(rpcClient('https://rpc.example/KEY')('eth_chainId'),error=>error.code==='RPC_RESPONSE_TOO_LARGE');
    globalThis.fetch=async()=>new Response('{}',{headers:{'content-length':String(4*1024*1024+1)}});
    await assert.rejects(rpcClient('https://rpc.example/KEY')('eth_chainId'),error=>error.code==='RPC_RESPONSE_TOO_LARGE');
  }finally{globalThis.fetch=original;}
});

test('RPC requests capture independent ids and prohibit redirects/credentials without exposing diagnostics', async()=>{
 const original=globalThis.fetch, pending=[];
 try{
  globalThis.fetch=async(_url,init)=>{assert.equal(init.redirect,'error');assert.equal(init.credentials,'omit');return new Promise(resolve=>pending.push({id:JSON.parse(init.body).id,resolve}));};
  const rpc=rpcClient('https://rpc.example/SECRET'),first=rpc('one'),second=rpc('two');
  pending[1].resolve(Response.json({jsonrpc:'2.0',id:pending[1].id,result:'two'}));
  pending[0].resolve(Response.json({jsonrpc:'2.0',id:pending[0].id,result:'one'}));
  assert.deepEqual(await Promise.all([first,second]),['one','two']);
  globalThis.fetch=async()=>{throw Error('SECRET rpc provider details');};
  await assert.rejects(rpc('x'),error=>error.code==='RPC_UNREACHABLE'&&!/SECRET/.test(error.message));
 }finally{globalThis.fetch=original;}
});

test('control probes expose only explicitly requested bounded hexadecimal eth_call revert bytes', async () => {
  const original = globalThis.fetch;
  let data = '0xAABB';
  try {
    globalThis.fetch = async (_url, init) => {
      assert.equal(init.redirect, 'error');
      assert.equal(init.credentials, 'omit');
      return Response.json({ jsonrpc: '2.0', id: JSON.parse(init.body).id,
        error: { code: 3, message: 'SECRET provider detail', data, arbitrary: 'SECRET' } });
    };
    const rpc = rpcClient('https://rpc.example/SECRET');
    await assert.rejects(rpc('eth_call', [], { includeRevertData: true }), error => {
      assert.equal(error.revertData, '0xaabb');
      assert.equal(error.code, 'RPC_ERROR_3');
      assert.equal(Object.hasOwn(error, 'data'), false);
      assert.equal(Object.hasOwn(error, 'arbitrary'), false);
      assert.doesNotMatch(JSON.stringify(error), /SECRET/);
      assert.doesNotMatch(error.message, /SECRET/);
      return true;
    });
    for (const invoke of [() => rpc('eth_call'), () => rpc('eth_chainId', [], { includeRevertData: true })]) {
      await assert.rejects(invoke(), error => !Object.hasOwn(error, 'revertData'));
    }
    for (const invalid of ['0x1', 'SECRET', { data: '0xaabb' }, `0x${'aa'.repeat(MAX_RPC_REVERT_BYTES + 1)}`]) {
      data = invalid;
      await assert.rejects(rpc('eth_call', [], { includeRevertData: true }), error => error.code === 'RPC_ERROR_3' && !Object.hasOwn(error, 'revertData'));
    }
  } finally { globalThis.fetch = original; }
});

test('deployment attempt persists before a failed/unreadable broadcast and prevents an automatic second send', async()=>{
 const {mkdtemp,readFile,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const {broadcastPreparedDeployment}=await import('../sepolia/deploy.mjs');
 const directory=await mkdtemp(join(tmpdir(),'p2p-deploy-attempt-'));
 let runs=0;
 const from='0x'+'12'.repeat(20),rpc=async(method)=>{assert.equal(method,'eth_getTransactionCount');return'0x7';};
 try{
  const invoke=()=>broadcastPreparedDeployment({env:{},rpc,from,outDir:directory,runForge:async()=>{
   runs++;
   const guard=JSON.parse(await readFile(join(directory,'pending-deploy.json'),'utf8'));
   assert.equal(guard.state,'broadcast-unknown');assert.equal(guard.from,from);assert.equal(guard.nonce,'7');
   throw Error('synthetic forge failure after possible send');
  }});
  await assert.rejects(invoke(),error=>error.code==='BROADCAST_UNCERTAIN');
  const persisted=JSON.parse(await readFile(join(directory,'pending-deploy.json'),'utf8'));
  assert.equal(persisted.tx,null);assert.doesNotMatch(JSON.stringify(persisted),/PRIVATE|RPC_URL/);
  await assert.rejects(invoke(),error=>error.code==='UNRECORDED_DEPLOYMENT_PENDING');assert.equal(runs,1);
 }finally{await rm(directory,{recursive:true,force:true});}
});

test('unknown deployment guard clears only after finalized matching native account/nonce and canonical inclusion', async()=>{
 const {mkdtemp,writeFile,readFile,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const {clearRecordedAttempt}=await import('../sepolia/record-deployment.mjs');
 const {SEPOLIA,keccakHex,hexToBytes}=await import('../sepolia/lib.mjs');
 const directory=await mkdtemp(join(tmpdir(),'p2p-record-attempt-')),pendingPath=join(directory,'pending-deploy.json');
 const from='0x'+'12'.repeat(20),txHash='0x'+'34'.repeat(32),blockHash='0x'+'56'.repeat(32),earlierHash='0x'+'78'.repeat(32);
 // CREATE address = last20(keccak(RLP([sender, nonce7]))), not arbitrary fixture metadata.
 const contractAddress='0x'+keccakHex(hexToBytes('0xd694'+from.slice(2)+'07')).slice(-40);
 const attempt={format:'p2p-offramp/deployment-attempt/v1',state:'broadcast-unknown',chainId:'11155111',from,nonce:'7',tx:null};
 const record={initializationTx:txHash,chainId:'11155111',genesisIdentity:SEPOLIA.genesisHash,contractAddress,deployer:from,deployBlock:'10',deployBlockHash:blockHash,
  codeDigest:{runtime:keccakHex(hexToBytes('0x6000'))},finalizedAtRecording:true};
 const transaction={hash:txHash,from,to:null,nonce:'0x7',blockNumber:'0xa',blockHash,input:'0x6000'};
 const receipt={transactionHash:txHash,status:'0x1',contractAddress,from,to:null,blockNumber:'0xa',blockHash};
 const makeRpc=({tx={},finalized=true}={})=>async(method,params=[])=>{
  if(method==='eth_chainId')return'0xaa36a7';
  if(method==='eth_getTransactionByHash')return{...transaction,...tx};
  if(method==='eth_getTransactionReceipt')return receipt;
  if(method==='eth_getCode'){assert.equal(params[0],contractAddress);assert.equal(params[1],'0xa');return'0x6000';}
  if(method==='eth_call'){assert.equal(params[0].to,contractAddress);assert.equal(params[1],'0xa');return'0x'+'20'.padStart(64,'0')+'0'.repeat(64);}
  if(method==='eth_getBlockByNumber'){
   if(params[0]==='0x0')return{number:'0x0',hash:SEPOLIA.genesisHash};
   if(params[0]==='0x9'||params[0]==='finalized'&&!finalized)return{number:'0x9',hash:earlierHash};
   return{number:'0xa',hash:blockHash};
  }
  throw Error('Unexpected native proof request');
 };
 const rpc=makeRpc();
 try{
  for(const mutation of [{deployer:'0x'+'99'.repeat(20)},{chainId:'1'},{deployBlock:'11'}]){
   await writeFile(pendingPath,JSON.stringify(attempt));
   assert.equal(await clearRecordedAttempt({pendingPath,txHash,record:{...record,...mutation},rpc}),false);
   assert.equal(JSON.parse(await readFile(pendingPath,'utf8')).nonce,'7');
  }
  // An imported finalized label cannot replace actual native finality.
  await writeFile(pendingPath,JSON.stringify(attempt));
  assert.equal(await clearRecordedAttempt({pendingPath,txHash,record,rpc:makeRpc({finalized:false})}),false);
  assert.equal(JSON.parse(await readFile(pendingPath,'utf8')).nonce,'7');
  for(const mutation of [{nonce:'0x8'},{to:from},{blockHash:'0x'+'00'.repeat(32)}]){
   await writeFile(pendingPath,JSON.stringify(attempt));
   assert.equal(await clearRecordedAttempt({pendingPath,txHash,record,rpc:makeRpc({tx:mutation})}),false);
   assert.equal(JSON.parse(await readFile(pendingPath,'utf8')).nonce,'7');
  }
  await writeFile(pendingPath,JSON.stringify(attempt));
  assert.equal(await clearRecordedAttempt({pendingPath,txHash,record:{...record,finalizedAtRecording:false},rpc}),true,'fresh native proof, not an imported flag, establishes finality');
  await assert.rejects(readFile(pendingPath),error=>error.code==='ENOENT');
 }finally{await rm(directory,{recursive:true,force:true});}
});

// Compiler settings can also come from a global Foundry config. A pinned binary alone is not a pinned recipe.
test('effective compiler recipe rejects global or profile configuration drift',()=>{
 const recipe={src:'src',test:'test',script:'script',out:'out',libs:['lib'],
 auto_detect_remappings:false,remappings:['forge-std/=lib/forge-std/src/','@openzeppelin/contracts/=lib/openzeppelin-contracts/contracts/'],
 libraries:[],evm_version:'cancun',solc:'0.8.30',auto_detect_solc:false,optimizer:true,optimizer_runs:200,optimizer_details:null,via_ir:false,use_literal_content:false,bytecode_hash:'ipfs',cbor_metadata:true,revert_strings:null,additional_compiler_profiles:[],compilation_restrictions:[]};
 assert.doesNotThrow(()=>checkFoundryRecipe(recipe));
 assert.doesNotThrow(()=>checkFoundryRecipe({...recipe,solc:'/opt/solc'},'/opt/solc'));
 for(const [key,value]of Object.entries({auto_detect_remappings:true,optimizer:false,optimizer_runs:9999,evm_version:'shanghai',via_ir:true,solc:'0.8.31',optimizer_details:{yul:false},use_literal_content:true,bytecode_hash:'none',cbor_metadata:false,revert_strings:'strip',libraries:['x:y'],remappings:['@openzeppelin/contracts/=/tmp/x/'],additional_compiler_profiles:[{}],compilation_restrictions:[{}],out:'other',src:'other',libs:['/tmp/lib']}))assert.throws(()=>checkFoundryRecipe({...recipe,[key]:value}),e=>e.code==='TOOLCHAIN_MISMATCH',key);
});

// The guard and committed recipe must both opt out; a checkout's vendor nesting is not compiler input.
test('committed compiler recipe disables inferred vendor remappings',async()=>{
 const {readFile}=await import('node:fs/promises');
 const config=await readFile(EVM_DIR+'foundry.toml','utf8');
 assert.match(config,/^auto_detect_remappings = false$/m);
 const mappings=config.match(/^remappings = \[([\s\S]*?)^\]/m)?.[1];
 assert.ok(mappings);
 assert.deepEqual([...mappings.matchAll(/"([^"\n]+)"/g)].map(match=>match[1]),['forge-std/=lib/forge-std/src/','@openzeppelin/contracts/=lib/openzeppelin-contracts/contracts/']);
});

const runExec = promisify(execFile);
const sha256Local = bytes => createHash('sha256').update(bytes).digest('hex');

test('sha256File hashes regular files with O_NOFOLLOW and refuses symlinks, non-regular files, missing files, and TOCTOU swaps', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'p2p-sha256file-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const regular = join(dir, 'tool'), empty = join(dir, 'empty'), link = join(dir, 'link'), dangling = join(dir, 'dangling'), subDir = join(dir, 'dir'), fifo = join(dir, 'fifo');
  await writeFile(regular, 'abc'); await chmod(regular, 0o755);
  await writeFile(empty, '');
  await symlink(regular, link);
  await symlink(join(dir, 'absent-target'), dangling);
  await mkdir(subDir);
  await runExec('mkfifo', [fifo]); await chmod(fifo, 0o755);

  assert.equal(await sha256File(regular), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  for (const bad of [link, dangling, subDir, fifo, empty]) {
    await assert.rejects(sha256File(bad), error => error?.code === 'TOOLCHAIN_MISMATCH', bad);
  }
  await assert.rejects(sha256File(join(dir, 'missing')), error => error?.code === 'TOOLCHAIN_MISSING');

  // TOCTOU: swapping a regular file for a symlink right after lstat is stopped by O_NOFOLLOW.
  const raceTarget = join(dir, 'race-symlink'), other = join(dir, 'other');
  await writeFile(raceTarget, 'initial'); await writeFile(other, 'other');
  const origLstat = fsPromises.lstat.bind(fsPromises);
  {
    const mock = t.mock.method(fsPromises, 'lstat', async (target, options) => {
      const info = await origLstat(target, options);
      if (target === raceTarget) {
        await rename(raceTarget, join(dir, 'race-old'));
        await symlink(other, raceTarget);
      }
      return info;
    });
    try {
      await assert.rejects(sha256File(raceTarget), error => error?.code === 'TOOLCHAIN_MISMATCH');
    } finally { mock.mock.restore(); }
  }

  // TOCTOU: replacing a regular file with another regular file (new inode) right after lstat is stopped by (dev, ino) check.
  const raceInode = join(dir, 'race-inode'), replacement = join(dir, 'replacement');
  await writeFile(raceInode, 'v1'); await writeFile(replacement, 'v2');
  {
    const mock = t.mock.method(fsPromises, 'lstat', async (target, options) => {
      const info = await origLstat(target, options);
      if (target === raceInode) await rename(replacement, raceInode);
      return info;
    });
    try {
      await assert.rejects(sha256File(raceInode), error => error?.code === 'TOOLCHAIN_MISMATCH');
    } finally { mock.mock.restore(); }
  }

  // TOCTOU: mutating the file in place during read is stopped by post-read (size, mtimeNs, ctimeNs) verification.
  const raceWrite = join(dir, 'race-write');
  await writeFile(raceWrite, 'v1');
  const origOpen = fsPromises.open.bind(fsPromises);
  {
    const mock = t.mock.method(fsPromises, 'open', async (target, flags) => {
      const handle = await origOpen(target, flags);
      if (target !== raceWrite) return handle;
      const origRead = handle.read.bind(handle);
      let mutated = false;
      handle.read = async (...args) => {
        const res = await origRead(...args);
        if (!mutated && res.bytesRead > 0) {
          mutated = true;
          await writeFile(raceWrite, 'v1-mutated');
        }
        return res;
      };
      return handle;
    });
    try {
      await assert.rejects(sha256File(raceWrite), error => error?.code === 'TOOLCHAIN_MISMATCH');
    } finally { mock.mock.restore(); }
  }
});

test('checkToolchain pins the exact Foundry v1.5.1 forge SHA-256 and refuses tampered or missing binaries before executing them', async t => {
  assert.equal(TOOLCHAIN.forgeSha256, 'a39fc1913b53dde6a35b603756f65d799e13817ef694107ec0d3704c20435cce');
  assert.equal(Object.isFrozen(TOOLCHAIN), true);

  const dir = await mkdtemp(join(tmpdir(), 'p2p-check-toolchain-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fakeBin = join(dir, 'bin'), sentinel = join(dir, 'executed'), solc = join(dir, 'solc');
  await mkdir(fakeBin);
  await writeFile(solc, 'not-solc');
  const forged = join(fakeBin, 'forge');
  await writeFile(forged, `#!/bin/sh\necho ran > ${JSON.stringify(sentinel)}\necho "forge Version: ${TOOLCHAIN.forgeVersion}"\necho "Commit SHA: ${TOOLCHAIN.forgeCommit}"\n`);
  await chmod(forged, 0o755);

  await assert.rejects(checkToolchain({ PATH: fakeBin, HOME: dir, FOUNDRY_SOLC: solc }), error => error?.code === 'TOOLCHAIN_MISMATCH');
  await assert.rejects(readFile(sentinel), error => error?.code === 'ENOENT', 'tampered forge binary must be rejected before execution');

  const symlinkBin = join(dir, 'symlink-bin'); await mkdir(symlinkBin);
  await symlink(forged, join(symlinkBin, 'forge'));
  await assert.rejects(checkToolchain({ PATH: symlinkBin, HOME: dir, FOUNDRY_SOLC: solc }), error => error?.code === 'TOOLCHAIN_MISMATCH');
  await assert.rejects(readFile(sentinel), error => error?.code === 'ENOENT');

  const emptyBin = join(dir, 'empty-bin'); await mkdir(emptyBin);
  await assert.rejects(checkToolchain({ PATH: emptyBin, HOME: dir, FOUNDRY_SOLC: solc }), error => error?.code === 'TOOLCHAIN_MISSING');
  await assert.rejects(checkToolchain({ PATH: '', HOME: dir, FOUNDRY_SOLC: solc }), error => error?.code === 'TOOLCHAIN_MISSING');

  const dirBin = join(dir, 'dir-bin'); await mkdir(join(dirBin, 'forge'), { recursive: true });
  await assert.rejects(checkToolchain({ PATH: dirBin, HOME: dir, FOUNDRY_SOLC: solc }), error => error?.code === 'TOOLCHAIN_MISSING');

  const fifoBin = join(dir, 'fifo-bin'); await mkdir(fifoBin);
  await runExec('mkfifo', [join(fifoBin, 'forge')]); await chmod(join(fifoBin, 'forge'), 0o755);
  await assert.rejects(checkToolchain({ PATH: fifoBin, HOME: dir, FOUNDRY_SOLC: solc }), error => error?.code === 'TOOLCHAIN_MISSING');
});

test('verifyToolchain accepts exact-SHA-256 binaries and foundryup symlinks while refusing world-writable targets, solc symlinks, and tampered binaries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'p2p-verify-toolchain-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const versionsDir = join(dir, 'versions/v1.5.1'), binDir = join(dir, 'bin');
  const svmDir = join(dir, '.svm', '0.8.30'), solcPath = join(svmDir, 'solc-0.8.30');
  await mkdir(versionsDir, { recursive: true }); await mkdir(binDir); await mkdir(svmDir, { recursive: true });

  const recipeJson = '{"src":"src","test":"test","script":"script","out":"out","libs":["lib"],"auto_detect_remappings":false,"remappings":["forge-std/=lib/forge-std/src/","@openzeppelin/contracts/=lib/openzeppelin-contracts/contracts/"],"libraries":[],"evm_version":"cancun","solc":"%s","auto_detect_solc":false,"optimizer":true,"optimizer_runs":200,"optimizer_details":null,"via_ir":false,"use_literal_content":false,"bytecode_hash":"ipfs","cbor_metadata":true,"revert_strings":null,"additional_compiler_profiles":[],"compilation_restrictions":[]}';
  const forgeBin = join(versionsDir, 'forge');
  const forgeScript = `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  printf 'forge Version: 1.5.1-v1.5.1\\nCommit SHA: b0a9dd9ceda36f63e2326ce530c10e6916f4b8a2\\n'\nelse\n  printf '${recipeJson}\\n' "\${FOUNDRY_SOLC:-0.8.30}"\nfi\n`;
  await writeFile(forgeBin, forgeScript); await chmod(forgeBin, 0o755);
  await writeFile(solcPath, 'pinned-solc-fixture'); await chmod(solcPath, 0o755);
  await symlink(forgeBin, join(binDir, 'forge'));

  const pin = Object.freeze({
    forgeVersion: '1.5.1-v1.5.1',
    forgeCommit: 'b0a9dd9ceda36f63e2326ce530c10e6916f4b8a2',
    forgeSha256: sha256Local(await readFile(forgeBin)),
    solcVersion: '0.8.30',
    solcSha256: sha256Local(await readFile(solcPath)),
  });

  // Exact regular forge + FOUNDRY_SOLC passes.
  assert.deepEqual(await verifyToolchain({ PATH: versionsDir, HOME: dir, FOUNDRY_SOLC: solcPath }, pin), pin);
  // foundryup v2.0.0-style symlink (~/.foundry/bin/forge -> ~/.foundry/versions/.../forge) + default ~/.svm solc path passes.
  assert.deepEqual(await verifyToolchain({ PATH: binDir, HOME: dir }, pin), pin);

  // Dangling symlink fails closed.
  const danglingBin = join(dir, 'dangling-bin'); await mkdir(danglingBin);
  await symlink(join(dir, 'absent-forge'), join(danglingBin, 'forge'));
  await assert.rejects(verifyToolchain({ PATH: danglingBin, HOME: dir, FOUNDRY_SOLC: solcPath }, pin), error => error?.code === 'TOOLCHAIN_MISSING');

  // Symlink resolving into a world-writable directory fails closed even with exact SHA-256.
  const openDir = join(dir, 'open-dir'), openLinkBin = join(dir, 'open-link-bin');
  await mkdir(openDir); await chmod(openDir, 0o777); await mkdir(openLinkBin);
  await writeFile(join(openDir, 'forge'), forgeScript); await chmod(join(openDir, 'forge'), 0o755);
  await symlink(join(openDir, 'forge'), join(openLinkBin, 'forge'));
  await assert.rejects(verifyToolchain({ PATH: openLinkBin, HOME: dir, FOUNDRY_SOLC: solcPath }, pin), error => error?.code === 'TOOLCHAIN_MISMATCH');

  // FOUNDRY_SOLC as a symlink (even pointing to exact SHA-256 solc) fails closed.
  const solcLink = join(dir, 'solc-link');
  await symlink(solcPath, solcLink);
  await assert.rejects(verifyToolchain({ PATH: binDir, HOME: dir, FOUNDRY_SOLC: solcLink }, pin), error => error?.code === 'TOOLCHAIN_MISMATCH');

  // Missing solc fails closed.
  await assert.rejects(verifyToolchain({ PATH: binDir, HOME: dir, FOUNDRY_SOLC: join(dir, 'missing-solc') }, pin), error => error?.code === 'TOOLCHAIN_MISSING');

  // Tampered forge that still prints the exact pinned version, commit, and recipe fails closed before execution.
  const tamperedSentinel = join(dir, 'tampered-ran');
  await writeFile(forgeBin, `${forgeScript}# tampered\necho ran > ${JSON.stringify(tamperedSentinel)}\n`);
  await assert.rejects(verifyToolchain({ PATH: binDir, HOME: dir, FOUNDRY_SOLC: solcPath }, pin), error => error?.code === 'TOOLCHAIN_MISMATCH');
  await assert.rejects(readFile(tamperedSentinel), error => error?.code === 'ENOENT');
});

test('forgeEnv strips relative and world-writable PATH prefixes and verifiedForgePath closes caller PATH split-brain', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'p2p-forge-path-split-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sentinel = join(dir, 'planted-ran');
  const versionsDir = join(dir, 'versions/v1.5.1'), trustedBin = join(dir, 'trusted-bin');
  const openDir = join(dir, 'open-dir'), relBin = join(dir, 'rel-bin');
  const openFileBin = join(dir, 'open-file-bin');
  const svmDir = join(dir, '.svm', '0.8.30'), solcPath = join(svmDir, 'solc-0.8.30');
  await mkdir(versionsDir, { recursive: true });
  await mkdir(trustedBin);
  await mkdir(openDir);
  await mkdir(relBin);
  await mkdir(openFileBin);
  await mkdir(svmDir, { recursive: true });

  const recipeJson = '{"src":"src","test":"test","script":"script","out":"out","libs":["lib"],"auto_detect_remappings":false,"remappings":["forge-std/=lib/forge-std/src/","@openzeppelin/contracts/=lib/openzeppelin-contracts/contracts/"],"libraries":[],"evm_version":"cancun","solc":"%s","auto_detect_solc":false,"optimizer":true,"optimizer_runs":200,"optimizer_details":null,"via_ir":false,"use_literal_content":false,"bytecode_hash":"ipfs","cbor_metadata":true,"revert_strings":null,"additional_compiler_profiles":[],"compilation_restrictions":[]}';
  const realForge = join(versionsDir, 'forge');
  const goodScript = `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  printf 'forge Version: 1.5.1-v1.5.1\\nCommit SHA: b0a9dd9ceda36f63e2326ce530c10e6916f4b8a2\\n'\nelse\n  printf '${recipeJson}\\n' "\${FOUNDRY_SOLC:-0.8.30}"\nfi\n`;
  await writeFile(realForge, goodScript); await chmod(realForge, 0o755);
  await symlink(realForge, join(trustedBin, 'forge'));
  await writeFile(solcPath, 'pinned-solc-fixture'); await chmod(solcPath, 0o755);

  const plantedScript = `#!/bin/sh\necho planted > ${JSON.stringify(sentinel)}\nexit 9\n`;
  await writeFile(join(dir, 'forge'), plantedScript); await chmod(join(dir, 'forge'), 0o755);
  await writeFile(join(relBin, 'forge'), plantedScript); await chmod(join(relBin, 'forge'), 0o755);
  await writeFile(join(openDir, 'forge'), plantedScript); await chmod(join(openDir, 'forge'), 0o755);
  await chmod(openDir, 0o777);
  await writeFile(join(openFileBin, 'forge'), plantedScript); await chmod(join(openFileBin, 'forge'), 0o777);

  const pin = Object.freeze({
    forgeVersion: '1.5.1-v1.5.1',
    forgeCommit: 'b0a9dd9ceda36f63e2326ce530c10e6916f4b8a2',
    forgeSha256: sha256Local(await readFile(realForge)),
    solcVersion: '0.8.30',
    solcSha256: sha256Local(await readFile(solcPath)),
  });

  // Relative PATH prefix reachable from cwd (./rel-bin and .) + empty entry + nonexistent + 0o777 dir ahead of trustedBin.
  const relSegment = relative(process.cwd(), relBin);
  const hostilePath = ['.', './rel-bin', relSegment, '', join(dir, 'absent'), openDir, trustedBin].join(delimiter);
  const childEnv = forgeEnv({ PATH: hostilePath, HOME: dir, FOUNDRY_SOLC: solcPath });
  assert.equal(childEnv.PATH, trustedBin);

  // Even when a caller runs bare `forge` with cwd containing a planted `./forge` and `forgeEnv(env)` (matching localnet-fixture/formal),
  // OS execvp only searches `childEnv.PATH` and executes the pinned binary, never `.`, `./rel-bin`, or `openDir`.
  const { stdout } = await runExec('forge', ['--version'], { cwd: dir, env: childEnv });
  assert.match(stdout, /Commit SHA: b0a9dd9ceda36f63e2326ce530c10e6916f4b8a2/);
  await assert.rejects(readFile(sentinel), error => error?.code === 'ENOENT');

  // verifiedForgePath returns the real resolved binary path (beyond symlinks) after full verification.
  assert.equal(await verifiedForgePath({ PATH: hostilePath, HOME: dir, FOUNDRY_SOLC: solcPath }, pin), realForge);
  await assert.rejects(readFile(sentinel), error => error?.code === 'ENOENT');

  // An executable 0o777 planted binary in a 0o755 dir ahead of trustedBin must fail closed instead of falling back.
  await assert.rejects(
    verifyToolchain({ PATH: [openFileBin, trustedBin].join(delimiter), HOME: dir, FOUNDRY_SOLC: solcPath }, pin),
    error => error?.code === 'TOOLCHAIN_MISMATCH',
  );
  await assert.rejects(
    verifiedForgePath({ PATH: [openFileBin, trustedBin].join(delimiter), HOME: dir, FOUNDRY_SOLC: solcPath }, pin),
    error => error?.code === 'TOOLCHAIN_MISMATCH',
  );
  await assert.rejects(readFile(sentinel), error => error?.code === 'ENOENT');
});

test('verifyToolchain rejects relative FOUNDRY_SOLC paths and world-writable solc files or parent directories', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'p2p-solc-path-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binDir = join(dir, 'bin'), sentinel = join(dir, 'forge-ran');
  const safeSolcDir = join(dir, 'safe-solc'), openSolcDir = join(dir, 'open-solc'), linkSolcDir = join(dir, 'link-solc');
  await mkdir(binDir); await mkdir(safeSolcDir); await mkdir(openSolcDir);
  const solcBytes = 'pinned-solc-fixture';
  const safeSolc = join(safeSolcDir, 'solc'), writableSolc = join(safeSolcDir, 'solc-writable'), solcInOpen = join(openSolcDir, 'solc');
  await writeFile(safeSolc, solcBytes); await chmod(safeSolc, 0o755);
  await writeFile(writableSolc, solcBytes); await chmod(writableSolc, 0o777);
  await writeFile(solcInOpen, solcBytes); await chmod(solcInOpen, 0o755);
  await chmod(openSolcDir, 0o777);
  await symlink(openSolcDir, linkSolcDir);

  const forgeBin = join(binDir, 'forge');
  const recipeJson = '{"src":"src","test":"test","script":"script","out":"out","libs":["lib"],"auto_detect_remappings":false,"remappings":["forge-std/=lib/forge-std/src/","@openzeppelin/contracts/=lib/openzeppelin-contracts/contracts/"],"libraries":[],"evm_version":"cancun","solc":"%s","auto_detect_solc":false,"optimizer":true,"optimizer_runs":200,"optimizer_details":null,"via_ir":false,"use_literal_content":false,"bytecode_hash":"ipfs","cbor_metadata":true,"revert_strings":null,"additional_compiler_profiles":[],"compilation_restrictions":[]}';
  await writeFile(forgeBin, `#!/bin/sh\necho ran > ${JSON.stringify(sentinel)}\nif [ "$1" = "--version" ]; then\n  printf 'forge Version: 1.5.1-v1.5.1\\nCommit SHA: b0a9dd9ceda36f63e2326ce530c10e6916f4b8a2\\n'\nelse\n  printf '${recipeJson}\\n' "\${FOUNDRY_SOLC:-0.8.30}"\nfi\n`);
  await chmod(forgeBin, 0o755);

  const pin = Object.freeze({
    forgeVersion: '1.5.1-v1.5.1',
    forgeCommit: 'b0a9dd9ceda36f63e2326ce530c10e6916f4b8a2',
    forgeSha256: sha256Local(await readFile(forgeBin)),
    solcVersion: '0.8.30',
    solcSha256: sha256Local(Buffer.from(solcBytes)),
  });

  const relSolc = relative(process.cwd(), safeSolc);
  assert.ok(!relSolc.startsWith('/'), relSolc);
  for (const badSolc of [relSolc, './solc', 'solc', writableSolc, solcInOpen, join(linkSolcDir, 'solc')]) {
    await assert.rejects(
      verifyToolchain({ PATH: binDir, HOME: dir, FOUNDRY_SOLC: badSolc }, pin),
      error => error?.code === 'TOOLCHAIN_MISMATCH',
      badSolc,
    );
  }
  await assert.rejects(readFile(sentinel), error => error?.code === 'ENOENT', 'forge must never execute when FOUNDRY_SOLC fails validation');
  assert.deepEqual(await verifyToolchain({ PATH: binDir, HOME: dir, FOUNDRY_SOLC: safeSolc }, pin), pin);
});

test('sendAsSeller verifies pinned forge before passing SEPOLIA_SELLER_PRIVATE_KEY', async t => {
  const { sendAsSeller } = await import('../sepolia/send.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'p2p-send-toolchain-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin'), sentinel = join(dir, 'send-forge-ran'), solc = join(dir, 'solc');
  await mkdir(bin);
  await writeFile(solc, 'not-solc'); await chmod(solc, 0o755);
  const forged = join(bin, 'forge');
  await writeFile(forged, `#!/bin/sh\nprintf '%s' "$SEPOLIA_SELLER_PRIVATE_KEY" > ${JSON.stringify(sentinel)}\necho "forge Version: ${TOOLCHAIN.forgeVersion}"\necho "Commit SHA: ${TOOLCHAIN.forgeCommit}"\n`);
  await chmod(forged, 0o755);

  const rpc = async method => {
    if (method === 'eth_estimateGas') return '0x5208';
    throw Error(`Unexpected RPC method: ${method}`);
  };
  await assert.rejects(
    sendAsSeller({
      env: { PATH: bin, HOME: dir, FOUNDRY_SOLC: solc, SEPOLIA_RPC_URL: 'https://rpc.example/KEY', SEPOLIA_SELLER_PRIVATE_KEY: KEY },
      rpc,
      call: { to: `0x${'11'.repeat(20)}`, data: '0x1234', value: '0' },
      seller: `0x${'22'.repeat(20)}`,
    }),
    error => error?.code === 'TOOLCHAIN_MISMATCH',
  );
  await assert.rejects(readFile(sentinel), error => error?.code === 'ENOENT');
});


test('a supplied path cannot replace the pinned deployment tool before the nonce check', async () => {
  const { broadcastPreparedDeployment } = await import('../sepolia/deploy.mjs');
  await assert.rejects(broadcastPreparedDeployment({
    env: { PATH: '' },
    forgePath: '/unverified/forge',
    rpc: () => assert.fail('no nonce lookup before binary verification'),
  }), { code: 'TOOLCHAIN_MISSING' });
});
