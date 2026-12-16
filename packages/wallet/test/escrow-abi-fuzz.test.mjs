import test from 'node:test';
import assert from 'node:assert/strict';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import {
  ERROR_SIGNATURES,
  EVENT_SIGNATURES,
  EvmEscrowError,
  FUNCTION_SIGNATURES,
  buildChainObservation,
  buildErc20Approve,
  buildFundNative,
  buildFundToken,
  buildPendingWithdrawals,
  buildRefund,
  buildRelease,
  buildTradeIdOf,
  buildWithdraw,
  decodeEscrowLog,
  decodeEscrowRevert,
  decodeTrade,
  selectorOf,
  stateFromLogs,
  topicOf,
  tradeMatchesTerms,
} from '../src/evm-escrow.ts';
import {
  EvmTermsError,
  addressWord,
  bytes32Word,
  domainSeparator,
  evmTermsHash,
  keccak256,
  tradeTermsStructHash,
  uintWord,
  verifyEoaAcceptance,
  verifyEoaSignature,
} from '../src/evm-terms.ts';

const U8_MAX = 255n;
const U64_MAX = (1n << 64n) - 1n;
const U256_MAX = (1n << 256n) - 1n;
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const utf8 = new TextEncoder();
const utf8Fatal = new TextDecoder('utf-8', { fatal: true });

const TOPICS = Object.fromEntries(
  Object.entries(EVENT_SIGNATURES).map(([k, sig]) => [k, `0x${topicOf(sig)}`]),
);
const PENDING_WITHDRAWALS_SELECTOR = selectorOf(FUNCTION_SIGNATURES.pendingWithdrawals);

function createPrng(seed) {
  let state = seed >>> 0;
  const nextU32 = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const nextInt = (min, max) => min + (nextU32() % (max - min + 1));
  const pick = list => list[nextU32() % list.length];
  const bytes = length => {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i += 4) {
      const w = nextU32();
      out[i] = w & 0xff;
      if (i + 1 < length) out[i + 1] = (w >>> 8) & 0xff;
      if (i + 2 < length) out[i + 2] = (w >>> 16) & 0xff;
      if (i + 3 < length) out[i + 3] = (w >>> 24) & 0xff;
    }
    return out;
  };
  const hex = byteLen => Buffer.from(bytes(byteLen)).toString('hex');
  const nonzeroAddress = () => {
    const b = bytes(20);
    if (b.every(v => v === 0)) b[19] = 1;
    return `0x${Buffer.from(b).toString('hex')}`;
  };
  const bigUint = max => {
    const mode = nextInt(0, 6);
    if (mode === 0) return 0n;
    if (mode === 1) return 1n;
    if (mode === 2) return max;
    if (mode === 3) return max - 1n;
    const chunks = Math.ceil(max.toString(2).length / 32);
    let value = 0n;
    for (let i = 0; i < chunks; i++) value = (value << 32n) | BigInt(nextU32());
    return value % (max + 1n);
  };
  return { nextU32, nextInt, pick, bytes, hex, nonzeroAddress, bigUint };
}

const wordHex = value => BigInt(value).toString(16).padStart(64, '0');
const addrTopic = addr => `0x${'0'.repeat(24)}${addr.slice(2)}`;
const addrWordHex = addr => `${'0'.repeat(24)}${addr.slice(2)}`;
const toHex = bytes => Buffer.from(bytes).toString('hex');

function randomId(rng, maxLen = 64) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-';
  const len = rng.nextInt(1, maxLen);
  let out = chars[rng.nextInt(0, 61)];
  for (let i = 1; i < len; i++) {
    const next = chars[rng.nextInt(0, chars.length - 1)];
    out += out.endsWith('.') && next === '.' ? 'a' : next;
  }
  return out;
}

function makeDistinctAddresses(rng, count) {
  const out = [];
  const seen = new Set([ZERO_ADDRESS]);
  while (out.length < count) {
    const a = rng.nonzeroAddress();
    if (!seen.has(a)) {
      seen.add(a);
      out.push(a);
    }
  }
  return out;
}

