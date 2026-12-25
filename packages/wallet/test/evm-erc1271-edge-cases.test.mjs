import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { RegistryService } from '../../domain/index.ts';
import { keccak256 } from '../src/evm-terms.ts';
import {
  CONTRACT_ACCEPTANCE_LIMITS,
  EIP7702_DELEGATION_PREFIX,
  ERC1271_MAGIC_VALUE,
  ERC1271_MAGIC_WORD,
  ERC6492_MAGIC_SUFFIX,
  createContractAcceptanceVerifier,
  evaluateContractAcceptanceFreshness,
} from '../src/evm-contract-acceptance.ts';

const scenario = JSON.parse(await readFile(new URL('../../domain/test/fixtures/local-evm-scenario/scenario.json', import.meta.url)));
const registryJSON = JSON.parse(await readFile(new URL('../../domain/test/fixtures/local-evm-scenario/registry.json', import.meta.url)));
const W = `0x${'88'.repeat(20)}`;
const DELEGATE = `0x${'77'.repeat(20)}`;
const H1 = `0x${'12'.repeat(32)}`;
const H2 = `0x${'34'.repeat(32)}`;
const H_FORK = `0x${'56'.repeat(32)}`;
const CODE = '0x6000';
const CODE2 = '0x6001';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const hexBytes = hex => Uint8Array.from(hex.match(/../g), pair => parseInt(pair, 16));

async function makeFixture(overrides = {}) {
  const raw = structuredClone(registryJSON);
  raw.networks[0].deployments[0].runtime.keccak256 = Buffer.from(keccak256(Buffer.from('6000', 'hex'))).toString('hex');
  const registry = new RegistryService();
  const bytes = new TextEncoder().encode(JSON.stringify(raw));
  assert.equal((await registry.load(bytes, sha(bytes))).ok, true);

  const calls = [];
  const state = {
    current: true,
    reply: ERC1271_MAGIC_WORD,
    code: CODE,
    height: '0x10',
    anchor: H1,
    timestamp: '0x1000',
    ...overrides,
  };
  const input = {
    domain: { ...scenario.domain },
    terms: { ...scenario.sets.native.terms, seller: W },
    role: 'seller',
    walletAccount: W,
    signature: new Uint8Array([1, 2, 3, 4]),
    sessionGeneration: 1,
  };
  const request = async ({ method, params = [] }) => {
    calls.push({ method, params });
    if (state.intercept) {
      const result = await state.intercept(method, params, state);
      if (result !== undefined) return result;
    }
    if (method === 'eth_chainId') return '0x7a69';
    if (method === 'eth_getBlockByNumber') {
      if (params[0] === '0x0') return { number: '0x0', hash: raw.networks[0].genesisHash, timestamp: '0x0' };
      return { number: state.height, hash: state.anchor, timestamp: state.timestamp };
    }
    if (method === 'eth_getCode') return params[0] === W ? state.code : CODE;
    if (method === 'eth_call') return state.reply;
    throw new Error('Unexpected RPC method');
  };
  const verifier = createContractAcceptanceVerifier({
    registry,
    request,
    isCurrent: () => state.current,
    ...(overrides.verifierOptions ?? {}),
  });
  return { input, calls, state, verifier };
}

test('ERC-1271 enforces exact 2,048-byte signature cap before any RPC', async () => {
  assert.equal(CONTRACT_ACCEPTANCE_LIMITS.signatureBytes, 2048);
  const f = await makeFixture();
  try {
    // Exact 2048-byte boundary passes
    const exactSig = new Uint8Array(2048).fill(0xab);
    const ok = await f.verifier.verify({ ...f.input, signature: exactSig });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.value.anchorTimestamp, '4096');
    assert.equal(ok.value.economicPreparationAllowed, false);

    // 2049 bytes fails closed before RPC
    const before = f.calls.length;
    const tooBig = await f.verifier.verify({ ...f.input, signature: new Uint8Array(2049).fill(0xab) });
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.error.code, 'LIMIT_EXCEEDED');
    assert.equal(f.calls.length, before, 'oversized signature must not trigger any RPC');

    // Empty 0-byte signature fails before RPC
    const empty = await f.verifier.verify({ ...f.input, signature: new Uint8Array(0) });
    assert.equal(empty.ok, false);
    assert.equal(empty.error.code, 'LIMIT_EXCEEDED');
    assert.equal(f.calls.length, before);
  } finally {
    f.verifier.dispose();
  }
});

