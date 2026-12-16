#!/usr/bin/env node
/**
 * Local EIP-1271 stateful acceptance and D1 PeerAcceptance v2 proof on loopback Anvil.
 * Only the separate fixture setup account sends; verifiers perform read-only RPCs.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { encodeAbiParameters, hashTypedData } from 'viem';
import { RegistryService } from '../packages/domain/index.ts';
import { evmTermsHash, keccak256 } from '../packages/wallet/src/evm-terms.ts';
import { createContractAcceptanceVerifier } from '../packages/wallet/src/evm-contract-acceptance.ts';
import { PEER_ACCEPTANCE_TYPE, peerAcceptanceHash, peerAcceptanceTypedData, resolvePeerDomain } from '../packages/wallet/src/evm-peer-acceptance.ts';
import { createPeerAcceptanceVerifier, isPeerAcceptanceEvidence, PEER_VERIFIER_LIMITS } from '../packages/wallet/src/evm-peer-verifier.ts';
import { checkToolchain, forgeEnv, rpcClient, RpcError, TOOLCHAIN } from './sepolia/lib.mjs';
import { waitForFixtureReceipt } from './test-support/fixture-receipt.mjs';

const run = promisify(execFile);
const FOUNDRY = process.env.FOUNDRY_BIN ?? `${homedir()}/.foundry/bin`;
const ENV = { ...process.env, PATH: `${FOUNDRY}:${process.env.PATH ?? ''}` };
const ANVIL = existsSync(`${FOUNDRY}/anvil`) ? `${FOUNDRY}/anvil` : 'anvil';
const EVM_DIR = fileURLToPath(new URL('../contracts/evm/', import.meta.url));
// Published worthless local Anvil development key (account 0).
const KEY = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

const MAGIC_WORD = '0x1626ba7e' + '0'.repeat(56);
const WRONG_MAGIC_WORD = '0xffffffff' + '0'.repeat(56);
const SHORT_MAGIC_WORD = '0x1626ba7e';
const OVERSIZED_MAGIC_HEX = '0x1626ba7e' + '0'.repeat(8192 * 2 - 8);
const EMPTY_RETURN_HEX = '0x';
const EXPECTED_REVERT_DATA = (
  '0x08c379a0' + encodeAbiParameters([{ type: 'string' }], ['synthetic wallet refuses']).slice(2)
).toLowerCase();

const hex = bytes => Buffer.from(bytes).toString('hex');
const word = n => BigInt(n).toString(16).padStart(64, '0');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const selector = signature => hex(keccak256(new TextEncoder().encode(signature))).slice(0, 8);
const padBytes = bytes => hex(bytes).padEnd(Math.ceil(bytes.length / 32) * 64, '0');
const encodeSetApproval = (digest, signature, enabled) =>
  '0x' + selector('setApproval(bytes32,bytes,bool)') + digest + word(96) + word(enabled ? 1 : 0) + word(signature.length) + padBytes(signature);
const encodeSetMode = modeValue => '0x' + selector('setMode(uint8)') + word(modeValue);
const encodeModeCall = () => '0x' + selector('mode()');
const val = result => {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.value;
};

const READ_METHODS = new Set(['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_call']);
const EXECUTION_RPC_ERROR = /^RPC_ERROR_-?\d+$/;

function assertContractCallShape(entry, { wallet, digest, anchorHash }) {
  assert.equal(entry.method, 'eth_call');
  assert.equal(entry.params[0]?.to, wallet);
  assert.equal(entry.params[0]?.gas, '0x186a0');
  assert.ok(entry.params[0]?.data?.startsWith('0x1626ba7e' + digest), `unexpected isValidSignature digest for ${wallet}`);
  assert.deepEqual(entry.params[1], { blockHash: anchorHash, requireCanonical: true });
}

function findAnchorHash(slice) {
  const latest = slice.find(e => e.method === 'eth_getBlockByNumber' && e.params[0] === 'latest');
  assert.ok(latest?.ok && typeof latest.result?.hash === 'string', 'missing canonical anchor read before eth_call');
  return latest.result.hash;
}

function assertReturnRefusal(slice, { wallet, digest, expectedReturn, callIndex = 0 }) {
  const anchorHash = findAnchorHash(slice);
  const calls = slice.filter(e => e.method === 'eth_call');
  assert.ok(calls.length > callIndex, `expected at least ${callIndex + 1} eth_call(s), saw ${calls.length}`);
  const targetCall = calls[callIndex];
  assertContractCallShape(targetCall, { wallet, digest, anchorHash });
  assert.equal(targetCall.ok, true, `expected on-chain return, got RPC error ${targetCall.errorCode}`);
  assert.equal(targetCall.result, expectedReturn);
}

function assertExecutionErrorRefusal(slice, { wallet, digest, callIndex = 0 }) {
  const anchorHash = findAnchorHash(slice);
  const calls = slice.filter(e => e.method === 'eth_call');
  assert.ok(calls.length > callIndex, `expected at least ${callIndex + 1} eth_call(s), saw ${calls.length}`);
  const targetCall = calls[callIndex];
  assertContractCallShape(targetCall, { wallet, digest, anchorHash });
  assert.equal(targetCall.ok, false, 'expected JSON-RPC execution error on eth_call');
  assert.match(String(targetCall.errorCode), EXECUTION_RPC_ERROR, `transport or unexpected failure cannot satisfy execution negative oracle: ${targetCall.errorCode}`);
  return targetCall;
}

function assertNoWalletEthCall(slice) {
  assert.equal(slice.some(e => e.method === 'eth_call'), false, 'expected refusal before any eth_call');
}

let child;
let anvilExited = false;
let stopPromise = null;
const verifiers = [];

function stopAnvil() {
  if (stopPromise) return stopPromise;
  stopPromise = (async () => {
    if (!child?.pid || anvilExited || child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill('SIGTERM'); } catch { return; }
    let forceTimer;
    let giveUpTimer;
    try {
      forceTimer = setTimeout(() => {
        if (!anvilExited && child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch { /* exited */ }
        }
      }, 1000);
      forceTimer.unref();
      await Promise.race([
        new Promise(resolve => {
          if (anvilExited || child.exitCode !== null || child.signalCode !== null) return resolve();
          child.once('exit', resolve);
        }),
        new Promise(resolve => {
          giveUpTimer = setTimeout(resolve, 3000);
          giveUpTimer.unref();
        }),
      ]);
    } finally {
      clearTimeout(forceTimer);
      clearTimeout(giveUpTimer);
    }
  })();
  return stopPromise;
}

