import test from 'node:test';
import assert from 'node:assert/strict';
import { ed25519 } from '@noble/curves/ed25519.js';
import { projectNativeFundingReview } from '../src/funding-review.ts';
import { buildFundNative, buildFundSpl } from '../src/instructions.ts';
import { compileLegacyMessage, encodeBase64, encodeTransaction, unsignedTransaction } from '../src/message.ts';
import {
  decodeFundSplMessage, decodeUnsignedFundSplTransaction, formatSplBaseUnits, projectSplFundingReview,
  splMintObservationFromRaw, splSourceObservationFromAccount,
} from '../src/spl-funding-review.ts';
import { connected, SELLER, setupClient } from './lifecycle-support.mjs';
import {
  ata, error, key, MINT, mintBytes, ok, SPL_2022_PROGRAM, SPL_PROGRAM, SYSTEM, tokenBytes, WSOL, WSOL_2022,
} from './support.mjs';

const failWith = expected => thrown =>
  thrown?.code === expected && thrown?.message === 'Solana read failed.';

const assertDeepFrozen = value => {
  if (value && typeof value === 'object') {
    assert.equal(Object.isFrozen(value), true);
    for (const child of Object.values(value)) assertDeepFrozen(child);
  }
};

async function splFixture(options = {}) {
  const env = setupClient('spl', { ...options, clusterOptions: { absent: true, ...options.clusterOptions } });
  const session = await connected(env, 'seller');
  const fundOpts = options.sellerTokenAccount ? { sellerTokenAccount: options.sellerTokenAccount } : {};
  const handle = ok(await env.client.prepareFunding(env.trade, session, fundOpts));
  const sourceAddress = handle.shape.sellerTokenAccount;
  const mintObs = {
    address: env.terms.mint, tokenProgram: SPL_PROGRAM, decimals: env.trade.asset.decimals,
    freezeAuthority: options.freezeAuthority ?? null, finality: 'finalized',
  };
  const sourceObs = {
    address: sourceAddress, tokenProgram: SPL_PROGRAM, mint: env.terms.mint, owner: env.terms.seller,
    amountBaseUnits: options.sourceBalance ?? '50000000', state: 'initialized', delegated: false,
    native: false, closeAuthority: false, finality: 'finalized',
  };
  const blockhashWindow = {
    currentBlockHeight: String(Number(handle.lastValidBlockHeight) - 100),
    lastValidBlockHeight: handle.lastValidBlockHeight, finality: 'finalized',
  };
  return { ...env, session, handle, mintObs, sourceObs, blockhashWindow };
}

