import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash, webcrypto } from 'node:crypto';
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js';
import { privateKeyToAccount } from 'viem/accounts';
import { RegistryService } from '../../../packages/domain/index.ts';
import { decodeBase64url, encodeBase64url } from '../../../packages/schemas/index.ts';
import { EncryptedVaultService, VaultStorageError } from '../../../packages/storage/src/vault-service.ts';
import { EvmTermsError, evmTermsHash, keccak256 } from '../../../packages/wallet/src/evm-terms.ts';
import { peerAcceptanceHash } from '../../../packages/wallet/src/evm-peer-acceptance.ts';
import { createPeerAcceptanceVerifier } from '../../../packages/wallet/src/evm-peer-verifier.ts';
import {
  approveAmountFor,
  buildChainObservation,
  buildErc20Approve,
  buildErc20BalanceOf,
  buildFundNative,
  buildFundToken,
  buildGetTrade,
  buildPendingWithdrawals,
  buildRefund,
  buildRelease,
  buildSetAccept,
  buildTradeIdOf,
  buildWithdraw,
  decodeEscrowLog,
  decodeEscrowRevert,
  decodeTrade,
  ERROR_SIGNATURES,
  EVENT_SIGNATURES,
  EvmEscrowError,
  FUNCTION_SIGNATURES,
  RECEIVER_FUNCTION_SIGNATURES,
  selectorOf,
  stateFromLogs,
  topicOf,
  tradeMatchesTerms,
} from '../../../packages/wallet/src/evm-escrow.ts';
import { createEip1193ChainReader, escrowCallFor } from '../../../packages/wallet/src/evm-submit.ts';
import {
  CandidatePeerReplayLedger,
  MAX_PEER_REPLAY_TERMS,
  MAX_PEER_REPLAY_TERMS_PER_AD,
  MAX_PEER_REPLAY_TERMS_PER_PEER,
  MAX_PEER_REPLAY_TOMBSTONES,
  PEER_REPLAY_FORMAT,
  PEER_REPLAY_FORMAT_V2,
  PEER_REPLAY_PRIORITY_RESERVE,
  PEER_REPLAY_RECORD_ID,
  PEER_REPLAY_RETIRE_SKEW_SECONDS,
} from '../../../packages/wallet/src/evm-peer-replay.ts';

const ENC = new TextEncoder();
const DEC = new TextDecoder();
const SCENARIO = JSON.parse(
  await readFile(new URL('../../../packages/domain/test/fixtures/local-evm-scenario/scenario.json', import.meta.url), 'utf8'),
);
const REGISTRY_JSON = JSON.parse(
  await readFile(new URL('../../../packages/domain/test/fixtures/local-evm-scenario/registry.json', import.meta.url), 'utf8'),
);
const PEER_VECTORS = JSON.parse(
  await readFile(new URL('../../../packages/wallet/test/fixtures/peer-acceptance-v1.json', import.meta.url), 'utf8'),
);
const BASIC_ESCROW_ABI = JSON.parse(
  await readFile(new URL('../../../contracts/evm/abi/BasicEscrow.json', import.meta.url), 'utf8'),
);

const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const ESCROW = SCENARIO.domain.verifyingContract;
const U8_MAX = 255n;
const U64_MAX = (1n << 64n) - 1n;
const U256_MAX = (1n << 256n) - 1n;
const PASS = 'synthetic-wallet-evm-pbt-pass-2027!';

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randBytes(rng, length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = Math.floor(rng() * 256);
  return out;
}

