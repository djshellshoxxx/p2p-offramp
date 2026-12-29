#!/usr/bin/env node
/** Portable G25 canonical-EVM recovery proof. Private loopback Anvil and public
 * development accounts only. The copied recovery executable has no loader,
 * checkout dependencies or signing keys. Only this separate fixture wallet
 * submits its unsigned plans; the executable's RPC proxy permits reads only. */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createServer as createHttpsServer } from 'node:https';
import { createServer } from 'node:net';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { verifyRelease } from '../packages/security/src/release-manifest.ts';
import { fixture, sha } from '../packages/security/test/lib/release-fixture.mjs';
import { FUNCTION_SIGNATURES, buildErc20Approve, buildFundNative, buildFundToken, buildGetTrade, buildPendingWithdrawals, buildRelease, buildSetAccept, buildWithdraw, decodeTrade, selectorOf } from '../packages/wallet/src/evm-escrow.ts';
import { addressWord, evmTermsHash, keccak256, uintWord } from '../packages/wallet/src/evm-terms.ts';
import { buildEvmRecoveryPackage } from './recovery/build-evm.mjs';
import { checkToolchain, forgeEnv, rpcClient } from './sepolia/lib.mjs';

const run = promisify(execFile), ROOT = fileURLToPath(new URL('../', import.meta.url));
const FOUNDRY = process.env.FOUNDRY_BIN ?? `${homedir()}/.foundry/bin`;
const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('SEPOLIA_')));
const ENV = { ...inherited, PATH: `${FOUNDRY}:${inherited.PATH ?? ''}` };
const ANVIL = existsSync(`${FOUNDRY}/anvil`) ? `${FOUNDRY}/anvil` : 'anvil';
const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // Published Anvil development key.
const ZERO = `0x${'0'.repeat(40)}`, AMOUNT = 1_000_000_000_000_000n, TOKEN_AMOUNT = 25n * 10n ** 18n, U256 = (1n << 256n) - 1n;
const quantity = value => `0x${BigInt(value).toString(16)}`;
const hex = value => Buffer.from(value).toString('hex');
const good = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const methods = [], checks = [], stateReads = new Set(['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_call']);
// Only the verify commands may also read one receipt and its transaction.
const allowed = new Set([...stateReads, 'eth_getTransactionReceipt', 'eth_getTransactionByHash']);
const pass = label => { checks.push(label); console.log(`ok - ${label}`); };
const temporary = await mkdtemp(resolve(tmpdir(), 'p2p-evm-recovery-'));
const certificatePath = resolve(temporary, 'loopback-cert.pem');
let anvil, proxy, rpc, accounts, escrow, token, portable, mode = null, latestAnchor;