test('SPL funding review projects canonical ATA, vault vs escrow, decimals, and D5 disclosures', async () => {
  const env = await splFixture();
  const review = projectSplFundingReview(env.trade, env.handle, {
    mint: env.mintObs, sourceAccount: env.sourceObs, blockhashWindow: env.blockhashWindow,
  });
  assertDeepFrozen(review);
  assert.equal(review.action, 'fund');
  assert.equal(review.role, 'seller');
  assert.equal(review.expectedEscrowState, 'absent');
  assert.equal(review.effect, 'fund-fixed-spl-escrow-terms');
  assert.equal(review.validation, 'data-consistency-only');
  assert.equal(review.confirmationAuthority, false);
  assert.equal(review.counterpartyAcceptance, 'not-established');
  assert.equal(review.fundingOutcome, 'not-established');

  assert.deepEqual(review.principal, {
    amountBaseUnits: '25000000', formattedAmount: '25.000000', assetId: 'usd6', assetKind: 'spl',
    mint: MINT, tokenProgram: SPL_PROGRAM, decimals: 6,
  });
  assert.equal('symbol' in review.principal, false);
  assert.equal('usdValue' in review.principal, false);

  assert.equal(review.escrow.address, env.trade.escrow.address);
  assert.equal(review.vault.address, env.trade.vault.address);
  assert.notEqual(review.escrow.address, review.vault.address);
  assert.equal(review.vault.authority, env.trade.escrow.address);
  assert.equal(review.vault.distinctFromEscrow, true);
  assert.equal(review.vault.tokenDestination, 'vault-pda');

  const sellerAta = ata(env.terms.seller, MINT);
  const buyerAta = ata(env.terms.buyer, MINT);
  assert.equal(review.fundingSource.address, sellerAta);
  assert.equal(review.fundingSource.canonicalAta, sellerAta);
  assert.equal(review.fundingSource.isCanonicalAta, true);
  assert.equal(review.fundingSource.balanceBaseUnits, '50000000');
  assert.equal(review.fundingSource.formattedBalance, '50.000000');
  assert.equal(review.recipientCanonicalAtas.buyer, buyerAta);
  assert.equal(review.recipientCanonicalAtas.seller, sellerAta);

  assert.deepEqual(review.freezeAuthority, {
    state: 'none', authority: null, permitted: true, riskDisclosure: null,
  });
  assert.equal(review.transaction.blockhashWindowStatus, 'within-window');
  assert.equal(review.transaction.remainingValidBlocks, '100');
  assert.equal(review.transaction.lastValidBlockHeightEvidence, 'finalized-observation');
  assert.equal(review.disclosures.solRequiredForFeesAndRent, true);
  assert.deepEqual(review.disclosures.lockedRentAccounts, ['escrow', 'vault']);
  assert.equal(review.disclosures.payoutDestinationRule, 'original-recipient-canonical-ata');
  assert.equal(review.disclosures.payoutCallerPaysUninitializedAtaRent, true);
  assert.equal(review.disclosures.fundingAuthorityRule, 'finalized-on-chain-only');
  assert.equal(review.disclosures.freezeAuthorityRisk, null);
  assert.deepEqual(review.costs, {
    feeLamports: null, escrowRentLamports: null, vaultRentLamports: null, totalSolDebitLamports: null,
  });
  // Display projection grants zero confirmation authority.
  error(await env.client.confirm(review, env.session), 'UNAUTHORIZED');
  ok(await env.client.cancel(env.handle));
});

test('SPL review flags non-ATA auxiliary seller token account and omits blockhash window when absent', async () => {
  const aux = key('seller-aux-token-account');
  const env = await splFixture({ sellerTokenAccount: aux });
  const review = projectSplFundingReview(env.trade, env.handle, {
    mint: env.mintObs, sourceAccount: env.sourceObs,
  });
  assert.equal(review.fundingSource.address, aux);
  assert.equal(review.fundingSource.canonicalAta, ata(env.terms.seller, MINT));
  assert.equal(review.fundingSource.isCanonicalAta, false);
  assert.equal(review.transaction.blockhashWindowStatus, 'unverified-metadata');
  assert.equal(review.transaction.currentBlockHeight, null);
  assert.equal(review.transaction.remainingValidBlocks, null);
  assert.equal(review.transaction.lastValidBlockHeightEvidence, 'supplied-metadata');
  ok(await env.client.cancel(env.handle));
});

test('freeze authority requires exact matching permit and surfaces plain-language vault-freeze risk', async () => {
  const freezeAuth = key('issuer-freeze-authority');
  const env = await splFixture({
    freezeAuthority: freezeAuth,
    clusterOptions: { world: { mint: { freeze: freezeAuth } } },
    freezeAuthorityPermits: [{ mint: MINT, freezeAuthority: freezeAuth }],
  });
  // Without permit: fails closed with UNSUPPORTED_PROVIDER.
  assert.throws(
    () => projectSplFundingReview(env.trade, env.handle, { mint: env.mintObs, sourceAccount: env.sourceObs }),
    failWith('UNSUPPORTED_PROVIDER'),
  );
  // Wrong freeze authority permit: fails closed.
  assert.throws(
    () => projectSplFundingReview(env.trade, env.handle, {
      mint: env.mintObs, sourceAccount: env.sourceObs,
      freezeAuthorityPermits: [{ mint: MINT, freezeAuthority: key('other-freeze-authority') }],
    }),
    failWith('UNSUPPORTED_PROVIDER'),
  );
  // Exact permit succeeds and surfaces freeze risk disclosure.
  const review = projectSplFundingReview(env.trade, env.handle, {
    mint: env.mintObs, sourceAccount: env.sourceObs,
    freezeAuthorityPermits: [{ mint: MINT, freezeAuthority: freezeAuth }],
  });
  assert.equal(review.freezeAuthority.state, 'present');
  assert.equal(review.freezeAuthority.authority, freezeAuth);
  assert.equal(review.freezeAuthority.permitted, true);
  assert.match(review.freezeAuthority.riskDisclosure, new RegExp(freezeAuth));
  assert.equal(review.disclosures.freezeAuthorityRisk, review.freezeAuthority.riskDisclosure);
  ok(await env.client.cancel(env.handle));
});

