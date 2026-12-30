import test from 'node:test';
import assert from 'node:assert/strict';
import { ed25519 } from '@noble/curves/ed25519.js';
import { buildCreateAtaIdempotent, buildSystemTransfer } from '../src/auxiliary.ts';
import { bindSolanaTrade } from '../src/bind.ts';
import {
  buildFundNative, buildFundSpl, buildPayout, buildRefund, buildRelease,
} from '../src/instructions.ts';
import { compileLegacyMessage, encodeBase64, encodeTransaction, unsignedTransaction } from '../src/message.ts';
import {
  assertSplBlockhashValid, checkSplBlockhashValidity, createSplFundingProposal, deriveSplTradeAddresses,
  encodeSplFundingProposal, hashSplFundingProposalBytes, MAX_SOLANA_SPL_PROPOSAL_BYTES,
  parseSplFundingProposal, parseSplFundingProposalBytes, SOLANA_SPL_FUNDING_PROPOSAL_FORMAT,
  verifyPreparedSplTransaction, verifySplDerivations, verifySplFundingProposalForTrade,
} from '../src/spl-funding-contract.ts';
import { BUYER, SELLER } from './lifecycle-support.mjs';
import {
  ata, bindingOf, enc, error, escrowPda, key, makeRegistry, makeTerms, MINT, ok, PROGRAM_DATA, shaHex,
  SPL_2022_PROGRAM, SPL_PROGRAM, SYSTEM, vaultPda, WSOL, WSOL_2022,
} from './support.mjs';

const BLOCKHASH = key('spl-contract-blockhash');
const makeSplTrade = (overrides = {}, registry = makeRegistry()) => {
  const terms = makeTerms('spl', { seller: SELLER.address, buyer: BUYER.address, ...overrides });
  return ok(bindSolanaTrade(registry, bindingOf(terms), terms));
};
const makeNativeTrade = (overrides = {}) => {
  const terms = makeTerms('native', { seller: SELLER.address, buyer: BUYER.address, ...overrides });
  return ok(bindSolanaTrade(makeRegistry(), bindingOf(terms), terms));
};

test('versioned SPL proposal encodes, parses, hashes distinctly from native, and verifies derivations', () => {
  const trade = makeSplTrade();
  const created = ok(createSplFundingProposal(trade));
  assert.equal(created.document.format, SOLANA_SPL_FUNDING_PROPOSAL_FORMAT);
  assert.equal(created.document.kind, 'spl-funding-proposal');
  assert.equal(created.document.version, 1);
  assert.equal(created.termsHash, trade.termsHash);
  assert.notEqual(created.proposalSha256, created.termsHash);
  assert.equal(created.derivations.sellerSourceIsCanonicalAta, true);
  assert.equal(created.derivations.effectiveSellerTokenAccount, ata(SELLER.address, MINT));

  const encoded = ok(encodeSplFundingProposal(created.document));
  const reparsed = ok(parseSplFundingProposalBytes(encoded));
  assert.deepEqual(reparsed, created);
  assert.equal(hashSplFundingProposalBytes(encoded), created.proposalSha256);

  // Auxiliary seller token account is retained and marked non-canonical.
  const aux = key('aux-seller-spl');
  const auxProp = ok(createSplFundingProposal(trade, aux));
  assert.equal(auxProp.derivations.effectiveSellerTokenAccount, aux);
  assert.equal(auxProp.derivations.sellerSourceIsCanonicalAta, false);
  assert.notEqual(auxProp.proposalSha256, created.proposalSha256);
  assert.equal(auxProp.termsHash, created.termsHash);

  // Proposal matches bound trade.
  assert.equal(ok(verifySplFundingProposalForTrade(created, trade)).termsHash, trade.termsHash);
});