/** Independent ABI tuple decoder for TradeTerms calldata (excluding 4-byte selector). */
function decodeTradeTupleCalldata(dataHex) {
  const body = dataHex.slice(10);
  assert.equal(body.length % 64, 0);
  const w = idx => body.slice(idx * 64, idx * 64 + 64);
  const u = idx => BigInt(`0x${w(idx)}`);
  assert.equal(u(0), 32n);
  const t = idx => w(1 + idx);
  const tu = idx => BigInt(`0x${t(idx)}`);
  const readStr = byteOffset => {
    const wordStart = 1 + Number(byteOffset / 32n);
    const byteLen = Number(BigInt(`0x${w(wordStart)}`));
    const paddedWords = Math.ceil(byteLen / 32);
    const rawHex = Array.from({ length: paddedWords }, (_, k) => w(wordStart + 1 + k)).join('');
    const bytes = Uint8Array.from(rawHex.slice(0, byteLen * 2).match(/../g) ?? [], p => parseInt(p, 16));
    return utf8Fatal.decode(bytes);
  };
  return {
    orderId: t(0),
    revision: tu(1).toString(),
    networkId: readStr(tu(2)),
    deploymentId: readStr(tu(3)),
    seller: `0x${t(4).slice(24)}`,
    buyer: `0x${t(5).slice(24)}`,
    assetKind: tu(6) === 0n ? 'native' : 'erc20',
    asset: `0x${t(7).slice(24)}`,
    amountBaseUnits: tu(8).toString(),
    privateAgreementHash: t(9),
    capabilitiesHash: t(10),
    sellerNonce: t(11),
    acceptBeforeSeconds: tu(12).toString(),
    escrowExpirySeconds: tu(13).toString(),
  };
}

test('fuzz: topicOf, selectorOf, and evm-terms word/EIP-712 boundary invariants', () => {
  const rng = createPrng(0xe712);

  const eventTopics = Object.values(EVENT_SIGNATURES).map(topicOf);
  assert.equal(new Set(eventTopics).size, Object.keys(EVENT_SIGNATURES).length);
  for (const t of eventTopics) assert.match(t, /^[0-9a-f]{64}$/);
  const fnSelectors = Object.values(FUNCTION_SIGNATURES).map(selectorOf);
  assert.equal(new Set(fnSelectors).size, Object.keys(FUNCTION_SIGNATURES).length);
  for (const s of fnSelectors) assert.match(s, /^[0-9a-f]{8}$/);

  for (let i = 0; i < 256; i++) {
    const max = i % 3 === 0 ? U8_MAX : i % 3 === 1 ? U64_MAX : U256_MAX;
    const v = rng.bigUint(max);
    const word = uintWord(v, max);
    assert.equal(word.byteLength, 32);
    assert.equal(BigInt(`0x${toHex(word)}`), v);
    assert.throws(() => uintWord(-1n, max), EvmTermsError);
    assert.throws(() => uintWord(max + 1n, max), EvmTermsError);

    const addr = rng.nonzeroAddress();
    const aWord = addressWord(addr, false);
    assert.equal(aWord.slice(0, 12).every(b => b === 0), true);
    assert.equal(`0x${toHex(aWord.subarray(12))}`, addr);
    assert.throws(() => addressWord(ZERO_ADDRESS, false), EvmTermsError);
    assert.equal(addressWord(ZERO_ADDRESS, true).every(b => b === 0), true);
    assert.throws(() => addressWord(addr.toUpperCase(), false), EvmTermsError);
    assert.throws(() => addressWord(addr.slice(2), false), EvmTermsError);

    const h = rng.hex(32);
    assert.equal(toHex(bytes32Word(h)), h);
    assert.throws(() => bytes32Word(`0x${h}`), EvmTermsError);
    assert.throws(() => bytes32Word(h.toUpperCase()), EvmTermsError);
  }
});