test('formatSplBaseUnits formats exact BigInt decimals without floats and rejects bad input', () => {
  assert.equal(formatSplBaseUnits('42', 0), '42');
  assert.equal(formatSplBaseUnits('1', 6), '0.000001');
  assert.equal(formatSplBaseUnits('25000000', 6), '25.000000');
  assert.equal(formatSplBaseUnits('1000000000', 9), '1.000000000');
  assert.equal(formatSplBaseUnits('18446744073709551615', 18), '18.446744073709551615');
  assert.throws(() => formatSplBaseUnits('01', 6), failWith('INVALID_INPUT'));
  assert.throws(() => formatSplBaseUnits('10', -1), failWith('INVALID_INPUT'));
  assert.throws(() => formatSplBaseUnits('10', 19), failWith('INVALID_INPUT'));
});

test('raw mint and source observation decoders enforce finalized Tokenkeg accounts only', () => {
  const freeze = key('mint-freeze');
  const rawMint = splMintObservationFromRaw(MINT, SPL_PROGRAM, mintBytes({ decimals: 6, freeze }), 'finalized');
  assert.deepEqual(rawMint, {
    address: MINT, tokenProgram: SPL_PROGRAM, decimals: 6, freezeAuthority: freeze, finality: 'finalized',
  });
  assert.throws(() => splMintObservationFromRaw(MINT, SPL_2022_PROGRAM, mintBytes(), 'finalized'),
    failWith('UNSUPPORTED_PROVIDER'));
  assert.throws(() => splMintObservationFromRaw(WSOL, SPL_PROGRAM, mintBytes(), 'finalized'),
    failWith('UNSUPPORTED_PROVIDER'));
  assert.throws(() => splMintObservationFromRaw(WSOL_2022, SPL_PROGRAM, mintBytes(), 'finalized'),
    failWith('UNSUPPORTED_PROVIDER'));
  assert.throws(() => splMintObservationFromRaw(MINT, SPL_PROGRAM, mintBytes(), 'confirmed'),
    failWith('INVALID_INPUT'));

  const sellerAta = ata(SELLER.address, MINT);
  const rawBytes = tokenBytes({ mint: MINT, owner: SELLER.address, amount: 30_000_000 });
  const obs = splSourceObservationFromAccount(sellerAta, {
    owner: SPL_PROGRAM, executable: false, lamports: 2_039_280, dataLength: 165, data: rawBytes,
  }, 'finalized');
  assert.equal(obs.address, sellerAta);
  assert.equal(obs.amountBaseUnits, '30000000');
  assert.equal(obs.state, 'initialized');
  assert.equal(obs.delegated, false);
  assert.throws(() => splSourceObservationFromAccount(sellerAta, {
    owner: SPL_2022_PROGRAM, executable: false, lamports: 2_039_280, dataLength: 165, data: rawBytes,
  }, 'finalized'), failWith('UNSUPPORTED_PROVIDER'));
  assert.throws(() => splSourceObservationFromAccount(sellerAta, null, 'finalized'), failWith('INVALID_INPUT'));
});