test('SPL proposal refuses native SOL proposals/trades, Token-2022, wrapped SOL, and tampered containers', () => {
  const nativeTrade = makeNativeTrade();
  error(createSplFundingProposal(nativeTrade), 'INVALID_INPUT');

  // Native SOL proposal container bytes are strictly refused with UNSUPPORTED_VERSION!
  const nativeProposalJson = JSON.stringify({
    format: 'p2p-offramp/solana-local-funding-proposal/v1', terms: nativeTrade.terms,
  });
  error(parseSplFundingProposalBytes(enc.encode(nativeProposalJson)), 'UNSUPPORTED_VERSION');

  const trade = makeSplTrade();
  const valid = ok(createSplFundingProposal(trade));
  const cloneDoc = () => structuredClone(valid.document);

  // Token-2022 & wrapped SOL refused with UNSUPPORTED_PROVIDER.
  const doc2022 = cloneDoc();
  doc2022.asset.tokenProgram = SPL_2022_PROGRAM;
  doc2022.terms.tokenProgram = SPL_2022_PROGRAM;
  error(parseSplFundingProposal(doc2022), 'UNSUPPORTED_PROVIDER');

  for (const wrapped of [WSOL, WSOL_2022]) {
    const docWsol = cloneDoc();
    docWsol.asset.mint = wrapped;
    docWsol.terms.mint = wrapped;
    error(parseSplFundingProposal(docWsol), 'UNSUPPORTED_PROVIDER');
  }

  // Colliding sellerTokenAccount (escrow, vault, or mint) refused.
  for (const badSource of [trade.escrow.address, trade.vault.address, MINT]) {
    error(createSplFundingProposal(trade, badSource), 'INVALID_INPUT');
  }

  // Duplicate JSON key, oversize payload, extra field, wrong version refused.
  error(parseSplFundingProposalBytes(enc.encode('{"format":"a","format":"b"}')), 'INVALID_INPUT');
  error(parseSplFundingProposalBytes(new Uint8Array(MAX_SOLANA_SPL_PROPOSAL_BYTES + 1)), 'LIMIT_EXCEEDED');
  error(parseSplFundingProposal({ ...cloneDoc(), extra: true }), 'INVALID_INPUT');
  error(parseSplFundingProposal({ ...cloneDoc(), version: 2 }), 'UNSUPPORTED_VERSION');

  // Non-core capability hash refused on funding verification unless explicitly opted out.
  const nonCoreTrade = makeSplTrade({ capabilitiesHash: shaHex(enc.encode('custom-cap')) });
  const nonCoreProp = ok(createSplFundingProposal(nonCoreTrade));
  error(verifySplFundingProposalForTrade(nonCoreProp, nonCoreTrade), 'UNSUPPORTED_PROVIDER');
  assert.equal(
    ok(verifySplFundingProposalForTrade(nonCoreProp, nonCoreTrade, { enforceCoreOnlyFunding: false })).termsHash,
    nonCoreTrade.termsHash,
  );

  // Tampered proposal hash fails verification against trade.
  error(verifySplFundingProposalForTrade({ ...valid, proposalSha256: '0'.repeat(64) }, trade), 'INTEGRITY_FAILURE');
  // Wrong trade (different genesis/program/nonce) fails.
  const otherTrade = makeSplTrade({ sellerNonce: shaHex(enc.encode('other-nonce')) });
  error(verifySplFundingProposalForTrade(valid, otherTrade), 'INTEGRITY_FAILURE');
});