function deferred() {
  let resolve;
  const promise = new Promise(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeToctouProxy(target, prop, mutatedValue) {
  let reads = 0;
  const proxy = new Proxy(target, {
    getOwnPropertyDescriptor(obj, key) {
      const desc = Reflect.getOwnPropertyDescriptor(obj, key);
      if (key === prop && desc && 'value' in desc) {
        const val = reads++ === 0 ? desc.value : mutatedValue;
        return { ...desc, value: val };
      }
      return desc;
    },
    get(obj, key, receiver) {
      if (key === prop) return reads++ === 0 ? obj[key] : mutatedValue;
      return Reflect.get(obj, key, receiver);
    },
  });
  return { proxy, getReads: () => reads };
}

function wordHex(value) {
  return BigInt(value).toString(16).padStart(64, '0');
}

function addrWordHex(addr) {
  return `${'0'.repeat(24)}${addr.slice(2).toLowerCase()}`;
}

function bytesFrom0x(hex) {
  return new Uint8Array(Buffer.from(hex.slice(2), 'hex'));
}

function hexOfBytes(bytes) {
  return Buffer.from(bytes).toString('hex');
}

function encodeTradeWords({ seller = ZERO_ADDRESS, deadline = 0n, stateIndex = 0n, buyer = ZERO_ADDRESS, token = ZERO_ADDRESS, amount = 0n }) {
  return `0x${addrWordHex(seller)}${wordHex(deadline)}${wordHex(stateIndex)}${addrWordHex(buyer)}${addrWordHex(token)}${wordHex(amount)}`;
}

function keyOf(n) {
  const priv = new Uint8Array(32);
  priv[30] = (n >> 8) & 0xff;
  priv[31] = n & 0xff;
  if (priv[30] === 0 && priv[31] === 0) priv[31] = 1;
  return Buffer.from(schnorr.getPublicKey(priv)).toString('hex');
}

function makeFastProvider(seed) {
  const rng = mulberry32(seed);
  return {
    getRandomValues(target) {
      target.set(randBytes(rng, target.byteLength));
      return target;
    },
    subtle: {
      importKey: (format, keyData, alg, extractable, usages) =>
        webcrypto.subtle.importKey(format, keyData, alg, extractable, usages),
      deriveKey: (alg, baseKey, derived, extractable, usages) =>
        webcrypto.subtle.deriveKey({ ...alg, iterations: 10 }, baseKey, derived, extractable, usages),
      encrypt: (alg, key, data) => webcrypto.subtle.encrypt(alg, key, data),
      decrypt: (alg, key, data) => webcrypto.subtle.decrypt(alg, key, data),
      digest: (alg, data) => webcrypto.subtle.digest(alg, data),
    },
  };
}

function makeMemoryVaultStore() {
  const rows = new Map();
  const calls = { add: 0, cas: 0 };
  const hooks = { beforeCas: null, afterCas: null };
  const store = {
    subscribeInvalidation: () => () => {},
    async get(id) {
      const row = rows.get(id);
      return row === undefined ? undefined : structuredClone(row);
    },
    async listProfileIds() {
      return Object.freeze({ profileIds: Object.freeze([...rows.keys()]), truncated: false });
    },
    async add(envelope, options) {
      options?.assertCurrent?.();
      if (rows.has(envelope.profileId)) throw new VaultStorageError('ALREADY_EXISTS');
      rows.set(envelope.profileId, structuredClone(envelope));
      calls.add++;
    },
    async compareAndSwap(expected, next, options) {
      if (hooks.beforeCas) await hooks.beforeCas(expected, next, options);
      options?.assertCurrent?.();
      const current = rows.get(expected.profileId);
      if (current === undefined || JSON.stringify(current) !== JSON.stringify(expected)) {
        throw new VaultStorageError('CONFLICT');
      }
      rows.set(next.profileId, structuredClone(next));
      calls.cas++;
      if (hooks.afterCas) await hooks.afterCas(expected, next, options);
    },
    async addWithSource(source, next, options) {
      options?.assertCurrent?.();
      const current = rows.get(source.profileId);
      if (current === undefined || JSON.stringify(current) !== JSON.stringify(source)) {
        throw new VaultStorageError('CONFLICT');
      }
      if (rows.has(next.profileId)) throw new VaultStorageError('ALREADY_EXISTS');
      rows.set(next.profileId, structuredClone(next));
    },
    close() {},
  };
  return { store, rows, calls, hooks };
}

function expectEscrowError(fn, expectedCode, msg) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.equal(caught instanceof EvmEscrowError, true, `${msg} (expected EvmEscrowError, got ${String(caught)})`);
  assert.equal(caught.code, expectedCode, `${msg} (code: got ${caught?.code})`);
  return caught;
}

// Load real scenario registry & contract-wallet test registry!
const REAL_REGISTRY = new RegistryService();
{
  const regBytes = new Uint8Array(
    await readFile(new URL('../../../packages/domain/test/fixtures/local-evm-scenario/registry.json', import.meta.url)),
  );
  const loaded = await REAL_REGISTRY.load(regBytes, SCENARIO.registrySha256);
  assert.equal(loaded.ok, true, 'seed=0x81c00000 tag=init: load scenario registry');
}

const CW_REGISTRY_OBJ = structuredClone(REGISTRY_JSON);
CW_REGISTRY_OBJ.networks[0].deployments[0].runtime.keccak256 = hexOfBytes(keccak256(Buffer.from('6000', 'hex')));
const CW_REGISTRY_BYTES = ENC.encode(JSON.stringify(CW_REGISTRY_OBJ));
const CW_REGISTRY = new RegistryService();
{
  const loaded = await CW_REGISTRY.load(
    CW_REGISTRY_BYTES,
    createHash('sha256').update(CW_REGISTRY_BYTES).digest('hex'),
  );
  assert.equal(loaded.ok, true, 'seed=0x81c00000 tag=init: load contract-wallet verifier registry');
}

// ============================================================================
// TEST 1: evm-escrow.ts Part 1 — ABI Pinning, Selectors/Topics & All Calldata Builders
// ============================================================================
test('PBT: evm-escrow.ts ABI pinning, tuple encoding & calldata builders', () => {
  const seed = 0x81c00001;
  const tag = `seed=0x${seed.toString(16)} tag=evm-escrow-encode`;

  // 1. EvmEscrowError fixed messages & codes!
  const invErr = new EvmEscrowError();
  const intErr = new EvmEscrowError('INTEGRITY_FAILURE');
  assert.equal(
    invErr.name === 'EvmEscrowError' && invErr.code === 'INVALID_INPUT' && invErr.message === 'Invalid escrow call input.' &&
      intErr.name === 'EvmEscrowError' && intErr.code === 'INTEGRITY_FAILURE' && intErr.message === 'Invalid escrow chain data.',
    true,
    `${tag}: EvmEscrowError codes and fixed messages exact`,
  );

  // 2. Independent pinning against contracts/evm/abi/BasicEscrow.json!
  const typeOf = input => input.type === 'tuple' ? `(${input.components.map(typeOf).join(',')})` : input.type;
  const sigOf = item => `${item.name}(${item.inputs.map(typeOf).join(',')})`;
  assert.equal(
    Object.isFrozen(FUNCTION_SIGNATURES) && Object.isFrozen(RECEIVER_FUNCTION_SIGNATURES) &&
      Object.isFrozen(EVENT_SIGNATURES) && Object.isFrozen(ERROR_SIGNATURES),
    true,
    `${tag}: all signature tables frozen`,
  );
  const abiFns = BASIC_ESCROW_ABI.filter(i => i.type === 'function');
  const abiEvents = BASIC_ESCROW_ABI.filter(i => i.type === 'event');
  const abiErrors = BASIC_ESCROW_ABI.filter(i => i.type === 'error');
  for (const [name, signature] of Object.entries(FUNCTION_SIGNATURES)) {
    const item = abiFns.find(f => f.name === name);
    if (item) assert.equal(sigOf(item), signature, `${tag}: function signature ${name} pinned to BasicEscrow.json`);
  }
  assert.deepEqual(Object.keys(EVENT_SIGNATURES).sort(), abiEvents.map(i => i.name).sort(), `${tag}: event keys match BasicEscrow.json`);
  for (const item of abiEvents) {
    assert.equal(sigOf(item), EVENT_SIGNATURES[item.name], `${tag}: event signature ${item.name} pinned to BasicEscrow.json`);
  }
  assert.deepEqual(Object.keys(ERROR_SIGNATURES).sort(), abiErrors.map(i => i.name).sort(), `${tag}: error keys match BasicEscrow.json`);
  for (const item of abiErrors) {
    assert.equal(sigOf(item), ERROR_SIGNATURES[item.name], `${tag}: error signature ${item.name} pinned to BasicEscrow.json`);
  }
  assert.equal(selectorOf('approve(address,uint256)'), '095ea7b3', `${tag}: known-answer ERC-20 approve selector`);
  assert.equal(
    topicOf('Transfer(address,address,uint256)'),
    'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
    `${tag}: known-answer ERC-20 Transfer topic`,
  );
  assert.equal(RECEIVER_FUNCTION_SIGNATURES.setAccept, 'setAccept(bool)', `${tag}: mock receiver signature exact`);

  // 3. Tuple calldata layout: short strings, exact 32-byte strings, multi-word >32-byte strings, native vs ERC-20!
  const { domain, sets } = SCENARIO;
  const nativeTerms = sets.native.terms;
  const erc20Terms = sets.erc20.terms;
  const longNet = 'net-' + 'a'.repeat(33); // 37 bytes -> 2 padded words (64 bytes)
  const exact32Dep = 'dep-' + 'b'.repeat(28); // 32 bytes -> 1 exact word (32 bytes)
  const longTerms = { ...nativeTerms, networkId: longNet, deploymentId: exact32Dep, revision: U64_MAX.toString(), amountBaseUnits: U256_MAX.toString() };

  const fundNative = buildFundNative(domain, nativeTerms);
  assert.equal(
    Object.isFrozen(fundNative) && fundNative.to === ESCROW && fundNative.value === nativeTerms.amountBaseUnits &&
      fundNative.tradeId === sets.native.expectedEvmTermsHash,
    true,
    `${tag}: buildFundNative metadata & tradeId exact`,
  );

  const fundLong = buildFundNative(domain, longTerms);
  const longHex = fundLong.data.slice(2);
  assert.equal(longHex.slice(0, 8), selectorOf(FUNCTION_SIGNATURES.fundNative), `${tag}: long tuple fundNative selector`);
  assert.equal(longHex.slice(8, 72), wordHex(32), `${tag}: long tuple dynamic head offset = 32`);
  const tBody = longHex.slice(72);
  const wAt = i => tBody.slice(i * 64, i * 64 + 64);
  assert.equal(wAt(0), longTerms.orderId, `${tag}: tuple word 0 orderId`);
  assert.equal(wAt(1), wordHex(U64_MAX), `${tag}: tuple word 1 U64_MAX revision`);
  assert.equal(wAt(2), wordHex(14 * 32), `${tag}: tuple word 2 networkOffset = 448`);
  // networkTail = 32 (len) + 64 (ceil(37/32)*32) = 96 bytes -> deploymentOffset = 448 + 96 = 544
  assert.equal(wAt(3), wordHex(14 * 32 + 96), `${tag}: tuple word 3 deploymentOffset = 544`);
  assert.equal(wAt(4), addrWordHex(longTerms.seller), `${tag}: tuple word 4 seller`);
  assert.equal(wAt(5), addrWordHex(longTerms.buyer), `${tag}: tuple word 5 buyer`);
  assert.equal(wAt(6), wordHex(0), `${tag}: tuple word 6 assetKind native=0`);
  assert.equal(wAt(7), wordHex(0), `${tag}: tuple word 7 zero asset`);
  assert.equal(wAt(8), wordHex(U256_MAX), `${tag}: tuple word 8 U256_MAX amount`);
  assert.equal(wAt(9), longTerms.privateAgreementHash, `${tag}: tuple word 9 privateAgreementHash`);
  assert.equal(wAt(10), longTerms.capabilitiesHash, `${tag}: tuple word 10 capabilitiesHash`);
  assert.equal(wAt(11), longTerms.sellerNonce, `${tag}: tuple word 11 sellerNonce`);
  assert.equal(wAt(12), wordHex(longTerms.acceptBeforeSeconds), `${tag}: tuple word 12 acceptBeforeSeconds`);
  assert.equal(wAt(13), wordHex(longTerms.escrowExpirySeconds), `${tag}: tuple word 13 escrowExpirySeconds`);
  assert.equal(wAt(14), wordHex(37), `${tag}: networkId length = 37`);
  assert.equal(tBody.slice(15 * 64, 17 * 64), Buffer.from(longNet).toString('hex').padEnd(128, '0'), `${tag}: networkId 2-word padded bytes`);
  assert.equal(wAt(17), wordHex(32), `${tag}: deploymentId exact 32-byte length`);
  assert.equal(wAt(18), Buffer.from(exact32Dep).toString('hex'), `${tag}: deploymentId exact 32-byte word`);
  assert.equal(tBody.length, 19 * 64, `${tag}: exact total tuple byte length`);

  const fundToken = buildFundToken(domain, erc20Terms);
  assert.equal(
    Object.isFrozen(fundToken) && fundToken.to === ESCROW && fundToken.value === '0' &&
      fundToken.tradeId === sets.erc20.expectedEvmTermsHash &&
      fundToken.data.slice(2, 10) === selectorOf(FUNCTION_SIGNATURES.fundToken) &&
      fundToken.data.slice(10 + 64 + 6 * 64, 10 + 64 + 7 * 64) === wordHex(1) &&
      fundToken.data.slice(10 + 64 + 7 * 64, 10 + 64 + 8 * 64) === addrWordHex(erc20Terms.asset),
    true,
    `${tag}: buildFundToken sets value='0', assetKind=1, and ERC-20 asset word`,
  );

  const tidCall = buildTradeIdOf(domain, nativeTerms);
  assert.equal(
    Object.isFrozen(tidCall) && tidCall.to === ESCROW && tidCall.value === '0' &&
      tidCall.data.slice(2, 10) === selectorOf(FUNCTION_SIGNATURES.tradeIdOf) &&
      tidCall.data.slice(10) === fundNative.data.slice(10),
    true,
    `${tag}: buildTradeIdOf matches fundNative tuple payload`,
  );

  // Tuple call refusals: wrong assetKind, buyer/seller === verifyingContract, hostile getters, invalid domain/terms!
  expectEscrowError(() => buildFundNative(domain, erc20Terms), 'INVALID_INPUT', `${tag}: buildFundNative rejects erc20 terms`);
  expectEscrowError(() => buildFundToken(domain, nativeTerms), 'INVALID_INPUT', `${tag}: buildFundToken rejects native terms`);
  expectEscrowError(() => buildFundNative(domain, { ...nativeTerms, buyer: ESCROW }), 'INVALID_INPUT', `${tag}: buildFundNative refuses buyer === escrow`);
  expectEscrowError(() => buildFundNative(domain, { ...nativeTerms, seller: ESCROW }), 'INVALID_INPUT', `${tag}: buildFundNative refuses seller === escrow`);
  expectEscrowError(() => buildFundToken(domain, { ...erc20Terms, buyer: ESCROW }), 'INVALID_INPUT', `${tag}: buildFundToken refuses buyer === escrow`);
  expectEscrowError(() => buildTradeIdOf(domain, { ...nativeTerms, seller: ESCROW }), 'INVALID_INPUT', `${tag}: buildTradeIdOf refuses seller === escrow`);
  expectEscrowError(() => buildFundNative({ ...domain, chainId: '0' }, nativeTerms), 'INVALID_INPUT', `${tag}: buildFundNative refuses chainId 0`);
  let getterHits = 0;
  const hostileDomain = { chainId: domain.chainId };
  Object.defineProperty(hostileDomain, 'verifyingContract', { enumerable: true, get() { getterHits++; return ESCROW; } });
  expectEscrowError(() => buildTradeIdOf(hostileDomain, nativeTerms), 'INVALID_INPUT', `${tag}: hostile getter domain rejected`);
  assert.equal(getterHits, 0, `${tag}: hostile domain getter never invoked`);

  // Stateful TOCTOU Proxy tests: validatedSnapshot reads terms & domain EXACTLY ONCE so mutated 2nd reads cannot diverge from tradeId!
  const toctouTerms = makeToctouProxy(nativeTerms, 'amountBaseUnits', '999999999');
  const fundToctouTerms = buildFundNative(domain, toctouTerms.proxy);
  assert.equal(
    fundToctouTerms.value === nativeTerms.amountBaseUnits &&
      fundToctouTerms.tradeId === sets.native.expectedEvmTermsHash &&
      toctouTerms.getReads() === 1,
    true,
    `${tag}: buildFundNative snapshots terms once preventing amountBaseUnits TOCTOU`,
  );
  const toctouDomain = makeToctouProxy(domain, 'verifyingContract', `0x${'cc'.repeat(20)}`);
  const fundToctouDomain = buildFundNative(toctouDomain.proxy, nativeTerms);
  assert.equal(
    fundToctouDomain.to === ESCROW &&
      fundToctouDomain.tradeId === sets.native.expectedEvmTermsHash &&
      toctouDomain.getReads() === 1,
    true,
    `${tag}: buildFundNative snapshots domain once preventing verifyingContract TOCTOU`,
  );

  // 4. Single-trade, withdraw, pendingWithdrawals, approveAmountFor, approve, setAccept, balanceOf!
  const tid = sets.native.expectedEvmTermsHash;
  const rel = buildRelease(ESCROW, tid);
  const ref = buildRefund(ESCROW, tid);
  const getT = buildGetTrade(ESCROW, tid);
  assert.equal(
    Object.isFrozen(rel) && rel.to === ESCROW && rel.value === '0' && rel.data === `0x${selectorOf(FUNCTION_SIGNATURES.release)}${tid}` &&
      Object.isFrozen(ref) && ref.to === ESCROW && ref.value === '0' && ref.data === `0x${selectorOf(FUNCTION_SIGNATURES.refund)}${tid}` &&
      Object.isFrozen(getT) && getT.to === ESCROW && getT.value === '0' && getT.data === `0x${selectorOf(FUNCTION_SIGNATURES.getTrade)}${tid}`,
    true,
    `${tag}: buildRelease, buildRefund, buildGetTrade exact`,
  );
  for (const [label, fn] of [
    ['release-zero-escrow', () => buildRelease(ZERO_ADDRESS, tid)],
    ['release-bad-tid', () => buildRelease(ESCROW, `0x${tid}`)],
    ['refund-upper-escrow', () => buildRefund(ESCROW.toUpperCase(), tid)],
    ['getTrade-short-tid', () => buildGetTrade(ESCROW, tid.slice(0, 62))],
  ]) {
    expectEscrowError(fn, 'INVALID_INPUT', `${tag}: ${label}`);
  }

  const wNative = buildWithdraw(ESCROW, nativeTerms.buyer, ZERO_ADDRESS);
  const wToken = buildWithdraw(ESCROW, nativeTerms.buyer, erc20Terms.asset);
  const pNative = buildPendingWithdrawals(ESCROW, nativeTerms.seller, ZERO_ADDRESS);
  const pToken = buildPendingWithdrawals(ESCROW, nativeTerms.seller, erc20Terms.asset);
  assert.equal(
    Object.isFrozen(wNative) && wNative.to === ESCROW && wNative.value === '0' &&
      wNative.data === `0x${selectorOf(FUNCTION_SIGNATURES.withdraw)}${addrWordHex(nativeTerms.buyer)}${'0'.repeat(64)}` &&
      wToken.data === `0x${selectorOf(FUNCTION_SIGNATURES.withdraw)}${addrWordHex(nativeTerms.buyer)}${addrWordHex(erc20Terms.asset)}` &&
      Object.isFrozen(pNative) && pNative.to === ESCROW && pNative.value === '0' &&
      pNative.data === `0x${selectorOf(FUNCTION_SIGNATURES.pendingWithdrawals)}${addrWordHex(nativeTerms.seller)}${'0'.repeat(64)}` &&
      pToken.data === `0x${selectorOf(FUNCTION_SIGNATURES.pendingWithdrawals)}${addrWordHex(nativeTerms.seller)}${addrWordHex(erc20Terms.asset)}`,
    true,
    `${tag}: buildWithdraw & buildPendingWithdrawals encode native & ERC-20 exact`,
  );
  expectEscrowError(() => buildWithdraw(ZERO_ADDRESS, nativeTerms.buyer, ZERO_ADDRESS), 'INVALID_INPUT', `${tag}: buildWithdraw rejects zero escrow`);
  expectEscrowError(() => buildWithdraw(ESCROW, ZERO_ADDRESS, ZERO_ADDRESS), 'INVALID_INPUT', `${tag}: buildWithdraw rejects zero recipient`);
  expectEscrowError(() => buildWithdraw(ESCROW, nativeTerms.buyer, '0x1234'), 'INVALID_INPUT', `${tag}: buildWithdraw rejects malformed token`);
  expectEscrowError(() => buildPendingWithdrawals(ZERO_ADDRESS, nativeTerms.buyer, ZERO_ADDRESS), 'INVALID_INPUT', `${tag}: buildPendingWithdrawals rejects zero escrow`);
  expectEscrowError(() => buildPendingWithdrawals(ESCROW, ZERO_ADDRESS, ZERO_ADDRESS), 'INVALID_INPUT', `${tag}: buildPendingWithdrawals rejects zero recipient`);

  assert.equal(approveAmountFor(erc20Terms), erc20Terms.amountBaseUnits, `${tag}: approveAmountFor returns exact ERC-20 amount`);
  assert.equal(approveAmountFor({ ...erc20Terms, amountBaseUnits: U256_MAX.toString() }), U256_MAX.toString(), `${tag}: approveAmountFor allows U256_MAX`);
  for (const [label, badTerms] of [
    ['null', null],
    ['undefined', undefined],
    ['primitive', 'erc20'],
    ['native', nativeTerms],
    ['native-with-nonzero-asset', { ...erc20Terms, assetKind: 'native' }],
    ['zero-asset', { ...erc20Terms, asset: ZERO_ADDRESS }],
    ['zero-amount', { ...erc20Terms, amountBaseUnits: '0' }],
    ['non-string-amount', { ...erc20Terms, amountBaseUnits: 100 }],
    ['leading-zero', { ...erc20Terms, amountBaseUnits: '01' }],
    ['over-u256', { ...erc20Terms, amountBaseUnits: (U256_MAX + 1n).toString() }],
  ]) {
    expectEscrowError(() => approveAmountFor(badTerms), 'INVALID_INPUT', `${tag}: approveAmountFor rejects ${label}`);
  }

  const app0 = buildErc20Approve(erc20Terms.asset, ESCROW, '0');
  const appMax = buildErc20Approve(erc20Terms.asset, ESCROW, U256_MAX.toString());
  assert.equal(
    Object.isFrozen(app0) && app0.to === erc20Terms.asset && app0.value === '0' &&
      app0.data === `0x095ea7b3${addrWordHex(ESCROW)}${wordHex(0)}` &&
      appMax.data === `0x095ea7b3${addrWordHex(ESCROW)}${wordHex(U256_MAX)}`,
    true,
    `${tag}: buildErc20Approve handles 0 reset and U256_MAX`,
  );
  for (const [label, fn] of [
    ['zero-token', () => buildErc20Approve(ZERO_ADDRESS, ESCROW, '1')],
    ['zero-spender', () => buildErc20Approve(erc20Terms.asset, ZERO_ADDRESS, '1')],
    ['leading-zero', () => buildErc20Approve(erc20Terms.asset, ESCROW, '01')],
    ['negative', () => buildErc20Approve(erc20Terms.asset, ESCROW, '-1')],
    ['over-u256', () => buildErc20Approve(erc20Terms.asset, ESCROW, (U256_MAX + 1n).toString())],
    ['non-string', () => buildErc20Approve(erc20Terms.asset, ESCROW, 10)],
  ]) {
    expectEscrowError(fn, 'INVALID_INPUT', `${tag}: buildErc20Approve rejects ${label}`);
  }

  const setTrue = buildSetAccept(nativeTerms.buyer, true);
  const setFalse = buildSetAccept(nativeTerms.buyer, false);
  assert.equal(
    Object.isFrozen(setTrue) && setTrue.to === nativeTerms.buyer && setTrue.value === '0' &&
      setTrue.data === `0x${selectorOf(RECEIVER_FUNCTION_SIGNATURES.setAccept)}${wordHex(1)}` &&
      setFalse.data === `0x${selectorOf(RECEIVER_FUNCTION_SIGNATURES.setAccept)}${wordHex(0)}`,
    true,
    `${tag}: buildSetAccept encodes true/false exact`,
  );
  expectEscrowError(() => buildSetAccept(ZERO_ADDRESS, true), 'INVALID_INPUT', `${tag}: buildSetAccept rejects zero receiver`);
  expectEscrowError(() => buildSetAccept(nativeTerms.buyer, 1), 'INVALID_INPUT', `${tag}: buildSetAccept rejects non-boolean`);

  assert.equal(
    FUNCTION_SIGNATURES.balanceOf === 'balanceOf(address)' && selectorOf('balanceOf(address)') === '70a08231',
    true,
    `${tag}: ERC-20 balanceOf signature and selector independently pinned to 0x70a08231`,
  );
  const balZero = buildErc20BalanceOf(erc20Terms.asset, ZERO_ADDRESS);
  const balAcct = buildErc20BalanceOf(erc20Terms.asset, nativeTerms.seller);
  assert.equal(
    Object.isFrozen(balZero) && balZero.to === erc20Terms.asset && balZero.value === '0' &&
      balZero.data === `0x70a08231${'0'.repeat(64)}` &&
      balAcct.data === `0x70a08231${addrWordHex(nativeTerms.seller)}`,
    true,
    `${tag}: buildErc20BalanceOf encodes zero & non-zero account exact with hardcoded 0x70a08231`,
  );
  expectEscrowError(() => buildErc20BalanceOf(ZERO_ADDRESS, nativeTerms.seller), 'INVALID_INPUT', `${tag}: buildErc20BalanceOf rejects zero token`);
  expectEscrowError(() => buildErc20BalanceOf(erc20Terms.asset, '0x123'), 'INVALID_INPUT', `${tag}: buildErc20BalanceOf rejects bad account`);
});

// ============================================================================
// TEST 2: evm-escrow.ts Part 2 — Log, Trade, StateFold, ChainObservation & Revert Decoders
// ============================================================================
test('PBT: evm-escrow.ts decodeEscrowLog, decodeTrade, tradeMatchesTerms, stateFromLogs, buildChainObservation & decodeEscrowRevert', () => {
  const seed = 0x81c00002;
  const tag = `seed=0x${seed.toString(16)} tag=evm-escrow-decode`;
  const { sets } = SCENARIO;
  const nativeTerms = sets.native.terms;
  const erc20Terms = sets.erc20.terms;
  const tid = sets.native.expectedEvmTermsHash;
  const otherTid = sets.erc20.expectedEvmTermsHash;
  const caller = `0x${'cc'.repeat(20)}`;
  const tHex = sig => `0x${topicOf(sig)}`;
  const upperHexBody = h => `0x${h.slice(2).toUpperCase()}`;

  const mkFunded = (tradeId = tid, addr = ESCROW.toUpperCase()) => ({
    address: addr,
    topics: [
      upperHexBody(tHex(EVENT_SIGNATURES.Funded)),
      `0x${tradeId.toUpperCase()}`,
      `0x${addrWordHex(nativeTerms.seller).toUpperCase()}`,
      `0x${addrWordHex(nativeTerms.buyer).toUpperCase()}`,
    ],
    data: `0x${addrWordHex(ZERO_ADDRESS)}${wordHex(U256_MAX).toUpperCase()}${wordHex(U64_MAX).toUpperCase()}`,
  });
  const mkReleased = (tradeId = tid) => ({
    address: ESCROW,
    topics: [tHex(EVENT_SIGNATURES.Released), `0x${tradeId}`, `0x${addrWordHex(nativeTerms.buyer)}`],
    data: `0x${addrWordHex(erc20Terms.asset)}${wordHex(42n)}`,
  });
  const mkRefunded = (tradeId = tid) => ({
    address: ESCROW,
    topics: [tHex(EVENT_SIGNATURES.Refunded), `0x${tradeId}`, `0x${addrWordHex(nativeTerms.seller)}`, `0x${addrWordHex(caller)}`],
    data: `0x${addrWordHex(ZERO_ADDRESS)}${wordHex(99n)}`,
  });
  const mkDeferred = (tradeId = tid) => ({
    address: ESCROW,
    topics: [tHex(EVENT_SIGNATURES.PayoutDeferred), `0x${tradeId}`, `0x${addrWordHex(nativeTerms.buyer)}`],
    data: `0x${addrWordHex(ZERO_ADDRESS)}${wordHex(99n)}`,
  });
  const mkWithdrawn = () => ({
    address: ESCROW,
    topics: [tHex(EVENT_SIGNATURES.Withdrawn), `0x${addrWordHex(nativeTerms.buyer)}`, `0x${addrWordHex(caller)}`],
    data: `0x${addrWordHex(erc20Terms.asset)}${wordHex(123n)}`,
  });

  // 1. decodeEscrowLog happy path for all 5 events (including uppercase hex & Object.isFrozen on every kind)!
  const decF = decodeEscrowLog(ESCROW, mkFunded());
  assert.deepEqual(
    decF,
    { kind: 'Funded', tradeId: tid, seller: nativeTerms.seller, buyer: nativeTerms.buyer, token: ZERO_ADDRESS, amount: U256_MAX.toString(), deadline: U64_MAX.toString() },
    `${tag}: decodeEscrowLog Funded exact (including mixed-case log.address & uppercase hex)`,
  );
  const decR = decodeEscrowLog(ESCROW, mkReleased());
  assert.deepEqual(
    decR,
    { kind: 'Released', tradeId: tid, buyer: nativeTerms.buyer, token: erc20Terms.asset, amount: '42' },
    `${tag}: decodeEscrowLog Released exact`,
  );
  const decRef = decodeEscrowLog(ESCROW, mkRefunded());
  assert.deepEqual(
    decRef,
    { kind: 'Refunded', tradeId: tid, seller: nativeTerms.seller, caller, token: ZERO_ADDRESS, amount: '99' },
    `${tag}: decodeEscrowLog Refunded exact`,
  );
  const decDef = decodeEscrowLog(ESCROW, mkDeferred());
  assert.deepEqual(
    decDef,
    { kind: 'PayoutDeferred', tradeId: tid, recipient: nativeTerms.buyer, token: ZERO_ADDRESS, amount: '99' },
    `${tag}: decodeEscrowLog PayoutDeferred exact`,
  );
  const decW = decodeEscrowLog(ESCROW, mkWithdrawn());
  assert.deepEqual(
    decW,
    { kind: 'Withdrawn', recipient: nativeTerms.buyer, caller, token: erc20Terms.asset, amount: '123' },
    `${tag}: decodeEscrowLog Withdrawn exact`,
  );
  assert.equal(
    [decF, decR, decRef, decDef, decW].every(ev => Object.isFrozen(ev)),
    true,
    `${tag}: all 5 decoded escrow event kinds are frozen`,
  );

  // decodeEscrowLog refusal matrix!
  expectEscrowError(() => decodeEscrowLog(ZERO_ADDRESS, mkFunded()), 'INVALID_INPUT', `${tag}: decodeEscrowLog rejects zero escrow`);
  const dirtyByte0 = `0x01${'00'.repeat(11)}${nativeTerms.seller.slice(2)}`;
  const dirtyByte11 = `0x${'00'.repeat(11)}01${nativeTerms.seller.slice(2)}`;
  for (const [label, badLog] of [
    ['null-log', null],
    ['undef-log', undefined],
    ['wrong-address', mkFunded(tid, caller)],
    ['non-string-address', { ...mkFunded(), address: 123 }],
    ['null-topics', { ...mkFunded(), topics: null }],
    ['arraylike-topics', { ...mkFunded(), topics: { length: 1 } }],
    ['empty-topics', { ...mkFunded(), topics: [] }],
    ['five-topics', { ...mkFunded(), topics: [...mkFunded().topics, `0x${'00'.repeat(32)}`] }],
    ['short-topic', { ...mkFunded(), topics: [`0x${'00'.repeat(31)}`] }],
    ['long-topic1-valid-topic0', { ...mkFunded(), topics: [tHex(EVENT_SIGNATURES.Funded), `0x${tid}00`, `0x${addrWordHex(nativeTerms.seller)}`, `0x${addrWordHex(nativeTerms.buyer)}`] }],
    ['unknown-topic0', { ...mkFunded(), topics: [`0x${'ff'.repeat(32)}`] }],
    ['funded-3-topics', { ...mkFunded(), topics: mkFunded().topics.slice(0, 3) }],
    ['funded-2-words', { ...mkFunded(), data: `0x${'00'.repeat(64)}` }],
    ['funded-deadline-over-u64', { ...mkFunded(), data: `0x${addrWordHex(ZERO_ADDRESS)}${wordHex(1n)}${wordHex(U64_MAX + 1n)}` }],
    ['funded-dirty-addr-b0', { ...mkFunded(), topics: [tHex(EVENT_SIGNATURES.Funded), `0x${tid}`, dirtyByte0, `0x${addrWordHex(nativeTerms.buyer)}`] }],
    ['funded-dirty-addr-b11', { ...mkFunded(), topics: [tHex(EVENT_SIGNATURES.Funded), `0x${tid}`, dirtyByte11, `0x${addrWordHex(nativeTerms.buyer)}`] }],
    ['released-4-topics', { ...mkReleased(), topics: [...mkReleased().topics, `0x${'00'.repeat(32)}`] }],
    ['released-3-words', { ...mkReleased(), data: `0x${'00'.repeat(96)}` }],
    ['refunded-3-topics', { ...mkRefunded(), topics: mkRefunded().topics.slice(0, 3) }],
    ['deferred-4-topics', { ...mkDeferred(), topics: [...mkDeferred().topics, `0x${'00'.repeat(32)}`] }],
    ['withdrawn-4-topics', { ...mkWithdrawn(), topics: [...mkWithdrawn().topics, `0x${'00'.repeat(32)}`] }],
    ['null-data', { ...mkWithdrawn(), data: null }],
    ['num-data', { ...mkWithdrawn(), data: 123 }],
    ['odd-hex-data', { ...mkWithdrawn(), data: '0x123' }],
    ['odd-nibble-64b-plus-1', { ...mkWithdrawn(), data: `${mkWithdrawn().data}f` }],
    ['oversized-data', { ...mkWithdrawn(), data: `0x${'00'.repeat(65_537)}` }],
  ]) {
    expectEscrowError(() => decodeEscrowLog(ESCROW, badLog), 'INTEGRITY_FAILURE', `${tag}: decodeEscrowLog rejects ${label}`);
  }

  // 2. decodeTrade & tradeMatchesTerms complete matrix (including uppercase hex input)!
  const absentTrade = decodeTrade(encodeTradeWords({}));
  assert.deepEqual(
    absentTrade,
    { state: 'absent', seller: ZERO_ADDRESS, buyer: ZERO_ADDRESS, token: ZERO_ADDRESS, amount: '0', deadline: '0' },
    `${tag}: decodeTrade all-zero absent exact`,
  );
  assert.equal(Object.isFrozen(absentTrade), true, `${tag}: decoded trade frozen`);

  for (const [idx, expectedState] of [[1n, 'funded'], [2n, 'released'], [3n, 'refunded']]) {
    const rawWords = encodeTradeWords({
      seller: nativeTerms.seller,
      deadline: BigInt(nativeTerms.escrowExpirySeconds),
      stateIndex: idx,
      buyer: nativeTerms.buyer,
      token: ZERO_ADDRESS,
      amount: BigInt(nativeTerms.amountBaseUnits),
    });
    const tr = decodeTrade(idx === 1n ? upperHexBody(rawWords) : rawWords);
    assert.equal(tr.state, expectedState, `${tag}: decodeTrade stateIndex ${idx} -> ${expectedState}`);
    assert.equal(tradeMatchesTerms(tr, nativeTerms), true, `${tag}: tradeMatchesTerms matches native (${expectedState})`);
  }

  const ercTrade = decodeTrade(encodeTradeWords({
    seller: erc20Terms.seller,
    deadline: BigInt(erc20Terms.escrowExpirySeconds),
    stateIndex: 1n,
    buyer: erc20Terms.buyer,
    token: erc20Terms.asset,
    amount: BigInt(erc20Terms.amountBaseUnits),
  }));
  assert.equal(tradeMatchesTerms(ercTrade, erc20Terms), true, `${tag}: tradeMatchesTerms matches ERC-20`);
  for (const [label, patched] of [
    ['seller', { ...ercTrade, seller: caller }],
    ['buyer', { ...ercTrade, buyer: caller }],
    ['token-erc20', { ...ercTrade, token: ZERO_ADDRESS }],
    ['amount', { ...ercTrade, amount: '1' }],
    ['deadline', { ...ercTrade, deadline: '1' }],
  ]) {
    assert.equal(tradeMatchesTerms(patched, erc20Terms), false, `${tag}: tradeMatchesTerms detects ${label} mismatch`);
  }
  assert.equal(tradeMatchesTerms({ ...ercTrade, seller: nativeTerms.seller, buyer: nativeTerms.buyer, amount: nativeTerms.amountBaseUnits, deadline: nativeTerms.escrowExpirySeconds }, nativeTerms), false, `${tag}: tradeMatchesTerms detects non-zero token on native terms`);
  assert.throws(() => tradeMatchesTerms(ercTrade, { ...erc20Terms, amountBaseUnits: '0' }), err => err instanceof EvmTermsError, `${tag}: tradeMatchesTerms rejects invalid terms`);

  // decodeTrade corruption matrix (including unshadowed coercible object, non-hex 192 bytes, and missing 0x prefix)!
  const emptyTradeWords = encodeTradeWords({});
  const coercibleTradeObj = { toString: () => emptyTradeWords, length: emptyTradeWords.length, slice: n => emptyTradeWords.slice(n) };
  for (const [label, rawHex] of [
    ['null', null],
    ['number', 123],
    ['coercible-object', coercibleTradeObj],
    ['non-hex-192-bytes', `0x${'gg'.repeat(192)}`],
    ['missing-0x-prefix', `ZZ${emptyTradeWords.slice(2)}`],
    ['5-words', `0x${'00'.repeat(160)}`],
    ['7-words', `0x${'00'.repeat(224)}`],
    ['state-4', encodeTradeWords({ seller: nativeTerms.seller, buyer: nativeTerms.buyer, amount: 1n, stateIndex: 4n })],
    ['deadline-over-u64', encodeTradeWords({ seller: nativeTerms.seller, buyer: nativeTerms.buyer, amount: 1n, stateIndex: 1n, deadline: U64_MAX + 1n })],
    ['absent-nonzero-seller', encodeTradeWords({ seller: nativeTerms.seller })],
    ['absent-nonzero-buyer', encodeTradeWords({ buyer: nativeTerms.buyer })],
    ['absent-nonzero-token', encodeTradeWords({ token: erc20Terms.asset })],
    ['absent-nonzero-deadline', encodeTradeWords({ deadline: 1n })],
    ['absent-nonzero-amount', encodeTradeWords({ amount: 1n })],
    ['funded-zero-seller', encodeTradeWords({ buyer: nativeTerms.buyer, amount: 1n, stateIndex: 1n })],
    ['funded-zero-buyer', encodeTradeWords({ seller: nativeTerms.seller, amount: 1n, stateIndex: 1n })],
    ['funded-zero-amount', encodeTradeWords({ seller: nativeTerms.seller, buyer: nativeTerms.buyer, amount: 0n, stateIndex: 1n })],
    ['funded-all-zero', encodeTradeWords({ stateIndex: 1n })],
  ]) {
    expectEscrowError(() => decodeTrade(rawHex), 'INTEGRITY_FAILURE', `${tag}: decodeTrade rejects ${label}`);
  }

  // 3. stateFromLogs complete legal & illegal transition matrix!
  assert.equal(stateFromLogs(ESCROW, tid, []), 'absent', `${tag}: stateFromLogs empty -> absent`);
  assert.equal(stateFromLogs(ESCROW, tid, [mkWithdrawn(), mkFunded(otherTid)]), 'absent', `${tag}: stateFromLogs ignores Withdrawn & other tradeId`);
  assert.equal(stateFromLogs(ESCROW, tid, [mkFunded(), mkWithdrawn()]), 'funded', `${tag}: stateFromLogs Funded -> funded`);
  assert.equal(stateFromLogs(ESCROW, tid, [mkFunded(), mkReleased(), mkDeferred()]), 'released', `${tag}: stateFromLogs Funded+Released+PayoutDeferred -> released`);
  assert.equal(stateFromLogs(ESCROW, tid, [mkFunded(), mkRefunded(), mkDeferred()]), 'refunded', `${tag}: stateFromLogs Funded+Refunded+PayoutDeferred -> refunded`);
  expectEscrowError(() => stateFromLogs(ESCROW, 'bad-tid', []), 'INVALID_INPUT', `${tag}: stateFromLogs bad tradeId -> INVALID_INPUT`);
  for (const [label, seq] of [
    ['dup-funded', [mkFunded(), mkFunded()]],
    ['released-from-absent', [mkReleased()]],
    ['refunded-from-absent', [mkRefunded()]],
    ['deferred-from-absent', [mkDeferred()]],
    ['deferred-from-funded', [mkFunded(), mkDeferred()]],
    ['refunded-after-released', [mkFunded(), mkReleased(), mkRefunded()]],
    ['released-after-refunded', [mkFunded(), mkRefunded(), mkReleased()]],
    ['dup-released', [mkFunded(), mkReleased(), mkReleased()]],
    ['dup-refunded', [mkFunded(), mkRefunded(), mkRefunded()]],
    ['foreign-escrow-on-unrelated-log', [mkFunded(otherTid, caller)]],
  ]) {
    expectEscrowError(() => stateFromLogs(ESCROW, tid, seq), 'INTEGRITY_FAILURE', `${tag}: stateFromLogs rejects ${label}`);
  }

  // 4. buildChainObservation!
  const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-local-v1', tradeId: tid };
  const anchor = { height: '10', hash: `0x${'ab'.repeat(32)}` };
  const fundedReturn = encodeTradeWords({
    seller: nativeTerms.seller,
    buyer: nativeTerms.buyer,
    deadline: BigInt(nativeTerms.escrowExpirySeconds),
    stateIndex: 1n,
    token: ZERO_ADDRESS,
    amount: BigInt(nativeTerms.amountBaseUnits),
  });
  const obsOk = buildChainObservation(ESCROW, {
    binding,
    generation: 1,
    requestSequence: 2,
    getTradeReturn: fundedReturn,
    logs: [mkFunded()],
    anchor,
    finality: 'pending',
    observedAt: 1_700_000_000_000,
  });
  assert.equal(obsOk.state === 'funded' && obsOk.anchor.height === '10' && obsOk.anchor.hash === anchor.hash, true, `${tag}: buildChainObservation happy path with matching logs`);
  const obsNoLogs = buildChainObservation(ESCROW, {
    binding,
    generation: 1,
    requestSequence: 2,
    getTradeReturn: encodeTradeWords({}),
    anchor,
    finality: 'finalized',
    observedAt: 1_700_000_000_000,
  });
  assert.equal(obsNoLogs.state === 'absent' && obsNoLogs.finality === 'finalized', true, `${tag}: buildChainObservation happy path without logs`);

  expectEscrowError(() => buildChainObservation(ZERO_ADDRESS, { binding, generation: 1, requestSequence: 1, getTradeReturn: fundedReturn, anchor, finality: 'pending', observedAt: 1 }), 'INVALID_INPUT', `${tag}: buildChainObservation zero escrow`);
  expectEscrowError(() => buildChainObservation(ESCROW, null), 'INVALID_INPUT', `${tag}: buildChainObservation null input`);
  expectEscrowError(() => buildChainObservation(ESCROW, undefined), 'INVALID_INPUT', `${tag}: buildChainObservation undefined input`);
  expectEscrowError(() => buildChainObservation(ESCROW, 'bad'), 'INVALID_INPUT', `${tag}: buildChainObservation primitive input`);
  expectEscrowError(() => buildChainObservation(ESCROW, { binding: null, generation: 1, requestSequence: 1, getTradeReturn: fundedReturn, anchor, finality: 'pending', observedAt: 1 }), 'INVALID_INPUT', `${tag}: buildChainObservation null binding`);
  expectEscrowError(() => buildChainObservation(ESCROW, { binding, generation: 1, requestSequence: 1, getTradeReturn: fundedReturn, anchor: null, finality: 'pending', observedAt: 1 }), 'INVALID_INPUT', `${tag}: buildChainObservation null anchor`);
  expectEscrowError(() => buildChainObservation(ESCROW, { binding: { ...binding, chain: 'solana' }, generation: 1, requestSequence: 1, getTradeReturn: fundedReturn, anchor, finality: 'pending', observedAt: 1 }), 'INVALID_INPUT', `${tag}: buildChainObservation non-evm chain`);
  expectEscrowError(() => buildChainObservation(ESCROW, { binding: { ...binding, tradeId: 'bad' }, generation: 1, requestSequence: 1, getTradeReturn: fundedReturn, anchor, finality: 'pending', observedAt: 1 }), 'INVALID_INPUT', `${tag}: buildChainObservation bad tradeId`);
  expectEscrowError(() => buildChainObservation(ESCROW, { binding, generation: 1, requestSequence: 1, getTradeReturn: fundedReturn, anchor: { height: '10', hash: `0x${'AB'.repeat(32)}` }, finality: 'pending', observedAt: 1 }), 'INVALID_INPUT', `${tag}: buildChainObservation uppercase anchor hash`);
  expectEscrowError(() => buildChainObservation(ESCROW, { binding, generation: -1, requestSequence: 1, getTradeReturn: fundedReturn, anchor, finality: 'pending', observedAt: 1 }), 'INVALID_INPUT', `${tag}: buildChainObservation schema-invalid generation`);
  expectEscrowError(() => buildChainObservation(ESCROW, { binding, generation: 1, requestSequence: 1, getTradeReturn: '0x1234', anchor, finality: 'pending', observedAt: 1 }), 'INTEGRITY_FAILURE', `${tag}: buildChainObservation corrupt getTradeReturn`);
  expectEscrowError(() => buildChainObservation(ESCROW, { binding, generation: 1, requestSequence: 1, getTradeReturn: fundedReturn, logs: [mkFunded(), mkReleased()], anchor, finality: 'pending', observedAt: 1 }), 'INTEGRITY_FAILURE', `${tag}: buildChainObservation log/state disagreement`);

  // 5. decodeEscrowRevert across ALL 20 ERROR_SIGNATURES (including uppercase hex) + boundary faults!
  const sampleArg = type => {
    if (type === 'address') return { word: addrWordHex(caller), expected: caller };
    if (type === 'bytes32') return { word: tid, expected: tid };
    if (type === 'uint8') return { word: wordHex(U8_MAX), expected: U8_MAX.toString() };
    if (type === 'uint64') return { word: wordHex(U64_MAX), expected: U64_MAX.toString() };
    return { word: wordHex(U256_MAX), expected: U256_MAX.toString() };
  };
  for (const [name, signature] of Object.entries(ERROR_SIGNATURES)) {
    const types = signature.slice(signature.indexOf('(') + 1, -1).split(',').filter(Boolean);
    const samples = types.map(sampleArg);
    const encoded = upperHexBody(`0x${selectorOf(signature)}${samples.map(s => s.word).join('')}`);
    const decoded = decodeEscrowRevert(encoded);
    assert.equal(Object.isFrozen(decoded) && Object.isFrozen(decoded.args), true, `${tag}: decodeEscrowRevert(${name}) frozen`);
    assert.deepEqual(decoded, { name, args: samples.map(s => s.expected) }, `${tag}: decodeEscrowRevert(${name}) exact`);
  }
  for (const [label, raw] of [
    ['null', null],
    ['number', 123],
    ['empty', '0x'],
    ['3-bytes', '0x123456'],
    ['unknown-selector', '0xdeadbeef'],
    ['extra-word-zero-arg', `0x${selectorOf(ERROR_SIGNATURES.InvalidTerms)}${wordHex(0)}`],
    ['missing-word', `0x${selectorOf(ERROR_SIGNATURES.InvalidBuyer)}`],
    ['uint8-overflow', `0x${selectorOf(ERROR_SIGNATURES.InvalidState)}${tid}${wordHex(256n)}`],
    ['uint64-overflow', `0x${selectorOf(ERROR_SIGNATURES.AcceptanceExpired)}${wordHex(U64_MAX + 1n)}`],
    ['dirty-address', `0x${selectorOf(ERROR_SIGNATURES.InvalidBuyer)}${dirtyByte11.slice(2)}`],
  ]) {
    expectEscrowError(() => decodeEscrowRevert(raw), 'INTEGRITY_FAILURE', `${tag}: decodeEscrowRevert rejects ${label}`);
  }
});

// ============================================================================
// TEST 3: evm-submit.ts — createEip1193ChainReader & escrowCallFor Complete Matrix
// ============================================================================
test('PBT: evm-submit.ts createEip1193ChainReader & escrowCallFor hostile-provider, abort, reorg & calldata invariants', async () => {
  const seed = 0x81c00003;
  const tag = `seed=0x${seed.toString(16)} tag=evm-submit`;
  const { domain, sets } = SCENARIO;
  const nativeTerms = sets.native.terms;
  const erc20Terms = sets.erc20.terms;
  const tid = sets.native.expectedEvmTermsHash;
  const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-local-v1', tradeId: tid };
  const txHash = `0x${'ab'.repeat(32)}`;
  const blkHash10 = `0x${'10'.repeat(32)}`;
  const blkHash11 = `0x${'11'.repeat(32)}`;

  // 1. Constructor validation!
  const dummyReq = async () => '0x0';
  for (const [label, opts] of [
    ['null', null],
    ['array', []],
    ['primitive', 123],
  ]) {
    assert.throws(
      () => createEip1193ChainReader(opts),
      err => err instanceof TypeError && err.message === 'options required.',
      `${tag}: constructor bad (${label}) -> exact TypeError('options required.')`,
    );
  }
  for (const [label, opts] of [
    ['no-req', { escrow: ESCROW }],
    ['zero-escrow', { request: dummyReq, escrow: ZERO_ADDRESS }],
    ['bad-now', { request: dummyReq, escrow: ESCROW, now: 'nope' }],
  ]) {
    assert.throws(() => createEip1193ChainReader(opts), err => err instanceof TypeError, `${tag}: constructor bad (${label}) -> TypeError`);
  }
  assert.throws(
    () => createEip1193ChainReader({ request: dummyReq, escrow: '0x123' }),
    err => err?.code === 'INTEGRITY_FAILURE',
    `${tag}: constructor malformed escrow -> INTEGRITY_FAILURE`,
  );

  let rpcCalls = [];
  let rpcImpl = async () => { throw new Error('unconfigured'); };
  let nowVal = 1_700_000_000_555;
  const reader = createEip1193ChainReader({
    request: async args => {
      rpcCalls.push(args);
      return rpcImpl(args);
    },
    escrow: ESCROW.toUpperCase(),
    now: () => nowVal,
  });
  assert.equal(Object.isFrozen(reader), true, `${tag}: reader is frozen`);

  const liveSig = new AbortController().signal;
  const preAb = new AbortController();
  preAb.abort();

  // 2. Abort (pre- & mid-flight) & hostile foreign error proxy normalization (with exact retryable flags)!
  const callsBeforeAb = rpcCalls.length;
  const preAbRes = await reader.chainId(preAb.signal);
  assert.equal(
    preAbRes.ok === false && preAbRes.error.code === 'CANCELLED' && preAbRes.error.retryable === false && rpcCalls.length === callsBeforeAb,
    true,
    `${tag}: pre-aborted read returns non-retryable CANCELLED with 0 RPC calls`,
  );

  const midAb = new AbortController();
  rpcImpl = async () => { midAb.abort(); return '0x7a69'; };
  const midAbRes = await reader.chainId(midAb.signal);
  assert.equal(midAbRes.error.code === 'CANCELLED' && midAbRes.error.retryable === false, true, `${tag}: mid-flight abort suppresses valid RPC result with non-retryable CANCELLED`);

  const hostileProxyErr = new Proxy(new Error('SECRET_RPC_LEAK'), {
    get() { throw new Error('proxy-trap'); },
    getPrototypeOf() { throw new Error('proto-trap'); },
  });
  rpcImpl = async () => { throw hostileProxyErr; };
  const normProxyRes = await reader.chainId(liveSig);
  assert.equal(
    normProxyRes.ok === false && normProxyRes.error.code === 'UNAVAILABLE' && normProxyRes.error.retryable === true &&
      !JSON.stringify(normProxyRes).includes('SECRET_RPC_LEAK'),
    true,
    `${tag}: hostile thrown proxy normalized safely as retryable UNAVAILABLE without leaking message`,
  );

  // 3. chainId, head, blockHashAt, transactionCount!
  rpcImpl = async ({ method, params }) => {
    assert.equal(method === 'eth_chainId' && Array.isArray(params) && params.length === 0, true, `${tag}: chainId invokes eth_chainId with empty params`);
    return '0x7A69';
  };
  assert.equal((await reader.chainId(liveSig)).value, '31337', `${tag}: chainId parses mixed-case hex`);
  rpcImpl = async () => '0x0';
  assert.equal((await reader.chainId(liveSig)).value, '0', `${tag}: chainId parses 0x0`);
  for (const [label, badQty] of [
    ['leading-zero', '0x01'],
    ['empty-hex', '0x'],
    ['over-64-hex', `0x${'f'.repeat(65)}`],
    ['number', 31337],
    ['array-qty', ['0x1']],
    ['coercible-object', { length: 3, toLowerCase: () => '0x1', toString: () => '0x1' }],
  ]) {
    rpcImpl = async () => badQty;
    const rBad = await reader.chainId(liveSig);
    assert.equal(rBad.error.code === 'INTEGRITY_FAILURE' && rBad.error.retryable === false, true, `${tag}: chainId rejects ${label} with non-retryable INTEGRITY_FAILURE`);
  }

  // head: latest/finalized, null, null-prototype object, invalid tag, hostile block shapes & proxy traps!
  const badTagRes = await reader.head('pending', liveSig);
  assert.equal(badTagRes.error.code === 'INVALID_INPUT' && badTagRes.error.retryable === false, true, `${tag}: head rejects pending tag with non-retryable INVALID_INPUT`);
  rpcImpl = async ({ params }) => {
    assert.equal(params[1], false, `${tag}: head passes includeTransactions=false`);
    return null;
  };
  assert.equal((await reader.head('finalized', liveSig)).value, null, `${tag}: head returns null for null block`);
  rpcImpl = async ({ params }) => {
    assert.equal(params[1], false, `${tag}: head(latest) passes includeTransactions=false`);
    return { number: '0x10', hash: blkHash10.toUpperCase() };
  };
  const head16 = (await reader.head('latest', liveSig)).value;
  assert.equal(Object.isFrozen(head16) && head16.number === '16' && head16.hash === blkHash10, true, `${tag}: head returns frozen normalized block`);
  rpcImpl = async () => Object.assign(Object.create(null), { number: '0x10', hash: blkHash10 });
  const headNullProto = (await reader.head('latest', liveSig)).value;
  assert.equal(headNullProto.number === '16' && headNullProto.hash === blkHash10, true, `${tag}: head accepts null-prototype block object`);

  class SubBlk {}
  const protoOwnBlk = Object.create(null);
  Object.defineProperty(protoOwnBlk, '__proto__', { value: {}, enumerable: true });
  protoOwnBlk.number = '0x1';
  protoOwnBlk.hash = blkHash10;
  const getterBlk = { number: '0x1' };
  Object.defineProperty(getterBlk, 'hash', { enumerable: true, get() { return blkHash10; } });
  const protoMutArrBlk = Object.setPrototypeOf(Object.assign([], { number: '0x1', hash: blkHash10 }), Object.prototype);
  const proxyGetProtoTrap = new Proxy({}, { getPrototypeOf() { throw new Error('proto-trap'); } });
  // Throw ONLY on prop === 'hash' so safeObject passes and ONLY field() catches it (kills SUB-031 unshadowed)!
  const proxyFieldHashTrap = new Proxy({ number: '0x1', hash: blkHash10 }, {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === 'hash') throw new Error('field-desc-trap');
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  for (const [label, badBlk] of [
    ['array', []],
    ['proto-mutated-array', protoMutArrBlk],
    ['sub-proto', Object.assign(new SubBlk(), { number: '0x1', hash: blkHash10 })],
    ['own-dunder-proto', protoOwnBlk],
    ['getter-hash', getterBlk],
    ['proxy-getPrototypeOf-throw', proxyGetProtoTrap],
    ['proxy-field-hash-throw', proxyFieldHashTrap],
    ['short-hash', { number: '0x1', hash: '0x1234' }],
  ]) {
    rpcImpl = async () => badBlk;
    const rBadBlk = await reader.head('latest', liveSig);
    assert.equal(rBadBlk.error.code === 'INTEGRITY_FAILURE' && rBadBlk.error.retryable === false, true, `${tag}: head rejects hostile block (${label}) -> INTEGRITY_FAILURE`);
  }

  // blockHashAt: exact number match, U256_MAX boundary, mismatch, null, invalid decimal & numeric coercion!
  rpcImpl = async ({ params }) => {
    assert.equal(params[0] === '0x10' && params[1] === false, true, `${tag}: blockHashAt sends hex tag 0x10 with includeTransactions=false`);
    return { number: '0x10', hash: blkHash10 };
  };
  assert.equal((await reader.blockHashAt('16', liveSig)).value, blkHash10, `${tag}: blockHashAt returns exact hash`);
  const u256Hex = `0x${'f'.repeat(64)}`;
  rpcImpl = async ({ params }) => {
    assert.equal(params[0] === u256Hex && params[1] === false, true, `${tag}: blockHashAt accepts exact U256_MAX`);
    return { number: u256Hex, hash: blkHash10 };
  };
  assert.equal((await reader.blockHashAt(U256_MAX.toString(), liveSig)).value, blkHash10, `${tag}: blockHashAt returns hash at exact U256_MAX`);
  rpcImpl = async () => ({ number: '0x11', hash: blkHash11 });
  assert.equal((await reader.blockHashAt('16', liveSig)).error.code, 'INTEGRITY_FAILURE', `${tag}: blockHashAt detects block number mismatch`);
  rpcImpl = async () => null;
  assert.equal((await reader.blockHashAt('0', liveSig)).value, null, `${tag}: blockHashAt returns null for missing block`);
  for (const badNum of ['-1', '01', (U256_MAX + 1n).toString(), 'abc', 16]) {
    assert.equal((await reader.blockHashAt(badNum, liveSig)).error.code, 'INVALID_INPUT', `${tag}: blockHashAt rejects ${String(badNum)}`);
  }

  // transactionCount: latest/pending + input normalization + coercible object refusal!
  rpcImpl = async ({ method, params }) => {
    assert.equal(method === 'eth_getTransactionCount' && params[0] === nativeTerms.seller && params[1] === 'pending', true, `${tag}: transactionCount normalizes address & tag`);
    return '0x5';
  };
  assert.equal((await reader.transactionCount(nativeTerms.seller.toUpperCase(), 'pending', liveSig)).value, '5', `${tag}: transactionCount returns decimal nonce`);
  assert.equal((await reader.transactionCount(nativeTerms.seller, 'finalized', liveSig)).error.code, 'INVALID_INPUT', `${tag}: transactionCount rejects finalized`);
  assert.equal((await reader.transactionCount('0x123', 'latest', liveSig)).error.code, 'INVALID_INPUT', `${tag}: transactionCount rejects invalid account`);
  assert.equal((await reader.transactionCount({ length: 42, toLowerCase: () => ESCROW }, 'latest', liveSig)).error.code, 'INVALID_INPUT', `${tag}: transactionCount rejects coercible non-string address`);

  // 4. transaction(): null, mined (method & normalized lowercase hash check + exact 65536-byte input), pending, corrupted optionals, coercible fields & proxy trap!
  assert.equal((await reader.transaction('0x123', liveSig)).error.code, 'INVALID_INPUT', `${tag}: transaction rejects invalid txHash`);
  assert.equal((await reader.transaction({ length: 66, toLowerCase: () => txHash }, liveSig)).error.code, 'INVALID_INPUT', `${tag}: transaction rejects coercible non-string txHash`);
  rpcImpl = async () => null;
  assert.equal((await reader.transaction(txHash, liveSig)).value, null, `${tag}: transaction null -> null`);

  const baseTx = {
    hash: txHash.toUpperCase(),
    from: nativeTerms.seller.toUpperCase(),
    to: ESCROW.toUpperCase(),
    nonce: '0x2',
    input: '0xAABB',
    value: '0x10',
    blockNumber: '0x10',
    blockHash: blkHash10,
    transactionIndex: '0x3',
  };
  rpcImpl = async ({ method, params }) => {
    assert.equal(method === 'eth_getTransactionByHash' && params[0] === txHash, true, `${tag}: transaction sends eth_getTransactionByHash with lowercase wantedHash`);
    return baseTx;
  };
  const minedTx = (await reader.transaction(txHash.toUpperCase(), liveSig)).value;
  assert.equal(
    Object.isFrozen(minedTx) && minedTx.hash === txHash && minedTx.from === nativeTerms.seller && minedTx.to === ESCROW &&
      minedTx.nonce === '2' && minedTx.input === '0xaabb' && minedTx.value === '16' &&
      minedTx.blockNumber === '16' && minedTx.blockHash === blkHash10 && minedTx.transactionIndex === '3',
    true,
    `${tag}: transaction decodes mined tx with optionals exact`,
  );

  // Exact MAX_DATA_HEX_LENGTH (65_536 bytes) allowed in transaction.input!
  const exactMaxDataHex = `0x${'ab'.repeat(65_536)}`;
  rpcImpl = async () => ({ ...baseTx, input: exactMaxDataHex });
  assert.equal((await reader.transaction(txHash, liveSig)).value.input.length, 2 + 2 * 65_536, `${tag}: transaction accepts exact 65536-byte input`);

  // Mined tx without optional fields!
  rpcImpl = async () => ({ hash: txHash, from: nativeTerms.seller, to: null, nonce: '0x0', input: '0x', value: '0x0', blockNumber: '0x1' });
  const minTxNoOpt = (await reader.transaction(txHash, liveSig)).value;
  assert.equal(minTxNoOpt.to === null && !('blockHash' in minTxNoOpt) && !('transactionIndex' in minTxNoOpt), true, `${tag}: transaction omits absent optionals & allows null to`);

  // Pending tx with null blockHash/transactionIndex!
  rpcImpl = async () => ({ ...baseTx, blockNumber: null, blockHash: null, transactionIndex: null });
  const pendTx = (await reader.transaction(txHash, liveSig)).value;
  assert.equal(pendTx.blockNumber === null && pendTx.blockHash === null && pendTx.transactionIndex === null, true, `${tag}: pending tx preserves null blockHash & transactionIndex`);

  // Corrupt tx shapes!
  const getterOptTx = { ...baseTx };
  Object.defineProperty(getterOptTx, 'blockHash', { enumerable: true, get() { return blkHash10; } });
  const proxyOptTx = new Proxy({ ...baseTx }, {
    getOwnPropertyDescriptor(target, prop) {
      if (prop === 'blockHash') throw new Error('opt-desc-trap');
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  for (const [label, badTx] of [
    ['wrong-hash', { ...baseTx, hash: blkHash11 }],
    ['coercible-from', { ...baseTx, from: { length: 42, toLowerCase: () => ESCROW } }],
    ['coercible-input', { ...baseTx, input: { length: 4, toLowerCase: () => '0xaa' } }],
    ['pending-nonnull-blockHash', { ...baseTx, blockNumber: null, blockHash: blkHash10, transactionIndex: null }],
    ['pending-nonnull-txIndex', { ...baseTx, blockNumber: null, blockHash: null, transactionIndex: '0x0' }],
    ['mined-null-blockHash', { ...baseTx, blockHash: null }],
    ['mined-null-txIndex', { ...baseTx, transactionIndex: null }],
    ['getter-optional', getterOptTx],
    ['proxy-optional-throw', proxyOptTx],
    ['odd-input', { ...baseTx, input: '0xabc' }],
    ['oversized-input-65537', { ...baseTx, input: `0x${'ab'.repeat(65_537)}` }],
  ]) {
    rpcImpl = async () => badTx;
    assert.equal((await reader.transaction(txHash, liveSig)).error.code, 'INTEGRITY_FAILURE', `${tag}: transaction rejects ${label}`);
  }

  // 5. receipt(): null, success/reverted, method & lowercase hash check, non-null uppercase to, blockHash verification, corrupted shapes!
  assert.equal((await reader.receipt('0x123', liveSig)).error.code, 'INVALID_INPUT', `${tag}: receipt rejects invalid txHash`);
  rpcImpl = async () => null;
  assert.equal((await reader.receipt(txHash, liveSig)).value, null, `${tag}: receipt null -> null`);
  const baseRcpt = {
    transactionHash: txHash.toUpperCase(),
    blockNumber: '0x10',
    blockHash: blkHash10.toUpperCase(),
    status: '0x1',
    transactionIndex: '0x1',
    from: nativeTerms.seller,
    to: null,
  };
  rpcImpl = async ({ method, params }) => {
    assert.equal(method === 'eth_getTransactionReceipt' && params[0] === txHash, true, `${tag}: receipt sends eth_getTransactionReceipt with lowercase wantedHash`);
    return baseRcpt;
  };
  const rcptOk = (await reader.receipt(txHash.toUpperCase(), liveSig)).value;
  assert.equal(
    Object.isFrozen(rcptOk) && rcptOk.status === 'success' && rcptOk.transactionHash === txHash &&
      rcptOk.blockNumber === '16' && rcptOk.blockHash === blkHash10 && rcptOk.transactionIndex === '1' &&
      rcptOk.from === nativeTerms.seller && rcptOk.to === null,
    true,
    `${tag}: receipt decodes success + blockHash + optionals + null to`,
  );
  rpcImpl = async () => ({ ...baseRcpt, to: ESCROW.toUpperCase() });
  const rcptWithTo = (await reader.receipt(txHash, liveSig)).value;
  assert.equal(rcptWithTo.to === ESCROW && rcptWithTo.blockHash === blkHash10, true, `${tag}: receipt normalizes valid non-null uppercase to address`);
  rpcImpl = async () => ({ transactionHash: txHash, blockNumber: '0x10', blockHash: blkHash10, status: '0x0' });
  const rcptRev = (await reader.receipt(txHash, liveSig)).value;
  assert.equal(rcptRev.status === 'reverted' && rcptRev.blockHash === blkHash10 && !('from' in rcptRev) && !('to' in rcptRev) && !('transactionIndex' in rcptRev), true, `${tag}: receipt decodes reverted without optionals`);

  for (const [label, badRcpt] of [
    ['bad-status', { ...baseRcpt, status: '0x2' }],
    ['wrong-hash', { ...baseRcpt, transactionHash: blkHash11 }],
    ['bad-blockHash', { ...baseRcpt, blockHash: '0x123' }],
    ['bad-to', { ...baseRcpt, to: '0x123' }],
  ]) {
    rpcImpl = async () => badRcpt;
    assert.equal((await reader.receipt(txHash, liveSig)).error.code, 'INTEGRITY_FAILURE', `${tag}: receipt rejects ${label}`);
  }

  // 6. escrowState(): anchored read, exact eth_call to/data + frozen EIP-1898 params on eth_call & eth_getCode, pre-deploy vs deployed, unshadowed mismatch & reorg!
  const expectedGetTradeCall = buildGetTrade(ESCROW, tid);
  const fundedReturn = encodeTradeWords({
    seller: nativeTerms.seller,
    buyer: nativeTerms.buyer,
    deadline: BigInt(nativeTerms.escrowExpirySeconds),
    stateIndex: 1n,
    token: ZERO_ADDRESS,
    amount: BigInt(nativeTerms.amountBaseUnits),
  });
  let stateBlkCalls = 0;
  rpcImpl = async ({ method, params }) => {
    if (method === 'eth_getBlockByNumber') {
      assert.equal(params[1], false, `${tag}: escrowState eth_getBlockByNumber passes false`);
      stateBlkCalls++;
      return { number: '0x10', hash: blkHash10 };
    }
    if (method === 'eth_call') {
      assert.equal(params[0].to === ESCROW && params[0].data === expectedGetTradeCall.data, true, `${tag}: escrowState eth_call targets exact escrow & getTrade calldata`);
      assert.equal(Object.isFrozen(params[1]), true, `${tag}: escrowState eth_call EIP-1898 anchor is frozen`);
      assert.deepEqual(params[1], { blockHash: blkHash10, requireCanonical: true }, `${tag}: escrowState pins eth_call to EIP-1898 canonical blockHash`);
      return fundedReturn;
    }
    throw new Error(`unexpected ${method}`);
  };
  assert.equal((await reader.escrowState(binding, '16', liveSig, blkHash10.toUpperCase())).value, 'funded', `${tag}: escrowState anchored funded exact`);
  assert.equal(stateBlkCalls, 2, `${tag}: escrowState reads block before and after eth_call`);

  // Empty eth_call '0x': pre-deploy (eth_getCode === '0x') -> 'absent'; deployed (eth_getCode !== '0x') -> INTEGRITY_FAILURE!
  // Verify exact escrow address + frozen EIP-1898 canonical blockHash on eth_getCode!
  rpcImpl = async ({ method, params }) => {
    if (method === 'eth_getBlockByNumber') return { number: '0x10', hash: blkHash10 };
    if (method === 'eth_call') return '0x';
    if (method === 'eth_getCode') {
      assert.equal(params[0], ESCROW, `${tag}: eth_getCode queries exact normalized escrow address`);
      assert.equal(Object.isFrozen(params[1]), true, `${tag}: eth_getCode EIP-1898 anchor is frozen`);
      assert.deepEqual(params[1], { blockHash: blkHash10, requireCanonical: true }, `${tag}: eth_getCode pins to EIP-1898 canonical blockHash`);
      return '0x';
    }
    throw new Error('unexpected');
  };
  assert.equal((await reader.escrowState(binding, '16', liveSig)).value, 'absent', `${tag}: escrowState pre-deploy empty eth_call + empty code -> absent`);

  rpcImpl = async ({ method, params }) => {
    if (method === 'eth_getBlockByNumber') return { number: '0x10', hash: blkHash10 };
    if (method === 'eth_call') return '0x';
    if (method === 'eth_getCode') {
      assert.equal(params[0], ESCROW, `${tag}: eth_getCode (deployed) queries exact escrow address`);
      return '0x6000';
    }
    throw new Error('unexpected');
  };
  assert.equal((await reader.escrowState(binding, '16', liveSig)).error.code, 'INTEGRITY_FAILURE', `${tag}: escrowState empty eth_call on deployed code -> INTEGRITY_FAILURE`);

  // Oversized eth_getCode (> 65536 bytes) rejected as INTEGRITY_FAILURE!
  rpcImpl = async ({ method }) => {
    if (method === 'eth_getBlockByNumber') return { number: '0x10', hash: blkHash10 };
    if (method === 'eth_call') return '0x';
    if (method === 'eth_getCode') return `0x${'60'.repeat(65_537)}`;
    throw new Error('unexpected');
  };
  assert.equal((await reader.escrowState(binding, '16', liveSig)).error.code, 'INTEGRITY_FAILURE', `${tag}: escrowState oversized eth_getCode -> INTEGRITY_FAILURE`);

  // Early non-evm binding refusal makes 0 RPC calls even when RPC returns null!
  rpcImpl = async () => null;
  const callsBeforeSolState = rpcCalls.length;
  assert.equal(
    (await reader.escrowState({ ...binding, chain: 'solana' }, '16', liveSig)).error.code === 'INVALID_INPUT' &&
      rpcCalls.length === callsBeforeSolState,
    true,
    `${tag}: escrowState rejects solana binding with 0 RPC calls`,
  );
  assert.equal((await reader.escrowState(binding, 'bad', liveSig)).error.code, 'INVALID_INPUT', `${tag}: escrowState rejects bad blockNumber`);
  assert.equal((await reader.escrowState(binding, '16', liveSig, '0x123')).error.code, 'INVALID_INPUT', `${tag}: escrowState rejects bad expectedBlockHash`);
  assert.equal((await reader.escrowState(binding, '16', liveSig)).error.code, 'UNAVAILABLE', `${tag}: escrowState null block -> UNAVAILABLE`);

  // Unshadowed expectedBlockHash mismatch AND anchor.number mismatch (valid eth_call stub + exact 1 RPC call assertion)!
  let mismatchCalls = 0;
  rpcImpl = async ({ method }) => {
    mismatchCalls++;
    if (method === 'eth_getBlockByNumber') return { number: '0x10', hash: blkHash10 };
    if (method === 'eth_call') return fundedReturn;
    throw new Error(`unexpected ${method}`);
  };
  const expMismatchRes = await reader.escrowState(binding, '16', liveSig, blkHash11);
  assert.equal(
    expMismatchRes.error.code === 'INTEGRITY_FAILURE' && mismatchCalls === 1,
    true,
    `${tag}: escrowState expectedBlockHash mismatch fails before eth_call (1 RPC call)`,
  );

  let wrongNumCalls = 0;
  rpcImpl = async ({ method }) => {
    wrongNumCalls++;
    if (method === 'eth_getBlockByNumber') return { number: '0x11', hash: blkHash10 };
    if (method === 'eth_call') return fundedReturn;
    throw new Error(`unexpected ${method}`);
  };
  const wrongNumRes = await reader.escrowState(binding, '16', liveSig);
  assert.equal(
    wrongNumRes.error.code === 'INTEGRITY_FAILURE' && wrongNumCalls === 1,
    true,
    `${tag}: escrowState anchor.number mismatch fails before eth_call (1 RPC call)`,
  );

  // Trailing block check in escrowState: hash reorg, null trailing block, and number mismatch -> non-retryable INTEGRITY_FAILURE!
  for (const [label, secondBlock] of [
    ['hash-reorg', { number: '0x10', hash: blkHash11 }],
    ['trailing-null', null],
    ['trailing-wrong-number', { number: '0x11', hash: blkHash10 }],
  ]) {
    let reorgStep = 0;
    rpcImpl = async ({ method }) => {
      if (method === 'eth_getBlockByNumber') {
        reorgStep++;
        return reorgStep === 1 ? { number: '0x10', hash: blkHash10 } : secondBlock;
      }
      return fundedReturn;
    };
    const rReorg = await reader.escrowState(binding, '16', liveSig);
    assert.equal(
      rReorg.error.code === 'INTEGRITY_FAILURE' && rReorg.error.retryable === false,
      true,
      `${tag}: escrowState detects ${label} on trailing block check -> non-retryable INTEGRITY_FAILURE`,
    );
  }

  // 7. escrowObservation(): happy path (exact ['latest', '0x10'] tags + exact eth_call to/data), default system-clock reader, 0-RPC non-evm refusal, null & reorg!
  const reconcile = { signal: liveSig, generation: 3, requestSequence: 7 };
  const obsBlockTags = [];
  rpcImpl = async ({ method, params }) => {
    if (method === 'eth_getBlockByNumber') {
      assert.equal(params[1], false, `${tag}: escrowObservation passes includeTransactions=false`);
      obsBlockTags.push(params[0]);
      return { number: '0x10', hash: blkHash10 };
    }
    if (method === 'eth_call') {
      assert.equal(params[0].to === ESCROW && params[0].data === expectedGetTradeCall.data, true, `${tag}: escrowObservation eth_call targets exact escrow & getTrade calldata`);
      assert.equal(Object.isFrozen(params[1]), true, `${tag}: escrowObservation eth_call anchor is frozen`);
      assert.deepEqual(params[1], { blockHash: blkHash10, requireCanonical: true }, `${tag}: escrowObservation pins eth_call to head hash`);
      return fundedReturn;
    }
    throw new Error('unexpected');
  };
  const obs = (await reader.escrowObservation(binding, reconcile)).value;
  assert.deepEqual(obsBlockTags, ['latest', '0x10'], `${tag}: escrowObservation queries latest then exact hex block number 0x10`);
  assert.equal(
    obs.state === 'funded' && obs.finality === 'pending' && obs.generation === 3 && obs.requestSequence === 7 &&
      obs.anchor.height === '16' && obs.anchor.hash === blkHash10 && obs.observedAt === nowVal,
    true,
    `${tag}: escrowObservation returns anchored pending ChainObservation with injected now()`,
  );

  // Default-clock reader (omitting options.now) populates positive safe-integer observedAt!
  const defaultNowReader = createEip1193ChainReader({
    escrow: ESCROW,
    request: async ({ method }) => (method === 'eth_getBlockByNumber' ? { number: '0x10', hash: blkHash10 } : fundedReturn),
  });
  const obsDefaultNow = (await defaultNowReader.escrowObservation(binding, reconcile)).value;
  assert.equal(
    Number.isSafeInteger(obsDefaultNow.observedAt) && obsDefaultNow.observedAt > 0,
    true,
    `${tag}: default-clock reader emits positive safe-integer observedAt`,
  );

  rpcImpl = async () => null;
  const callsBeforeSolObs = rpcCalls.length;
  assert.equal(
    (await reader.escrowObservation({ ...binding, chain: 'solana' }, reconcile)).error.code === 'INVALID_INPUT' &&
      rpcCalls.length === callsBeforeSolObs,
    true,
    `${tag}: escrowObservation rejects non-evm binding with 0 RPC calls`,
  );
  assert.equal((await reader.escrowObservation(binding, reconcile)).error.code, 'INTEGRITY_FAILURE', `${tag}: escrowObservation null latest block -> INTEGRITY_FAILURE`);
  for (const [label, secondHead] of [
    ['hash-reorg', { number: '0x10', hash: blkHash11 }],
    ['trailing-null', null],
    ['trailing-wrong-number', { number: '0x11', hash: blkHash10 }],
  ]) {
    let obsReorg = 0;
    rpcImpl = async ({ method }) => {
      if (method === 'eth_getBlockByNumber') {
        obsReorg++;
        return obsReorg === 1 ? { number: '0x10', hash: blkHash10 } : secondHead;
      }
      return fundedReturn;
    };
    const rObsReorg = await reader.escrowObservation(binding, reconcile);
    assert.equal(
      rObsReorg.error.code === 'INTEGRITY_FAILURE' && rObsReorg.error.retryable === false,
      true,
      `${tag}: escrowObservation detects ${label} on checkedHead -> non-retryable INTEGRITY_FAILURE`,
    );
  }

  // 8. escrowCallFor(): all 5 actions (frozen + exact data/value), null-proto acceptance, unshadowed getter refusal & hostile inputs!
  const fnCall = escrowCallFor({ action: 'fund', domain, terms: nativeTerms });
  const ftCall = escrowCallFor({ action: 'fund', domain, terms: erc20Terms });
  const relCall = escrowCallFor({ action: 'release', escrow: ESCROW, tradeId: tid });
  const refCall = escrowCallFor({ action: 'refund', escrow: ESCROW, tradeId: tid });
  const appCall = escrowCallFor({ action: 'approve', token: erc20Terms.asset, spender: ESCROW, amountBaseUnits: erc20Terms.amountBaseUnits });
  const expectedApp = buildErc20Approve(erc20Terms.asset, ESCROW, erc20Terms.amountBaseUnits);
  assert.equal(
    [fnCall, ftCall, relCall, refCall, appCall].every(r => Object.isFrozen(r) && Object.isFrozen(r.call)) &&
      fnCall.expectedEscrowState === 'absent' && fnCall.call.value === nativeTerms.amountBaseUnits &&
      ftCall.expectedEscrowState === 'absent' && ftCall.call.value === '0' &&
      relCall.expectedEscrowState === 'funded' && relCall.call.data === buildRelease(ESCROW, tid).data &&
      refCall.expectedEscrowState === 'funded' && refCall.call.data === buildRefund(ESCROW, tid).data &&
      appCall.expectedEscrowState === 'absent' && appCall.call.to === erc20Terms.asset &&
      appCall.call.data === expectedApp.data && appCall.call.value === '0',
    true,
    `${tag}: escrowCallFor builds exact frozen calls, data, value & expectedEscrowState for all 5 actions`,
  );
  const nullProtoRel = escrowCallFor(Object.assign(Object.create(null), { action: 'release', escrow: ESCROW, tradeId: tid }));
  assert.equal(nullProtoRel.call.data === relCall.call.data && Object.isFrozen(nullProtoRel), true, `${tag}: escrowCallFor accepts null-prototype action object`);

  class SubAction {}
  let actionGetterHits = 0;
  const getterAct = { escrow: ESCROW, tradeId: tid };
  Object.defineProperty(getterAct, 'action', { enumerable: true, get() { actionGetterHits++; return 'release'; } });
  const protoMutArrAct = Object.setPrototypeOf(Object.assign([], { action: 'release', escrow: ESCROW, tradeId: tid }), Object.prototype);
  const proxyTrapAct = new Proxy({}, { getPrototypeOf() { throw new Error('boom'); } });
  for (const [label, badAct] of [
    ['null', null],
    ['array', []],
    ['proto-mutated-array', protoMutArrAct],
    ['sub-proto', Object.assign(new SubAction(), { action: 'release', escrow: ESCROW, tradeId: tid })],
    ['getter-action', getterAct],
    ['proxy-trap', proxyTrapAct],
    ['unknown-action', { action: 'withdraw', escrow: ESCROW, tradeId: tid }],
  ]) {
    assert.throws(() => escrowCallFor(badAct), err => err?.code === 'INVALID_INPUT', `${tag}: escrowCallFor rejects ${label}`);
  }
  assert.equal(actionGetterHits, 0, `${tag}: escrowCallFor rejects accessor getter without invoking it`);
});

// ============================================================================
// TEST 4: evm-peer-replay.ts Part 1 — Constants, admitEoa, Vault Error Mapping, Decode/Encode Corruption & Concurrency
// ============================================================================
test('PBT: CandidatePeerReplayLedger constants, admitEoa, decode corruption, v1->v2 upgrade & concurrency invariants', async () => {
  const seed = 0x81c00004;
  const tag = `seed=0x${seed.toString(16)} tag=evm-peer-replay-core`;

  // 1. Constants & deterministic PEER_REPLAY_RECORD_ID!
  assert.equal(
    MAX_PEER_REPLAY_TERMS === 64 && MAX_PEER_REPLAY_TERMS_PER_PEER === 8 &&
      MAX_PEER_REPLAY_TERMS_PER_AD === 16 && PEER_REPLAY_PRIORITY_RESERVE === 16 &&
      MAX_PEER_REPLAY_TOMBSTONES === 192 && PEER_REPLAY_RETIRE_SKEW_SECONDS === 300 &&
      PEER_REPLAY_FORMAT === 'p2p-offramp/peer-replay/v1' && PEER_REPLAY_FORMAT_V2 === 'p2p-offramp/peer-replay/v2',
    true,
    `${tag}: replay constants exact`,
  );
  assert.equal(
    PEER_REPLAY_RECORD_ID,
    hexOfBytes(keccak256(ENC.encode(PEER_REPLAY_FORMAT)).subarray(0, 16)),
    `${tag}: PEER_REPLAY_RECORD_ID derived from keccak256(PEER_REPLAY_FORMAT)[0..16]`,
  );

  // 2. Constructor error mapping for every VaultErrorCode class!
  const fakeSess = { sessionId: 'x'.repeat(43), profileId: 'a'.repeat(32), revision: 0 };
  for (const [vaultCode, expectedCode] of [
    ['LOCKED', 'LOCKED'],
    ['CONFLICT', 'CONFLICT'],
    ['CANCELLED', 'CANCELLED'],
    ['LIMIT_EXCEEDED', 'LIMIT_EXCEEDED'],
    ['UNSUPPORTED_VERSION', 'UNSUPPORTED_VERSION'],
    ['QUOTA_EXCEEDED', 'LIMIT_EXCEEDED'],
    ['REKEY_REQUIRED', 'LIMIT_EXCEEDED'],
    ['STORAGE_UNAVAILABLE', 'UNAVAILABLE'],
  ]) {
    const stubVault = {
      captureSession: () => ({ ok: false, error: { code: vaultCode, retryable: false, message: 'x' } }),
      read: async () => ({ ok: true, value: null }),
      commit: async () => ({ ok: true, value: 0 }),
    };
    assert.throws(
      () => new CandidatePeerReplayLedger(stubVault, fakeSess),
      err => err instanceof Error && err.message === 'Peer replay operation unavailable.',
      `${tag}: constructor throws exact error on vault captureSession failure (${vaultCode} -> ${expectedCode})`,
    );
    // Also verify exact CoreErrorCode via commit failure on an active ledger!
    const commitErrVault = {
      captureSession: () => ({ ok: true, value: { current: () => fakeSess, dispose() {} } }),
      read: async () => ({ ok: true, value: null }),
      commit: async () => ({ ok: false, error: { code: vaultCode, retryable: false, message: 'x' } }),
    };
    const lErr = new CandidatePeerReplayLedger(commitErrVault, fakeSess);
    try {
      const r = await lErr.status('a'.repeat(64), '100');
      assert.equal(r.ok === false && r.error.code === expectedCode && r.error.retryable === false, true, `${tag}: vault error ${vaultCode} maps to non-retryable CoreErrorCode ${expectedCode}`);
    } finally {
      lErr.dispose();
    }
  }
  // Unexpected non-Result throw from vault.read() maps to non-retryable UNAVAILABLE (kills REP-R2-20)!
  const throwingReadVault = {
    captureSession: () => ({ ok: true, value: { current: () => fakeSess, dispose() {} } }),
    read: async () => { throw new Error('unexpected-io'); },
    commit: async () => ({ ok: true, value: 0 }),
  };
  const lThrow = new CandidatePeerReplayLedger(throwingReadVault, fakeSess);
  try {
    const rThrow = await lThrow.status('a'.repeat(64), '100');
    assert.equal(rThrow.ok === false && rThrow.error.code === 'UNAVAILABLE' && rThrow.error.retryable === false, true, `${tag}: unexpected vault.read throw maps to non-retryable UNAVAILABLE`);
  } finally {
    lThrow.dispose();
  }

  // 3. Real admitEoa with signed EIP-712 vectors, snapshots, duplicates, reciprocal keys, conflicts, #busy overlap & guards!
  const mkFixture = (role = 'seller') => {
    const row = PEER_VECTORS.vectors.find(v => v.role === role && v.assetKind === 'native');
    return {
      domain: SCENARIO.domain,
      terms: SCENARIO.sets.native.terms,
      context: {
        role,
        ownMessagingKey: row.binding.ownMessagingKey,
        counterpartyMessagingKey: row.binding.counterpartyMessagingKey,
        nowSeconds: '1699990000',
        envelopeExpiresAtSeconds: '1699996000',
      },
      proof: {
        binding: structuredClone(row.binding),
        termsSignature: bytesFrom0x(row.termsSignature),
        bindingSignature: bytesFrom0x(row.bindingSignature),
      },
    };
  };
  const resignBinding = async (fx, changes) => {
    const binding = { ...fx.proof.binding, ...changes };
    const account = privateKeyToAccount(`0x${SCENARIO.testOnlyKeys[binding.role].privateKeyHex}`);
    const bindingSignature = bytesFrom0x(await account.sign({ hash: `0x${peerAcceptanceHash(fx.domain, binding)}` }));
    return {
      ...fx,
      context: { ...fx.context, ownMessagingKey: binding.ownMessagingKey, counterpartyMessagingKey: binding.counterpartyMessagingKey },
      proof: { ...fx.proof, binding, bindingSignature },
    };
  };

  const mem = makeMemoryVaultStore();
  const fp = makeFastProvider(seed);
  let vault = null;
  let ledger = null;
  let ledger2 = null;
  try {
    vault = new EncryptedVaultService(mem.store, fp, { lifecycle: false });
    const sess = (await vault.create(PASS)).value;
    ledger = new CandidatePeerReplayLedger(vault, sess);

    // Empty vault (record === null) starts with retiredThroughSeconds === 0n (so deadline '1' is NOT retired) & freshness === 'local-history' (kills REP-R2-07)!
    const stEmpty1 = (await ledger.status('a'.repeat(64), '0', '1')).value;
    assert.equal(stEmpty1.retired === false && stEmpty1.tombstoned === false && stEmpty1.freshness === 'local-history', true, `${tag}: empty vault starts with retiredThroughSeconds=0n & local-history freshness`);

    const sellerFx = mkFixture('seller');
    const buyerFx = mkFixture('buyer');

    // Hostile getters on proof, context, AND terms -> INVALID_INPUT without invoking getters!
    let proofGetterHits = 0;
    const hostileProof = { ...sellerFx.proof };
    Object.defineProperty(hostileProof, 'binding', { enumerable: true, get() { proofGetterHits++; return sellerFx.proof.binding; } });
    assert.equal((await ledger.admitEoa(REAL_REGISTRY, sellerFx.domain, sellerFx.terms, sellerFx.context, hostileProof)).error.code, 'INVALID_INPUT', `${tag}: admitEoa rejects getter proof -> INVALID_INPUT`);
    assert.equal(proofGetterHits, 0, `${tag}: admitEoa never invokes hostile proof getter`);

    let ctxGetterHits = 0;
    const hostileCtx = { ...sellerFx.context };
    Object.defineProperty(hostileCtx, 'nowSeconds', { enumerable: true, get() { ctxGetterHits++; return sellerFx.context.nowSeconds; } });
    assert.equal((await ledger.admitEoa(REAL_REGISTRY, sellerFx.domain, sellerFx.terms, hostileCtx, sellerFx.proof)).error.code, 'INVALID_INPUT', `${tag}: admitEoa rejects getter context -> INVALID_INPUT`);
    assert.equal(ctxGetterHits, 0, `${tag}: admitEoa never invokes hostile context getter`);
    assert.equal((await ledger.admitEoa(REAL_REGISTRY, sellerFx.domain, sellerFx.terms, { ...sellerFx.context, extra: 1 }, sellerFx.proof)).error.code, 'INVALID_INPUT', `${tag}: admitEoa rejects extra context key -> INVALID_INPUT`);

    let termsGetterHits = 0;
    const hostileTerms = { ...sellerFx.terms };
    Object.defineProperty(hostileTerms, 'acceptBeforeSeconds', { enumerable: true, get() { termsGetterHits++; return sellerFx.terms.acceptBeforeSeconds; } });
    assert.equal((await ledger.admitEoa(REAL_REGISTRY, sellerFx.domain, hostileTerms, sellerFx.context, sellerFx.proof)).error.code, 'INVALID_INPUT', `${tag}: admitEoa rejects getter terms -> INVALID_INPUT`);
    assert.equal(termsGetterHits, 0, `${tag}: admitEoa never invokes hostile terms getter`);

    const badSig = new Uint8Array(sellerFx.proof.bindingSignature);
    badSig[0] ^= 1;
    assert.equal((await ledger.admitEoa(REAL_REGISTRY, sellerFx.domain, sellerFx.terms, sellerFx.context, { ...sellerFx.proof, bindingSignature: badSig })).error.code, 'UNAUTHORIZED', `${tag}: admitEoa tampered sig -> UNAUTHORIZED`);
    assert.equal((await ledger.admitEoa(REAL_REGISTRY, sellerFx.domain, sellerFx.terms, { ...sellerFx.context, nowSeconds: sellerFx.proof.binding.notAfterSeconds }, sellerFx.proof)).error.code, 'UNAUTHORIZED', `${tag}: admitEoa expired -> UNAUTHORIZED`);

    // Happy record + exact duplicate (0 CAS writes) + alternate low-s signature deduplicated by identity!
    const adm1 = await ledger.admitEoa(REAL_REGISTRY, sellerFx.domain, sellerFx.terms, sellerFx.context, sellerFx.proof);
    assert.equal(
      adm1.ok && Object.isFrozen(adm1.value) && adm1.value.status === 'recorded' &&
        adm1.value.candidateOnly === true && adm1.value.economicPreparationAllowed === false,
      true,
      `${tag}: admitEoa records valid seller binding`,
    );
    const casAfterFirst = mem.calls.cas;
    const dup1 = await ledger.admitEoa(REAL_REGISTRY, sellerFx.domain, sellerFx.terms, sellerFx.context, sellerFx.proof);
    assert.equal(dup1.ok && dup1.value.status === 'duplicate' && mem.calls.cas === casAfterFirst, true, `${tag}: duplicate admitEoa makes 0 CAS writes`);

    const digest = Buffer.from(peerAcceptanceHash(sellerFx.domain, sellerFx.proof.binding), 'hex');
    const altRec = secp256k1.sign(digest, Buffer.from(SCENARIO.testOnlyKeys.seller.privateKeyHex, 'hex'), {
      prehash: false,
      format: 'recovered',
      lowS: true,
      extraEntropy: new Uint8Array(32).fill(9),
    });
    const altSig = Uint8Array.from([...altRec.subarray(1), altRec[0] + 27]);
    assert.notDeepEqual(altSig, sellerFx.proof.bindingSignature, `${tag}: distinct extraEntropy signature generated`);
    assert.equal((await ledger.admitEoa(REAL_REGISTRY, sellerFx.domain, sellerFx.terms, sellerFx.context, { ...sellerFx.proof, bindingSignature: altSig })).value.status, 'duplicate', `${tag}: distinct valid signature deduplicates by binding identity`);

    // Conflicting notAfterSeconds, ownMessagingKey, counterpartyMessagingKey -> CONFLICT!
    const otherKey = keyOf(5);
    assert.equal((await ledger.admitEoa(REAL_REGISTRY, sellerFx.domain, sellerFx.terms, ...(obj => [obj.context, obj.proof])(await resignBinding(sellerFx, { notAfterSeconds: '1699995001' })))).error.code, 'CONFLICT', `${tag}: conflicting notAfterSeconds -> CONFLICT`);
    assert.equal((await ledger.admitEoa(REAL_REGISTRY, sellerFx.domain, sellerFx.terms, ...(obj => [obj.context, obj.proof])(await resignBinding(sellerFx, { ownMessagingKey: otherKey })))).error.code, 'CONFLICT', `${tag}: conflicting ownMessagingKey -> CONFLICT`);
    assert.equal((await ledger.admitEoa(REAL_REGISTRY, sellerFx.domain, sellerFx.terms, ...(obj => [obj.context, obj.proof])(await resignBinding(sellerFx, { counterpartyMessagingKey: keyOf(6) })))).error.code, 'CONFLICT', `${tag}: conflicting counterpartyMessagingKey -> CONFLICT`);

    // Both half-reciprocal buyers (each violating ONLY one direction of reciprocity) -> CONFLICT!
    const halfRecipA = await resignBinding(buyerFx, {
      ownMessagingKey: keyOf(7),
      counterpartyMessagingKey: sellerFx.context.ownMessagingKey,
    });
    const halfRecipB = await resignBinding(buyerFx, {
      ownMessagingKey: sellerFx.context.counterpartyMessagingKey,
      counterpartyMessagingKey: keyOf(8),
    });
    assert.equal((await ledger.admitEoa(REAL_REGISTRY, halfRecipA.domain, halfRecipA.terms, halfRecipA.context, halfRecipA.proof)).error.code, 'CONFLICT', `${tag}: half-reciprocal buyer (buyer.own !== seller.cp) -> CONFLICT`);
    assert.equal((await ledger.admitEoa(REAL_REGISTRY, halfRecipB.domain, halfRecipB.terms, halfRecipB.context, halfRecipB.proof)).error.code, 'CONFLICT', `${tag}: half-reciprocal buyer (buyer.cp !== seller.own) -> CONFLICT`);

    const recipBuyer = await resignBinding(buyerFx, {
      ownMessagingKey: sellerFx.context.counterpartyMessagingKey,
      counterpartyMessagingKey: sellerFx.context.ownMessagingKey,
    });
    assert.equal((await ledger.admitEoa(REAL_REGISTRY, recipBuyer.domain, recipBuyer.terms, recipBuyer.context, recipBuyer.proof)).value.status, 'recorded', `${tag}: reciprocal buyer admitted cleanly`);

    // Overlapping call on SAME ledger instance -> #busy CONFLICT!
    const casIn = deferred();
    const casHold = deferred();
    mem.hooks.beforeCas = async () => { casIn.resolve(); await casHold.promise; };
    const pTomb = ledger.tombstone('1'.repeat(64));
    await casIn.promise;
    assert.equal((await ledger.status('1'.repeat(64), '100')).error.code, 'CONFLICT', `${tag}: overlapping call on same ledger returns CONFLICT`);
    mem.hooks.beforeCas = null;
    casHold.resolve();
    assert.equal((await pTomb).ok, true, `${tag}: primary tombstone call finishes cleanly`);

    // Post-commit revocation (unshadowed L279 this.#current() check: commit returns ok after revoking lease) + real vault.lock(sessionId)!
    let postCommitRevoke = null;
    const postCommitRevokeVault = {
      captureSession: (_s, onRevoke) => {
        postCommitRevoke = onRevoke;
        return { ok: true, value: { current: () => fakeSess, dispose() {} } };
      },
      read: async () => ({ ok: true, value: null }),
      commit: async () => {
        postCommitRevoke();
        return { ok: true, value: 1 };
      },
    };
    const lPostRevoke = new CandidatePeerReplayLedger(postCommitRevokeVault, fakeSess);
    try {
      const rPostRevoke = await lPostRevoke.tombstone('2'.repeat(64));
      assert.equal(rPostRevoke.ok === false && rPostRevoke.error.code === 'LOCKED', true, `${tag}: post-commit revocation caught by trailing #current() -> LOCKED`);
    } finally {
      lPostRevoke.dispose();
    }
    vault.lock(sess.sessionId);
    assert.equal((await ledger.status('2'.repeat(64), '100')).error.code, 'LOCKED', `${tag}: real vault.lock(sessionId) permanently locks ledger`);

    // Session revision drift BEFORE commit (L273 guard()) AND AT CAS TIME (5th arg guard to vault.commit)!
    const sessDrift = (await vault.unlock(sess.profileId, PASS)).value;
    ledger2 = new CandidatePeerReplayLedger(vault, sessDrift);
    const driftVault = {
      captureSession: () => {
        let rev = 1;
        return { ok: true, value: { current: () => ({ ...sessDrift, revision: rev++ }), dispose() {} } };
      },
      read: async () => ({ ok: true, value: null }),
      commit: async () => ({ ok: true, value: 2 }),
    };
    const lDrift = new CandidatePeerReplayLedger(driftVault, sessDrift);
    try {
      assert.equal((await lDrift.status('1'.repeat(64), '100')).error.code, 'CONFLICT', `${tag}: session revision drift between read and commit -> CONFLICT`);
    } finally {
      lDrift.dispose();
    }

    // Unshadowed CAS-time assertCurrent guard: L270 + L273 both see rev=1 (pass!), then rev drifts to 2 BEFORE commit invokes its 5th arg guard!
    let casGuardInvoked = false;
    const casGuardVault = {
      captureSession: () => {
        let calls = 0;
        return {
          ok: true,
          value: {
            current: () => ({ ...sessDrift, revision: ++calls <= 2 ? 1 : 2 }),
            dispose() {},
          },
        };
      },
      read: async () => ({ ok: true, value: null }),
      commit: async (_sid, _rev, _muts, _opt, assertCurrent) => {
        if (typeof assertCurrent === 'function') {
          casGuardInvoked = true;
          assertCurrent();
        }
        return { ok: true, value: 2 };
      },
    };
    const lCasGuard = new CandidatePeerReplayLedger(casGuardVault, sessDrift);
    try {
      const rCasGuard = await lCasGuard.tombstone('3'.repeat(64));
      assert.equal(rCasGuard.ok === false && rCasGuard.error.code === 'CONFLICT' && casGuardInvoked === true, true, `${tag}: vault.commit receives and invokes CAS-time revision guard -> CONFLICT`);
    } finally {
      lCasGuard.dispose();
    }

    // Lease onRevoke callback & dispose() -> #closed=true AND lease.dispose() called even if stale current() still returns session!
    let capturedRevoke = null;
    let leaseDisposed = false;
    const revokeStubVault = {
      captureSession: (_s, onRevoke) => {
        capturedRevoke = onRevoke;
        return { ok: true, value: { current: () => fakeSess, dispose() { leaseDisposed = true; } } };
      },
      read: async () => ({ ok: true, value: null }),
      commit: async () => ({ ok: true, value: 0 }),
    };
    const lRevoke = new CandidatePeerReplayLedger(revokeStubVault, fakeSess);
    try {
      assert.equal(typeof capturedRevoke, 'function', `${tag}: ledger registers onRevoke callback on captureSession`);
      capturedRevoke();
      assert.equal((await lRevoke.status('1'.repeat(64), '100')).error.code, 'LOCKED', `${tag}: onRevoke sets #closed -> LOCKED even with stale lease.current()`);
    } finally {
      lRevoke.dispose();
    }
    assert.equal(leaseDisposed, true, `${tag}: dispose() disposes underlying vault session lease`);

    let disposeOnlyDisposed = false;
    const disposeStubVault = {
      captureSession: () => ({ ok: true, value: { current: () => fakeSess, dispose() { disposeOnlyDisposed = true; } } }),
      read: async () => ({ ok: true, value: null }),
      commit: async () => ({ ok: true, value: 0 }),
    };
    const lDispOnly = new CandidatePeerReplayLedger(disposeStubVault, fakeSess);
    lDispOnly.dispose();
    assert.equal(disposeOnlyDisposed === true && (await lDispOnly.status('1'.repeat(64), '100')).error.code === 'LOCKED', true, `${tag}: dispose() locks ledger via #closed and disposes lease`);

    // dispose() on real vault ledger locks permanently!
    ledger2.dispose();
    assert.equal((await ledger2.status('1'.repeat(64), '100')).error.code, 'LOCKED', `${tag}: disposed ledger returns LOCKED`);

    // 4. v1 -> v2 upgrade, TOCTOU snapshots, legacy tombstone preservation, pre-seeded account conflict, admitEoa 48->49/64 cap & retirement, & decode corruption matrix!
    const v1ValidJson = {
      format: PEER_REPLAY_FORMAT,
      entries: [
        { termsHash: 'b'.repeat(64), tombstoned: true, seller: null, buyer: null },
        { termsHash: 'a'.repeat(64), tombstoned: false, seller: { ...sellerFx.proof.binding, termsHash: 'a'.repeat(64) }, buyer: null },
      ],
    };
    let writtenRecord = null;
    const makeRecordStub = record => {
      writtenRecord = null;
      return {
        captureSession: () => ({ ok: true, value: { current: () => fakeSess, dispose() {} } }),
        read: async () => ({ ok: true, value: record }),
        commit: async (_sid, _rev, muts) => {
          if (muts.length > 0) writtenRecord = muts[0].record;
          return { ok: true, value: 1 };
        },
      };
    };
    const mkRec = (obj, ver = 2, overrides = {}) => ({
      id: PEER_REPLAY_RECORD_ID,
      kind: 'preference',
      schemaVersion: ver,
      payload: encodeBase64url(ENC.encode(JSON.stringify(obj))),
      ...overrides,
    });

    // Stateful TOCTOU Proxy tests on admitEoa context, terms & proof.binding (kills REP-124, REP-125, REP-R2-21 unshadowed)!
    const toctouCtx = makeToctouProxy(sellerFx.context, 'nowSeconds', 'not-a-decimal');
    const toctouEoaTerms = makeToctouProxy(sellerFx.terms, 'acceptBeforeSeconds', '9999999999');
    const toctouBinding = makeToctouProxy(sellerFx.proof.binding, 'notAfterSeconds', '9999999999');
    const lToctou = new CandidatePeerReplayLedger(makeRecordStub(null), fakeSess);
    try {
      const rToctou = await lToctou.admitEoa(
        REAL_REGISTRY,
        sellerFx.domain,
        toctouEoaTerms.proxy,
        toctouCtx.proxy,
        { ...sellerFx.proof, binding: toctouBinding.proxy },
      );
      assert.equal(rToctou.ok === true && rToctou.value.status === 'recorded', true, `${tag}: admitEoa succeeds with single-read TOCTOU proxies`);
      const toctouDoc = JSON.parse(DEC.decode(decodeBase64url(writtenRecord.payload, 1, 131_072)));
      assert.equal(
        toctouCtx.getReads() === 1 &&
          toctouEoaTerms.getReads() === 1 &&
          toctouBinding.getReads() === 1 &&
          toctouDoc.entries[0].acceptBeforeSeconds === sellerFx.terms.acceptBeforeSeconds &&
          toctouDoc.entries[0].seller.notAfterSeconds === sellerFx.proof.binding.notAfterSeconds,
        true,
        `${tag}: admitEoa snapshots context, terms & binding exactly once preventing forged persisted values`,
      );
    } finally {
      lToctou.dispose();
    }

    // v1 decodes cleanly, upgrades to v2 sorted canonically, AND legacy tombstone preserves existing bindings!
    const lV1 = new CandidatePeerReplayLedger(makeRecordStub(mkRec(v1ValidJson, 1)), fakeSess);
    try {
      const stA = (await lV1.status('a'.repeat(64), '100')).value;
      assert.equal(stA.tombstoned === false && stA.seller === true && stA.buyer === false, true, `${tag}: v1 record decodes accurately`);
      assert.equal((await lV1.tombstone('c'.repeat(64))).ok, true, `${tag}: v1 upgrades to v2 on write`);
      assert.equal(writtenRecord.schemaVersion, 2, `${tag}: upgraded record uses schemaVersion 2`);
      const upJson = JSON.parse(DEC.decode(decodeBase64url(writtenRecord.payload, 1, 131_072)));
      assert.equal(upJson.format, PEER_REPLAY_FORMAT_V2, `${tag}: upgraded record uses v2 format`);
      assert.deepEqual(upJson.entries.map(e => e.termsHash), ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)], `${tag}: encoded entries sorted canonically by termsHash`);
      // Tombstone existing deadline-less entry 'a' -> keeps seller binding intact!
      assert.equal((await lV1.tombstone('a'.repeat(64))).ok, true, `${tag}: tombstone existing v1 legacy entry succeeds`);
      const legJson = JSON.parse(DEC.decode(decodeBase64url(writtenRecord.payload, 1, 131_072)));
      const legA = legJson.entries.find(e => e.termsHash === 'a'.repeat(64));
      assert.equal(legA.tombstoned === true && legA.acceptBeforeSeconds === null && legA.seller !== null, true, `${tag}: legacy tombstone preserves non-scoped binding`);
    } finally {
      lV1.dispose();
    }

    const v2Base = (entries, retiredThroughSeconds = '0') => ({ format: PEER_REPLAY_FORMAT_V2, retiredThroughSeconds, entries });
    const v2Entry = (h, overrides = {}) => ({
      termsHash: h,
      acceptBeforeSeconds: '2000',
      ad: '1'.repeat(64),
      peer: keyOf(2),
      closesAtSeconds: '1500',
      tombstoned: false,
      seller: { ...sellerFx.proof.binding, termsHash: h },
      buyer: null,
      ...overrides,
    });

    // Legacy tombstoned entry with non-null closesAtSeconds <= now MUST NOT trigger spurious compaction write (kills REP-R2-10)!
    const legacyTombScopedRec = mkRec(v2Base([{
      termsHash: 'a'.repeat(64),
      acceptBeforeSeconds: null,
      ad: '1'.repeat(64),
      peer: keyOf(2),
      closesAtSeconds: '100',
      tombstoned: true,
      seller: null,
      buyer: null,
    }]));
    const lLegNoWrite = new CandidatePeerReplayLedger(makeRecordStub(legacyTombScopedRec), fakeSess);
    try {
      const rLegNoWrite = await lLegNoWrite.status('a'.repeat(64), '200');
      assert.equal(rLegNoWrite.ok === true && rLegNoWrite.value.tombstoned === true && writtenRecord === null, true, `${tag}: already-tombstoned entry skips compaction & writes 0 records`);
    } finally {
      lLegNoWrite.dispose();
    }

    // Pre-seeded same.account mismatch (REP-060) & record() same-account opposite-role conflict (REP-087)!
    const diffAcctRec = mkRec(v2Base([v2Entry(sellerFx.proof.binding.termsHash, {
      acceptBeforeSeconds: sellerFx.terms.acceptBeforeSeconds,
      ad: null,
      peer: null,
      closesAtSeconds: null,
      seller: { ...sellerFx.proof.binding, account: buyerFx.proof.binding.account },
    })]));
    const lDiffAcct = new CandidatePeerReplayLedger(makeRecordStub(diffAcctRec), fakeSess);
    try {
      assert.equal((await lDiffAcct.admitEoa(REAL_REGISTRY, sellerFx.domain, sellerFx.terms, sellerFx.context, sellerFx.proof)).error.code, 'CONFLICT', `${tag}: pre-seeded different account on same role -> CONFLICT`);
      assert.equal((await lDiffAcct.admitEoa(REAL_REGISTRY, recipBuyer.domain, recipBuyer.terms, recipBuyer.context, recipBuyer.proof)).error.code, 'CONFLICT', `${tag}: pre-seeded same account across seller & buyer roles -> CONFLICT`);
    } finally {
      lDiffAcct.dispose();
    }

    // admitEoa uses full MAX_PEER_REPLAY_TERMS (64), NOT 48; and triggers retirement at now >= deadline + 300!
    const mkUnscopedLive = (idx, deadline) => {
      const h = (0x8000 + idx).toString(16).padStart(64, '0');
      return {
        termsHash: h,
        acceptBeforeSeconds: String(deadline),
        ad: null,
        peer: null,
        closesAtSeconds: null,
        tombstoned: false,
        seller: { ...sellerFx.proof.binding, termsHash: h, notAfterSeconds: String(deadline) },
        buyer: null,
      };
    };
    const live48Rec = mkRec(v2Base(Array.from({ length: MAX_PEER_REPLAY_TERMS - PEER_REPLAY_PRIORITY_RESERVE }, (_, i) => mkUnscopedLive(i, 1_700_005_000))));
    const lAdmit49 = new CandidatePeerReplayLedger(makeRecordStub(live48Rec), fakeSess);
    try {
      assert.equal((await lAdmit49.admitEoa(REAL_REGISTRY, sellerFx.domain, sellerFx.terms, sellerFx.context, sellerFx.proof)).value.status, 'recorded', `${tag}: unscoped admitEoa admits slot 49/64 beyond non-priority cap`);
    } finally {
      lAdmit49.dispose();
    }
    const live64FutureRec = mkRec(v2Base(Array.from({ length: MAX_PEER_REPLAY_TERMS }, (_, i) => mkUnscopedLive(i, 1_700_005_000))));
    const lAdmit65 = new CandidatePeerReplayLedger(makeRecordStub(live64FutureRec), fakeSess);
    try {
      assert.equal((await lAdmit65.admitEoa(REAL_REGISTRY, sellerFx.domain, sellerFx.terms, sellerFx.context, sellerFx.proof)).error.code, 'LIMIT_EXCEEDED', `${tag}: unscoped admitEoa refused LIMIT_EXCEEDED at 64/64`);
    } finally {
      lAdmit65.dispose();
    }
    const live64With1Retiring = mkRec(v2Base([
      mkUnscopedLive(0, 1_699_989_000), // 1_699_989_000 + 300 <= 1_699_990_000 -> retires on admitEoa!
      ...Array.from({ length: MAX_PEER_REPLAY_TERMS - 1 }, (_, i) => mkUnscopedLive(i + 1, 1_700_005_000)),
    ]));
    const lAdmitRetire = new CandidatePeerReplayLedger(makeRecordStub(live64With1Retiring), fakeSess);
    try {
      assert.equal((await lAdmitRetire.admitEoa(REAL_REGISTRY, sellerFx.domain, sellerFx.terms, sellerFx.context, sellerFx.proof)).value.status, 'recorded', `${tag}: admitEoa runs retire(state, now) freeing expired slot at 64/64`);
    } finally {
      lAdmitRetire.dispose();
    }

    // Complete decode corruption matrix (including 131073-byte cap, unshadowed non-bool tombstoned, half-reciprocity, buyer compact tombstone, array-ad-hex, uppercase hex & numeric retiredThrough)!
    const overLiveV2 = Array.from({ length: MAX_PEER_REPLAY_TERMS + 1 }, (_, i) => ({
      termsHash: i.toString(16).padStart(64, '0'),
      acceptBeforeSeconds: null,
      ad: null,
      peer: null,
      closesAtSeconds: null,
      tombstoned: true,
      seller: null,
      buyer: null,
    }));
    const overScopedV2 = Array.from({ length: MAX_PEER_REPLAY_TOMBSTONES + 1 }, (_, i) => ({
      termsHash: (i + 1).toString(16).padStart(64, '0'),
      acceptBeforeSeconds: '2000',
      ad: null,
      peer: null,
      closesAtSeconds: null,
      tombstoned: true,
      seller: null,
      buyer: null,
    }));
    const baseEmptyV2Str = JSON.stringify(v2Base([]));
    const overMaxBytesPayload = encodeBase64url(ENC.encode(`${baseEmptyV2Str}${' '.repeat(131_073 - baseEmptyV2Str.length)}`));

    for (const [label, badRecord, expectedCode] of [
      ['wrong-kind', mkRec(v2Base([]), 2, { kind: 'trade' }), 'INTEGRITY_FAILURE'],
      ['wrong-id', mkRec(v2Base([]), 2, { id: '0'.repeat(32) }), 'INTEGRITY_FAILURE'],
      ['ver-3', mkRec(v2Base([]), 3), 'UNSUPPORTED_VERSION'],
      ['v1-wrong-format', mkRec({ format: PEER_REPLAY_FORMAT_V2, entries: [] }, 1), 'UNSUPPORTED_VERSION'],
      ['v2-wrong-format', mkRec({ format: PEER_REPLAY_FORMAT, retiredThroughSeconds: '0', entries: [] }, 2), 'UNSUPPORTED_VERSION'],
      ['bad-json', { id: PEER_REPLAY_RECORD_ID, kind: 'preference', schemaVersion: 2, payload: encodeBase64url(ENC.encode('{bad')) }, 'INTEGRITY_FAILURE'],
      ['oversized-131073-bytes', { id: PEER_REPLAY_RECORD_ID, kind: 'preference', schemaVersion: 2, payload: overMaxBytesPayload }, 'INTEGRITY_FAILURE'],
      ['dup-termsHash', mkRec(v2Base([v2Entry('a'.repeat(64)), v2Entry('a'.repeat(64))])), 'INTEGRITY_FAILURE'],
      ['non-bool-tombstoned-zero', mkRec(v2Base([v2Entry('a'.repeat(64), { tombstoned: 0 })])), 'INTEGRITY_FAILURE'],
      ['non-bool-tombstoned-compact-str', mkRec(v2Base([v2Entry('a'.repeat(64), { tombstoned: 'yes', seller: null, buyer: null, ad: null, peer: null, closesAtSeconds: null })])), 'INTEGRITY_FAILURE'],
      ['v1-non-bool-tombstoned-one', mkRec({ format: PEER_REPLAY_FORMAT, entries: [{ termsHash: 'a'.repeat(64), tombstoned: 1, seller: null, buyer: null }] }, 1), 'INTEGRITY_FAILURE'],
      ['live-neither-binding', mkRec(v2Base([v2Entry('a'.repeat(64), { seller: null, buyer: null })])), 'INTEGRITY_FAILURE'],
      ['binding-wrong-role', mkRec(v2Base([v2Entry('a'.repeat(64), { seller: { ...sellerFx.proof.binding, termsHash: 'a'.repeat(64), role: 'buyer' } })])), 'INTEGRITY_FAILURE'],
      ['binding-wrong-hash', mkRec(v2Base([v2Entry('a'.repeat(64), { seller: { ...sellerFx.proof.binding, termsHash: 'f'.repeat(64) } })])), 'INTEGRITY_FAILURE'],
      ['same-account-both-roles', mkRec(v2Base([v2Entry('a'.repeat(64), {
        buyer: { ...sellerFx.proof.binding, termsHash: 'a'.repeat(64), role: 'buyer', ownMessagingKey: sellerFx.proof.binding.counterpartyMessagingKey, counterpartyMessagingKey: sellerFx.proof.binding.ownMessagingKey },
      })])), 'INTEGRITY_FAILURE'],
      ['half-recip-seller-own-mismatch', mkRec(v2Base([v2Entry('a'.repeat(64), {
        buyer: { ...recipBuyer.proof.binding, termsHash: 'a'.repeat(64), counterpartyMessagingKey: keyOf(9) },
      })])), 'INTEGRITY_FAILURE'],
      ['half-recip-buyer-own-mismatch', mkRec(v2Base([v2Entry('a'.repeat(64), {
        buyer: { ...recipBuyer.proof.binding, termsHash: 'a'.repeat(64), ownMessagingKey: keyOf(9) },
      })])), 'INTEGRITY_FAILURE'],
      ['partial-scope-ad-only', mkRec(v2Base([v2Entry('a'.repeat(64), { peer: null })])), 'INTEGRITY_FAILURE'],
      ['partial-scope-no-closesAt', mkRec(v2Base([v2Entry('a'.repeat(64), { closesAtSeconds: null })])), 'INTEGRITY_FAILURE'],
      ['non-compact-scoped-tombstone-seller', mkRec(v2Base([v2Entry('a'.repeat(64), { tombstoned: true, ad: null, peer: null, closesAtSeconds: null })])), 'INTEGRITY_FAILURE'],
      ['non-compact-scoped-tombstone-buyer', mkRec(v2Base([v2Entry('a'.repeat(64), { tombstoned: true, seller: null, buyer: { ...recipBuyer.proof.binding, termsHash: 'a'.repeat(64) }, ad: null, peer: null, closesAtSeconds: null })])), 'INTEGRITY_FAILURE'],
      ['non-compact-scoped-tombstone-ad', mkRec(v2Base([v2Entry('a'.repeat(64), { tombstoned: true, seller: null })])), 'INTEGRITY_FAILURE'],
      ['bad-retiredThrough', mkRec(v2Base([], '01')), 'INTEGRITY_FAILURE'],
      ['numeric-retiredThrough', mkRec(v2Base([], 0)), 'INTEGRITY_FAILURE'],
      ['over-u64-retiredThrough', mkRec(v2Base([], (U64_MAX + 1n).toString())), 'INTEGRITY_FAILURE'],
      ['bad-ad-hex', mkRec(v2Base([v2Entry('a'.repeat(64), { ad: 'Z'.repeat(64) })])), 'INTEGRITY_FAILURE'],
      ['array-ad-hex', mkRec(v2Base([v2Entry('a'.repeat(64), { ad: ['1'.repeat(64)] })])), 'INTEGRITY_FAILURE'],
      ['uppercase-ad-hex', mkRec(v2Base([v2Entry('a'.repeat(64), { ad: 'A'.repeat(64) })])), 'INTEGRITY_FAILURE'],
      ['uppercase-peer-hex', mkRec(v2Base([v2Entry('a'.repeat(64), { peer: 'A'.repeat(64) })])), 'INTEGRITY_FAILURE'],
      ['over-live-64', mkRec(v2Base(overLiveV2)), 'INTEGRITY_FAILURE'],
      ['over-scoped-192', mkRec(v2Base(overScopedV2)), 'INTEGRITY_FAILURE'],
    ]) {
      const lBad = new CandidatePeerReplayLedger(makeRecordStub(badRecord), fakeSess);
      try {
        assert.equal((await lBad.status('a'.repeat(64), '100')).error.code, expectedCode, `${tag}: decode rejects ${label} -> ${expectedCode}`);
      } finally {
        lBad.dispose();
      }
    }
  } finally {
    ledger2?.dispose();
    ledger?.dispose();
    vault?.dispose();
  }
});

// ============================================================================
// TEST 5: evm-peer-replay.ts Part 2 — admitVerified, Quotas, Priority Reserve, Compaction & High-Water Mark Retirement
// ============================================================================
test('PBT: CandidatePeerReplayLedger admitVerified, quotas, priority reserve, compaction, tombstones & retirement high-water mark', async () => {
  const seed = 0x81c00005;
  const tag = `seed=0x${seed.toString(16)} tag=evm-peer-replay-lifecycle`;

  const SELLER = `0x${'88'.repeat(20)}`;
  const BUYER = `0x${'99'.repeat(20)}`;
  const NOW = 1_699_990_000;
  const ACCEPT_BEFORE = 1_700_000_000;
  const KEY_SELF = keyOf(1);

  const cwReq = async ({ method, params = [] }) => {
    if (method === 'eth_chainId') return '0x7a69';
    if (method === 'eth_getBlockByNumber') {
      return params[0] === '0x0'
        ? { number: '0x0', hash: CW_REGISTRY_OBJ.networks[0].genesisHash, timestamp: '0x0' }
        : { number: '0x10', hash: `0x${'12'.repeat(32)}`, timestamp: `0x${NOW.toString(16)}` };
    }
    if (method === 'eth_getCode') {
      return params[0] === CW_REGISTRY_OBJ.networks[0].deployments[0].address ? '0x6000' : '0x6001';
    }
    if (method === 'eth_call') return `0x1626ba7e${'0'.repeat(56)}`;
    throw new Error(`unexpected ${method}`);
  };

  let verifier = null;
  let vault = null;
  let ledger = null;
  try {
    verifier = createPeerAcceptanceVerifier({ registry: CW_REGISTRY, request: cwReq });
    const mintEvidence = async ({ nonce, role = 'seller', signer = KEY_SELF, counterparty = keyOf(2), acceptBefore = ACCEPT_BEFORE, now = NOW }) => {
      const terms = {
        ...SCENARIO.sets.native.terms,
        seller: SELLER,
        buyer: BUYER,
        sellerNonce: nonce.toString(16).padStart(64, '0'),
        acceptBeforeSeconds: String(acceptBefore),
      };
      const binding = {
        v: 1,
        termsHash: evmTermsHash(SCENARIO.domain, terms),
        role,
        account: terms[role],
        ownMessagingKey: signer,
        counterpartyMessagingKey: counterparty,
        notAfterSeconds: String(acceptBefore),
      };
      const verified = await verifier.verify({
        terms,
        role,
        signerMessagingKey: signer,
        counterpartyMessagingKey: counterparty,
        nowSeconds: String(now),
        envelopeExpiresAtSeconds: null,
        binding,
        termsSignature: new Uint8Array([1, 2, 3]),
        bindingSignature: new Uint8Array([4, 5, 6]),
      });
      assert.equal(verified.ok, true, `${tag}: mint real PeerAcceptanceEvidence nonce=${nonce}`);
      return verified.value;
    };
    const mkScope = (peer, { ad = 'ad-1', acceptBefore = ACCEPT_BEFORE, now = NOW, closesAt = NOW + 1800, priority = false } = {}) => ({
      ad: `30078:${'aa'.repeat(32)}:p2p-offramp:v1:${ad}`,
      peer,
      acceptBeforeSeconds: String(acceptBefore),
      nowSeconds: String(now),
      closesAtSeconds: String(closesAt),
      priority,
    });

    const mem = makeMemoryVaultStore();
    vault = new EncryptedVaultService(mem.store, makeFastProvider(seed), { lifecycle: false });
    const sess = (await vault.create(PASS)).value;
    ledger = new CandidatePeerReplayLedger(vault, sess);

    // 1. Evidence identity check (WeakSet minting), scope validation, own & received peer perspective!
    const ev1 = await mintEvidence({ nonce: 1, counterparty: keyOf(2) });
    const sc1 = mkScope(keyOf(2));
    assert.equal((await ledger.admitVerified({ ...ev1 }, sc1)).error.code, 'INVALID_INPUT', `${tag}: forged look-alike evidence rejected`);
    for (const [label, badSc] of [
      ['empty-ad', { ...sc1, ad: '' }],
      ['array-ad', { ...sc1, ad: ['ad-1'] }],
      ['over-256-ad', { ...sc1, ad: 'a'.repeat(257) }],
      ['bad-peer-hex', { ...sc1, peer: 'Z'.repeat(64) }],
      ['unrelated-peer', { ...sc1, peer: keyOf(99) }],
      ['non-bool-priority', { ...sc1, priority: 1 }],
      ['earlier-acceptBefore', { ...sc1, acceptBeforeSeconds: String(ACCEPT_BEFORE - 1) }],
      ['bad-closesAt', { ...sc1, closesAtSeconds: '01' }],
      ['bad-now', { ...sc1, nowSeconds: (U64_MAX + 1n).toString() }],
    ]) {
      assert.equal((await ledger.admitVerified(ev1, badSc)).error.code, 'INVALID_INPUT', `${tag}: admitVerified rejects bad scope (${label})`);
    }
    // Own-statement perspective (scope.peer === counterpartyMessagingKey) AND received perspective (scope.peer === ownMessagingKey)!
    const admOwn = await ledger.admitVerified(ev1, sc1);
    assert.equal(
      admOwn.ok && Object.isFrozen(admOwn.value) && admOwn.value.status === 'recorded' &&
        admOwn.value.role === 'seller' && admOwn.value.termsHash === ev1.termsHash &&
        admOwn.value.freshness === 'local-history',
      true,
      `${tag}: admitVerified records own perspective with exact role, termsHash & freshness`,
    );
    assert.equal((await ledger.admitVerified(ev1, sc1)).value.status, 'duplicate', `${tag}: admitVerified exact duplicate`);

    const evRecv = await mintEvidence({ nonce: 2, signer: keyOf(3), counterparty: KEY_SELF });
    assert.equal((await ledger.admitVerified(evRecv, { ...mkScope(keyOf(3)), ad: 'a'.repeat(256) })).value.status, 'recorded', `${tag}: admitVerified records received perspective & accepts exact 256-char ad`);

    // 2. Per-peer (8), per-ad (16), non-priority global (48), and priority reserve (49..64, 65 -> LIMIT_EXCEEDED)!
    let nextNonce = 10;
    const peerA = keyOf(10);
    for (let i = 0; i < MAX_PEER_REPLAY_TERMS_PER_PEER; i++) {
      const ev = await mintEvidence({ nonce: nextNonce++, counterparty: peerA });
      assert.equal((await ledger.admitVerified(ev, mkScope(peerA, { ad: 'quota-ad' }))).value.status, 'recorded', `${tag}: peerA slot ${i + 1}/8`);
    }
    const evPeerOver = await mintEvidence({ nonce: nextNonce++, counterparty: peerA });
    assert.equal((await ledger.admitVerified(evPeerOver, mkScope(peerA, { ad: 'other-ad' }))).error.code, 'LIMIT_EXCEEDED', `${tag}: peerA 9th non-priority entry refused LIMIT_EXCEEDED`);

    const peerB = keyOf(11);
    for (let i = 0; i < MAX_PEER_REPLAY_TERMS_PER_PEER; i++) {
      const ev = await mintEvidence({ nonce: nextNonce++, counterparty: peerB });
      assert.equal((await ledger.admitVerified(ev, mkScope(peerB, { ad: 'quota-ad' }))).value.status, 'recorded', `${tag}: peerB quota-ad slot ${i + 9}/16`);
    }
    // quota-ad now has 16 live entries -> 17th for a 3rd peer on quota-ad fails LIMIT_EXCEEDED!
    const peerC = keyOf(12);
    const evAdOver = await mintEvidence({ nonce: nextNonce++, counterparty: peerC });
    assert.equal((await ledger.admitVerified(evAdOver, mkScope(peerC, { ad: 'quota-ad' }))).error.code, 'LIMIT_EXCEEDED', `${tag}: quota-ad 17th non-priority entry refused LIMIT_EXCEEDED`);

    const lease1 = vault.captureSession(sess, () => {}).value;
    const appendV2Entries = async (vaultSvc, lease, extraEntries) => {
      const cur = lease.current();
      const existing = (await vaultSvc.read(cur.sessionId, PEER_REPLAY_RECORD_ID)).value;
      const doc = existing
        ? JSON.parse(DEC.decode(decodeBase64url(existing.payload, 1, 131_072)))
        : { format: PEER_REPLAY_FORMAT_V2, retiredThroughSeconds: '0', entries: [] };
      doc.entries.push(...extraEntries);
      doc.entries.sort((a, b) => (a.termsHash < b.termsHash ? -1 : a.termsHash > b.termsHash ? 1 : 0));
      const putRec = {
        id: PEER_REPLAY_RECORD_ID,
        kind: 'preference',
        schemaVersion: 2,
        payload: encodeBase64url(ENC.encode(JSON.stringify(doc))),
      };
      const committed = await vaultSvc.commit(cur.sessionId, cur.revision, [{ op: 'put', record: putRec }]);
      assert.equal(committed.ok, true, `${tag}: seed boundary v2 record into real vault`);
    };
    const makeLiveFiller = (idx, peerKey, adTag, deadline) => {
      const h = (0x2000 + idx).toString(16).padStart(64, '0');
      const adHash = hexOfBytes(keccak256(ENC.encode(`30078:${'aa'.repeat(32)}:p2p-offramp:v1:${adTag}`)));
      return {
        termsHash: h,
        acceptBeforeSeconds: String(deadline),
        ad: adHash,
        peer: peerKey,
        closesAtSeconds: String(NOW + 1800),
        tombstoned: false,
        seller: {
          v: 1,
          termsHash: h,
          role: 'seller',
          account: SELLER,
          ownMessagingKey: KEY_SELF,
          counterpartyMessagingKey: peerKey,
          notAfterSeconds: String(deadline),
        },
        buyer: null,
      };
    };

    try {
      // Seed remaining non-priority slots up to exact 47 (already have 2 + 8 + 8 = 18 -> append 29), then test live 48/48 -> 49 LIMIT_EXCEEDED!
      const nonPrioLimit = MAX_PEER_REPLAY_TERMS - PEER_REPLAY_PRIORITY_RESERVE;
      assert.equal(MAX_PEER_REPLAY_TERMS_PER_PEER * 2, MAX_PEER_REPLAY_TERMS_PER_AD, `${tag}: 2 saturated peers fill exact per-ad quota`);
      const fillTo47 = Array.from({ length: nonPrioLimit - 1 - 18 }, (_, i) =>
        makeLiveFiller(i, keyOf(20 + Math.floor(i / 6)), `fill-ad-${Math.floor(i / 10)}`, ACCEPT_BEFORE),
      );
      await appendV2Entries(vault, lease1, fillTo47);
      const ev48NonPrio = await mintEvidence({ nonce: nextNonce++, counterparty: keyOf(49) });
      assert.equal((await ledger.admitVerified(ev48NonPrio, mkScope(keyOf(49), { ad: 'fresh-ad-48' }))).value.status, 'recorded', `${tag}: 48th non-priority entry succeeds at exact reserve boundary`);
      const ev49NonPrio = await mintEvidence({ nonce: nextNonce++, counterparty: keyOf(50) });
      assert.equal((await ledger.admitVerified(ev49NonPrio, mkScope(keyOf(50), { ad: 'fresh-ad' }))).error.code, 'LIMIT_EXCEEDED', `${tag}: 49th non-priority entry blocked by priority reserve`);

      // Priority entries CAN use reserve slots (49..64) even on saturated peerA/quota-ad: test 49th live, seed 50..63, test 64th live -> 65th LIMIT_EXCEEDED!
      const ev49Prio = await mintEvidence({ nonce: nextNonce++, counterparty: peerA });
      assert.equal((await ledger.admitVerified(ev49Prio, mkScope(peerA, { ad: 'quota-ad', priority: true }))).value.status, 'recorded', `${tag}: 49th priority entry enters priority reserve despite saturated peer/ad`);
      const fillTo63 = Array.from({ length: PEER_REPLAY_PRIORITY_RESERVE - 2 }, (_, i) =>
        makeLiveFiller(100 + i, peerA, 'quota-ad', ACCEPT_BEFORE),
      );
      await appendV2Entries(vault, lease1, fillTo63);
      const lastPrioEv = await mintEvidence({ nonce: nextNonce++, counterparty: peerA });
      assert.equal((await ledger.admitVerified(lastPrioEv, mkScope(peerA, { ad: 'quota-ad', priority: true }))).value.status, 'recorded', `${tag}: 64th priority reserve slot succeeds`);
      const ev65Prio = await mintEvidence({ nonce: nextNonce++, counterparty: peerA });
      assert.equal((await ledger.admitVerified(ev65Prio, mkScope(peerA, { ad: 'quota-ad', priority: true }))).error.code, 'LIMIT_EXCEEDED', `${tag}: 65th priority entry refused LIMIT_EXCEEDED`);

      // Tombstoning an EXISTING live entry at full 64 live slots compacts in-place and frees a live slot!
      assert.equal((await ledger.tombstone(lastPrioEv.termsHash)).ok, true, `${tag}: tombstone existing scoped entry succeeds at full live capacity`);
      const casBeforeDupTomb = mem.calls.cas;
      assert.equal((await ledger.tombstone(lastPrioEv.termsHash)).ok && mem.calls.cas === casBeforeDupTomb, true, `${tag}: duplicate tombstone makes 0 CAS writes`);
      assert.equal((await ledger.admitVerified(lastPrioEv, mkScope(peerA, { ad: 'quota-ad', priority: true }))).error.code, 'CONFLICT', `${tag}: tombstoned entry refuses future admission`);
    } finally {
      lease1.dispose();
    }

    // 3. Separate fresh ledger for bilateral compaction, advert-expiry compaction, monotonic retirement & 192-tombstone bound!
    const mem2 = makeMemoryVaultStore();
    const vault2 = new EncryptedVaultService(mem2.store, makeFastProvider(seed + 1), { lifecycle: false });
    let ledger2 = null;
    let lease2 = null;
    try {
      const s2 = (await vault2.create(PASS)).value;
      ledger2 = new CandidatePeerReplayLedger(vault2, s2);
      lease2 = vault2.captureSession(s2, () => {}).value;

      // Bilateral scoped entry tombstoning MUST clear entry.buyer = null so subsequent reads decode cleanly (kills REP-032) AND buyer role/termsHash exact (kills REP-R2-23)!
      const evBilatS = await mintEvidence({ nonce: 499, role: 'seller', signer: KEY_SELF, counterparty: keyOf(59), acceptBefore: ACCEPT_BEFORE });
      const evBilatB = await mintEvidence({ nonce: 499, role: 'buyer', signer: keyOf(59), counterparty: KEY_SELF, acceptBefore: ACCEPT_BEFORE });
      const admBilatS = await ledger2.admitVerified(evBilatS, mkScope(keyOf(59), { closesAt: NOW + 500 }));
      const admBilatB = await ledger2.admitVerified(evBilatB, mkScope(keyOf(59), { closesAt: NOW + 500 }));
      assert.equal(
        admBilatS.value.status === 'recorded' && admBilatS.value.role === 'seller' && admBilatS.value.termsHash === evBilatS.termsHash &&
          admBilatB.value.status === 'recorded' && admBilatB.value.role === 'buyer' && admBilatB.value.termsHash === evBilatB.termsHash,
        true,
        `${tag}: bilateral seller & buyer admitVerified return exact role & termsHash`,
      );
      assert.equal((await ledger2.tombstoneScoped(evBilatS.termsHash, mkScope(keyOf(59), { closesAt: NOW + 500 }))).ok, true, `${tag}: tombstone bilateral scoped entry succeeds`);
      const stBilatAfter = await ledger2.status(evBilatS.termsHash, String(NOW), String(ACCEPT_BEFORE));
      assert.equal(
        stBilatAfter.ok === true && stBilatAfter.value.tombstoned === true &&
          stBilatAfter.value.seller === false && stBilatAfter.value.buyer === false &&
          stBilatAfter.value.freshness === 'local-history',
        true,
        `${tag}: compacted bilateral tombstone clears both seller & buyer and reports local-history freshness`,
      );

      // Entry A (never accepted, buyer === null) closes at NOW + 500; Entry B (accepted with buyer) also closes at NOW + 500!
      const evUnacc = await mintEvidence({ nonce: 500, role: 'seller', signer: KEY_SELF, counterparty: keyOf(60), acceptBefore: ACCEPT_BEFORE });
      const evAccSeller = await mintEvidence({ nonce: 501, role: 'seller', signer: KEY_SELF, counterparty: keyOf(61), acceptBefore: ACCEPT_BEFORE });
      const evAccBuyer = await mintEvidence({ nonce: 501, role: 'buyer', signer: keyOf(61), counterparty: KEY_SELF, acceptBefore: ACCEPT_BEFORE });

      assert.equal((await ledger2.admitVerified(evUnacc, mkScope(keyOf(60), { closesAt: NOW + 500 }))).value.status, 'recorded', `${tag}: admit unaccepted seller`);
      assert.equal((await ledger2.admitVerified(evAccSeller, mkScope(keyOf(61), { closesAt: NOW + 500 }))).value.status, 'recorded', `${tag}: admit accepted seller`);
      assert.equal((await ledger2.admitVerified(evAccBuyer, mkScope(keyOf(61), { closesAt: NOW + 500 }))).value.status, 'recorded', `${tag}: admit reciprocal buyer`);

      // At now = NOW + 499 (closesAt - 1): unaccepted MUST stay live (kills REP-067)!
      const stBeforeClose = (await ledger2.status(evUnacc.termsHash, String(NOW + 499), String(ACCEPT_BEFORE))).value;
      assert.equal(stBeforeClose.tombstoned === false && stBeforeClose.seller === true && stBeforeClose.freshness === 'local-history', true, `${tag}: unaccepted entry stays live at closesAt - 1`);

      // At now = NOW + 500: unaccepted compacts to tombstone AND persists via CAS (kills REP-068); accepted stays live!
      const casBeforeCompact = mem2.calls.cas;
      const stUnaccClosed = (await ledger2.status(evUnacc.termsHash, String(NOW + 500), String(ACCEPT_BEFORE))).value;
      assert.equal(mem2.calls.cas, casBeforeCompact + 1, `${tag}: advert-expiry compaction persists via CAS`);
      const stUnaccAfterRollback = (await ledger2.status(evUnacc.termsHash, String(NOW), String(ACCEPT_BEFORE))).value;
      const stAccClosed = (await ledger2.status(evAccSeller.termsHash, String(NOW + 500), String(ACCEPT_BEFORE))).value;
      assert.equal(
        Object.isFrozen(stUnaccClosed) && stUnaccClosed.tombstoned === true && stUnaccClosed.retired === false &&
          stUnaccClosed.seller === false && stUnaccClosed.buyer === false && stUnaccClosed.freshness === 'local-history' &&
          stUnaccAfterRollback.tombstoned === true && stUnaccAfterRollback.seller === false &&
          stAccClosed.tombstoned === false && stAccClosed.seller === true && stAccClosed.buyer === true,
        true,
        `${tag}: advert-expiry compacts never-accepted entry persistently while keeping accepted entry live`,
      );

      // Multi-deadline monotonic high-water mark (REP-071) + mark rises ONLY to retired deadline, NEVER to now (REP-072)!
      const deadlineHi = ACCEPT_BEFORE + 500;
      let evHi = null;
      let evLo = null;
      for (let k = 0; k < 32 && (!evHi || !evLo); k++) {
        const candHi = await mintEvidence({ nonce: 600 + k * 2, counterparty: keyOf(62), acceptBefore: deadlineHi });
        const candLo = await mintEvidence({ nonce: 601 + k * 2, counterparty: keyOf(63), acceptBefore: ACCEPT_BEFORE });
        if (candHi.termsHash < candLo.termsHash) {
          evHi = candHi;
          evLo = candLo;
        }
      }
      assert.equal(evHi !== null && evLo !== null && evHi.termsHash < evLo.termsHash, true, `${tag}: deterministic pair found with hash(hiDeadline) < hash(loDeadline)`);
      assert.equal((await ledger2.admitVerified(evHi, mkScope(keyOf(62), { acceptBefore: deadlineHi, closesAt: deadlineHi }))).value.status, 'recorded', `${tag}: admit higher-deadline entry with smaller termsHash`);
      assert.equal((await ledger2.admitVerified(evLo, mkScope(keyOf(63), { acceptBefore: ACCEPT_BEFORE, closesAt: ACCEPT_BEFORE }))).value.status, 'recorded', `${tag}: admit lower-deadline entry with larger termsHash`);

      // At acceptBefore + 299 (skew - 1): NOT retired yet!
      const stBeforeSkew = (await ledger2.status(evAccSeller.termsHash, String(ACCEPT_BEFORE + PEER_REPLAY_RETIRE_SKEW_SECONDS - 1), String(ACCEPT_BEFORE))).value;
      assert.equal(stBeforeSkew.retired === false && stBeforeSkew.tombstoned === false && stBeforeSkew.seller === true, true, `${tag}: entry stays live at deadline + skew - 1`);

      // Single sweep at deadlineHi + 300 retires evAccSeller, evHi (deadlineHi), and evLo (ACCEPT_BEFORE) together!
      // High-water mark MUST remain deadlineHi (monotonic despite evLo visited after evHi) AND MUST NOT jump to now (deadlineHi + 300)!
      const sweepNow = deadlineHi + PEER_REPLAY_RETIRE_SKEW_SECONDS;
      const stAtSkew = (await ledger2.status(evHi.termsHash, String(sweepNow), String(deadlineHi))).value;
      assert.equal(stAtSkew.retired === true && stAtSkew.tombstoned === true && stAtSkew.seller === false && stAtSkew.buyer === false && stAtSkew.freshness === 'local-history', true, `${tag}: sweep retires all expired entries & raises high-water mark to max retired deadline`);

      // Clock rollback (now = NOW): evHi (deadlineHi) MUST stay retired (proves monotonic max, kills REP-071)!
      const stNoDeadline = (await ledger2.status(evHi.termsHash, String(NOW))).value;
      assert.equal(stNoDeadline.retired === false && stNoDeadline.tombstoned === false, true, `${tag}: status without deadline reports retired=false`);
      const stRollbackHi = (await ledger2.status(evHi.termsHash, String(NOW), String(deadlineHi))).value;
      assert.equal(stRollbackHi.retired === true && stRollbackHi.tombstoned === true && stRollbackHi.freshness === 'local-history', true, `${tag}: status at max retired deadline stays retired after clock rollback`);
      assert.equal((await ledger2.admitVerified(evHi, mkScope(keyOf(62), { acceptBefore: deadlineHi, now: NOW, closesAt: deadlineHi }))).error.code, 'EXPIRED', `${tag}: admission at max retired deadline refused EXPIRED after clock rollback`);

      // Deadline strictly between retired deadlineHi and sweepNow (deadlineHi + 1) MUST NOT be retired (kills REP-072)!
      const justAboveDeadline = deadlineHi + 1;
      const evJustAbove = await mintEvidence({ nonce: 700, counterparty: keyOf(64), acceptBefore: justAboveDeadline });
      const stJustAbove = (await ledger2.status(evJustAbove.termsHash, String(NOW), String(justAboveDeadline))).value;
      assert.equal(stJustAbove.retired === false && stJustAbove.tombstoned === false, true, `${tag}: deadlineHi + 1 (< sweepNow) is NOT retired`);
      assert.equal((await ledger2.admitVerified(evJustAbove, mkScope(keyOf(64), { acceptBefore: justAboveDeadline, now: NOW, closesAt: justAboveDeadline }))).value.status, 'recorded', `${tag}: admission at deadlineHi + 1 succeeds`);
      // Retire evJustAbove cleanly so vault2 returns to 0 entries with retiredThroughSeconds = justAboveDeadline!
      assert.equal((await ledger2.status(evJustAbove.termsHash, String(justAboveDeadline + PEER_REPLAY_RETIRE_SKEW_SECONDS), String(justAboveDeadline))).value.retired, true, `${tag}: retire evJustAbove cleanly`);

      // Pure retirement sweep WITHOUT any prior compaction (only a bilateral entry where buyer !== null, so changed===false before removal!) MUST persist via CAS (kills REP-073)!
      const pureDeadline = justAboveDeadline + 100;
      const evPureS = await mintEvidence({ nonce: 701, role: 'seller', signer: KEY_SELF, counterparty: keyOf(66), acceptBefore: pureDeadline });
      const evPureB = await mintEvidence({ nonce: 701, role: 'buyer', signer: keyOf(66), counterparty: KEY_SELF, acceptBefore: pureDeadline });
      assert.equal((await ledger2.admitVerified(evPureS, mkScope(keyOf(66), { acceptBefore: pureDeadline, closesAt: NOW + 500 }))).value.status, 'recorded', `${tag}: admit pure-retirement bilateral seller`);
      assert.equal((await ledger2.admitVerified(evPureB, mkScope(keyOf(66), { acceptBefore: pureDeadline, closesAt: NOW + 500 }))).value.status, 'recorded', `${tag}: admit pure-retirement bilateral buyer`);
      const casBeforePureRetire = mem2.calls.cas;
      const stPureRetired = (await ledger2.status(evPureS.termsHash, String(pureDeadline + PEER_REPLAY_RETIRE_SKEW_SECONDS), String(pureDeadline))).value;
      assert.equal(stPureRetired.retired === true && mem2.calls.cas === casBeforePureRetire + 1, true, `${tag}: pure removal-only retirement (changed=false) returns true & persists via CAS`);
      const stPureRollback = (await ledger2.status(evPureS.termsHash, String(NOW), String(pureDeadline))).value;
      assert.equal(stPureRollback.retired === true && stPureRollback.tombstoned === true, true, `${tag}: pure removal-only retirement high-water mark persists across clock rollback`);

      // tombstoneScoped AT EXACT high-water mark (acceptBefore === pureDeadline, kills REP-090!) AND legacy tombstone() on existing entry below mark make 0 CAS writes (kills REP-116)!
      const casBeforeExactMark = mem2.calls.cas;
      assert.equal((await ledger2.tombstoneScoped('d'.repeat(64), mkScope(keyOf(61), { acceptBefore: pureDeadline, now: NOW }))).ok, true, `${tag}: tombstoneScoped at exact high-water mark ok`);
      assert.equal(mem2.calls.cas, casBeforeExactMark, `${tag}: tombstoneScoped at exact high-water mark makes 0 CAS writes`);

      const hBelowMark = 'c'.repeat(64);
      await appendV2Entries(vault2, lease2, [makeLiveFiller(990, keyOf(65), 'below-mark', ACCEPT_BEFORE)]);
      const docBelow = JSON.parse(DEC.decode(decodeBase64url((await vault2.read(lease2.current().sessionId, PEER_REPLAY_RECORD_ID)).value.payload, 1, 131_072)));
      const belowHash = docBelow.entries[0].termsHash;
      const casBeforeLegacyBelow = mem2.calls.cas;
      assert.equal((await ledger2.tombstone(belowHash)).ok && mem2.calls.cas === casBeforeLegacyBelow, true, `${tag}: tombstone() on existing entry below high-water mark uses entry deadline -> 0 CAS writes`);
      // Retire that injected entry so vault2 is back to 0 entries!
      assert.equal((await ledger2.status(hBelowMark, String(pureDeadline + PEER_REPLAY_RETIRE_SKEW_SECONDS))).ok, true, `${tag}: clear injected below-mark entry`);

      // Invalid inputs to tombstone / tombstoneScoped / status (including unshadowed peer hex, array peer, uppercase hex, numeric decimal & U64_MAX ok)!
      assert.equal((await ledger2.tombstone('bad')).error.code, 'INVALID_INPUT', `${tag}: tombstone rejects bad hash`);
      assert.equal((await ledger2.tombstoneScoped('bad', mkScope(keyOf(61)))).error.code, 'INVALID_INPUT', `${tag}: tombstoneScoped rejects bad hash`);
      assert.equal((await ledger2.tombstoneScoped('e'.repeat(64), null)).error.code, 'INVALID_INPUT', `${tag}: tombstoneScoped rejects null scope`);
      assert.equal((await ledger2.tombstoneScoped('e'.repeat(64), { ...mkScope(keyOf(61)), peer: 'Z'.repeat(64) })).error.code, 'INVALID_INPUT', `${tag}: tombstoneScoped rejects non-hex peer`);
      assert.equal((await ledger2.tombstoneScoped('e'.repeat(64), { ...mkScope(keyOf(61)), peer: 'A'.repeat(64) })).error.code, 'INVALID_INPUT', `${tag}: tombstoneScoped rejects uppercase hex peer`);
      assert.equal((await ledger2.tombstoneScoped('e'.repeat(64), { ...mkScope(keyOf(61)), peer: [keyOf(61)] })).error.code, 'INVALID_INPUT', `${tag}: tombstoneScoped rejects array-coerced peer`);
      assert.equal((await ledger2.tombstoneScoped('e'.repeat(64), { ...mkScope(keyOf(61)), closesAtSeconds: NOW + 1800 })).error.code, 'INVALID_INPUT', `${tag}: tombstoneScoped rejects numeric closesAtSeconds`);
      assert.equal((await ledger2.status('bad', String(NOW))).error.code, 'INVALID_INPUT', `${tag}: status rejects bad hash`);
      assert.equal((await ledger2.status('e'.repeat(64), '01')).error.code, 'INVALID_INPUT', `${tag}: status rejects bad nowSeconds`);
      assert.equal((await ledger2.status('e'.repeat(64), NOW)).error.code, 'INVALID_INPUT', `${tag}: status rejects numeric nowSeconds`);
      assert.equal((await ledger2.status('e'.repeat(64), String(NOW), '01')).error.code, 'INVALID_INPUT', `${tag}: status rejects bad acceptBeforeSeconds`);
      assert.equal((await ledger2.status('e'.repeat(64), U64_MAX.toString(), U64_MAX.toString())).ok, true, `${tag}: status accepts exact U64_MAX nowSeconds & acceptBeforeSeconds`);

      // now === null (tombstone()) MUST NOT compact an unaccepted entry with closesAtSeconds === '0' (kills REP-064)!
      const futureDeadline = ACCEPT_BEFORE + 10_000;
      const zeroCloseFiller = { ...makeLiveFiller(991, keyOf(69), 'zero-close', futureDeadline), closesAtSeconds: '0' };
      await appendV2Entries(vault2, lease2, [zeroCloseFiller]);
      const hNullClockTomb = (4999).toString(16).padStart(64, '0');
      assert.equal((await ledger2.tombstone(hNullClockTomb)).ok, true, `${tag}: legacy tombstone with now=null succeeds`);
      const afterNullClockDoc = JSON.parse(DEC.decode(decodeBase64url((await vault2.read(lease2.current().sessionId, PEER_REPLAY_RECORD_ID)).value.payload, 1, 131_072)));
      const zeroCloseRow = afterNullClockDoc.entries.find(e => e.termsHash === zeroCloseFiller.termsHash);
      assert.equal(zeroCloseRow.tombstoned === false && zeroCloseRow.seller !== null, true, `${tag}: now=null retire guard leaves closesAtSeconds='0' entry uncompacted`);

      // Fill MAX_PEER_REPLAY_TOMBSTONES = 192 scoped entries (zeroCloseFiller + evAt192 + 189 pre-seeded + 1 live tombstoneScoped = 192)!
      const evAt192 = await mintEvidence({ nonce: 900, counterparty: keyOf(70), acceptBefore: futureDeadline });
      assert.equal((await ledger2.admitVerified(evAt192, mkScope(keyOf(70), { acceptBefore: futureDeadline, closesAt: futureDeadline }))).value.status, 'recorded', `${tag}: admit live slot 2/192`);
      const scopedFill = Array.from({ length: MAX_PEER_REPLAY_TOMBSTONES - 3 }, (_, i) => ({
        termsHash: (1000 + i).toString(16).padStart(64, '0'),
        acceptBeforeSeconds: String(futureDeadline),
        ad: null,
        peer: null,
        closesAtSeconds: null,
        tombstoned: true,
        seller: null,
        buyer: null,
      }));
      await appendV2Entries(vault2, lease2, scopedFill);
      const h192 = (1000 + MAX_PEER_REPLAY_TOMBSTONES).toString(16).padStart(64, '0');
      assert.equal((await ledger2.tombstoneScoped(h192, mkScope(keyOf(70), { acceptBefore: futureDeadline, closesAt: futureDeadline }))).ok, true, `${tag}: 192nd scoped tombstone succeeds`);
      assert.equal((await ledger2.tombstoneScoped('f'.repeat(64), mkScope(keyOf(70), { acceptBefore: futureDeadline, closesAt: futureDeadline }))).error.code, 'LIMIT_EXCEEDED', `${tag}: 193rd scoped tombstone refused LIMIT_EXCEEDED`);
      const ev193 = await mintEvidence({ nonce: 901, counterparty: keyOf(71), acceptBefore: futureDeadline });
      assert.equal((await ledger2.admitVerified(ev193, mkScope(keyOf(71), { acceptBefore: futureDeadline, closesAt: futureDeadline, priority: true }))).error.code, 'LIMIT_EXCEEDED', `${tag}: 193rd new live entry refused LIMIT_EXCEEDED on tombstone budget`);
      // Canceling existing live entry at 192/192 succeeds in-place!
      assert.equal((await ledger2.tombstoneScoped(evAt192.termsHash, mkScope(keyOf(70), { acceptBefore: futureDeadline, closesAt: futureDeadline }))).ok, true, `${tag}: existing live entry converts in-place to tombstone at 192/192`);

      // Legacy deadline-less tombstone cap = MAX_PEER_REPLAY_TERMS (64): 1 already present (hNullClockTomb), pre-seed 62 -> 64th succeeds (256 total) -> 65th LIMIT_EXCEEDED!
      const legacyFill = Array.from({ length: MAX_PEER_REPLAY_TERMS - 2 }, (_, i) => ({
        termsHash: (5000 + i).toString(16).padStart(64, '0'),
        acceptBeforeSeconds: null,
        ad: null,
        peer: null,
        closesAtSeconds: null,
        tombstoned: true,
        seller: null,
        buyer: null,
      }));
      await appendV2Entries(vault2, lease2, legacyFill);
      assert.equal((await ledger2.tombstone((5000 + MAX_PEER_REPLAY_TERMS - 1).toString(16).padStart(64, '0'))).ok, true, `${tag}: 64th legacy tombstone succeeds`);
      assert.equal((await ledger2.tombstone((5000 + MAX_PEER_REPLAY_TERMS).toString(16).padStart(64, '0'))).error.code, 'LIMIT_EXCEEDED', `${tag}: 65th legacy tombstone refused LIMIT_EXCEEDED`);

      // Retirement triggered LIVE via admitVerified (kills REP-114) AND via tombstoneScoped (kills REP-117) at 192/192!
      const nextHorizon = futureDeadline + 5_000;
      const evRetireViaAdmit = await mintEvidence({ nonce: 902, counterparty: keyOf(72), acceptBefore: nextHorizon });
      // Note: 64 legacy tombstones consume live budget, so verify retirement on a clean-live vault3 for admitVerified & tombstoneScoped at 192/192!
      const mem3 = makeMemoryVaultStore();
      const vault3 = new EncryptedVaultService(mem3.store, makeFastProvider(seed + 2), { lifecycle: false });
      let ledger3 = null;
      let lease3 = null;
      try {
        const s3 = (await vault3.create(PASS)).value;
        ledger3 = new CandidatePeerReplayLedger(vault3, s3);
        lease3 = vault3.captureSession(s3, () => {}).value;
        const full192Expiring = Array.from({ length: MAX_PEER_REPLAY_TOMBSTONES }, (_, i) => ({
          termsHash: (7000 + i).toString(16).padStart(64, '0'),
          acceptBeforeSeconds: String(futureDeadline),
          ad: null,
          peer: null,
          closesAtSeconds: null,
          tombstoned: true,
          seller: null,
          buyer: null,
        }));
        await appendV2Entries(vault3, lease3, full192Expiring);
        assert.equal(
          (await ledger3.admitVerified(evRetireViaAdmit, mkScope(keyOf(72), { acceptBefore: nextHorizon, now: futureDeadline + PEER_REPLAY_RETIRE_SKEW_SECONDS, closesAt: nextHorizon, priority: true }))).value.status,
          'recorded',
          `${tag}: admitVerified retires all 192 expired scoped entries and admits new entry`,
        );
        const refill191 = Array.from({ length: MAX_PEER_REPLAY_TOMBSTONES - 1 }, (_, i) => ({
          termsHash: (8000 + i).toString(16).padStart(64, '0'),
          acceptBeforeSeconds: String(nextHorizon),
          ad: null,
          peer: null,
          closesAtSeconds: null,
          tombstoned: true,
          seller: null,
          buyer: null,
        }));
        await appendV2Entries(vault3, lease3, refill191);
        const farHorizon = nextHorizon + 5_000;
        assert.equal(
          (await ledger3.tombstoneScoped('b'.repeat(64), mkScope(keyOf(72), { acceptBefore: farHorizon, now: nextHorizon + PEER_REPLAY_RETIRE_SKEW_SECONDS, closesAt: farHorizon }))).ok,
          true,
          `${tag}: tombstoneScoped retires all 192 expired scoped entries and writes new tombstone`,
        );
      } finally {
        lease3?.dispose();
        ledger3?.dispose();
        vault3.dispose();
      }
    } finally {
      lease2?.dispose();
      ledger2?.dispose();
      vault2.dispose();
    }
  } finally {
    ledger?.dispose();
    vault?.dispose();
    verifier?.dispose();
  }
});

// ============================================================================
// TEST 6: Seeded 8-Round Cross-Module Integration (Escrow + EIP-1193 Reader + Replay Ledger + Encrypted Vault)
// ============================================================================
test('PBT: seeded 8-round cross-module integration across evm-escrow, evm-submit & evm-peer-replay', async () => {
  const seed = 0x81c00006;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=wallet-evm-e2e`;

  const SELLER = `0x${'88'.repeat(20)}`;
  const BUYER = `0x${'99'.repeat(20)}`;
  const TOKEN = SCENARIO.sets.erc20.terms.asset;
  const BASE_NOW = 1_700_000_000;
  const KEY_S = keyOf(1);
  const KEY_B = keyOf(2);

  let nowSec = BASE_NOW;
  const cwReq = async ({ method, params = [] }) => {
    if (method === 'eth_chainId') return '0x7a69';
    if (method === 'eth_getBlockByNumber') {
      return params[0] === '0x0'
        ? { number: '0x0', hash: CW_REGISTRY_OBJ.networks[0].genesisHash, timestamp: '0x0' }
        : { number: '0x20', hash: `0x${'22'.repeat(32)}`, timestamp: `0x${nowSec.toString(16)}` };
    }
    if (method === 'eth_getCode') {
      return params[0] === CW_REGISTRY_OBJ.networks[0].deployments[0].address ? '0x6000' : '0x6001';
    }
    if (method === 'eth_call') return `0x1626ba7e${'0'.repeat(56)}`;
    throw new Error(`unexpected ${method}`);
  };

  let verifier = null;
  let vault = null;
  let ledger = null;
  try {
    verifier = createPeerAcceptanceVerifier({ registry: CW_REGISTRY, request: cwReq });
    const mem = makeMemoryVaultStore();
    vault = new EncryptedVaultService(mem.store, makeFastProvider(seed), { lifecycle: false });
    const sess = (await vault.create(PASS)).value;
    ledger = new CandidatePeerReplayLedger(vault, sess);

    for (let round = 0; round < 8; round++) {
      const rTag = `${tag} round=${round}`;
      const isNative = round % 2 === 0;
      const amount = (BigInt(1 + Math.floor(rng() * 1000)) * 1_000_000n).toString();
      const acceptBefore = BASE_NOW + 600 + round * 100;
      const escrowExpiry = acceptBefore + 3600;
      const nonceHex = (round + 1).toString(16).padStart(64, '0');
      const terms = {
        ...SCENARIO.sets[isNative ? 'native' : 'erc20'].terms,
        seller: SELLER,
        buyer: BUYER,
        assetKind: isNative ? 'native' : 'erc20',
        asset: isNative ? ZERO_ADDRESS : TOKEN,
        amountBaseUnits: amount,
        sellerNonce: nonceHex,
        acceptBeforeSeconds: String(acceptBefore),
        escrowExpirySeconds: String(escrowExpiry),
      };
      const expectedTid = evmTermsHash(SCENARIO.domain, terms);

      // 1. Calldata via escrowCallFor matches direct builders & tradeId!
      const fundBuilt = escrowCallFor({ action: 'fund', domain: SCENARIO.domain, terms });
      const directFund = isNative ? buildFundNative(SCENARIO.domain, terms) : buildFundToken(SCENARIO.domain, terms);
      assert.equal(
        fundBuilt.expectedEscrowState === 'absent' && fundBuilt.call.to === ESCROW &&
          fundBuilt.call.data === directFund.data && directFund.tradeId === expectedTid,
        true,
        `${rTag}: escrowCallFor(fund) matches direct builder & evmTermsHash`,
      );
      if (!isNative) {
        const appBuilt = escrowCallFor({ action: 'approve', token: TOKEN, spender: ESCROW, amountBaseUnits: approveAmountFor(terms) });
        assert.equal(appBuilt.expectedEscrowState === 'absent' && appBuilt.call.to === TOKEN, true, `${rTag}: approve matches ERC-20 terms`);
      }

      // 2. Simulated EIP-1193 chain transitions: absent -> funded -> released|refunded!
      const terminalRelease = round % 3 !== 0;
      let chainState = 0n;
      const blkHash = `0x${(round + 0x30).toString(16).padStart(2, '0').repeat(32)}`;
      const blkHex = `0x${(100 + round).toString(16)}`;
      const reader = createEip1193ChainReader({
        escrow: ESCROW,
        now: () => (BASE_NOW + round) * 1000,
        request: async ({ method }) => {
          if (method === 'eth_getBlockByNumber') return { number: blkHex, hash: blkHash };
          if (method === 'eth_call') {
            return chainState === 0n
              ? encodeTradeWords({})
              : encodeTradeWords({
                  seller: SELLER,
                  buyer: BUYER,
                  token: isNative ? ZERO_ADDRESS : TOKEN,
                  amount: BigInt(amount),
                  deadline: BigInt(escrowExpiry),
                  stateIndex: chainState,
                });
          }
          throw new Error(`unexpected ${method}`);
        },
      });
      const binding = { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-local-v1', tradeId: expectedTid };
      const sig = new AbortController().signal;
      assert.equal((await reader.escrowState(binding, String(100 + round), sig, blkHash)).value, 'absent', `${rTag}: initial chain state absent`);

      chainState = 1n;
      const fundedObs = (await reader.escrowObservation(binding, { signal: sig, generation: round + 1, requestSequence: 1 })).value;
      assert.equal(fundedObs.state === 'funded' && fundedObs.anchor.hash === blkHash, true, `${rTag}: funded observation anchored`);

      const decFunded = decodeTrade(encodeTradeWords({
        seller: SELLER,
        buyer: BUYER,
        token: isNative ? ZERO_ADDRESS : TOKEN,
        amount: BigInt(amount),
        deadline: BigInt(escrowExpiry),
        stateIndex: 1n,
      }));
      assert.equal(tradeMatchesTerms(decFunded, terms), true, `${rTag}: decoded on-chain trade matches exact terms`);

      chainState = terminalRelease ? 2n : 3n;
      const termCall = escrowCallFor({ action: terminalRelease ? 'release' : 'refund', escrow: ESCROW, tradeId: expectedTid });
      assert.equal(termCall.expectedEscrowState, 'funded', `${rTag}: terminal action requires funded`);
      const termObs = (await reader.escrowObservation(binding, { signal: sig, generation: round + 1, requestSequence: 2 })).value;
      assert.equal(termObs.state, terminalRelease ? 'released' : 'refunded', `${rTag}: terminal observation matches`);

      // 3. Bilateral replay admission into encrypted vault (zero plaintext leakage)!
      nowSec = BASE_NOW;
      const sBinding = { v: 1, termsHash: expectedTid, role: 'seller', account: SELLER, ownMessagingKey: KEY_S, counterpartyMessagingKey: KEY_B, notAfterSeconds: String(acceptBefore) };
      const bBinding = { v: 1, termsHash: expectedTid, role: 'buyer', account: BUYER, ownMessagingKey: KEY_B, counterpartyMessagingKey: KEY_S, notAfterSeconds: String(acceptBefore) };
      const sEv = (await verifier.verify({ terms, role: 'seller', signerMessagingKey: KEY_S, counterpartyMessagingKey: KEY_B, nowSeconds: String(nowSec), envelopeExpiresAtSeconds: null, binding: sBinding, termsSignature: new Uint8Array([1]), bindingSignature: new Uint8Array([2]) })).value;
      const bEv = (await verifier.verify({ terms, role: 'buyer', signerMessagingKey: KEY_B, counterpartyMessagingKey: KEY_S, nowSeconds: String(nowSec), envelopeExpiresAtSeconds: null, binding: bBinding, termsSignature: new Uint8Array([3]), bindingSignature: new Uint8Array([4]) })).value;
      const sc = { ad: `ad-round-${round}`, peer: KEY_B, acceptBeforeSeconds: String(acceptBefore), nowSeconds: String(nowSec), closesAtSeconds: String(acceptBefore), priority: round % 2 === 1 };
      assert.equal((await ledger.admitVerified(sEv, sc)).value.status, 'recorded', `${rTag}: seller replay recorded`);
      assert.equal((await ledger.admitVerified(bEv, sc)).value.status, 'recorded', `${rTag}: buyer replay recorded`);
      const stBoth = (await ledger.status(expectedTid, String(nowSec), String(acceptBefore))).value;
      assert.equal(stBoth.seller && stBoth.buyer && !stBoth.tombstoned, true, `${rTag}: both roles live in replay ledger`);

      const storedRec = (await vault.read(sess.sessionId, PEER_REPLAY_RECORD_ID)).value;
      assert.equal(storedRec !== null && storedRec.id === PEER_REPLAY_RECORD_ID, true, `${rTag}: replay record readable from unlocked vault`);
      const rawStore = JSON.stringify([...mem.rows.values()]);
      assert.equal(
        rawStore.includes(expectedTid) ||
          rawStore.includes(KEY_S) ||
          rawStore.includes(KEY_B) ||
          rawStore.includes(PEER_REPLAY_RECORD_ID) ||
          rawStore.includes(PEER_REPLAY_FORMAT_V2) ||
          rawStore.includes(storedRec.payload),
        false,
        `${rTag}: zero plaintext termsHash, keys, record ID, format, or encoded payload leaked in encrypted store`,
      );
    }
  } finally {
    ledger?.dispose();
    vault?.dispose();
    verifier?.dispose();
  }
});