test('ERC-1271 enforces exact 32-byte lowercase magic value return data', async () => {
  assert.equal(ERC1271_MAGIC_VALUE, '0x1626ba7e');
  assert.equal(ERC1271_MAGIC_WORD, `0x1626ba7e${'0'.repeat(56)}`);
  const badReturns = [
    '0x',
    '0x1626ba7e',                                  // 4 bytes (short)
    `0x1626ba7e${'0'.repeat(54)}`,                 // 31 bytes (short)
    `0x1626ba7e${'0'.repeat(58)}`,                 // 33 bytes (long)
    `${ERC1271_MAGIC_WORD}${'0'.repeat(64)}`,      // 64 bytes (ABI-padded extra word)
    `0x1626BA7E${'0'.repeat(56)}`,                 // non-canonical uppercase
    `0x1626ba7e${'0'.repeat(54)}01`,               // dirty non-zero trailing byte
    `0xffffffff${'0'.repeat(56)}`,                 // standard false magic
    `0x00000000${'0'.repeat(56)}`,                 // zero word
    null,
    123,
  ];
  for (const reply of badReturns) {
    const f = await makeFixture({ reply });
    try {
      const res = await f.verifier.verify(f.input);
      assert.equal(res.ok, false, `must reject return ${String(reply)}`);
      assert.equal(res.error.code, 'UNAUTHORIZED', `expected UNAUTHORIZED for ${String(reply)}`);
    } finally {
      f.verifier.dispose();
    }
  }
});

test('ERC-1271 refuses EIP-7702 delegated EOAs (0xef0100) and reserved 0xef prefixes before eth_call', async () => {
  const eip7702Designator = `${EIP7702_DELEGATION_PREFIX}${DELEGATE.slice(2)}`;
  assert.equal(eip7702Designator.length, 2 + 46);

  for (const code of [
    eip7702Designator,             // canonical 23-byte EIP-7702 delegation designator
    '0xef0100',                    // truncated 0xef0100 prefix
    `0xef0100${'00'.repeat(25)}`,  // extended 0xef0100 prefix
    '0xef00',                      // EIP-3541 EOF/reserved prefix
    '0xefff6000',                  // reserved 0xef prefix
    '0x',                          // undeployed / EOA
    `0x${'60'.repeat(24577)}`,     // > EIP-170 24576-byte runtime cap
  ]) {
    const f = await makeFixture({ code });
    try {
      const res = await f.verifier.verify(f.input);
      assert.equal(res.ok, false, `must refuse wallet code ${code.slice(0, 16)}`);
      assert.equal(res.error.code, 'UNSUPPORTED_PROVIDER');
      assert.equal(f.calls.some(c => c.method === 'eth_call'), false, `must not eth_call for ${code.slice(0, 16)}`);
    } finally {
      f.verifier.dispose();
    }
  }
});

test('ERC-1271 refuses ERC-6492 counterfactual signatures before any RPC even if account has code', async () => {
  const suffixBytes = hexBytes(ERC6492_MAGIC_SUFFIX);
  assert.equal(suffixBytes.byteLength, 32);

  // Exact 32-byte ERC-6492 magic suffix and wrapped 96-byte counterfactual signature
  const wrapped = new Uint8Array(96);
  wrapped.fill(0x11, 0, 64);
  wrapped.set(suffixBytes, 64);

  for (const signature of [suffixBytes, wrapped]) {
    const f = await makeFixture();
    try {
      const res = await f.verifier.verify({ ...f.input, signature });
      assert.equal(res.ok, false);
      assert.equal(res.error.code, 'UNSUPPORTED_PROVIDER');
      assert.equal(f.calls.length, 0, 'ERC-6492 signatures must fail before any RPC');
    } finally {
      f.verifier.dispose();
    }
  }
});