test('fuzz: TradeTerms ABI tuple encode/decode consistency, tradeId pinning, and hostile snapshot traps', () => {
  const rng = createPrng(0x7ab1e);
  let trapReads = 0;
  for (let i = 0; i < 16; i++) {
    const [verifyingContract, seller, buyer, token] = makeDistinctAddresses(rng, 4);
    const domain = {
      chainId: (rng.bigUint(U256_MAX - 1n) + 1n).toString(),
      verifyingContract,
    };
    const isNative = i % 2 === 0;
    const terms = {
      orderId: rng.hex(32),
      revision: (rng.bigUint(U64_MAX - 1n) + 1n).toString(),
      networkId: randomId(rng, 48),
      deploymentId: randomId(rng, 48),
      seller,
      buyer,
      assetKind: isNative ? 'native' : 'erc20',
      asset: isNative ? ZERO_ADDRESS : token,
      amountBaseUnits: (rng.bigUint(U256_MAX - 1n) + 1n).toString(),
      privateAgreementHash: rng.hex(32),
      capabilitiesHash: rng.hex(32),
      sellerNonce: rng.hex(32),
      acceptBeforeSeconds: rng.bigUint(U64_MAX).toString(),
      escrowExpirySeconds: rng.bigUint(U64_MAX).toString(),
    };

    const call = isNative ? buildFundNative(domain, terms) : buildFundToken(domain, terms);
    assert.equal(call.to, verifyingContract);
    assert.equal(call.value, isNative ? terms.amountBaseUnits : '0');
    assert.deepEqual(decodeTradeTupleCalldata(call.data), terms);
    assert.equal(buildTradeIdOf(domain, terms).data.slice(10), call.data.slice(10));
    assert.equal(call.tradeId, evmTermsHash(domain, terms));
    assert.notEqual(domainSeparator(domain), domainSeparator({ ...domain, chainId: domain.chainId === '1' ? '2' : '1' }));

    const swapped = { ...terms, seller: buyer, buyer: seller };
    assert.notEqual(evmTermsHash(domain, swapped), call.tradeId);

    assert.throws(
      () => (isNative ? buildFundNative : buildFundToken)(domain, { ...terms, buyer: verifyingContract }),
      err => err instanceof EvmEscrowError && err.code === 'INVALID_INPUT',
    );
    assert.throws(() => tradeTermsStructHash({ ...terms, amountBaseUnits: (U256_MAX + 1n).toString() }), EvmTermsError);
    assert.throws(() => tradeTermsStructHash({ ...terms, revision: (U64_MAX + 1n).toString() }), EvmTermsError);

    const hostile = { ...terms };
    Object.defineProperty(hostile, 'amountBaseUnits', {
      enumerable: true,
      get() {
        trapReads++;
        return '1';
      },
    });
    assert.throws(() => tradeTermsStructHash(hostile), EvmTermsError);
  }
  assert.equal(trapReads, 0);
});

test('fuzz: verifyEoaAcceptance & EIP-2 low-s malleability rejection across random secp256k1 keys', () => {
  const rng = createPrng(0x5ec9256);
  const sign = (privKey, digestHex) => {
    const raw = secp256k1.sign(Uint8Array.from(digestHex.match(/../g), p => parseInt(p, 16)), privKey, {
      prehash: false,
      format: 'recovered',
      lowS: true,
    });
    return Uint8Array.from([...raw.subarray(1), raw[0] + 27]);
  };
  const addrOf = privKey => `0x${toHex(keccak256(secp256k1.getPublicKey(privKey, false).subarray(1)).subarray(12))}`;

  for (let i = 0; i < 2; i++) {
    const sellerKey = keccak256(utf8.encode(`seller-${i}-${rng.nextU32()}`));
    const buyerKey = keccak256(utf8.encode(`buyer-${i}-${rng.nextU32()}`));
    const seller = addrOf(sellerKey);
    const buyer = addrOf(buyerKey);
    const domain = { chainId: String(rng.nextInt(1, 100_000)), verifyingContract: rng.nonzeroAddress() };
    const terms = {
      orderId: rng.hex(32),
      revision: '1',
      networkId: 'local-evm',
      deploymentId: 'escrow-local-v1',
      seller,
      buyer,
      assetKind: 'native',
      asset: ZERO_ADDRESS,
      amountBaseUnits: (rng.bigUint(U256_MAX - 1n) + 1n).toString(),
      privateAgreementHash: rng.hex(32),
      capabilitiesHash: rng.hex(32),
      sellerNonce: rng.hex(32),
      acceptBeforeSeconds: '1000',
      escrowExpirySeconds: '5000',
    };
    const digest = evmTermsHash(domain, terms);
    const sellerSig = sign(sellerKey, digest);
    const buyerSig = sign(buyerKey, digest);

    assert.equal(verifyEoaAcceptance(domain, terms, 'seller', sellerSig), true);
    assert.equal(verifyEoaAcceptance(domain, terms, 'buyer', buyerSig), true);
    assert.equal(verifyEoaAcceptance(domain, terms, 'buyer', sellerSig), false);
    assert.equal(verifyEoaAcceptance(domain, { ...terms, amountBaseUnits: '999999' }, 'seller', sellerSig), false);

    const sVal = BigInt(`0x${toHex(sellerSig.subarray(32, 64))}`);
    const highS = SECP256K1_N - sVal;
    const malleated = sellerSig.slice();
    malleated.set(Uint8Array.from(highS.toString(16).padStart(64, '0').match(/../g), p => parseInt(p, 16)), 32);
    malleated[64] = sellerSig[64] === 27 ? 28 : 27;
    assert.throws(() => verifyEoaSignature(digest, malleated, seller), EvmTermsError);
    assert.throws(() => verifyEoaSignature(digest, sellerSig.subarray(0, 64), seller), EvmTermsError);
  }
});

