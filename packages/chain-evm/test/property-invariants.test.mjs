import test from 'node:test';
import assert from 'node:assert/strict';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { EvmChainReader, MAX_RPC_READS, MAX_RUNTIME_CODE_BYTES } from '../src/reader.ts';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HEX = '0123456789abcdef';
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const utf8 = new TextEncoder();
const LEGACY_SELECTOR = Buffer.from(keccak_256(utf8.encode('escrows(bytes32)')).subarray(0, 4)).toString('hex');
const CANONICAL_SELECTOR = Buffer.from(keccak_256(utf8.encode('getTrade(bytes32)')).subarray(0, 4)).toString('hex');

const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));

function randHex(rng, length) {
  let out = '';
  for (let i = 0; i < length; i++) out += HEX[Math.floor(rng() * 16)];
  return out;
}

function randNonZeroAddress(rng) {
  for (;;) {
    const a = `0x${randHex(rng, 40)}`;
    if (a !== ZERO_ADDRESS) return a;
  }
}

const hexQty = val => `0x${BigInt(val).toString(16)}`;
const wordFromBigInt = val => BigInt(val).toString(16).padStart(64, '0');
const wordFromAddr = addr => `000000000000000000000000${addr.slice(2)}`;

function encodeEscrowWordData(layout, stateIdx, expected) {
  if (stateIdx === 0) return `0x${'0'.repeat(384)}`;
  const s = wordFromAddr(expected.seller);
  const b = wordFromAddr(expected.buyer);
  const a = wordFromAddr(expected.asset);
  const amt = wordFromBigInt(expected.amountBaseUnits);
  const exp = wordFromBigInt(expected.expirySeconds);
  const st = wordFromBigInt(stateIdx);
  if (layout === 'legacy-escrows-v1') {
    return `0x${s}${b}${a}${amt}${exp}${st}`;
  }
  // canonical-get-trade-v1: (seller=0, expiry=1, state=2, buyer=3, asset=4, amount=5)
  return `0x${s}${exp}${st}${b}${a}${amt}`;
}

function assertDeepFrozen(value, ctx) {
  if (value === null || typeof value !== 'object' || value instanceof Uint8Array) return;
  assert.equal(Object.isFrozen(value), true, `expected frozen (${ctx})`);
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen(value[key], `${ctx}.${String(key)}`);
  }
}

function assertFailed(res, code, ctx) {
  assert.equal(res.ok, false, `expected failure ${code} (${ctx})`);
  assert.equal(res.error.code, code, `expected exact code ${code} (${ctx})`);
  assert.doesNotMatch(JSON.stringify(res), /SECRET|rpc\.invalid/, `no secret leak (${ctx})`);
}

function makeFixture(rng, { layout = 'legacy-escrows-v1', supplyLayoutMap = false, overrides = {} } = {}) {
  const chainId = BigInt(randInt(rng, 1, 99999));
  const genesisHash = `0x${randHex(rng, 64)}`;
  const finHeight = BigInt(randInt(rng, 10, 50_000));
  const finHash = `0x${randHex(rng, 64)}`;
  const finTime = BigInt(randInt(rng, 100_000, 2_000_000));
  const contract = randNonZeroAddress(rng);
  const token = randNonZeroAddress(rng);
  const seller = randNonZeroAddress(rng);
  let buyer = randNonZeroAddress(rng);
  while (buyer === seller) buyer = randNonZeroAddress(rng);
  const codeByteLen = randInt(rng, 4, 64);
  const codeHex = `0x${randHex(rng, codeByteLen * 2)}`;
  const codeKeccak256 = Buffer.from(keccak_256(Buffer.from(codeHex.slice(2), 'hex'))).toString('hex');

  const genesis = { number: '0x0', hash: genesisHash, timestamp: '0x1' };
  const finalized = { number: hexQty(finHeight), hash: finHash, timestamp: hexQty(finTime) };
  const network = {
    id: 'net-evm',
    chain: 'evm',
    chainIdentity: chainId.toString(),
    genesisHash,
    finality: { kind: 'evm-finalized-tag' },
    assets: [
      { id: 'native', kind: 'native', address: null },
      { id: 'erc20-a', kind: 'erc20', address: token },
    ],
    ...(overrides.network ?? {}),
  };
  const deployment = {
    id: 'escrow-v1',
    address: contract,
    runtime: { kind: 'evm-code', keccak256: codeKeccak256, upgradeable: false },
    supportedAssetIds: ['native', 'erc20-a'],
    ...(overrides.deployment ?? {}),
  };
  const tradeId = randHex(rng, 64);
  const binding = { chain: 'evm', networkId: 'net-evm', deploymentId: 'escrow-v1', tradeId };
  const isNative = rng() < 0.5;
  const expected = {
    seller,
    buyer,
    asset: isNative ? ZERO_ADDRESS : token,
    amountBaseUnits: (BigInt(randInt(rng, 1, 9_999_999)) * 10n ** 12n).toString(),
    expirySeconds: String(Number(finTime) + randInt(rng, 3600, 100_000)),
  };

  let stateIdx = 1;
  let escrowHex = encodeEscrowWordData(layout, stateIdx, expected);
  const calls = [];
  const blockMap = new Map([
    ['0x0', genesis],
    ['finalized', finalized],
    [hexQty(finHeight), finalized],
  ]);

  const rpc = {
    async request(input) {
      calls.push(input);
      if (overrides.handle) {
        const res = await overrides.handle(input, { genesis, finalized, blockMap, codeHex, escrowHex });
        if (res !== undefined) return res;
      }
      switch (input.method) {
        case 'eth_chainId':
          return hexQty(chainId);
        case 'eth_getBlockByNumber': {
          const blk = blockMap.get(input.params[0]);
          if (blk !== undefined) return blk;
          throw new Error('SECRET_BLOCK_NOT_FOUND https://rpc.invalid');
        }
        case 'eth_getCode': {
          const pin = input.params[1];
          if (!Object.isFrozen(pin) || pin.blockHash !== finHash || pin.requireCanonical !== true) {
            throw new Error('SECRET_UNPINNED_CODE');
          }
          return codeHex;
        }
        case 'eth_call': {
          const pin = input.params[1];
          if (!Object.isFrozen(pin) || pin.blockHash !== finHash || pin.requireCanonical !== true) {
            throw new Error('SECRET_UNPINNED_CALL');
          }
          return escrowHex;
        }
        case 'eth_getTransactionReceipt':
          return null;
        default:
          throw new Error('SECRET_UNEXPECTED_METHOD https://rpc.invalid');
      }
    },
  };

  const registry = {
    network: id => (id === 'net-evm' ? network : null),
    deployment: (n, d) => (n === 'net-evm' && d === 'escrow-v1' ? deployment : null),
  };

  const readerOpts = {
    rpc,
    registry,
    now: () => 555_555,
    ...(supplyLayoutMap ? { escrowLayouts: { [codeKeccak256]: layout } } : {}),
    ...(overrides.readerOptions ?? {}),
  };
  const reader = new EvmChainReader(readerOpts);
  return {
    reader,
    calls,
    chainId,
    genesis,
    finalized,
    finHeight,
    finHash,
    finTime,
    contract,
    token,
    codeKeccak256,
    binding,
    expected,
    blockMap,
    setEscrowState(idx, customLayout = layout) {
      stateIdx = idx;
      escrowHex = encodeEscrowWordData(customLayout, idx, expected);
    },
    setRawEscrow(raw) {
      escrowHex = raw;
    },
  };
}