test('ERC-1271 enforces stale and future block checks when wall-clock nowSeconds is configured', async () => {
  let wallNow = 5000;
  // anchor timestamp is 0x1000 = 4096. maxAnchorAgeSeconds = 900 -> max allowed wallNow = 4996.
  const f = await makeFixture({
    verifierOptions: {
      nowSeconds: () => wallNow,
      maxAnchorAgeSeconds: 900,
      maxAnchorFutureSeconds: 300,
    },
  });
  try {
    // 5000 - 4096 = 904 > 900 -> stale block refused before eth_call
    const stale = await f.verifier.verify(f.input);
    assert.equal(stale.ok, false);
    assert.equal(stale.error.code, 'UNAVAILABLE');
    assert.equal(f.calls.some(c => c.method === 'eth_call'), false);

    // Exact boundary 4096 + 900 = 4996 -> fresh
    wallNow = 4996;
    const atBoundary = await f.verifier.verify(f.input);
    assert.equal(atBoundary.ok, true, JSON.stringify(atBoundary));

    // Future block: anchor 4096 > wallNow 3795 + 300 (= 4095) -> refused before eth_call
    f.calls.length = 0;
    wallNow = 3795;
    const future = await f.verifier.verify(f.input);
    assert.equal(future.ok, false);
    assert.equal(future.error.code, 'UNAVAILABLE');
    assert.equal(f.calls.some(c => c.method === 'eth_call'), false);

    // Exact future boundary: 4096 <= 3796 + 300 -> allowed
    wallNow = 3796;
    assert.equal((await f.verifier.verify(f.input)).ok, true);

    // Out-of-range u64 timestamp in header -> INTEGRITY_FAILURE
    f.state.timestamp = '0x10000000000000000';
    const badTs = await f.verifier.verify(f.input);
    assert.equal(badTs.ok, false);
    assert.equal(badTs.error.code, 'INTEGRITY_FAILURE');
  } finally {
    f.verifier.dispose();
  }
});

test('ERC-1271 recheck detects block regression, fork conflict, timestamp regression, policy revocation, and wallet code changes', async () => {
  const f = await makeFixture();
  try {
    const first = await f.verifier.verify(f.input);
    assert.equal(first.ok, true);
    const prior = first.value;

    // 1. Advancing block succeeds
    f.state.height = '0x11';
    f.state.anchor = H2;
    f.state.timestamp = '0x100c';
    const advanced = await f.verifier.recheck(f.input, prior, { requireAdvancingBlock: true, rejectWalletCodeChange: true });
    assert.equal(advanced.ok, true, JSON.stringify(advanced));
    assert.equal(advanced.value.anchor.height, '17');

    // 2. Stuck block fails when requireAdvancingBlock is true
    const stuck = await f.verifier.recheck(f.input, advanced.value, { requireAdvancingBlock: true });
    assert.equal(stuck.ok, false);
    assert.equal(stuck.error.code, 'UNAVAILABLE');

    // 3. Regressed block height (node serving stale chain tip) -> INTEGRITY_FAILURE
    f.state.height = '0x10';
    f.state.anchor = H1;
    f.state.timestamp = '0x1000';
    const regressed = await f.verifier.recheck(f.input, advanced.value);
    assert.equal(regressed.ok, false);
    assert.equal(regressed.error.code, 'INTEGRITY_FAILURE');

    // 4. Same height with different block hash (reorg/fork conflict) -> INTEGRITY_FAILURE
    f.state.height = '0x11';
    f.state.anchor = H_FORK;
    f.state.timestamp = '0x100c';
    const forked = await f.verifier.recheck(f.input, advanced.value);
    assert.equal(forked.ok, false);
    assert.equal(forked.error.code, 'INTEGRITY_FAILURE');

    // 5. Higher block height with regressed timestamp -> INTEGRITY_FAILURE
    f.state.height = '0x12';
    f.state.anchor = H1;
    f.state.timestamp = '0x100b';
    const badTime = await f.verifier.recheck(f.input, advanced.value);
    assert.equal(badTime.ok, false);
    assert.equal(badTime.error.code, 'INTEGRITY_FAILURE');

    // 6. Wallet code changed between observations -> refused when rejectWalletCodeChange is true
    f.state.height = '0x12';
    f.state.anchor = H1;
    f.state.timestamp = '0x1018';
    f.state.code = CODE2;
    const upgraded = await f.verifier.recheck(f.input, advanced.value, { rejectWalletCodeChange: true });
    assert.equal(upgraded.ok, false);
    assert.equal(upgraded.error.code, 'INTEGRITY_FAILURE');

    // 7. Mutable policy revoked -> UNAUTHORIZED
    f.state.code = CODE;
    f.state.reply = `0xffffffff${'0'.repeat(56)}`;
    const revoked = await f.verifier.recheck(f.input, advanced.value);
    assert.equal(revoked.ok, false);
    assert.equal(revoked.error.code, 'UNAUTHORIZED');

    // 8. Prior observation from different terms fails with CONFLICT
    f.state.reply = ERC1271_MAGIC_WORD;
    const mutatedTerms = { ...f.input.terms, amountBaseUnits: '999' };
    const mismatch = await f.verifier.recheck({ ...f.input, terms: mutatedTerms }, advanced.value);
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.error.code, 'CONFLICT');

    // 9. Hostile getter on prior observation fails INVALID_INPUT without running getter
    let getterRan = 0;
    const hostilePrior = { ...prior, get termsHash() { getterRan++; return prior.termsHash; } };
    const badPrior = await f.verifier.recheck(f.input, hostilePrior);
    assert.equal(badPrior.ok, false);
    assert.equal(badPrior.error.code, 'INVALID_INPUT');
    assert.equal(getterRan, 0);
  } finally {
    f.verifier.dispose();
  }
});