test('fuzz: decodeEscrowLog, decodeTrade, decodeEscrowRevert, and malformed/truncated/oversized hex rejection', () => {
  const rng = createPrng(0xdec0de);
  const corrupt = fn => assert.throws(fn, err => err instanceof EvmEscrowError && err.code === 'INTEGRITY_FAILURE');

  for (let i = 0; i < 48; i++) {
    const [escrow, seller, buyer, caller, tokenAddr] = makeDistinctAddresses(rng, 5);
    const tradeId = rng.hex(32);
    const token = i % 2 === 0 ? ZERO_ADDRESS : tokenAddr;
    const amount = (rng.bigUint(U256_MAX - 1n) + 1n).toString();
    const deadline = rng.bigUint(U64_MAX).toString();

    const kind = rng.pick(['Funded', 'Released', 'Refunded', 'PayoutDeferred', 'Withdrawn']);
    let rawLog;
    let expected;
    if (kind === 'Funded') {
      rawLog = {
        address: i % 5 === 0 ? escrow.toUpperCase().replace('0X', '0x') : escrow,
        topics: [TOPICS.Funded, `0x${tradeId}`, addrTopic(seller), addrTopic(buyer)],
        data: `0x${addrWordHex(token)}${wordHex(amount)}${wordHex(deadline)}`,
      };
      expected = { kind, tradeId, seller, buyer, token, amount, deadline };
    } else if (kind === 'Released') {
      rawLog = {
        address: escrow,
        topics: [TOPICS.Released, `0x${tradeId}`, addrTopic(buyer)],
        data: `0x${addrWordHex(token)}${wordHex(amount)}`,
      };
      expected = { kind, tradeId, buyer, token, amount };
    } else if (kind === 'Refunded') {
      rawLog = {
        address: escrow,
        topics: [TOPICS.Refunded, `0x${tradeId}`, addrTopic(seller), addrTopic(caller)],
        data: `0x${addrWordHex(token)}${wordHex(amount)}`,
      };
      expected = { kind, tradeId, seller, caller, token, amount };
    } else if (kind === 'PayoutDeferred') {
      rawLog = {
        address: escrow,
        topics: [TOPICS.PayoutDeferred, `0x${tradeId}`, addrTopic(buyer)],
        data: `0x${addrWordHex(token)}${wordHex(amount)}`,
      };
      expected = { kind, tradeId, recipient: buyer, token, amount };
    } else {
      rawLog = {
        address: escrow,
        topics: [TOPICS.Withdrawn, addrTopic(buyer), addrTopic(caller)],
        data: `0x${addrWordHex(token)}${wordHex(amount)}`,
      };
      expected = { kind, recipient: buyer, caller, token, amount };
    }
    assert.deepEqual({ ...decodeEscrowLog(escrow, rawLog) }, expected);

    corrupt(() => decodeEscrowLog(escrow, { ...rawLog, address: caller }));
    corrupt(() => decodeEscrowLog(escrow, { ...rawLog, topics: [`0x${rng.hex(32)}`, ...rawLog.topics.slice(1)] }));
    corrupt(() => decodeEscrowLog(escrow, { ...rawLog, topics: rawLog.topics.slice(0, -1) }));
    corrupt(() => decodeEscrowLog(escrow, { ...rawLog, data: rawLog.data.slice(0, -2) }));
    corrupt(() => decodeEscrowLog(escrow, { ...rawLog, data: `${rawLog.data}0` }));
    corrupt(() => decodeEscrowLog(escrow, { ...rawLog, data: `0x${'ff'.repeat(12)}${rawLog.data.slice(26)}` }));
    if (kind === 'Funded') {
      const badDeadline = `0x${addrWordHex(token)}${wordHex(amount)}${wordHex(U64_MAX + 1n)}`;
      corrupt(() => decodeEscrowLog(escrow, { ...rawLog, data: badDeadline }));
    }

    const stateIdx = rng.nextInt(0, 3);
    const stateName = ['absent', 'funded', 'released', 'refunded'][stateIdx];
    const tradeHex = stateIdx === 0
      ? `0x${'00'.repeat(192)}`
      : `0x${addrWordHex(seller)}${wordHex(deadline)}${wordHex(stateIdx)}${addrWordHex(buyer)}${addrWordHex(token)}${wordHex(amount)}`;
    const decodedTrade = decodeTrade(tradeHex);
    assert.equal(decodedTrade.state, stateName);
    if (stateIdx !== 0) {
      assert.deepEqual(
        { ...decodedTrade },
        { state: stateName, seller, buyer, token, amount, deadline },
      );
      const terms = {
        orderId: rng.hex(32),
        revision: '1',
        networkId: 'local-evm',
        deploymentId: 'escrow-local-v1',
        seller,
        buyer,
        assetKind: token === ZERO_ADDRESS ? 'native' : 'erc20',
        asset: token,
        amountBaseUnits: amount,
        privateAgreementHash: rng.hex(32),
        capabilitiesHash: rng.hex(32),
        sellerNonce: rng.hex(32),
        acceptBeforeSeconds: '0',
        escrowExpirySeconds: deadline,
      };
      assert.equal(tradeMatchesTerms(decodedTrade, terms), true);
      assert.equal(tradeMatchesTerms({ ...decodedTrade, buyer: caller }, terms), false);
    }
    corrupt(() => decodeTrade(tradeHex.slice(0, -2)));
    corrupt(() => decodeTrade(`${tradeHex}00`));
    corrupt(() => decodeTrade(`0x${addrWordHex(seller)}${wordHex(U64_MAX + 1n)}${wordHex(1)}${addrWordHex(buyer)}${addrWordHex(token)}${wordHex(amount)}`));
  }

  corrupt(() => decodeTrade(`0x${'00'.repeat(65_537)}`));
  corrupt(() => decodeEscrowRevert(`0x${'00'.repeat(65_537)}`));

  const errorEntries = Object.entries(ERROR_SIGNATURES).map(([name, sig]) => [
    name,
    selectorOf(sig),
    sig.slice(sig.indexOf('(') + 1, -1).split(',').filter(Boolean),
  ]);
  for (let i = 0; i < 40; i++) {
    const [name, selector, argList] = errorEntries[i % errorEntries.length];
    const words = [];
    const expectedArgs = [];
    for (const type of argList) {
      if (type === 'address') {
        const a = rng.nonzeroAddress();
        words.push(addrWordHex(a));
        expectedArgs.push(a);
      } else if (type === 'bytes32') {
        const b = rng.hex(32);
        words.push(b);
        expectedArgs.push(b);
      } else if (type === 'uint8') {
        const n = rng.bigUint(U8_MAX);
        words.push(wordHex(n));
        expectedArgs.push(n.toString());
      } else if (type === 'uint64') {
        const n = rng.bigUint(U64_MAX);
        words.push(wordHex(n));
        expectedArgs.push(n.toString());
      } else {
        const n = rng.bigUint(U256_MAX);
        words.push(wordHex(n));
        expectedArgs.push(n.toString());
      }
    }
    const decoded = decodeEscrowRevert(`0x${selector}${words.join('')}`);
    assert.equal(decoded.name, name);
    assert.deepEqual([...decoded.args], expectedArgs);
  }
});