const freePort = () => new Promise((done, fail) => {
  const server = createServer(); server.once('error', fail);
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(error => error ? fail(error) : done(port)); });
});
const mine = (count = 5) => rpc('anvil_mine', [quantity(count)]);
const block = tag => rpc('eth_getBlockByNumber', [tag, false]);
const chainTime = async () => BigInt((await block('latest')).timestamp);
async function send(from, call) {
  const hash = await rpc('eth_sendTransaction', [{ from, to: call.to, data: call.data, value: quantity(call.value ?? '0'), gas: '0x7a120' }]);
  let receipt;
  for (let attempt = 0; attempt < 100; attempt++) {
    receipt = await rpc('eth_getTransactionReceipt', [hash]); if (receipt) break;
    await new Promise(done => setTimeout(done, 20));
  }
  assert.equal(receipt?.status, '0x1', 'separate fixture-wallet transaction succeeded'); return receipt;
}
async function stored(tradeId) {
  const call = buildGetTrade(escrow, tradeId);
  return decodeTrade(await rpc('eth_call', [{ to: call.to, data: call.data }, 'latest']));
}
function terms(label, now, buyer = accounts[1]) {
  return { orderId: sha(`recovery-${label}`), revision: '1', networkId: 'local-evm', deploymentId: 'escrow-local-v1',
    seller: accounts[0], buyer, assetKind: 'native', asset: ZERO, amountBaseUnits: String(AMOUNT),
    privateAgreementHash: sha('synthetic independent recovery'), capabilitiesHash: sha('core-only'), sellerNonce: sha(`nonce-${label}`),
    acceptBeforeSeconds: String(now + 600n), escrowExpirySeconds: String(now + 3600n) };
}
async function fund(label, buyer) {
  const value = terms(label, await chainTime(), buyer), domain = { chainId: '31337', verifyingContract: escrow };
  await send(accounts[0], buildFundNative(domain, value)); await mine();
  return { terms: value, tradeId: evmTermsHash(domain, value) };
}
async function fundToken(label, buyer) {
  const value = { ...terms(label, await chainTime(), buyer), assetKind: 'erc20', asset: token, amountBaseUnits: String(TOKEN_AMOUNT) };
  const domain = { chainId: '31337', verifyingContract: escrow };
  await send(accounts[0], buildErc20Approve(token, escrow, value.amountBaseUnits));
  await send(accounts[0], buildFundToken(domain, value)); await mine();
  return { terms: value, tradeId: evmTermsHash(domain, value) };
}
const tokenCall = (signature, ...words) => ({ to: token, data: `0x${selectorOf(signature)}${words.map(hex).join('')}` });
const tokenBalance = async account => BigInt(await rpc('eth_call', [tokenCall(FUNCTION_SIGNATURES.balanceOf, addressWord(account)), 'latest']));
const nativeBalance = async account => BigInt(await rpc('eth_getBalance', [account, 'latest']));
const setBlocked = (account, blocked) => send(accounts[0], tokenCall('setBlacklisted(address,bool)', addressWord(account), uintWord(blocked ? 1n : 0n, 1n)));
async function pendingCredit(recipient, asset) {
  const call = buildPendingWithdrawals(escrow, recipient, asset);
  return BigInt(await rpc('eth_call', [{ to: call.to, data: call.data }, 'latest']));
}
async function cli(command, args, { succeeds = true, fault = null, endpointId = 'recovery-loopback' } = {}) {
  mode = fault; latestAnchor = undefined; const firstRead = methods.length;
  let result;
  try {
    result = await run(process.execPath, [portable, command, '--endpoint', endpointId, ...args],
      { cwd: resolve(temporary, 'consumer'), env: { PATH: inherited.PATH ?? '', TZ: 'UTC', NODE_EXTRA_CA_CERTS: certificatePath }, timeout: 15_000, maxBuffer: 128 * 1024 });
  } catch (error) { result = error; }
  finally { mode = null; }
  if (!command.startsWith('verify-')) assert.ok(methods.slice(firstRead).every(method => stateReads.has(method)), `${command} read a receipt`);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, succeeds, `${command}: ${result.stdout}`);
  if (succeeds) { assert.equal(result.code, undefined); return parsed.value; }
  assert.ok(result.code !== undefined); assert.equal(typeof parsed.error.code, 'string');
  assert.equal(Object.hasOwn(parsed, 'value'), false); assert.doesNotMatch(result.stdout, /https?:|SECRET|privateKey/);
  return parsed.error;
}
const verifySettlement = (trade, hash, options) => cli('verify-settlement', ['--trade-id', trade.tradeId, '--hash', hash], options);
async function verifyWithdrawal(hash, recipient, { asset = ZERO, ...options } = {}) {
  const value = await cli('verify-withdrawal', ['--hash', hash, '--recipient', recipient, '--token', asset], options);
  assert.doesNotMatch(JSON.stringify(value), /trade/i); return value;
}
async function deploy(target, args = []) {
  const result = await run('forge', ['create', target, '--rpc-url', rpc.url, '--private-key', KEY, '--broadcast', '--json', ...args],
    { cwd: resolve(ROOT, 'contracts/evm'), env: forgeEnv(ENV, { FOUNDRY_OFFLINE: 'true' }), timeout: 30_000, maxBuffer: 1 << 20 });
  return JSON.parse(result.stdout.slice(result.stdout.indexOf('{'))).deployedTo.toLowerCase();
}