test('evaluateContractAcceptanceFreshness flags age, block lag, regressions, and fork hash mismatches', async () => {
  const f = await makeFixture();
  try {
    const obs = (await f.verifier.verify(f.input)).value; // height 16, timestamp 4096, hash H1

    const fresh = evaluateContractAcceptanceFreshness(obs, {
      nowSeconds: '4995', latestBlockHeight: '20', latestBlockHash: H2, maxAnchorAgeSeconds: 900, maxBlockLag: 10,
    });
    assert.equal(fresh.ok, true);
    assert.equal(fresh.value.fresh, true);
    assert.equal(fresh.value.recheckRequired, false);
    assert.equal(fresh.value.reason, 'fresh');
    assert.equal(fresh.value.economicPreparationAllowed, false);

    // Exact age cutoff (>= maxAnchorAgeSeconds) triggers stale-age
    const staleAge = evaluateContractAcceptanceFreshness(obs, { nowSeconds: '4996', maxAnchorAgeSeconds: 900 });
    assert.equal(staleAge.value.fresh, false);
    assert.equal(staleAge.value.recheckRequired, true);
    assert.equal(staleAge.value.reason, 'stale-age');

    // Clock regressed behind anchor timestamp
    const clockBack = evaluateContractAcceptanceFreshness(obs, { nowSeconds: '4095' });
    assert.equal(clockBack.value.reason, 'clock-regressed');
    assert.equal(clockBack.value.recheckRequired, true);

    // Block height regressed behind anchor height
    const blockBack = evaluateContractAcceptanceFreshness(obs, { nowSeconds: '4100', latestBlockHeight: '15' });
    assert.equal(blockBack.value.reason, 'block-regressed');
    assert.equal(blockBack.value.recheckRequired, true);

    // Same block height with conflicting hash
    const hashMismatch = evaluateContractAcceptanceFreshness(obs, {
      nowSeconds: '4100', latestBlockHeight: '16', latestBlockHash: H2,
    });
    assert.equal(hashMismatch.value.reason, 'anchor-hash-mismatch');
    assert.equal(hashMismatch.value.recheckRequired, true);

    // Excessive block lag
    const lag = evaluateContractAcceptanceFreshness(obs, {
      nowSeconds: '4100', latestBlockHeight: '27', maxBlockLag: 10,
    });
    assert.equal(lag.value.reason, 'stale-block-lag');
    assert.equal(lag.value.recheckRequired, true);

    // Malformed context fails closed
    assert.equal(evaluateContractAcceptanceFreshness(obs, { nowSeconds: -1 }).error.code, 'INVALID_INPUT');
    assert.equal(evaluateContractAcceptanceFreshness(obs, { nowSeconds: '4100', latestBlockHash: H1 }).error.code, 'INVALID_INPUT');
  } finally {
    f.verifier.dispose();
  }
});