test('PDA and canonical ATA derivation verification matches independent oracle and refuses mismatches', () => {
  const trade = makeSplTrade();
  const oracleEscrow = escrowPda(SELLER.address, trade.terms.sellerNonce);
  const oracleVault = vaultPda(oracleEscrow.address);
  const oracleSellerAta = ata(SELLER.address, MINT);
  const oracleBuyerAta = ata(BUYER.address, MINT);

  const verified = ok(verifySplDerivations(trade, {
    programData: PROGRAM_DATA,
    escrow: oracleEscrow,
    vault: oracleVault,
    sellerCanonicalAta: oracleSellerAta,
    buyerCanonicalAta: oracleBuyerAta,
  }));
  assert.equal(verified.escrow.address, oracleEscrow.address);
  assert.equal(verified.vault.address, oracleVault.address);
  assert.equal(verified.sellerCanonicalAta.address, oracleSellerAta);
  assert.equal(verified.buyerCanonicalAta.address, oracleBuyerAta);

  // Every tampered address or bump fails closed with INTEGRITY_FAILURE.
  error(verifySplDerivations(trade, { escrow: key('bad-escrow') }), 'INTEGRITY_FAILURE');
  error(verifySplDerivations(trade, {
    escrow: { address: oracleEscrow.address, bump: (oracleEscrow.bump + 1) % 256 },
  }), 'INTEGRITY_FAILURE');
  error(verifySplDerivations(trade, { vault: oracleEscrow.address }), 'INTEGRITY_FAILURE');
  error(verifySplDerivations(trade, {
    vault: { address: oracleVault.address, bump: (oracleVault.bump + 1) % 256 },
  }), 'INTEGRITY_FAILURE');
  error(verifySplDerivations(trade, { sellerCanonicalAta: oracleBuyerAta }), 'INTEGRITY_FAILURE');
  error(verifySplDerivations(trade, { buyerCanonicalAta: oracleSellerAta }), 'INTEGRITY_FAILURE');
  error(verifySplDerivations(trade, { programData: key('bad-program-data') }), 'INTEGRITY_FAILURE');
  // Direct derive refuses Token-2022 / wSOL.
  assert.throws(
    () => deriveSplTradeAddresses({ ...trade.terms, tokenProgram: SPL_2022_PROGRAM }),
    thrown => thrown?.code === 'UNSUPPORTED_PROVIDER',
  );
  assert.throws(
    () => deriveSplTradeAddresses({ ...trade.terms, mint: WSOL }),
    thrown => thrown?.code === 'UNSUPPORTED_PROVIDER',
  );
});

test('blockhash validity enforces Agave 150-block window, expiry, finalized commitment, and monotonicity', () => {
  const base = {
    blockhash: BLOCKHASH, blockhashSlot: '400', lastValidBlockHeight: '350',
    currentBlockHeight: '250', currentSlot: '450', isBlockhashValid: true, finality: 'finalized',
  };
  const valid = ok(assertSplBlockhashValid(base));
  assert.equal(valid.status, 'valid');
  assert.equal(valid.remainingBlocks, '100');
  assert.equal(valid.originalBlockHeight, '200');

  // Exact inclusive boundary current === lastValidBlockHeight is still valid (remainingBlocks = '0').
  const edge = ok(assertSplBlockhashValid({ ...base, currentBlockHeight: '350' }));
  assert.equal(edge.expired, false);
  assert.equal(edge.remainingBlocks, '0');

  // current === lastValidBlockHeight + 1 is EXPIRED.
  const expCheck = ok(checkSplBlockhashValidity({ ...base, currentBlockHeight: '351' }));
  assert.equal(expCheck.expired, true);
  assert.equal(expCheck.status, 'expired');
  error(assertSplBlockhashValid({ ...base, currentBlockHeight: '351' }), 'EXPIRED');

  // RPC reporting isBlockhashValid: false is EXPIRED even within height range.
  error(assertSplBlockhashValid({ ...base, isBlockhashValid: false }), 'EXPIRED');

  // Non-finalized commitment refused.
  error(assertSplBlockhashValid({ ...base, finality: 'confirmed' }), 'INVALID_INPUT');
  // Height earlier than originalHeight (350 - 150 = 200) -> INTEGRITY_FAILURE.
  error(assertSplBlockhashValid({ ...base, currentBlockHeight: '199' }), 'INTEGRITY_FAILURE');
  // Current slot earlier than blockhashSlot -> INTEGRITY_FAILURE.
  error(assertSplBlockhashValid({ ...base, currentSlot: '399' }), 'INTEGRITY_FAILURE');
});