try {
  await checkToolchain(ENV);
  const port = await freePort(), url = `http://127.0.0.1:${port}/`;
  rpc = Object.assign(rpcClient(url, { timeoutMs: 5000 }), { url });
  anvil = spawn(ANVIL, ['--host', '127.0.0.1', '--port', String(port), '--silent', '--chain-id', '31337', '--slots-in-an-epoch', '1'],
    { env: forgeEnv(ENV), stdio: 'ignore' });
  let spawnError; anvil.once('error', error => { spawnError = error; });
  for (let attempt = 0; ; attempt++) {
    try { await rpc('eth_chainId'); break; }
    catch { if (spawnError || anvil.exitCode !== null || attempt >= 100) throw Error('Local Anvil startup failed'); await new Promise(done => setTimeout(done, 50)); }
  }
  accounts = (await rpc('eth_accounts')).map(value => value.toLowerCase());
  token = await deploy('test/mocks/Mocks.sol:BlacklistToken');
  escrow = await deploy('src/BasicEscrow.sol:BasicEscrow', ['--constructor-args', `[${token}]`]); await mine();

  const certificateKeyPath = resolve(temporary, 'loopback-key.pem');
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', certificateKeyPath, '-out', certificatePath,
    '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { timeout: 10_000, maxBuffer: 1 << 20 });
  proxy = createHttpsServer({ key: await readFile(certificateKeyPath), cert: await readFile(certificatePath) }, async (request, response) => {
    try {
      let text = ''; for await (const part of request) { text += part; assert.ok(text.length <= 65_536); }
      const call = JSON.parse(text); methods.push(call.method); assert.ok(allowed.has(call.method), `recovery attempted ${call.method}`);
      let result = await rpc(call.method, call.params);
      if (mode === 'chain' && call.method === 'eth_chainId') result = '0x1';
      if (mode === 'genesis' && call.method === 'eth_getBlockByNumber' && call.params[0] === '0x0') result = { ...result, hash: `0x${'ab'.repeat(32)}` };
      if (mode === 'runtime' && call.method === 'eth_getCode') result = '0x6000';
      if (call.method === 'eth_getBlockByNumber' && call.params[0] === 'latest') latestAnchor = result;
      else if (mode === 'anchor' && latestAnchor && call.method === 'eth_getBlockByNumber' && /^0x[0-9a-f]+$/.test(call.params[0]) && BigInt(call.params[0]) === BigInt(latestAnchor.number))
        result = { ...result, hash: `0x${'ac'.repeat(32)}` };
      response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result }));
    } catch { response.writeHead(500); response.end('{}'); }
  });
  await new Promise((done, fail) => { proxy.once('error', fail); proxy.listen(0, '127.0.0.1', done); });
  const proxyUrl = `https://127.0.0.1:${proxy.address().port}/`;
  const raw = JSON.parse(await readFile(resolve(ROOT, 'packages/domain/test/fixtures/local-evm-scenario/registry.json')));
  raw.releaseId = 'recovery-local-fixture';
  const network = raw.networks[0]; network.genesisHash = (await block('0x0')).hash;
  network.endpoints = [{ id: 'recovery-loopback', url: proxyUrl }];
  network.assets = network.assets.map(value => value.kind === 'erc20' ? { ...value, address: token, decimals: 18 } : value);
  network.deployments = [{ ...network.deployments[0], address: escrow,
    runtime: { kind: 'evm-code', keccak256: hex(keccak256(Buffer.from((await rpc('eth_getCode', [escrow, 'latest'])).slice(2), 'hex'))), upgradeable: false } }];
  const registryBytes = new TextEncoder().encode(JSON.stringify(raw)), registryPath = 'registry.json';
  const abiBytes = new Uint8Array(await readFile(resolve(ROOT, 'contracts/evm/abi/BasicEscrow.json'))), abiPath = 'BasicEscrow.json';
  const assets = [{ path: abiPath, bytes: abiBytes }, { path: registryPath, bytes: registryBytes }];
  const signed = fixture(manifest => { manifest.releaseId = raw.releaseId; manifest.assets = assets.map(({ path, bytes }) => ({ path, bytes: bytes.length, sha256: sha(bytes) })); });
  const verifiedRelease = good(await verifyRelease(signed.bytes, signed.envelope, [signed.key], 0,
    { channel: 'fixture-beta', assets, nowSeconds: () => 1500 }));
  const bundle = await buildEvmRecoveryPackage({ verifiedRelease, registryPath, registryBytes, abiPath, abiBytes,
    networkId: network.id, deploymentId: network.deployments[0].id, outDir: resolve(temporary, 'built') });
  await mkdir(resolve(temporary, 'consumer')); await cp(bundle.directory, resolve(temporary, 'consumer/recovery'), { recursive: true });
  await rm(bundle.directory, { recursive: true });
  portable = resolve(temporary, 'consumer/recovery', basename(bundle.executable));
  assert.equal((await verifyRelease(signed.bytes, signed.envelope, [signed.key], 0,
    { channel: 'fixture-beta', assets, nowSeconds: () => 2000 })).error.code, 'MANIFEST_EXPIRED');

  const release = await fund('release');
  const snapshot = await cli('inspect', ['--trade-id', release.tradeId]);
  assert.equal(snapshot.historicalOnly, true); assert.equal(snapshot.releaseEnabled, false);
  assert.deepEqual(snapshot.trade, await stored(release.tradeId)); assert.equal(Object.hasOwn(snapshot, 'transaction'), false);
  pass('copied bundle runs with Node alone and reads original escrow after its release manifest expires');

  const hints = { format: 'p2p-offramp/offline-recovery-references/v1', authority: 'unverified-offline-reference', localSnapshotRevision: 7,
    items: [{ recordId: 'aa'.repeat(16), intentId: Buffer.alloc(32, 7).toString('base64url'),
      binding: { chain: 'evm', networkId: network.id, deploymentId: network.deployments[0].id, tradeId: release.tradeId },
      account: accounts[9], action: 'refund', storedState: 'finalized', chainReference: `0x${'ab'.repeat(32)}`, nonce: '99' }] };
  const reference = resolve(temporary, 'consumer/references.json'); await writeFile(reference, JSON.stringify(hints));
  const releasePlan = await cli('prepare-release', ['--reference', reference, '--item', '0', '--from', accounts[0]]);
  assert.equal(releasePlan.trade.seller, accounts[0]); assert.equal(releasePlan.trade.buyer, accounts[1]);
  assert.equal(releasePlan.transaction.to, escrow); assert.equal(releasePlan.transaction.value, '0x0');
  assert.equal(releasePlan.transaction.chainId, '0x7a69');
  await cli('prepare-release', ['--trade-id', release.tradeId, '--from', accounts[2]], { succeeds: false });
  await cli('prepare-refund', ['--trade-id', release.tradeId, '--from', accounts[2]], { succeeds: false });
  const buyerBefore = BigInt(await rpc('eth_getBalance', [accounts[1], 'latest']));
  const releaseHash = (await send(accounts[0], releasePlan.transaction)).transactionHash; await mine();
  assert.equal((await stored(release.tradeId)).state, 'released');
  assert.equal(BigInt(await rpc('eth_getBalance', [accounts[1], 'latest'])) - buyerBefore, AMOUNT);
  await cli('prepare-release', ['--trade-id', release.tradeId, '--from', accounts[0]], { succeeds: false });
  pass('unverified journal hints do not override native parties; only bound-seller pre-expiry release is prepared and paid');

  const refund = await fund('refund');
  await rpc('evm_setNextBlockTimestamp', [Number(refund.terms.escrowExpirySeconds)]); await mine(1);
  await cli('prepare-release', ['--trade-id', refund.tradeId, '--from', accounts[0]], { succeeds: false });
  const late = buildRelease(escrow, refund.tradeId);
  const lateHash = await rpc('eth_sendTransaction', [{ from: accounts[0], to: late.to, data: late.data, value: '0x0', gas: '0x7a120' }]); await mine();
  assert.equal((await rpc('eth_getTransactionReceipt', [lateHash])).status, '0x0'); assert.equal((await stored(refund.tradeId)).state, 'funded');
  assert.equal((await verifySettlement(refund, lateHash, { succeeds: false })).code, 'CONFLICT', 'a finalized reverted release settled nothing');
  const refundPlan = await cli('prepare-refund', ['--trade-id', refund.tradeId, '--from', accounts[2]]);
  const sellerBefore = BigInt(await rpc('eth_getBalance', [accounts[0], 'latest']));
  const refundHash = (await send(accounts[2], refundPlan.transaction)).transactionHash; await mine();
  assert.equal((await stored(refund.tradeId)).state, 'refunded');
  assert.equal(BigInt(await rpc('eth_getBalance', [accounts[0], 'latest'])) - sellerBefore, AMOUNT);
  pass('latest chain deadline disables release and permits anyone to refund only the bound seller');

  const receiver = await deploy('test/mocks/Mocks.sol:RevertingReceiver');
  const deferred = await fund('deferred', receiver);
  const deferredPlan = await cli('prepare-release', ['--trade-id', deferred.tradeId, '--from', accounts[0]]);
  const deferredHash = (await send(accounts[0], deferredPlan.transaction)).transactionHash; await mine();
  const credit = await cli('inspect', ['--trade-id', deferred.tradeId]);
  assert.equal(credit.pendingWithdrawal.recipient, receiver); assert.equal(credit.pendingWithdrawal.amount, String(AMOUNT));
  await send(accounts[0], buildSetAccept(receiver, true));
  const withdrawal = await cli('prepare-withdraw', ['--trade-id', deferred.tradeId, '--from', accounts[2]]);
  assert.equal(withdrawal.pendingWithdrawal.recipient, receiver);
  await cli('prepare-withdraw', ['--trade-id', deferred.tradeId, '--from', accounts[2], '--recipient', accounts[2]], { succeeds: false });
  const settledBefore = await verifySettlement(deferred, deferredHash);
  const withdrawalHash = (await send(accounts[2], withdrawal.transaction)).transactionHash;
  assert.equal((await verifyWithdrawal(withdrawalHash, receiver, { succeeds: false })).code, 'UNAVAILABLE', 'mined but not finalized');
  await mine();
  assert.equal(BigInt(await rpc('eth_getBalance', [receiver, 'latest'])), AMOUNT);
  assert.equal((await cli('inspect', ['--trade-id', deferred.tradeId])).pendingWithdrawal.amount, '0');
  assert.equal(BigInt(await rpc('eth_getBalance', [escrow, 'latest'])), 0n);
  pass('deferred principal is withdrawn only to its immutable native beneficiary by a separate fixture wallet');

  const direct = await verifySettlement(release, releaseHash), thirdParty = await verifySettlement(refund, refundHash);
  assert.deepEqual(direct.settlement, { state: 'released', caller: accounts[0], recipient: accounts[1], token: ZERO, amount: String(AMOUNT) });
  assert.equal(direct.creditCreated, null);
  assert.deepEqual(thirdParty.settlement, { state: 'refunded', caller: accounts[2], recipient: accounts[0], token: ZERO, amount: String(AMOUNT) });
  const settledAfter = await verifySettlement(deferred, deferredHash);
  assert.equal(settledBefore.aggregateCredit.amount, String(AMOUNT)); assert.equal(settledAfter.aggregateCredit.amount, '0');
  for (const value of [settledBefore, settledAfter]) assert.equal(value.creditCreated.amount, String(AMOUNT));
  const paid = await verifyWithdrawal(withdrawalHash, receiver), receipt = await rpc('eth_getTransactionReceipt', [withdrawalHash]);
  assert.deepEqual(paid.withdrawal, { caller: accounts[2], recipient: receiver, token: ZERO, amount: String(AMOUNT) });
  assert.equal(paid.transaction.feeWei, String(BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice)));
  pass('copied bundle verifies a direct release, a third-party refund, a deferred release and its later withdrawal by hash');

  await send(accounts[0], buildSetAccept(receiver, false));
  const shared = [], deferRelease = async label => {
    const trade = await fund(label, receiver), plan = await cli('prepare-release', ['--trade-id', trade.tradeId, '--from', accounts[0]]);
    return { ...trade, hash: (await send(accounts[0], plan.transaction)).transactionHash };
  };
  shared.push(await deferRelease('shared-one'), await deferRelease('shared-two'));
  const withdraw = buildWithdraw(escrow, receiver, ZERO);
  // The fixture wallet's explicit gas lets Anvil include the failing call, as a user's wallet could.
  const revertedHash = await rpc('eth_sendTransaction', [{ from: accounts[3], to: withdraw.to, data: withdraw.data, value: '0x0', gas: '0x7a120' }]); await mine();
  assert.equal((await rpc('eth_getTransactionReceipt', [revertedHash])).status, '0x0');
  assert.equal((await verifyWithdrawal(revertedHash, receiver, { succeeds: false })).code, 'CONFLICT');
  await send(accounts[0], buildSetAccept(receiver, true));
  const beforeWithdrawal = await rpc('evm_snapshot');
  const orphaned = (await send(accounts[4], withdraw)).transactionHash; await mine();
  assert.equal((await verifyWithdrawal(orphaned, receiver)).withdrawal.amount, String(2n * AMOUNT));
  assert.equal(await rpc('evm_revert', [beforeWithdrawal]), true); await mine();
  assert.equal((await verifyWithdrawal(orphaned, receiver, { succeeds: false })).code, 'UNAVAILABLE', 'a removed withdrawal no longer verifies');
  const sharedHash = (await send(accounts[3], withdraw)).transactionHash;
  await send(accounts[0], buildSetAccept(receiver, false));
  const later = await deferRelease('after-withdrawal'); await mine();
  const both = await verifyWithdrawal(sharedHash, receiver);
  assert.deepEqual(both.withdrawal, { caller: accounts[3], recipient: receiver, token: ZERO, amount: String(2n * AMOUNT) });
  for (const trade of [...shared, later]) {
    assert.equal(JSON.stringify(both).includes(trade.tradeId), false);
    const value = await verifySettlement(trade, trade.hash);
    assert.equal(value.creditCreated.amount, String(AMOUNT)); assert.equal(value.aggregateCredit.amount, String(AMOUNT), 'only the later credit remains');
  }
  pass('one withdrawal of a credit shared by two trades stays bucket-level; reverted, removed and re-credited cases do not mislead');

  for (const attempt of [
    () => verifyWithdrawal(deferredHash, receiver, { succeeds: false }), () => verifySettlement(deferred, withdrawalHash, { succeeds: false }),
    () => verifySettlement(shared[0], shared[1].hash, { succeeds: false }), () => verifyWithdrawal(withdrawalHash, accounts[1], { succeeds: false }),
  ]) assert.equal((await attempt()).code, 'INTEGRITY_FAILURE');
  for (const fault of ['chain', 'genesis', 'runtime']) {
    await verifyWithdrawal(withdrawalHash, receiver, { succeeds: false, fault }); await verifySettlement(deferred, deferredHash, { succeeds: false, fault });
  }
  pass('wrong hash type, trade, recipient, chain, genesis or runtime refuses receipt verification');

  const blocked = await deploy('test/mocks/Mocks.sol:RevertingReceiver');
  const exit = async trade => {
    const plan = await cli('prepare-release', ['--trade-id', trade.tradeId, '--from', accounts[0]]);
    const hash = (await send(accounts[0], plan.transaction)).transactionHash; await mine(); return hash;
  };
  const nativeHeld = await fund('held-native', blocked); await exit(nativeHeld);
  await send(accounts[0], tokenCall('mint(address,uint256)', addressWord(accounts[0]), uintWord(2n * TOKEN_AMOUNT, U256)));
  const tokenTrade = await fundToken('deferred-token', blocked);
  await setBlocked(blocked, true);
  const tokenExitHash = await exit(tokenTrade), tokenCredit = { recipient: blocked, token, amount: String(TOKEN_AMOUNT) };
  assert.equal((await stored(tokenTrade.tradeId)).state, 'released');
  assert.equal(await tokenBalance(blocked), 0n); assert.equal(await tokenBalance(escrow), TOKEN_AMOUNT);
  assert.equal(await pendingCredit(blocked, token), TOKEN_AMOUNT); assert.equal(await pendingCredit(blocked, ZERO), AMOUNT);
  assert.deepEqual((await cli('inspect', ['--trade-id', tokenTrade.tradeId])).pendingWithdrawal, tokenCredit);
  const tokenSettled = await verifySettlement(tokenTrade, tokenExitHash);
  assert.deepEqual(tokenSettled.settlement, { state: 'released', caller: accounts[0], ...tokenCredit });
  assert.deepEqual(tokenSettled.creditCreated, tokenCredit); assert.equal(tokenSettled.aggregateCredit.amount, String(TOKEN_AMOUNT));
  const prepareTokenWithdrawal = () => cli('prepare-withdraw', ['--trade-id', tokenTrade.tradeId, '--from', accounts[2]]);
  const early = (await prepareTokenWithdrawal()).transaction;
  const failedHash = await rpc('eth_sendTransaction', [{ from: early.from, to: early.to, data: early.data, value: early.value, gas: '0x7a120' }]); await mine();
  assert.equal((await rpc('eth_getTransactionReceipt', [failedHash])).status, '0x0');
  assert.equal((await verifyWithdrawal(failedHash, blocked, { asset: token, succeeds: false })).code, 'CONFLICT');
  assert.equal(await pendingCredit(blocked, token), TOKEN_AMOUNT); assert.equal(await pendingCredit(blocked, ZERO), AMOUNT);
  pass('a token payout to a blacklisted buyer is deferred beside a native credit, and a withdrawal while still blocked keeps both');

  await setBlocked(blocked, false);
  const tokenPlan = await prepareTokenWithdrawal();
  assert.deepEqual(tokenPlan.pendingWithdrawal, tokenCredit);
  assert.deepEqual(tokenPlan.transaction, { chainId: '0x7a69', from: accounts[2], to: escrow, data: buildWithdraw(escrow, blocked, token).data, value: '0x0' });
  const escrowNative = await nativeBalance(escrow);
  const tokenWithdrawalHash = (await send(accounts[2], tokenPlan.transaction)).transactionHash; await mine();
  assert.equal(await tokenBalance(blocked), TOKEN_AMOUNT); assert.equal(await tokenBalance(accounts[2]), 0n); assert.equal(await tokenBalance(escrow), 0n);
  assert.equal(await pendingCredit(blocked, token), 0n); assert.equal(await pendingCredit(blocked, ZERO), AMOUNT);
  assert.equal(await nativeBalance(blocked), 0n); assert.equal(await nativeBalance(escrow), escrowNative);
  assert.equal((await cli('inspect', ['--trade-id', nativeHeld.tradeId])).pendingWithdrawal.amount, String(AMOUNT));
  const tokenPaid = await verifyWithdrawal(tokenWithdrawalHash, blocked, { asset: token });
  assert.deepEqual(tokenPaid.withdrawal, { caller: accounts[2], ...tokenCredit });
  assert.equal((await verifyWithdrawal(tokenWithdrawalHash, blocked, { succeeds: false })).code, 'INTEGRITY_FAILURE');
  assert.equal((await cli('prepare-withdraw', ['--trade-id', tokenTrade.tradeId, '--from', accounts[2]], { succeeds: false })).code, 'CONFLICT');
  pass('the token credit is withdrawn to its bound recipient by a separate fixture wallet and verified; the native credit is unchanged');

  const secondToken = await fundToken('deferred-token-again', blocked);
  await setBlocked(blocked, true); await exit(secondToken); await setBlocked(blocked, false);
  await send(accounts[0], buildSetAccept(blocked, true));
  const nativePlan = await cli('prepare-withdraw', ['--trade-id', nativeHeld.tradeId, '--from', accounts[2]]);
  const nativeBefore = await nativeBalance(escrow);
  const nativeWithdrawalHash = (await send(accounts[2], nativePlan.transaction)).transactionHash; await mine();
  assert.equal(await nativeBalance(blocked), AMOUNT); assert.equal(nativeBefore - await nativeBalance(escrow), AMOUNT);
  assert.equal(await tokenBalance(blocked), TOKEN_AMOUNT); assert.equal(await tokenBalance(escrow), TOKEN_AMOUNT);
  assert.equal(await pendingCredit(blocked, ZERO), 0n); assert.equal(await pendingCredit(blocked, token), TOKEN_AMOUNT);
  assert.deepEqual((await verifyWithdrawal(nativeWithdrawalHash, blocked)).withdrawal, { caller: accounts[2], recipient: blocked, token: ZERO, amount: String(AMOUNT) });
  assert.equal((await verifyWithdrawal(nativeWithdrawalHash, blocked, { asset: token, succeeds: false })).code, 'INTEGRITY_FAILURE');
  pass('the native withdrawal for the same recipient leaves its token credit and token balances unchanged');

  for (const fault of ['chain', 'genesis', 'runtime', 'anchor'])
    await cli('inspect', ['--trade-id', deferred.tradeId], { succeeds: false, fault });
  const beforeUnregistered = methods.length;
  await cli('inspect', ['--trade-id', deferred.tradeId], { succeeds: false, endpointId: 'unregistered' });
  assert.equal(methods.length, beforeUnregistered, 'unknown endpoint cannot start networking');
  pass('wrong chain, genesis, runtime, changing state anchor and unregistered endpoint refuse recovery output');

  for (const name of ['profile.json', 'registry.json', 'BasicEscrow.json']) {
    const path = resolve(temporary, 'consumer/recovery', name), original = await readFile(path), before = methods.length;
    await writeFile(path, Buffer.concat([original, Buffer.from(' ')]));
    const error = await cli('inspect', ['--trade-id', deferred.tradeId], { succeeds: false });
    assert.equal(error.code, 'ASSET_MISMATCH'); assert.equal(methods.length, before, 'tampered archive fails before RPC');
    await writeFile(path, original);
  }
  pass('edited archived profile, registry or ABI is rejected against the executable pins before networking');

  assert.ok(methods.length > 0 && methods.every(method => allowed.has(method)));
  console.log(JSON.stringify({ fixture: 'portable-canonical-evm-recovery', checks: checks.length, recoveryReads: methods.length,
    runtimeSendOrSignCalls: 0, separateFixtureWallet: true, copiedOutsideCheckout: true, expiredManifestStillExitsOriginalEscrow: true,
    fixedWithdrawalBeneficiary: true, externalNetwork: false, tradingEnabled: false, releaseAcceptance: false }));
} finally {
  if (proxy) { proxy.closeAllConnections(); await new Promise(done => proxy.close(done)); }
  if (anvil?.pid && anvil.exitCode === null && anvil.signalCode === null) {
    const stopped = new Promise(done => anvil.once('exit', done)); anvil.kill('SIGTERM');
    const timer = setTimeout(() => anvil.kill('SIGKILL'), 1000); timer.unref(); await stopped; clearTimeout(timer);
  }
  await rm(temporary, { recursive: true, force: true });
}