test('PBT: EvmChainReader.validateLive and read enforce EIP-1898 canonical blockHash pinning, dual-layout ABI decoding, and header-recheck consistency', async () => {
  const seeds = [0xce010001, 0xce010002];
  const stateNames = ['absent', 'funded', 'released', 'refunded'];

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    for (let i = 0; i < 20; i++) {
      const ctx = `seed=0x${seed.toString(16)} tag=chain-evm-read iter=${i}`;
      const layout = i % 2 === 0 ? 'legacy-escrows-v1' : 'canonical-get-trade-v1';
      const supplyLayoutMap = layout === 'canonical-get-trade-v1' || i % 4 === 0;
      const fx = makeFixture(rng, { layout, supplyLayoutMap });
      try {
        const liveRes = await fx.reader.validateLive('net-evm', 'escrow-v1');
        assert.equal(liveRes.ok, true, `${ctx} validateLive ok`);
        assertDeepFrozen(liveRes.value, `${ctx} live frozen`);
        assert.deepEqual(
          liveRes.value,
          { height: fx.finHeight.toString(), hash: fx.finHash, timestampSeconds: fx.finTime.toString(), codeKeccak256: fx.codeKeccak256 },
          `${ctx} live anchor exact`,
        );

        const stateIdx = i % 4;
        fx.setEscrowState(stateIdx, layout);
        const req = { generation: i + 1, requestSequence: i + 10, signal: new AbortController().signal };
        const readRes = await fx.reader.read(fx.binding, req, fx.expected);
        assert.equal(readRes.ok, true, `${ctx} read ok`);
        assertDeepFrozen(readRes.value, `${ctx} snapshot frozen`);
        if (stateIdx === 0) {
          assert.deepEqual(
            readRes.value.escrow,
            { seller: ZERO_ADDRESS, buyer: ZERO_ADDRESS, asset: ZERO_ADDRESS, amountBaseUnits: '0', expirySeconds: '0', state: 'absent' },
            `${ctx} absent decoded fields`,
          );
        } else {
          assert.deepEqual(readRes.value.escrow, { ...fx.expected, state: stateNames[stateIdx] }, `${ctx} full decoded escrow fields`);
        }
        assert.equal(readRes.value.observation.finality, 'finalized', `${ctx} finality=finalized`);
        assert.equal(readRes.value.observation.observedAt, 555_555, `${ctx} observedAt`);

        // Verify exact selector and EIP-1898 canonical blockHash pinning on eth_call and eth_getCode.
        const ethCall = fx.calls.find(c => c.method === 'eth_call');
        const expectedSel = layout === 'legacy-escrows-v1' ? LEGACY_SELECTOR : CANONICAL_SELECTOR;
        assert.equal(ethCall.params[0].data, `0x${expectedSel}${fx.binding.tradeId}`, `${ctx} exact layout selector`);
        assert.deepEqual(ethCall.params[1], { blockHash: fx.finHash, requireCanonical: true }, `${ctx} eth_call EIP-1898 pin`);

        const valRes = await fx.reader.readValidated(fx.binding, req, fx.expected);
        assert.equal(valRes.ok, true, `${ctx} readValidated ok`);
        assert.deepEqual(valRes.value, readRes.value.observation, `${ctx} readValidated matches read.observation`);
      } finally {
        fx.reader.dispose();
      }
    }
  }

  // Exact security/policy/boundary faults: layout policy omission, runtime code byte cap (24576 vs 24577),
  // runtime code hash mismatch, all 5 expectation mismatches, corrupt decodeEscrow return words,
  // chain/genesis/recheck mismatches, hostile getters (0 hits), and constructor bounds/errors.
  const ctxEdge = 'seed=0xce0100ff tag=chain-evm-read-edges';
  const rngE = mulberry32(0xce0100ff);

  // Unmapped runtime code hash when escrowLayouts is supplied -> UNSUPPORTED_PROVIDER!
  const unmappedFx = makeFixture(rngE, {
    overrides: { readerOptions: { escrowLayouts: { ['0'.repeat(64)]: 'canonical-get-trade-v1' } } },
  });
  try {
    assertFailed(
      await unmappedFx.reader.read(unmappedFx.binding, { generation: 1, requestSequence: 1, signal: new AbortController().signal }, unmappedFx.expected),
      'UNSUPPORTED_PROVIDER',
      `${ctxEdge} unmapped runtime keccak`,
    );
  } finally {
    unmappedFx.reader.dispose();
  }

  // Runtime code hash mismatch (eth_getCode returns valid bytecode whose keccak256 != deployment.runtime.keccak256) -> INTEGRITY_FAILURE!
  const badCodeFx = makeFixture(rngE, {
    overrides: { handle: i => (i.method === 'eth_getCode' ? '0x60016002' : undefined) },
  });
  try {
    assertFailed(await badCodeFx.reader.validateLive('net-evm', 'escrow-v1'), 'INTEGRITY_FAILURE', `${ctxEdge} runtime code hash mismatch`);
  } finally {
    badCodeFx.reader.dispose();
  }

  // All 5 expectation mismatches & corrupt decodeEscrow words -> INTEGRITY_FAILURE!
  const expFx = makeFixture(rngE, { layout: 'canonical-get-trade-v1', supplyLayoutMap: true });
  try {
    expFx.setEscrowState(1, 'canonical-get-trade-v1');
    const req0 = () => ({ generation: 1, requestSequence: 1, signal: new AbortController().signal });
    const otherAddr = randNonZeroAddress(rngE);
    for (const [mutExpected, label] of [
      [{ ...expFx.expected, seller: otherAddr === expFx.expected.seller ? expFx.expected.buyer : otherAddr }, 'seller'],
      [{ ...expFx.expected, buyer: otherAddr === expFx.expected.buyer ? expFx.expected.seller : otherAddr }, 'buyer'],
      [{ ...expFx.expected, asset: expFx.expected.asset === ZERO_ADDRESS ? expFx.token : ZERO_ADDRESS }, 'asset'],
      [{ ...expFx.expected, amountBaseUnits: (BigInt(expFx.expected.amountBaseUnits) + 1n).toString() }, 'amountBaseUnits'],
      [{ ...expFx.expected, expirySeconds: (BigInt(expFx.expected.expirySeconds) + 1n).toString() }, 'expirySeconds'],
    ]) {
      assertFailed(await expFx.reader.read(expFx.binding, req0(), mutExpected), 'INTEGRITY_FAILURE', `${ctxEdge} expected mismatch ${label}`);
    }

    // Corrupt decodeEscrow words via setRawEscrow.
    const sW = wordFromAddr(expFx.expected.seller);
    const bW = wordFromAddr(expFx.expected.buyer);
    const aW = wordFromAddr(expFx.expected.asset);
    const amtW = wordFromBigInt(expFx.expected.amountBaseUnits);
    const expW = wordFromBigInt(expFx.expected.expirySeconds);
    for (const [rawBad, label] of [
      [`0x${'0'.repeat(382)}01`, 'nonzero-absent'],
      [`0x01${sW.slice(2)}${expW}${wordFromBigInt(1n)}${bW}${aW}${amtW}`, 'dirty-upper-addr'],
      [`0x${sW}${expW}${wordFromBigInt(4n)}${bW}${aW}${amtW}`, 'state-4'],
      [`0x${sW}${wordFromBigInt(1n << 64n)}${wordFromBigInt(1n)}${bW}${aW}${amtW}`, 'expiry-2^64'],
      [`0x${sW}${expW}${wordFromBigInt(1n)}${bW}${aW}${wordFromBigInt(0n)}`, 'funded-zero-amount'],
      [`0x${'0'.repeat(382)}`, 'truncated-return-data'],
    ]) {
      expFx.setRawEscrow(rawBad);
      assertFailed(await expFx.reader.read(expFx.binding, req0(), expFx.expected), 'INTEGRITY_FAILURE', `${ctxEdge} corrupt decodeEscrow ${label}`);
    }
  } finally {
    expFx.reader.dispose();
  }

  // Exact MAX_RUNTIME_CODE_BYTES (24_576 accepted vs 24_577 INTEGRITY_FAILURE).
  const maxCodeHex = `0x${'ab'.repeat(MAX_RUNTIME_CODE_BYTES)}`;
  const maxCodeHash = Buffer.from(keccak_256(Buffer.from(maxCodeHex.slice(2), 'hex'))).toString('hex');
  const maxCodeFx = makeFixture(rngE, {
    overrides: {
      deployment: { runtime: { kind: 'evm-code', keccak256: maxCodeHash, upgradeable: false } },
      handle: i => (i.method === 'eth_getCode' ? maxCodeHex : undefined),
    },
  });
  try {
    assert.equal((await maxCodeFx.reader.validateLive('net-evm', 'escrow-v1')).ok, true, `${ctxEdge} exact 24576 runtime code ok`);
  } finally {
    maxCodeFx.reader.dispose();
  }
  const overCodeHex = `0x${'ab'.repeat(MAX_RUNTIME_CODE_BYTES + 1)}`;
  const overCodeHash = Buffer.from(keccak_256(Buffer.from(overCodeHex.slice(2), 'hex'))).toString('hex');
  const overCodeFx = makeFixture(rngE, {
    overrides: {
      deployment: { runtime: { kind: 'evm-code', keccak256: overCodeHash, upgradeable: false } },
      handle: i => (i.method === 'eth_getCode' ? overCodeHex : undefined),
    },
  });
  try {
    assertFailed(await overCodeFx.reader.validateLive('net-evm', 'escrow-v1'), 'INTEGRITY_FAILURE', `${ctxEdge} 24577 runtime code refused`);
  } finally {
    overCodeFx.reader.dispose();
  }

  // Header recheck drift (timestamp drift on height re-read) -> INTEGRITY_FAILURE!
  const driftFx = makeFixture(rngE, {
    overrides: {
      handle: (i, { finalized }) =>
        i.method === 'eth_getBlockByNumber' && i.params[0] === finalized.number
          ? { ...finalized, timestamp: hexQty(BigInt(finalized.timestamp) + 1n) }
          : undefined,
    },
  });
  try {
    assertFailed(await driftFx.reader.validateLive('net-evm', 'escrow-v1'), 'INTEGRITY_FAILURE', `${ctxEdge} recheck timestamp drift`);
  } finally {
    driftFx.reader.dispose();
  }

  // Wrong chainId (guaranteed != chainFx.chainId) & genesisHash -> WRONG_CHAIN; upgradeable -> UNSUPPORTED_PROVIDER; seller===buyer -> INVALID_INPUT; hostile getter -> 0 hits!
  let chainFx;
  chainFx = makeFixture(rngE, { overrides: { handle: i => (i.method === 'eth_chainId' ? hexQty(chainFx.chainId + 1n) : undefined) } });
  try {
    assertFailed(await chainFx.reader.validateLive('net-evm', 'escrow-v1'), 'WRONG_CHAIN', `${ctxEdge} wrong chainId`);
  } finally {
    chainFx.reader.dispose();
  }

  const genFx = makeFixture(rngE, { overrides: { network: { genesisHash: `0x${'f'.repeat(64)}` } } });
  try {
    assertFailed(await genFx.reader.validateLive('net-evm', 'escrow-v1'), 'WRONG_CHAIN', `${ctxEdge} wrong genesisHash`);
  } finally {
    genFx.reader.dispose();
  }

  const upgFx = makeFixture(rngE, {
    overrides: { deployment: { runtime: { kind: 'evm-code', keccak256: 'a'.repeat(64), upgradeable: true } } },
  });
  try {
    assertFailed(await upgFx.reader.validateLive('net-evm', 'escrow-v1'), 'UNSUPPORTED_PROVIDER', `${ctxEdge} upgradeable deployment`);
  } finally {
    upgFx.reader.dispose();
  }

  let getterHits = 0;
  const getterBlock = { number: '0xa', hash: `0x${'1'.repeat(64)}`, timestamp: '0x10' };
  Object.defineProperty(getterBlock, 'hash', { enumerable: true, get() { getterHits++; throw new Error('SECRET_GETTER'); } });
  const getterFx = makeFixture(rngE, {
    overrides: { handle: i => (i.method === 'eth_getBlockByNumber' && i.params[0] === 'finalized' ? getterBlock : undefined) },
  });
  try {
    assertFailed(await getterFx.reader.validateLive('net-evm', 'escrow-v1'), 'INTEGRITY_FAILURE', `${ctxEdge} getter block`);
    assertFailed(
      await getterFx.reader.read(getterFx.binding, { generation: 1, requestSequence: 1, signal: new AbortController().signal }, { ...getterFx.expected, buyer: getterFx.expected.seller }),
      'INVALID_INPUT',
      `${ctxEdge} seller===buyer`,
    );
  } finally {
    getterFx.reader.dispose();
  }
  assert.equal(getterHits, 0, `${ctxEdge} zero getter invocations`);

  // Constructor exact valid boundary endpoints (timeoutMs 1 & 60_000, 128 layouts) and strict error matchers for invalid configs!
  const dummyRpc = { request: async () => null };
  const dummyReg = { network: () => null, deployment: () => null };
  const layouts128 = Object.fromEntries(Array.from({ length: 128 }, (_, idx) => [idx.toString(16).padStart(64, '0'), 'legacy-escrows-v1']));
  const rMin = new EvmChainReader({ rpc: dummyRpc, registry: dummyReg, timeoutMs: 1, escrowLayouts: layouts128 });
  const rMax = new EvmChainReader({ rpc: dummyRpc, registry: dummyReg, timeoutMs: 60_000 });
  rMin.dispose();
  rMax.dispose();
  assert.throws(() => new EvmChainReader({ rpc: dummyRpc, registry: dummyReg, timeoutMs: 0 }), /Invalid EVM reader timeout\./, `${ctxEdge} timeout 0`);
  assert.throws(() => new EvmChainReader({ rpc: dummyRpc, registry: dummyReg, timeoutMs: 60_001 }), /Invalid EVM reader timeout\./, `${ctxEdge} timeout 60001`);
  assert.throws(() => new EvmChainReader({ rpc: dummyRpc, registry: dummyReg, escrowLayouts: { badKey: 'legacy-escrows-v1' } }), /Invalid EVM escrow layout policy\./, `${ctxEdge} bad layout key`);
  assert.throws(() => new EvmChainReader({ rpc: dummyRpc, registry: dummyReg, escrowLayouts: { ['a'.repeat(64)]: 'unknown-v2' } }), /Invalid EVM escrow layout policy\./, `${ctxEdge} bad layout value`);
  const tooManyLayouts = Object.fromEntries(Array.from({ length: 129 }, (_, idx) => [idx.toString(16).padStart(64, '0'), 'legacy-escrows-v1']));
  assert.throws(() => new EvmChainReader({ rpc: dummyRpc, registry: dummyReg, escrowLayouts: tooManyLayouts }), /Invalid EVM escrow layout policy\./, `${ctxEdge} 129 layouts > 128`);
});