test('strict native/SPL separation: native trade or fund_native message never passes as SPL and vice versa',
  async () => {
  const nativeEnv = setupClient('native', { clusterOptions: { absent: true } });
  const nativeSession = await connected(nativeEnv, 'seller');
  const nativeHandle = ok(await nativeEnv.client.prepareFunding(nativeEnv.trade, nativeSession));
  const splEnv = await splFixture();

  // Native trade refused by SPL projection.
  assert.throws(
    () => projectSplFundingReview(nativeEnv.trade, nativeHandle, {
      mint: splEnv.mintObs, sourceAccount: splEnv.sourceObs,
    }),
    failWith('INVALID_INPUT'),
  );
  // Real SPL trade refused by native projection.
  assert.throws(() => projectNativeFundingReview(splEnv.trade, splEnv.handle), failWith('INVALID_INPUT'));
  // Native fund_native message bytes spliced into SPL prepared view refused!
  const nativeMsg = compileLegacyMessage(
    nativeEnv.terms.seller, [ok(buildFundNative(nativeEnv.trade))], splEnv.handle.blockhash,
  );
  assert.throws(
    () => projectSplFundingReview(splEnv.trade, { ...splEnv.handle, message: encodeBase64(nativeMsg) }, {
      mint: splEnv.mintObs, sourceAccount: splEnv.sourceObs,
    }),
    failWith('INVALID_INPUT'),
  );
  ok(await nativeEnv.client.cancel(nativeHandle));
  ok(await splEnv.client.cancel(splEnv.handle));
});

test('adversarial mutations on mint, source account, vault routing, and blockhash window all fail closed',
  async () => {
  const env = await splFixture();
  const baseCtx = () => ({
    mint: { ...env.mintObs }, sourceAccount: { ...env.sourceObs }, blockhashWindow: { ...env.blockhashWindow },
  });
  const mutations = [
    ['wrong mint address', c => { c.mint.address = key('other-mint'); }, 'INVALID_INPUT'],
    ['Token-2022 mint program', c => { c.mint.tokenProgram = SPL_2022_PROGRAM; }, 'UNSUPPORTED_PROVIDER'],
    ['wrapped SOL mint', c => { c.mint.address = WSOL; }, 'UNSUPPORTED_PROVIDER'],
    ['wrong decimals', c => { c.mint.decimals = 9; }, 'INVALID_INPUT'],
    ['non-finalized mint', c => { c.mint.finality = 'confirmed'; }, 'INVALID_INPUT'],
    ['Token-2022 source program', c => { c.sourceAccount.tokenProgram = SPL_2022_PROGRAM; }, 'UNSUPPORTED_PROVIDER'],
    ['wrong source mint', c => { c.sourceAccount.mint = key('other-mint'); }, 'INVALID_INPUT'],
    ['wrong source owner', c => { c.sourceAccount.owner = env.terms.buyer; }, 'INVALID_INPUT'],
    ['insufficient balance', c => { c.sourceAccount.amountBaseUnits = '24999999'; }, 'INVALID_INPUT'],
    ['frozen source account', c => { c.sourceAccount.state = 'frozen'; }, 'INVALID_INPUT'],
    ['uninitialized source', c => { c.sourceAccount.state = 'uninitialized'; }, 'INVALID_INPUT'],
    ['delegated source account', c => { c.sourceAccount.delegated = true; }, 'INVALID_INPUT'],
    ['native wrapped source', c => { c.sourceAccount.native = true; }, 'INVALID_INPUT'],
    ['source closeAuthority', c => { c.sourceAccount.closeAuthority = true; }, 'INVALID_INPUT'],
    ['non-finalized source', c => { c.sourceAccount.finality = 'processed'; }, 'INVALID_INPUT'],
    ['mismatched source address', c => { c.sourceAccount.address = key('other-source'); }, 'INVALID_INPUT'],
    ['expired blockhash window', c => {
      c.blockhashWindow.currentBlockHeight = String(Number(env.handle.lastValidBlockHeight) + 1);
    }, 'EXPIRED'],
    ['non-finalized blockhash window', c => { c.blockhashWindow.finality = 'confirmed'; }, 'INVALID_INPUT'],
    ['mismatched lastValidBlockHeight', c => {
      c.blockhashWindow.lastValidBlockHeight = String(Number(env.handle.lastValidBlockHeight) + 1);
    }, 'INVALID_INPUT'],
    ['window beyond 150 blocks', c => {
      c.blockhashWindow.currentBlockHeight = String(Number(env.handle.lastValidBlockHeight) - 151);
    }, 'INVALID_INPUT'],
  ];
  for (const [name, mutate, expectedCode] of mutations) {
    const ctx = baseCtx();
    mutate(ctx);
    assert.throws(() => projectSplFundingReview(env.trade, env.handle, ctx), failWith(expectedCode), name);
  }
  // Mutated instruction routing tokens to escrow PDA instead of vault PDA fails closed!
  const goodIx = ok(buildFundSpl(env.trade, env.sourceObs.address));
  const badAccounts = goodIx.accounts.map((meta, index) =>
    index === 4 ? { ...meta, pubkey: env.trade.escrow.address } : meta);
  const badMsg = compileLegacyMessage(
    env.terms.seller, [{ ...goodIx, accounts: badAccounts }], env.handle.blockhash,
  );
  assert.throws(() => decodeFundSplMessage(env.trade, badMsg), failWith('INVALID_INPUT'));

  // Mutated instruction swapping SPL Token program to Token-2022 fails closed!
  const bad2022 = goodIx.accounts.map((meta, index) =>
    index === 5 ? { ...meta, pubkey: SPL_2022_PROGRAM } : meta);
  const bad2022Msg = compileLegacyMessage(
    env.terms.seller, [{ ...goodIx, accounts: bad2022 }], env.handle.blockhash,
  );
  assert.throws(() => decodeFundSplMessage(env.trade, bad2022Msg), failWith('UNSUPPORTED_PROVIDER'));

  // Signed wire transaction is refused by decodeUnsignedFundSplTransaction (must be unsigned!).
  const msgBytes = Uint8Array.from(Buffer.from(env.handle.message, 'base64'));
  const unsignedWire = unsignedTransaction(msgBytes);
  assert.equal(decodeUnsignedFundSplTransaction(env.trade, unsignedWire).vault, env.trade.vault.address);
  const signedWire = encodeTransaction([ed25519.sign(msgBytes, SELLER.seed)], msgBytes);
  assert.throws(() => decodeUnsignedFundSplTransaction(env.trade, signedWire), failWith('INVALID_INPUT'));
  ok(await env.client.cancel(env.handle));
});