test('fuzz: buildPendingWithdrawals zero-address & conservation invariants across multi-token/multi-recipient synthetic log sequences', () => {
  const rng = createPrng(0xba1a4ce);
  const corrupt = fn => assert.throws(fn, err => err instanceof EvmEscrowError && err.code === 'INTEGRITY_FAILURE');
  const badInput = fn => assert.throws(fn, err => err instanceof EvmEscrowError && err.code === 'INVALID_INPUT');

  for (let trial = 0; trial < 12; trial++) {
    const [escrow, recipientA, recipientB, recipientC, token1, token2] = makeDistinctAddresses(rng, 6);
    const recipients = [recipientA, recipientB, recipientC];
    const tokens = [ZERO_ADDRESS, token1, token2];

    badInput(() => buildPendingWithdrawals(ZERO_ADDRESS, recipientA, ZERO_ADDRESS));
    badInput(() => buildPendingWithdrawals(escrow, ZERO_ADDRESS, ZERO_ADDRESS));
    badInput(() => buildPendingWithdrawals(escrow, ZERO_ADDRESS, token1));
    badInput(() => buildPendingWithdrawals(escrow, recipientA.toUpperCase().replace('0X', '0x'), token1));

    for (const r of recipients) {
      const nativeCall = buildPendingWithdrawals(escrow, r, ZERO_ADDRESS);
      assert.equal(nativeCall.to, escrow);
      assert.equal(nativeCall.value, '0');
      assert.equal(Object.isFrozen(nativeCall), true);
      assert.equal(
        nativeCall.data,
        `0x${PENDING_WITHDRAWALS_SELECTOR}${addrWordHex(r)}${'0'.repeat(64)}`,
      );
      for (const tok of [token1, token2]) {
        const tokenCall = buildPendingWithdrawals(escrow, r, tok);
        assert.notEqual(tokenCall.data, nativeCall.data);
        assert.equal(
          tokenCall.data,
          `0x${PENDING_WITHDRAWALS_SELECTOR}${addrWordHex(r)}${addrWordHex(tok)}`,
        );
      }
    }

    const pending = new Map();
    const keyOf = (r, t) => `${r}:${t}`;
    let totalCredited = 0n;
    let totalWithdrawn = 0n;
    const logs = [];
    const tradeStates = new Map();

    const tradeCount = rng.nextInt(2, 4);
    for (let tIdx = 0; tIdx < tradeCount; tIdx++) {
      const tradeId = rng.hex(32);
      const seller = rng.pick(recipients);
      const buyer = rng.pick(recipients.filter(r => r !== seller));
      const token = rng.pick(tokens);
      const amount = rng.bigUint(10n ** 24n) + 1n;
      const deadline = BigInt(1_700_000_000 + rng.nextInt(1800, 100_000));

      logs.push({
        address: escrow,
        topics: [TOPICS.Funded, `0x${tradeId}`, addrTopic(seller), addrTopic(buyer)],
        data: `0x${addrWordHex(token)}${wordHex(amount)}${wordHex(deadline)}`,
      });
      const release = rng.nextInt(0, 1) === 0;
      const recipient = release ? buyer : seller;
      if (release) {
        logs.push({
          address: escrow,
          topics: [TOPICS.Released, `0x${tradeId}`, addrTopic(buyer)],
          data: `0x${addrWordHex(token)}${wordHex(amount)}`,
        });
        tradeStates.set(tradeId, { state: 'released', seller, buyer, token, amount, deadline });
      } else {
        logs.push({
          address: escrow,
          topics: [TOPICS.Refunded, `0x${tradeId}`, addrTopic(seller), addrTopic(recipientC)],
          data: `0x${addrWordHex(token)}${wordHex(amount)}`,
        });
        tradeStates.set(tradeId, { state: 'refunded', seller, buyer, token, amount, deadline });
      }

      if (rng.nextInt(0, 1) === 1) {
        logs.push({
          address: escrow,
          topics: [TOPICS.PayoutDeferred, `0x${tradeId}`, addrTopic(recipient)],
          data: `0x${addrWordHex(token)}${wordHex(amount)}`,
        });
        const k = keyOf(recipient, token);
        pending.set(k, (pending.get(k) ?? 0n) + amount);
        totalCredited += amount;

        if (rng.nextInt(0, 1) === 1) {
          const cur = pending.get(k) ?? 0n;
          const withdrawAmt = rng.nextInt(0, 1) === 0 ? cur : (cur / 2n || cur);
          if (withdrawAmt > 0n) {
            logs.push({
              address: escrow,
              topics: [TOPICS.Withdrawn, addrTopic(recipient), addrTopic(recipientC)],
              data: `0x${addrWordHex(token)}${wordHex(withdrawAmt)}`,
            });
            pending.set(k, cur - withdrawAmt);
            totalWithdrawn += withdrawAmt;
          }
        }
      }
    }

    const replayedPending = new Map();
    let replayedCredited = 0n;
    let replayedWithdrawn = 0n;
    for (const rawLog of logs) {
      const ev = decodeEscrowLog(escrow, rawLog);
      if (ev.kind === 'PayoutDeferred') {
        const amt = BigInt(ev.amount);
        const k = keyOf(ev.recipient, ev.token);
        replayedPending.set(k, (replayedPending.get(k) ?? 0n) + amt);
        replayedCredited += amt;
      } else if (ev.kind === 'Withdrawn') {
        const amt = BigInt(ev.amount);
        const k = keyOf(ev.recipient, ev.token);
        const next = (replayedPending.get(k) ?? 0n) - amt;
        assert.ok(next >= 0n, 'withdrawn amount must never exceed credited pending balance');
        replayedPending.set(k, next);
        replayedWithdrawn += amt;
      }
    }
    assert.equal(replayedCredited, totalCredited);
    assert.equal(replayedWithdrawn, totalWithdrawn);
    const totalRemaining = [...replayedPending.values()].reduce((acc, v) => acc + v, 0n);
    assert.equal(replayedCredited - replayedWithdrawn, totalRemaining);
    assert.deepEqual(replayedPending, pending);

    for (const [key, bal] of replayedPending.entries()) {
      const [r, tok] = key.split(':');
      const query = buildPendingWithdrawals(escrow, r, tok);
      assert.equal(query.to, escrow);
      assert.equal(query.data.endsWith(addrWordHex(tok)), true);
      if (bal > 0n) {
        const wd = buildWithdraw(escrow, r, tok);
        assert.equal(wd.to, escrow);
        assert.equal(wd.value, '0');
      }
    }

    const [firstTradeId, info] = tradeStates.entries().next().value;
    assert.equal(stateFromLogs(escrow, firstTradeId, logs), info.state);
    const stateNum = info.state === 'released' ? 2 : 3;
    const getTradeReturn = `0x${addrWordHex(info.seller)}${wordHex(info.deadline)}${wordHex(stateNum)}${addrWordHex(info.buyer)}${addrWordHex(info.token)}${wordHex(info.amount)}`;
    const obs = buildChainObservation(escrow, {
      binding: { chain: 'evm', networkId: 'local-evm', deploymentId: 'escrow-local-v1', tradeId: firstTradeId },
      generation: 1,
      requestSequence: 1,
      getTradeReturn,
      logs,
      anchor: { height: '10', hash: `0x${rng.hex(32)}` },
      finality: 'finalized',
      observedAt: 1000,
    });
    assert.equal(obs.state, info.state);
    corrupt(() => stateFromLogs(escrow, firstTradeId, [...logs].reverse()));
  }

  const [escrow, , token] = makeDistinctAddresses(rng, 3);
  const tid = rng.hex(32);
  assert.equal(buildRelease(escrow, tid).value, '0');
  assert.equal(buildRefund(escrow, tid).value, '0');
  assert.equal(buildErc20Approve(token, escrow, U256_MAX.toString()).to, token);
  badInput(() => buildErc20Approve(token, escrow, (U256_MAX + 1n).toString()));
});