test('PBT: EvmChainReader.receipt enforces exact unknown/pending/finalized/reorged classification and binds tx/receipt/header fields', async () => {
  const seeds = [0xce020001, 0xce020002];
  const counts = { unknown: 0, pending: 0, finalized: 0, reorged: 0 };

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    for (let i = 0; i < 30; i++) {
      const ctx = `seed=0x${seed.toString(16)} tag=chain-evm-receipt iter=${i}`;
      const scenario = pick(rng, ['unknown', 'finalized-below-1', 'finalized-at', 'pending-plus-1', 'reorged-below', 'reorged-above']);
      const succeeded = rng() < 0.7;
      const txHash = `0x${randHex(rng, 64)}`;
      const nonce = BigInt(randInt(rng, 0, 500));
      const txValue = BigInt(randInt(rng, 0, 10_000));
      const callData = `0x${CANONICAL_SELECTOR}${randHex(rng, 64)}`;

      let fx;
      let expectedRecH;
      let expectedRecBlockHash;
      fx = makeFixture(rng, {
        overrides: {
          handle: (input, { finalized, blockMap }) => {
            const finH = BigInt(finalized.number);
            const recH =
              scenario === 'finalized-at' ? finH
                : scenario === 'finalized-below-1' ? finH - 1n
                  : scenario === 'pending-plus-1' ? finH + 1n
                    : scenario === 'reorged-below' ? finH - 2n
                      : finH + 2n;
            const recBlockHash = scenario === 'finalized-at' ? finalized.hash : `0x${'d'.repeat(64)}`;
            const canonicalHash = scenario.startsWith('reorged') ? `0x${'e'.repeat(64)}` : recBlockHash;
            expectedRecH = recH;
            expectedRecBlockHash = recBlockHash;

            if (input.method === 'eth_getTransactionReceipt') {
              if (scenario === 'unknown') return null;
              return {
                transactionHash: txHash,
                blockHash: recBlockHash,
                blockNumber: hexQty(recH),
                from: fx.expected.seller,
                to: fx.contract,
                status: succeeded ? '0x1' : '0x0',
              };
            }
            if (input.method === 'eth_getTransactionByHash') {
              return {
                hash: txHash,
                from: fx.expected.seller,
                to: fx.contract,
                blockHash: recBlockHash,
                blockNumber: hexQty(recH),
                nonce: hexQty(nonce),
                input: callData,
                value: hexQty(txValue),
              };
            }
            if (input.method === 'eth_getBlockByNumber' && input.params[0] === hexQty(recH) && !blockMap.has(input.params[0])) {
              return { number: hexQty(recH), hash: canonicalHash, timestamp: finalized.timestamp };
            }
            return undefined;
          },
        },
      });
      try {
        const expectedTx = {
          hash: txHash,
          from: fx.expected.seller,
          to: fx.contract,
          data: callData,
          value: txValue.toString(),
          nonce: nonce.toString(),
        };
        const res = await fx.reader.receipt(fx.binding, expectedTx);
        assert.equal(res.ok, true, `${ctx} receipt ok scenario=${scenario}`);
        assertDeepFrozen(res.value, `${ctx} receipt frozen`);
        assert.equal(res.value.transactionHash, txHash, `${ctx} transactionHash preserved`);

        const expectedKind =
          scenario === 'unknown' ? 'unknown'
            : scenario.startsWith('reorged') ? 'reorged'
              : scenario.startsWith('pending') ? 'pending'
                : 'finalized';
        assert.equal(res.value.kind, expectedKind, `${ctx} exact kind`);
        if (expectedKind === 'unknown') {
          assert.equal(res.value.anchor, null, `${ctx} unknown anchor null`);
          assert.equal(res.value.succeeded, null, `${ctx} unknown succeeded null`);
          assert.equal(res.value.nonce, null, `${ctx} unknown nonce null`);
        } else {
          assert.deepEqual(res.value.anchor, { height: expectedRecH.toString(), hash: expectedRecBlockHash }, `${ctx} exact receipt anchor`);
          assert.equal(res.value.nonce, nonce.toString(), `${ctx} nonce preserved`);
          assert.equal(res.value.succeeded, expectedKind === 'reorged' ? null : succeeded, `${ctx} succeeded parity`);
        }
        counts[expectedKind]++;
      } finally {
        fx.reader.dispose();
      }
    }
  }

  for (const [k, v] of Object.entries(counts)) {
    assert.ok(v >= 5, `seed=0xce020001..0xce020002 tag=chain-evm-receipt-cov ${k}=${v}`);
  }

  // Receipt/tx field-binding tamper matrix & isolated split-backend check at anchor height!
  const ctxEdge = 'seed=0xce0200ff tag=chain-evm-receipt-edges';
  const rngE = mulberry32(0xce0200ff);
  const txHash = `0x${'c'.repeat(64)}`;
  const callData = `0x${CANONICAL_SELECTOR}${'1'.repeat(64)}`;

  const fxWrongTo = makeFixture(rngE);
  try {
    assertFailed(
      await fxWrongTo.reader.receipt(fxWrongTo.binding, {
        hash: txHash,
        from: fxWrongTo.expected.seller,
        to: randNonZeroAddress(rngE),
        data: callData,
        value: '0',
      }),
      'WRONG_CHAIN',
      `${ctxEdge} expected.to !== deployment.address`,
    );
  } finally {
    fxWrongTo.reader.dispose();
  }

  // Individual tx/receipt field tampering -> INTEGRITY_FAILURE!
  for (const [tamper, label] of [
    [{ receipt: { from: `0x${'7'.repeat(40)}` } }, 'receipt.from'],
    [{ tx: { input: `0x${CANONICAL_SELECTOR}${'2'.repeat(64)}` } }, 'tx.input'],
    [{ tx: { value: '0x1' } }, 'tx.value'],
    [{ tx: { nonce: '0x2' } }, 'tx.nonce'],
    [{ tx: { blockHash: `0x${'f'.repeat(64)}` } }, 'tx.blockHash!=receipt.blockHash'],
    [{ receipt: { status: '0x2' } }, 'receipt.status>1'],
  ]) {
    let fxT;
    fxT = makeFixture(rngE, {
      overrides: {
        handle: (input, { finalized }) => {
          if (input.method === 'eth_getTransactionReceipt') {
            return {
              transactionHash: txHash,
              blockHash: finalized.hash,
              blockNumber: finalized.number,
              from: fxT.expected.seller,
              to: fxT.contract,
              status: '0x1',
              ...(tamper.receipt ?? {}),
            };
          }
          if (input.method === 'eth_getTransactionByHash') {
            return {
              hash: txHash,
              from: fxT.expected.seller,
              to: fxT.contract,
              blockHash: finalized.hash,
              blockNumber: finalized.number,
              nonce: '0x1',
              input: callData,
              value: '0x0',
              ...(tamper.tx ?? {}),
            };
          }
          return undefined;
        },
      },
    });
    try {
      assertFailed(
        await fxT.reader.receipt(fxT.binding, {
          hash: txHash,
          from: fxT.expected.seller,
          to: fxT.contract,
          data: callData,
          value: '0',
          nonce: '1',
        }),
        'INTEGRITY_FAILURE',
        `${ctxEdge} tamper ${label}`,
      );
    } finally {
      fxT.reader.dispose();
    }
  }

  // Non-shadowed split-backend check at H === F (isolates reader.ts:269):
  // Return poisoned header ONLY on 1st eth_getBlockByNumber(finalized.number) call (inside #inclusion),
  // and authentic finalized header on subsequent calls (#recheck); assert splitCalls === 1!
  let splitCalls = 0;
  let fxSplit;
  fxSplit = makeFixture(rngE, {
    overrides: {
      handle: (input, { finalized }) => {
        if (input.method === 'eth_getTransactionReceipt') {
          return { transactionHash: txHash, blockHash: `0x${'e'.repeat(64)}`, blockNumber: finalized.number, from: fxSplit.expected.seller, to: fxSplit.contract, status: '0x1' };
        }
        if (input.method === 'eth_getTransactionByHash') {
          return { hash: txHash, from: fxSplit.expected.seller, to: fxSplit.contract, blockHash: `0x${'e'.repeat(64)}`, blockNumber: finalized.number, nonce: '0x1', input: callData, value: '0x0' };
        }
        if (input.method === 'eth_getBlockByNumber' && input.params[0] === finalized.number) {
          splitCalls++;
          return splitCalls === 1 ? { ...finalized, hash: `0x${'e'.repeat(64)}` } : finalized;
        }
        return undefined;
      },
    },
  });
  try {
    assertFailed(
      await fxSplit.reader.receipt(fxSplit.binding, { hash: txHash, from: fxSplit.expected.seller, to: fxSplit.contract, data: callData, value: '0', nonce: '1' }),
      'INTEGRITY_FAILURE',
      `${ctxEdge} isolated split-backend hash mismatch at anchor height`,
    );
    assert.equal(splitCalls, 1, `${ctxEdge} refused inside #inclusion before #recheck`);
  } finally {
    fxSplit.reader.dispose();
  }
});