let shuttingDown = false;
const onSignal = async signal => {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const v of verifiers) v.dispose();
  await stopAnvil();
  process.exit(signal === 'SIGINT' ? 130 : 143);
};
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

let failed = false;
try {
  await checkToolchain(ENV);
  const version = (await run(ANVIL, ['--version'], { env: forgeEnv(ENV), timeout: 5000, killSignal: 'SIGKILL' })).stdout;
  assert.ok(version.includes(TOOLCHAIN.forgeVersion));
  assert.ok(version.includes(TOOLCHAIN.forgeCommit));

  const port = await new Promise((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const assigned = server.address().port;
      server.close(error => (error ? fail(error) : done(assigned)));
    });
  });

  const url = `http://127.0.0.1:${port}`;
  const rpc = rpcClient(url, { timeoutMs: 2000 });
  child = spawn(ANVIL, ['--host', '127.0.0.1', '--port', String(port), '--silent', '--chain-id', '31337'], {
    env: forgeEnv(ENV),
    stdio: 'ignore',
  });
  let spawnError = null;
  child.on('error', error => { spawnError = error; });
  child.once('exit', () => { anvilExited = true; });

  for (let i = 0; ; i++) {
    try {
      await rpc('eth_chainId');
      break;
    } catch {
      if (spawnError || anvilExited || child.exitCode !== null || child.signalCode !== null || i >= 100) {
        throw Error('Local native startup failed');
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  const deploy = async (target, args = []) => {
    const out = (await run(
      'forge',
      ['create', target, '--rpc-url', url, '--private-key', '0x' + KEY, '--broadcast', '--json', ...args],
      { cwd: EVM_DIR, env: forgeEnv(ENV, { FOUNDRY_OFFLINE: 'true' }), timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 1 << 20 },
    )).stdout;
    return JSON.parse(out.slice(out.indexOf('{'))).deployedTo.toLowerCase();
  };

  const escrow = await deploy('src/BasicEscrow.sol:BasicEscrow', ['--constructor-args', '[]']);
  const wallet = await deploy('test/mocks/Eip1271RecoveryFixture.sol:Eip1271RecoveryFixture');
  const accounts = (await rpc('eth_accounts')).map(address => address.toLowerCase());

  const raw = JSON.parse(await readFile(new URL('../packages/domain/test/fixtures/local-evm-scenario/registry.json', import.meta.url)));
  const network = raw.networks[0];
  network.genesisHash = (await rpc('eth_getBlockByNumber', ['0x0', false])).hash;
  network.deployments[0].address = escrow;
  network.deployments[0].runtime.keccak256 = hex(
    keccak256(Buffer.from((await rpc('eth_getCode', [escrow, 'latest'])).slice(2), 'hex')),
  );
  const registry = new RegistryService();
  const registryBytes = new TextEncoder().encode(JSON.stringify(raw));
  val(await registry.load(registryBytes, sha(registryBytes)));

  const scenario = JSON.parse(await readFile(new URL('../packages/domain/test/fixtures/local-evm-scenario/scenario.json', import.meta.url)));
  const send = async data => waitForFixtureReceipt(rpc, await rpc('eth_sendTransaction', [{ from: accounts[0], to: wallet, data, gas: '0x80000' }]));
  const setMode = async n => {
    await send(encodeSetMode(n));
    const observedMode = BigInt(await rpc('eth_call', [{ to: wallet, data: encodeModeCall() }, 'latest']));
    assert.equal(observedMode, BigInt(n), `fixture mode() mismatch for mode ${n}`);
  };
  const probeExecutionError = async (callParams, blockRef = 'latest') => {
    try {
      await rpc('eth_call', [callParams, blockRef], { includeRevertData: true });
      assert.fail('control probe expected eth_call execution error');
    } catch (error) {
      assert.ok(error instanceof RpcError, 'probe error must be RpcError');
      assert.match(error.code, EXECUTION_RPC_ERROR);
      return error;
    }
  };

  const methods = [];
  const trace = [];
  const checks = [];
  let current = true;
  const pass = label => {
    checks.push(label);
    console.log('ok - ' + label);
  };

  const observedRequest = async ({ method, params = [] }) => {
    methods.push(method);
    const entry = { method, params, ok: false, result: undefined, errorCode: undefined };
    trace.push(entry);
    try {
      const result = await rpc(method, params);
      entry.ok = true;
      entry.result = result;
      return result;
    } catch (error) {
      entry.errorCode = error?.code ?? error?.message ?? 'UNKNOWN';
      throw error;
    }
  };

  const createContractVerifier = (request = observedRequest) => {
    const verifier = createContractAcceptanceVerifier({ registry, request, isCurrent: () => current });
    verifiers.push(verifier);
    return verifier;
  };
  const createPeerVerifier = (request = observedRequest) => {
    const verifier = createPeerAcceptanceVerifier({ registry, request });
    verifiers.push(verifier);
    return verifier;
  };

  const capture = async fn => {
    const start = trace.length;
    const outcome = await fn();
    return { outcome, slice: trace.slice(start) };
  };

  // ---- Part 1: createContractAcceptanceVerifier on Eip1271RecoveryFixture ----
  const input = {
    domain: { chainId: '31337', verifyingContract: escrow },
    terms: { ...scenario.sets.native.terms, seller: wallet, buyer: accounts[1] },
    role: 'seller',
    walletAccount: wallet,
    signature: new Uint8Array([1, 2, 3, 4, 5]),
    sessionGeneration: 1,
  };
  const digest = evmTermsHash(input.domain, input.terms);
  const verifier = createContractVerifier();

  await send(encodeSetApproval(digest, input.signature, true));
  const good = val(await verifier.verify(input));
  assert.equal(good.termsHash, digest);
  assert.equal(good.account, wallet);
  assert.equal(good.economicPreparationAllowed, false);
  pass('actual contract-wallet arbitrary signature verifies the exact native ABI magic at a pinned block');

  // Invalid signature bytes against an approved digest, revoked approval, and changed terms must all refuse via 0xffffffff.
  {
    const wrongSig = await capture(() => verifier.verify({ ...input, signature: new Uint8Array([9, 9, 9, 9, 9]) }));
    assert.equal(wrongSig.outcome.ok, false);
    assert.equal(wrongSig.outcome.error.code, 'UNAUTHORIZED');
    assertReturnRefusal(wrongSig.slice, { wallet, digest, expectedReturn: WRONG_MAGIC_WORD });

    await send(encodeSetApproval(digest, input.signature, false));
    const revoked = await capture(() => verifier.verify(input));
    assert.equal(revoked.outcome.ok, false);
    assert.equal(revoked.outcome.error.code, 'UNAUTHORIZED');
    assertReturnRefusal(revoked.slice, { wallet, digest, expectedReturn: WRONG_MAGIC_WORD });

    await send(encodeSetApproval(digest, input.signature, true));
    val(await verifier.verify(input));

    const mutatedTerms = { ...input.terms, amountBaseUnits: '2' };
    const mutatedDigest = evmTermsHash(input.domain, mutatedTerms);
    const mutated = await capture(() => verifier.verify({ ...input, terms: mutatedTerms }));
    assert.equal(mutated.outcome.ok, false);
    assert.equal(mutated.outcome.error.code, 'UNAUTHORIZED');
    assertReturnRefusal(mutated.slice, { wallet, digest: mutatedDigest, expectedReturn: WRONG_MAGIC_WORD });
  }
  pass('invalid signature, revoked state and changed terms invalidate acceptance via exact wrong-magic return; no cached receipt grants authority');

  // Negative modes 1..6: wrong magic, revert, OOG, 4-byte short return, 8192-byte oversized return, 0-byte empty return.
  for (const [modeNumber, expectedReturn] of [
    [1, WRONG_MAGIC_WORD],
    [4, SHORT_MAGIC_WORD],
    [5, OVERSIZED_MAGIC_HEX],
    [6, EMPTY_RETURN_HEX],
  ]) {
    await setMode(modeNumber);
    const res = await capture(() => verifier.verify(input));
    assert.equal(res.outcome.ok, false, `native mode ${modeNumber}`);
    assert.equal(res.outcome.error.code, 'UNAUTHORIZED', `native mode ${modeNumber}`);
    assertReturnRefusal(res.slice, { wallet, digest, expectedReturn });
  }

  for (const modeNumber of [2, 3]) {
    await setMode(modeNumber);
    const res = await capture(() => verifier.verify(input));
    assert.equal(res.outcome.ok, false, `native mode ${modeNumber}`);
    assert.equal(res.outcome.error.code, 'UNAVAILABLE', `native mode ${modeNumber}`);
    const failedCall = assertExecutionErrorRefusal(res.slice, { wallet, digest });
    const probe = await probeExecutionError(failedCall.params[0], failedCall.params[1]);
    if (modeNumber === 2) {
      assert.equal(probe.revertData, EXPECTED_REVERT_DATA, 'mode 2 must return Error("synthetic wallet refuses")');
    } else {
      assert.ok(!probe.revertData || probe.revertData === '0x', `mode 3 OOG must not emit Error(string), saw ${probe.revertData}`);
    }
  }
  await setMode(0);
  val(await verifier.verify(input));
  pass('native wrong magic, revert, gas exhaustion, short, oversized and empty returns fail for their exact native causes');

  // Transport-failure negative control: verify an RPC_UNREACHABLE transport drop CANNOT satisfy our negative-mode oracles.
  {
    const transportTrace = [];
    const transportFail = createContractVerifier(async ({ method, params = [] }) => {
      methods.push(method);
      const entry = { method, params, ok: false, result: undefined, errorCode: undefined };
      transportTrace.push(entry);
      if (method === 'eth_call') {
        const err = new RpcError('RPC_UNREACHABLE');
        entry.errorCode = err.code;
        throw err;
      }
      const result = await rpc(method, params);
      entry.ok = true;
      entry.result = result;
      return result;
    });
    const start = transportTrace.length;
    const outcome = await transportFail.verify(input);
    const slice = transportTrace.slice(start);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error.code, 'UNAVAILABLE');
    assert.throws(
      () => assertExecutionErrorRefusal(slice, { wallet, digest }),
      /transport or unexpected failure cannot satisfy execution negative oracle/,
    );
    assert.throws(
      () => assertReturnRefusal(slice, { wallet, digest, expectedReturn: WRONG_MAGIC_WORD }),
      /expected on-chain return, got RPC error RPC_UNREACHABLE/,
    );
  }
  pass('transport-failure negative control: RPC_UNREACHABLE is rejected by both native negative-oracle validators');

  // Reorg during validity read.
  {
    const snapshot = await rpc('evm_snapshot', []);
    await rpc('anvil_mine', ['0x1']);
    let reorged = false;
    const reorgTrace = [];
    const reorgVerifier = createContractVerifier(async ({ method, params = [] }) => {
      methods.push(method);
      const entry = { method, params, ok: false, result: undefined, errorCode: undefined };
      reorgTrace.push(entry);
      try {
        const result = await rpc(method, params);
        entry.ok = true;
        entry.result = result;
        if (method === 'eth_call' && !reorged) {
          reorged = true;
          assert.equal(await rpc('evm_revert', [snapshot]), true);
        }
        return result;
      } catch (error) {
        entry.errorCode = error?.code ?? error?.message ?? 'UNKNOWN';
        throw error;
      }
    });
    const res = await reorgVerifier.verify(input);
    assert.equal(reorged, true);
    assert.equal(res.ok, false);
    assert.ok(['INTEGRITY_FAILURE', 'UNAVAILABLE'].includes(res.error.code), `unexpected reorg code ${res.error.code}`);
    assertReturnRefusal(reorgTrace, { wallet, digest, expectedReturn: MAGIC_WORD });
  }
  pass('native reorg during validity read cannot publish acceptance');

  // Lost session and code-less EOA / undeployed address.
  {
    const stale = createContractVerifier(async ({ method, params = [] }) => {
      methods.push(method);
      const result = await rpc(method, params);
      if (method === 'eth_call') current = false;
      return result;
    });
    assert.equal((await stale.verify(input)).error.code, 'LOCKED');
    current = true;

    const eoaRes = await capture(() => verifier.verify({ ...input, walletAccount: accounts[0], terms: { ...input.terms, seller: accounts[0] } }));
    assert.equal(eoaRes.outcome.error.code, 'UNSUPPORTED_PROVIDER');
    assertNoWalletEthCall(eoaRes.slice);

    const undeployed = '0x' + '11'.repeat(20);
    const undeployedRes = await capture(() => verifier.verify({ ...input, walletAccount: undeployed, terms: { ...input.terms, seller: undeployed } }));
    assert.equal(undeployedRes.outcome.error.code, 'UNSUPPORTED_PROVIDER');
    assertNoWalletEthCall(undeployedRes.slice);
  }
  pass('lost session, code-less EOA and undeployed address refuse without silent EOA fallback');

  // ---- Part 2: exact EIP-712 / D1 PeerAcceptance v2 verification via createPeerAcceptanceVerifier ----
  const chainNow = BigInt((await rpc('eth_getBlockByNumber', ['latest', false])).timestamp);
  const sellerMessagingKey = '1b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f';
  const buyerMessagingKey = '4d4b6cd1361032ca9bd2aeb9d900aa4d45d9ead80ac9423374c451a7254d0766';
  const peerTerms = {
    ...scenario.sets.native.terms,
    seller: wallet,
    buyer: accounts[1],
    acceptBeforeSeconds: String(chainNow + 3600n),
    escrowExpirySeconds: String(chainNow + 7200n),
  };
  const peerDomain = resolvePeerDomain(registry, peerTerms);
  assert.deepEqual({ ...peerDomain }, { chainId: '31337', verifyingContract: escrow });
  const peerTermsHash = evmTermsHash(peerDomain, peerTerms);
  const peerBinding = {
    v: 1,
    termsHash: peerTermsHash,
    role: 'seller',
    account: wallet,
    ownMessagingKey: sellerMessagingKey,
    counterpartyMessagingKey: buyerMessagingKey,
    notAfterSeconds: String(chainNow + 1800n),
  };
  const peerBindingHash = peerAcceptanceHash(peerDomain, peerBinding);
  const typedData = JSON.parse(peerAcceptanceTypedData(peerDomain, peerBinding));
  assert.equal(typedData.primaryType, 'PeerAcceptance');
  assert.deepEqual(typedData.domain, { name: 'P2POfframp', version: '1', chainId: '31337', verifyingContract: escrow });
  assert.equal(
    hashTypedData({
      ...typedData,
      domain: { ...typedData.domain, chainId: BigInt(typedData.domain.chainId) },
      message: { ...typedData.message, notAfterSeconds: BigInt(typedData.message.notAfterSeconds) },
    }).slice(2),
    peerBindingHash,
    'PeerAcceptance v2 EIP-712 typed-data digest must match viem hashTypedData',
  );
  assert.equal(
    PEER_ACCEPTANCE_TYPE,
    'PeerAcceptance(uint8 v,bytes32 termsHash,uint8 role,address account,bytes32 ownMessagingKey,bytes32 counterpartyMessagingKey,uint64 notAfterSeconds)',
  );

  const peerTermsSignature = new Uint8Array(97).fill(7);
  const peerBindingSignature = new Uint8Array(130).fill(9);
  const peerInput = {
    terms: peerTerms,
    role: 'seller',
    signerMessagingKey: sellerMessagingKey,
    counterpartyMessagingKey: buyerMessagingKey,
    nowSeconds: String(chainNow),
    envelopeExpiresAtSeconds: String(chainNow + 900n),
    binding: peerBinding,
    termsSignature: peerTermsSignature,
    bindingSignature: peerBindingSignature,
  };
  const peerVerifier = createPeerVerifier();

  // Partial approval (TradeTerms only, PeerAcceptance binding unapproved) must refuse on the second eth_call.
  await send(encodeSetApproval(peerTermsHash, peerTermsSignature, true));
  {
    const partial = await capture(() => peerVerifier.verify(peerInput));
    assert.deepEqual(partial.outcome, { ok: false, code: 'UNAUTHORIZED' });
    assertReturnRefusal(partial.slice, { wallet, digest: peerTermsHash, expectedReturn: MAGIC_WORD, callIndex: 0 });
    assertReturnRefusal(partial.slice, { wallet, digest: peerBindingHash, expectedReturn: WRONG_MAGIC_WORD, callIndex: 1 });
  }

  // Dual approval (both TradeTerms and PeerAcceptance v2 digests) succeeds on live Anvil.
  await send(encodeSetApproval(peerBindingHash, peerBindingSignature, true));
  {
    const verified = val(await peerVerifier.verify(peerInput));
    assert.equal(isPeerAcceptanceEvidence(verified), true);
    assert.equal(verified.scheme, 'erc1271');
    assert.equal(verified.termsHash, peerTermsHash);
    assert.equal(verified.bindingHash, peerBindingHash);
    assert.equal(verified.effectiveNotAfterSeconds, peerInput.envelopeExpiresAtSeconds);
    assert.equal(verified.finality, 'unfinalized');
    assert.equal(verified.economicPreparationAllowed, false);
    assert.equal(
      verified.walletCodeKeccak256,
      hex(keccak256(Buffer.from((await rpc('eth_getCode', [wallet, 'latest'])).slice(2), 'hex'))),
    );
    const recheck = val(await peerVerifier.verify({ ...peerInput, envelopeExpiresAtSeconds: null }));
    assert.equal(isPeerAcceptanceEvidence(recheck), true);
    assert.equal(recheck.effectiveNotAfterSeconds, peerBinding.notAfterSeconds);
  }
  pass('D1 PeerAcceptance v2 EIP-712 binding + TradeTerms dual ERC-1271 verification succeeds on Anvil with partial-approval refusal');

  // Wrong signature on approved bindingHash, modes 1..6 on peerVerifier, and counterfactual/7702/limit/reorg controls.
  {
    const badBindingSig = await capture(() => peerVerifier.verify({ ...peerInput, bindingSignature: new Uint8Array(130).fill(8) }));
    assert.deepEqual(badBindingSig.outcome, { ok: false, code: 'UNAUTHORIZED' });
    assertReturnRefusal(badBindingSig.slice, { wallet, digest: peerTermsHash, expectedReturn: MAGIC_WORD, callIndex: 0 });
    assertReturnRefusal(badBindingSig.slice, { wallet, digest: peerBindingHash, expectedReturn: WRONG_MAGIC_WORD, callIndex: 1 });

    for (const [modeNumber, expectedReturn] of [
      [1, WRONG_MAGIC_WORD],
      [4, SHORT_MAGIC_WORD],
      [5, OVERSIZED_MAGIC_HEX],
      [6, EMPTY_RETURN_HEX],
    ]) {
      await setMode(modeNumber);
      const res = await capture(() => peerVerifier.verify(peerInput));
      assert.deepEqual(res.outcome, { ok: false, code: 'UNAUTHORIZED' }, `peer mode ${modeNumber}`);
      assertReturnRefusal(res.slice, { wallet, digest: peerTermsHash, expectedReturn });
    }
    for (const modeNumber of [2, 3]) {
      await setMode(modeNumber);
      const res = await capture(() => peerVerifier.verify(peerInput));
      assert.deepEqual(res.outcome, { ok: false, code: 'UNAVAILABLE' }, `peer mode ${modeNumber}`);
      assertExecutionErrorRefusal(res.slice, { wallet, digest: peerTermsHash });
    }
    await setMode(0);
    val(await peerVerifier.verify(peerInput));

    const undeployed = '0x' + '11'.repeat(20);
    const undeployedTerms = { ...peerTerms, seller: undeployed };
    const undeployedTermsHash = evmTermsHash(peerDomain, undeployedTerms);
    const undeployedInput = {
      ...peerInput,
      terms: undeployedTerms,
      binding: { ...peerBinding, account: undeployed, termsHash: undeployedTermsHash },
    };
    const counterfactual = await capture(() => peerVerifier.verify(undeployedInput));
    assert.deepEqual(counterfactual.outcome, { ok: false, code: 'UNSUPPORTED', reason: 'counterfactual-or-undeployed' });
    assertNoWalletEthCall(counterfactual.slice);

    await rpc('anvil_setCode', [undeployed, '0xef0100' + wallet.slice(2)]);
    const delegated = await capture(() => peerVerifier.verify(undeployedInput));
    assert.deepEqual(delegated.outcome, { ok: false, code: 'UNSUPPORTED', reason: 'eip7702-delegated' });
    assertNoWalletEthCall(delegated.slice);

    await rpc('anvil_setCode', [undeployed, '0xef00']);
    const reserved = await capture(() => peerVerifier.verify(undeployedInput));
    assert.deepEqual(reserved.outcome, { ok: false, code: 'UNSUPPORTED', reason: 'reserved-code-prefix' });
    assertNoWalletEthCall(reserved.slice);
    await rpc('anvil_setCode', [undeployed, '0x']);

    const oversized = await capture(() =>
      peerVerifier.verify({ ...peerInput, termsSignature: new Uint8Array(PEER_VERIFIER_LIMITS.contractSignatureBytes + 1).fill(1) }),
    );
    assert.deepEqual(oversized.outcome, { ok: false, code: 'LIMIT_EXCEEDED' });
    assert.equal(oversized.slice.length, 0);

    const snapshot2 = await rpc('evm_snapshot', []);
    await rpc('anvil_mine', ['0x1']);
    let ethCalls = 0;
    let peerReorged = false;
    const peerReorgTrace = [];
    const peerReorg = createPeerVerifier(async ({ method, params = [] }) => {
      methods.push(method);
      const entry = { method, params, ok: false, result: undefined, errorCode: undefined };
      peerReorgTrace.push(entry);
      try {
        const result = await rpc(method, params);
        entry.ok = true;
        entry.result = result;
        if (method === 'eth_call' && ++ethCalls === 2 && !peerReorged) {
          peerReorged = true;
          assert.equal(await rpc('evm_revert', [snapshot2]), true);
        }
        return result;
      } catch (error) {
        entry.errorCode = error?.code ?? error?.message ?? 'UNKNOWN';
        throw error;
      }
    });
    const reorgedOutcome = await peerReorg.verify(peerInput);
    assert.equal(peerReorged, true);
    assert.equal(reorgedOutcome.ok, false);
    assert.ok(['INTEGRITY_FAILURE', 'UNAVAILABLE'].includes(reorgedOutcome.code), `unexpected peer reorg code ${reorgedOutcome.code}`);
    assertReturnRefusal(peerReorgTrace, { wallet, digest: peerBindingHash, expectedReturn: MAGIC_WORD, callIndex: 1 });
  }
  pass('D1 PeerAcceptance v2 refuses bad signatures, negative modes 1-6, undeployed/7702/0xef accounts, oversized sigs and reorgs');

  assert.ok(methods.every(method => READ_METHODS.has(method)), 'all verifier adapter RPCs must remain read-only');
  console.log(JSON.stringify({
    fixture: 'local-native-eip1271',
    checks: checks.length,
    adapterReads: methods.length,
    adapterSendsOrSigns: 0,
    externalNetwork: false,
    tradingEnabled: false,
    releaseAcceptance: false,
  }));
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  for (const v of verifiers) v.dispose();
  await stopAnvil();
}
process.exitCode = failed ? 1 : 0;