test('verifyPreparedSplTransaction verifies fund_spl, release, refund, and payout_spl (with/without ATA)', () => {
  const trade = makeSplTrade();
  const sellerAta = ata(SELLER.address, MINT);
  const buyerAta = ata(BUYER.address, MINT);
  const windowOk = {
    blockhash: BLOCKHASH, blockhashSlot: '400', lastValidBlockHeight: '350',
    currentBlockHeight: '250', finality: 'finalized',
  };

  // 1. fund_spl via raw message AND via unsigned wire transaction base64.
  const fundMsg = compileLegacyMessage(SELLER.address, [ok(buildFundSpl(trade, sellerAta))], BLOCKHASH);
  const vFund = ok(verifyPreparedSplTransaction(trade, {
    action: 'fund', role: 'seller', expectedEscrowState: 'absent',
    unsignedTransaction: encodeBase64(unsignedTransaction(fundMsg)), blockhashWindow: windowOk,
  }));
  assert.equal(vFund.sellerTokenAccount, sellerAta);
  assert.equal(vFund.remainingValidBlocks, '100');
  assert.equal(vFund.instructionCount, 1);

  // 2. state-only release.
  const releaseMsg = compileLegacyMessage(SELLER.address, [ok(buildRelease(trade))], BLOCKHASH);
  const vRelease = ok(verifyPreparedSplTransaction(trade, {
    action: 'release', role: 'seller', expectedEscrowState: 'funded', message: releaseMsg, blockhash: BLOCKHASH,
  }));
  assert.equal(vRelease.instructionCount, 1);
  assert.equal(vRelease.action, 'release');

  // 3. state-only refund.
  const refundMsg = compileLegacyMessage(SELLER.address, [ok(buildRefund(trade))], BLOCKHASH);
  const vRefund = ok(verifyPreparedSplTransaction(trade, {
    action: 'refund', role: 'seller', expectedEscrowState: 'funded', message: encodeBase64(refundMsg),
  }));
  assert.equal(vRefund.instructionCount, 1);
  assert.equal(vRefund.action, 'refund');

  // 4. payout_spl (released -> buyer canonical ATA, with CreateIdempotent ATA, paid by buyer).
  const payoutWithAtaMsg = compileLegacyMessage(BUYER.address, [
    buildCreateAtaIdempotent(BUYER.address, BUYER.address, MINT),
    ok(buildPayout(trade, 'released')),
  ], BLOCKHASH);
  const vPayoutAta = ok(verifyPreparedSplTransaction(trade, {
    action: 'payout', role: 'buyer', expectedEscrowState: 'released', message: payoutWithAtaMsg,
  }));
  assert.equal(vPayoutAta.createAtaIdempotent, true);
  assert.equal(vPayoutAta.payoutRecipient, BUYER.address);
  assert.equal(vPayoutAta.payoutDestinationAta, buyerAta);
  assert.equal(vPayoutAta.instructionCount, 2);

  // 5. payout_spl (refunded -> seller canonical ATA, without CreateIdempotent, paid by seller).
  const payoutRefundMsg = compileLegacyMessage(SELLER.address, [ok(buildPayout(trade, 'refunded'))], BLOCKHASH);
  const vPayoutRefund = ok(verifyPreparedSplTransaction(trade, {
    action: 'payout', role: 'seller', expectedEscrowState: 'refunded', message: payoutRefundMsg,
  }));
  assert.equal(vPayoutRefund.createAtaIdempotent, false);
  assert.equal(vPayoutRefund.payoutRecipient, SELLER.address);
  assert.equal(vPayoutRefund.payoutDestinationAta, sellerAta);
});