test('unbranded trade and own accessor traps fail closed without evaluating getters', async () => {
  const env = await splFixture();
  let reads = 0;
  const trap = () => { reads++; throw new Error('getter-should-not-run'); };
  const fakeTrade = { get terms() { return trap(); } };
  const hostilePrepared = { get message() { return trap(); } };
  const hostileContext = { get mint() { return trap(); } };
  for (const badTrade of [fakeTrade, { ...env.trade }, structuredClone(env.trade), null]) {
    assert.throws(
      () => projectSplFundingReview(badTrade, hostilePrepared, hostileContext),
      failWith('INVALID_INPUT'),
    );
  }
  const trappedMint = { ...env.mintObs };
  Object.defineProperty(trappedMint, 'address', { enumerable: true, get: trap });
  assert.throws(
    () => projectSplFundingReview(env.trade, env.handle, { mint: trappedMint, sourceAccount: env.sourceObs }),
    failWith('INVALID_INPUT'),
  );
  const trappedSource = { ...env.sourceObs };
  Object.defineProperty(trappedSource, 'owner', { enumerable: true, get: trap });
  assert.throws(
    () => projectSplFundingReview(env.trade, env.handle, { mint: env.mintObs, sourceAccount: trappedSource }),
    failWith('INVALID_INPUT'),
  );
  assert.equal(reads, 0);
  // Extra unknown context key refused.
  assert.throws(
    () => projectSplFundingReview(env.trade, env.handle, {
      mint: env.mintObs, sourceAccount: env.sourceObs, extra: SYSTEM,
    }),
    failWith('INVALID_INPUT'),
  );
  ok(await env.client.cancel(env.handle));
});