test('PBT: EvmChainReader.settlement, MAX_RPC_READS=4 cap, timeout, abort, and dispose enforce canonicality, exact deadline polarity, and lifecycle fencing', async () => {
  const rng = mulberry32(0xce030001);

  for (let i = 0; i < 16; i++) {
    const ctx = `seed=0xce030001 tag=chain-evm-settlement iter=${i}`;
    const isRelease = i % 2 === 0;
    const state = isRelease ? 'released' : 'refunded';
    const txHash = `0x${randHex(rng, 64)}`;
    const txData = `0x${CANONICAL_SELECTOR}${randHex(rng, 64)}`;
    const creditData = `0x${LEGACY_SELECTOR}${randHex(rng, 64)}`;
    const gasUsed = BigInt(randInt(rng, 21_000, 300_000));
    const gasPrice = BigInt(randInt(rng, 1, 500)) * 10n ** 9n;
    const creditVal = BigInt(randInt(rng, 0, 10_000_000));
    const thirdParty = randNonZeroAddress(rng);

    let fx;
    let incHeight;
    let incHash;
    let incTime;
    let obsAnchor;
    let prevAnchor;
    fx = makeFixture(rng, {
      layout: 'canonical-get-trade-v1',
      supplyLayoutMap: true,
      overrides: {
        handle: (input, { finalized }) => {
          if (input.method === 'eth_call' && input.params[0].data === creditData) {
            return `0x${wordFromBigInt(creditVal)}`;
          }
          if (input.method === 'eth_getTransactionReceipt') {
            return {
              transactionHash: txHash,
              transactionIndex: '0x2',
              blockHash: incHash,
              blockNumber: hexQty(incHeight),
              from: isRelease ? fx.expected.seller : thirdParty,
              to: fx.contract,
              status: '0x1',
              gasUsed: hexQty(gasUsed),
              effectiveGasPrice: hexQty(gasPrice),
              logs: [
                // Unrelated contract log at logIndex 0 (must be skipped cleanly).
                {
                  address: randNonZeroAddress(rng),
                  topics: [`0x${'1'.repeat(64)}`],
                  data: `0x${'0'.repeat(128)}`,
                  logIndex: '0x0',
                  removed: false,
                  transactionHash: txHash,
                  blockHash: incHash,
                  blockNumber: hexQty(incHeight),
                  transactionIndex: '0x2',
                },
                // Escrow log at logIndex 3.
                {
                  address: fx.contract,
                  topics: [`0x${'2'.repeat(64)}`, `0x${fx.binding.tradeId}`],
                  data: `0x${'a'.repeat(128)}`,
                  logIndex: '0x3',
                  removed: false,
                  transactionHash: txHash,
                  blockHash: incHash,
                  blockNumber: hexQty(incHeight),
                  transactionIndex: '0x2',
                },
              ],
            };
          }
          if (input.method === 'eth_getTransactionByHash') {
            return {
              hash: txHash,
              from: isRelease ? fx.expected.seller : thirdParty,
              to: fx.contract,
              blockHash: incHash,
              blockNumber: hexQty(incHeight),
              transactionIndex: '0x2',
              chainId: hexQty(fx.chainId),
              nonce: '0x7',
              input: txData,
              value: '0x0',
              gas: hexQty(gasUsed + 10_000n),
              gasPrice: hexQty(gasPrice),
            };
          }
          if (input.method === 'eth_getBlockByNumber') {
            if (input.params[0] === hexQty(incHeight) && incHeight !== BigInt(finalized.number)) {
              return { number: hexQty(incHeight), hash: incHash, timestamp: hexQty(incTime) };
            }
            if (obsAnchor && input.params[0] === hexQty(obsAnchor.height) && obsAnchor.height !== fx.finHeight.toString()) {
              return { number: hexQty(obsAnchor.height), hash: obsAnchor.hash, timestamp: hexQty(obsAnchor.timestampSeconds) };
            }
          }
          return undefined;
        },
      },
    });
    try {
      fx.setEscrowState(isRelease ? 2 : 3, 'canonical-get-trade-v1');
      // Place expiry exact boundary: release requires canonical.timestamp < expiry; refund requires canonical.timestamp >= expiry!
      incHeight = fx.finHeight - 2n;
      incHash = `0x${randHex(rng, 64)}`;
      const expiryBig = BigInt(fx.expected.expirySeconds);
      incTime = isRelease ? expiryBig - 1n : expiryBig; // exact boundary: expiry-1 for release, exact expiry for refund!
      // Ensure head timestamp >= observed >= incTime!
      const headTimeBig = incTime + 100n;
      fx.finalized.timestamp = hexQty(headTimeBig);
      obsAnchor = { height: (fx.finHeight - 1n).toString(), hash: `0x${randHex(rng, 64)}`, timestampSeconds: (incTime + 50n).toString(), codeKeccak256: fx.codeKeccak256 };
      prevAnchor = { height: fx.finHeight.toString(), hash: fx.finHash, timestampSeconds: headTimeBig.toString(), codeKeccak256: fx.codeKeccak256 };

      const res = await fx.reader.settlement(fx.binding, fx.expected, {
        state,
        hash: txHash,
        observed: obsAnchor,
        previous: prevAnchor,
        to: fx.contract,
        data: txData,
        creditData,
      });
      assert.equal(res.ok, true, `${ctx} settlement ok`);
      assertDeepFrozen(res.value, `${ctx} settlement frozen`);
      assert.equal(res.value.feeWei, (gasUsed * gasPrice).toString(), `${ctx} exact feeWei`);
      assert.equal(res.value.aggregateCredit, creditVal.toString(), `${ctx} exact aggregateCredit`);
      assert.equal(res.value.payer, isRelease ? fx.expected.seller : thirdParty, `${ctx} exact payer`);
      assert.equal(res.value.logs.length, 1, `${ctx} only escrow logs returned`);

      // Flip deadline polarity by 1 second: release at exact expiry, refund at expiry-1 -> MUST fail INTEGRITY_FAILURE!
      incTime = isRelease ? expiryBig : expiryBig - 1n;
      assertFailed(
        await fx.reader.settlement(fx.binding, fx.expected, {
          state,
          hash: txHash,
          observed: obsAnchor,
          previous: prevAnchor,
          to: fx.contract,
          data: txData,
          creditData,
        }),
        'INTEGRITY_FAILURE',
        `${ctx} violated deadline polarity`,
      );
    } finally {
      fx.reader.dispose();
    }
  }

  // Exact concurrency cap MAX_RPC_READS === 4, slot release on abort, timeout -> TIMEOUT, dispose() -> CANCELLED.
  const ctxLife = 'seed=0xce0300ff tag=chain-evm-lifecycle';
  assert.equal(MAX_RPC_READS, 4, `${ctxLife} MAX_RPC_READS=4`);
  let rpcDispatches = 0;
  const hangFx = makeFixture(rng, {
    overrides: {
      readerOptions: { timeoutMs: 5_000 },
      handle: input => {
        rpcDispatches++;
        return new Promise((_resolve, reject) => {
          input.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    },
  });
  try {
    const controllers = Array.from({ length: MAX_RPC_READS }, () => new AbortController());
    const inFlight = controllers.map(ac => hangFx.reader.validateLive('net-evm', 'escrow-v1', ac.signal));
    await new Promise(r => setTimeout(r, 0));
    assert.equal(rpcDispatches, MAX_RPC_READS, `${ctxLife} exactly 4 RPC dispatches admitted`);
    // 5th concurrent read MUST immediately fail LIMIT_EXCEEDED without dispatching to RPC!
    assertFailed(await hangFx.reader.validateLive('net-evm', 'escrow-v1'), 'LIMIT_EXCEEDED', `${ctxLife} 5th concurrent read`);
    assert.equal(rpcDispatches, MAX_RPC_READS, `${ctxLife} 5th read did not reach RPC`);
    // Abort 1st read -> CANCELLED; after physical cleanup releases its slot, a replacement read enters cleanly.
    controllers[0].abort();
    assertFailed(await inFlight[0], 'CANCELLED', `${ctxLife} aborted slot 0`);
    await new Promise(r => setTimeout(r, 0));
    const replacementAc = new AbortController();
    const replacement = hangFx.reader.validateLive('net-evm', 'escrow-v1', replacementAc.signal);
    await new Promise(r => setTimeout(r, 0));
    assert.equal(rpcDispatches, MAX_RPC_READS + 1, `${ctxLife} replacement read admitted to RPC after slot freed`);
    // dispose() cancels all active reads and refuses subsequent reads with CANCELLED.
    hangFx.reader.dispose();
    for (const p of [...inFlight.slice(1), replacement]) {
      assertFailed(await p, 'CANCELLED', `${ctxLife} dispose cancels in-flight`);
    }
    assertFailed(await hangFx.reader.validateLive('net-evm', 'escrow-v1'), 'CANCELLED', `${ctxLife} post-dispose refused`);
  } finally {
    hangFx.reader.dispose();
  }

  // Timeout enforcement (short timeoutMs=15 on hanging RPC -> TIMEOUT).
  const timeoutFx = makeFixture(rng, {
    overrides: {
      readerOptions: { timeoutMs: 15 },
      handle: () => new Promise(() => {}),
    },
  });
  try {
    assertFailed(await timeoutFx.reader.validateLive('net-evm', 'escrow-v1'), 'TIMEOUT', `${ctxLife} timeout -> TIMEOUT`);
  } finally {
    timeoutFx.reader.dispose();
  }
});