test('verifyPreparedSplTransaction refuses C-L2 bundling, durable nonce, native confusion, signed wire & expiry',
  () => {
  const trade = makeSplTrade();
  const nativeTrade = makeNativeTrade();
  const sellerAta = ata(SELLER.address, MINT);

  // C-L2 violation: release bundled with payout_spl MUST be refused!
  const bundled = compileLegacyMessage(
    SELLER.address, [ok(buildRelease(trade)), ok(buildPayout(trade, 'released'))], BLOCKHASH,
  );
  error(verifyPreparedSplTransaction(trade, {
    action: 'release', role: 'seller', expectedEscrowState: 'funded', message: bundled,
  }), 'INVALID_INPUT');
  error(verifyPreparedSplTransaction(trade, {
    action: 'payout', role: 'seller', expectedEscrowState: 'released', message: bundled,
  }), 'INVALID_INPUT');

  // Durable-nonce AdvanceNonceAccount (System variant 4) smuggled beside release MUST be refused!
  const advanceNonceIx = {
    programId: SYSTEM,
    accounts: [
      { pubkey: key('nonce-account'), isSigner: false, isWritable: true },
      { pubkey: key('recent-blockhashes'), isSigner: false, isWritable: false },
      { pubkey: SELLER.address, isSigner: true, isWritable: false },
    ],
    data: Uint8Array.of(4, 0, 0, 0),
  };
  const nonceMsg = compileLegacyMessage(SELLER.address, [advanceNonceIx, ok(buildRelease(trade))], BLOCKHASH);
  error(verifyPreparedSplTransaction(trade, {
    action: 'release', role: 'seller', expectedEscrowState: 'funded', message: nonceMsg,
  }), 'INVALID_INPUT');

  // Native fund_native message refused against SPL trade.
  const nativeMsg = compileLegacyMessage(SELLER.address, [ok(buildFundNative(nativeTrade))], BLOCKHASH);
  error(verifyPreparedSplTransaction(trade, {
    action: 'fund', role: 'seller', expectedEscrowState: 'absent', message: nativeMsg,
  }), 'INVALID_INPUT');

  // SystemTransfer rent top-up refused on SPL payout.
  const badSplTopUp = compileLegacyMessage(SELLER.address, [
    buildSystemTransfer(SELLER.address, trade.escrow.address, 1000n),
    ok(buildPayout(trade, 'refunded')),
  ], BLOCKHASH);
  error(verifyPreparedSplTransaction(trade, {
    action: 'payout', role: 'seller', expectedEscrowState: 'refunded', message: badSplTopUp,
  }), 'INVALID_INPUT');

  // Wrong recipient ATA on payout_spl (sending released payout to seller's ATA instead of buyer's) refused!
  const wrongDestMsg = compileLegacyMessage(BUYER.address, [ok(buildPayout(trade, 'refunded'))], BLOCKHASH);
  error(verifyPreparedSplTransaction(trade, {
    action: 'payout', role: 'buyer', expectedEscrowState: 'released', message: wrongDestMsg,
  }), 'INVALID_INPUT');

  // Signed wire transaction refused as unsignedTransaction!
  const fundMsg = compileLegacyMessage(SELLER.address, [ok(buildFundSpl(trade, sellerAta))], BLOCKHASH);
  const signedWire = encodeTransaction([ed25519.sign(fundMsg, SELLER.seed)], fundMsg);
  error(verifyPreparedSplTransaction(trade, {
    action: 'fund', role: 'seller', expectedEscrowState: 'absent', unsignedTransaction: signedWire,
  }), 'INVALID_INPUT');

  // Expired blockhash window refused with EXPIRED.
  error(verifyPreparedSplTransaction(trade, {
    action: 'fund', role: 'seller', expectedEscrowState: 'absent', message: fundMsg,
    blockhashWindow: {
      blockhash: BLOCKHASH, blockhashSlot: '400', lastValidBlockHeight: '350',
      currentBlockHeight: '351', finality: 'finalized',
    },
  }), 'EXPIRED');

  // Buyer attempting fund/release/refund refused with UNAUTHORIZED.
  error(verifyPreparedSplTransaction(trade, {
    action: 'fund', role: 'buyer', expectedEscrowState: 'absent', message: fundMsg,
  }), 'UNAUTHORIZED');
  error(verifyPreparedSplTransaction(trade, {
    action: 'release', role: 'buyer', expectedEscrowState: 'funded', message: fundMsg,
  }), 'UNAUTHORIZED');

  // Token-2022 swapped into payout_spl refused with UNSUPPORTED_PROVIDER.
  const goodPayout = ok(buildPayout(trade, 'released'));
  const bad2022Payout = {
    ...goodPayout,
    accounts: goodPayout.accounts.map((m, i) => (i === 4 ? { ...m, pubkey: SPL_2022_PROGRAM } : m)),
  };
  const bad2022Msg = compileLegacyMessage(BUYER.address, [bad2022Payout], BLOCKHASH);
  error(verifyPreparedSplTransaction(trade, {
    action: 'payout', role: 'buyer', expectedEscrowState: 'released', message: bad2022Msg,
  }), 'UNSUPPORTED_PROVIDER');
  assert.equal(SPL_PROGRAM.length > 0, true);
});
