import test from 'node:test';
import assert from 'node:assert/strict';
import { ed25519 } from '@noble/curves/ed25519.js';
import { buildCreateAtaIdempotent } from '../src/auxiliary.ts';
import { bindSolanaTrade } from '../src/bind.ts';
import { encodeBase58 } from '../src/codec.ts';
import { buildFundSpl, buildPayout, buildRelease } from '../src/instructions.ts';
import { parseSolanaIntent, SOLANA_INTENT_FORMAT } from '../src/intent.ts';
import { compileLegacyMessage, encodeBase64 } from '../src/message.ts';
import { readTrustedSnapshot } from '../src/plan.ts';
import { SolanaChainReader } from '../src/reader.ts';
import { buildRecoveryMessage, createRecoveryDocument, recoveryExits } from '../src/recovery.ts';
import {
  assessSplJournalCompatibility, bindSplRecoveryTrade, classifySplRecoveryIntent, createSplRecoveryDocument,
  encodeSplRecoveryDocument, fromBaseRecoveryDocument, MAX_SPL_RECOVERY_DOCUMENT_BYTES,
  parseSplRecoveryDocument, parseSplRecoveryDocumentBytes, SOLANA_SPL_RECOVERY_FORMAT, splRecoveryRegistry,
  toBaseRecoveryDocument, verifyOriginalRecipientAta, verifySplRecoveryPayoutMessage,
} from '../src/spl-recovery.ts';
import { BUYER, makeCluster, MARGINS, SELLER } from './lifecycle-support.mjs';
import {
  ata, bindingOf, enc, error, key, makeRegistry, makeTerms, MINT, ok, request, SPL_2022_PROGRAM, SPL_PROGRAM,
  tokenBytes, WSOL,
} from './support.mjs';

const BLOCKHASH = key('spl-recovery-blockhash');
const LOCAL_PROFILE = 'a'.repeat(32);
const FOREIGN_PROFILE = 'b'.repeat(32);
const intentId = n => encodeBase64(new Uint8Array(32).fill(n)).replaceAll('+', '-').replaceAll('/', '_')
  .replace(/=+$/, '');

function makeSplWorld(overrides = {}) {
  const terms = makeTerms('spl', { seller: SELLER.address, buyer: BUYER.address, ...overrides.terms });
  const cluster = makeCluster(terms, overrides.cluster);
  const trade = ok(bindSolanaTrade(makeRegistry(), bindingOf(terms), terms));
  const doc = ok(createSplRecoveryDocument(trade));
  const recoveryTrade = ok(bindSplRecoveryTrade(doc));
  const reader = new SolanaChainReader({ rpc: cluster.rpc, registry: splRecoveryRegistry(doc), now: () => 1 });
  const read = async () => ok(await readTrustedSnapshot(reader, recoveryTrade, request()));
  return { terms, cluster, trade, doc, recoveryTrade, read };
}

function makeIntent(trade, opts = {}) {
  const action = opts.action ?? 'fund';
  const role = opts.role ?? 'seller';
  const expectedEscrowState = opts.expectedEscrowState ?? (action === 'fund' ? 'absent'
    : action === 'payout' ? 'released' : 'funded');
  const ix = action === 'fund' ? ok(buildFundSpl(trade, ata(SELLER.address, MINT)))
    : action === 'release' ? ok(buildRelease(trade))
      : ok(buildPayout(trade, expectedEscrowState));
  const feePayer = role === 'seller' ? SELLER.address : BUYER.address;
  const signer = role === 'seller' ? SELLER : BUYER;
  const msg = compileLegacyMessage(feePayer, [ix], opts.blockhash ?? BLOCKHASH);
  const state = opts.state ?? 'prepared';
  const needsSig = opts.signed ?? ['signed', 'sendMarked', 'sent', 'unknown', 'finalized', 'failed'].includes(state);
  const signature = needsSig ? encodeBase58(ed25519.sign(msg, signer.seed)) : null;
  const sendMarkedAt = ['sendMarked', 'sent', 'unknown'].includes(state) ? (opts.createdAt ?? 100) : null;
  const outcome = state === 'finalized' ? { slot: '410', err: null }
    : state === 'failed' ? { slot: '410', err: 'InstructionError:0:Custom:6004' } : null;
  return parseSolanaIntent({
    format: SOLANA_INTENT_FORMAT, intentId: opts.id ?? intentId(1), binding: { ...trade.binding },
    genesisHash: trade.network.genesisHash, programId: trade.deployment.address,
    programDataSha256: trade.deployment.runtime.programDataSha256, escrow: trade.escrow.address,
    action, role, feePayer, expectedEscrowState, message: encodeBase64(msg),
    blockhash: opts.blockhash ?? BLOCKHASH, blockhashSlot: opts.blockhashSlot ?? '400',
    lastValidBlockHeight: opts.lastValidBlockHeight ?? '350', signature, state, sendMarkedAt, outcome,
    replacementOf: opts.replacementOf ?? null, originProfileId: opts.originProfileId ?? LOCAL_PROFILE,
    createdAt: opts.createdAt ?? 100, updatedAt: opts.updatedAt ?? (opts.createdAt ?? 100),
  });
}

test('SPL recovery document encodes/parses cleanly, holds only public data, and interoperates with reader',
  async () => {
  const env = makeSplWorld();
  assert.equal(env.doc.format, SOLANA_SPL_RECOVERY_FORMAT);
  assert.equal(env.doc.asset.tokenProgram, SPL_PROGRAM);
  assert.equal(env.doc.asset.mint, MINT);
  assert.equal(env.doc.asset.decimals, 6);
  assert.equal(env.doc.recipientAtas.buyer.address, ata(BUYER.address, MINT));
  assert.equal(env.doc.recipientAtas.seller.address, ata(SELLER.address, MINT));

  const bytes = ok(encodeSplRecoveryDocument(env.doc));
  assert.deepEqual(parseSplRecoveryDocumentBytes(bytes), env.doc);
  const json = new TextDecoder().decode(bytes);
  assert.ok(!json.includes(Buffer.from(SELLER.seed).toString('hex')));
  assert.ok(!json.includes(Buffer.from(BUYER.seed).toString('hex')));

  // Base recovery doc round-trip and live reader + C-L2 exit check.
  const baseDoc = toBaseRecoveryDocument(env.doc);
  assert.deepEqual(ok(fromBaseRecoveryDocument(baseDoc)), env.doc);
  const snapshot = await env.read();
  assert.equal(ok(recoveryExits(baseDoc, env.recoveryTrade, snapshot, MARGINS)).exits[0].open, true);

  // Move to Released and build + verify separate payout_spl message.
  env.cluster.setEscrow({ state: 1 });
  const releasedSnap = await env.read();
  const built = ok(buildRecoveryMessage(baseDoc, env.recoveryTrade, releasedSnap, 'payout', 'buyer', MARGINS,
    BLOCKHASH));
  const verified = ok(verifySplRecoveryPayoutMessage(env.doc, env.recoveryTrade, 'released', 'buyer', built.message,
    BLOCKHASH));
  assert.equal(verified.recipient, BUYER.address);
  assert.equal(verified.destinationAta, ata(BUYER.address, MINT));
  assert.equal(verified.createAtaIdempotent, true);
});

test('SPL recovery document refuses native trades, Token-2022, wrapped SOL, and every tampered field', () => {
  const nativeTerms = makeTerms('native', { seller: SELLER.address, buyer: BUYER.address });
  const nativeTrade = ok(bindSolanaTrade(makeRegistry(), bindingOf(nativeTerms), nativeTerms));
  error(createSplRecoveryDocument(nativeTrade), 'INVALID_INPUT');
  error(fromBaseRecoveryDocument(ok(createRecoveryDocument(nativeTrade))), 'INVALID_INPUT');

  const { doc } = makeSplWorld();
  const clone = () => JSON.parse(JSON.stringify(doc));
  const mutations = [
    ['genesis', d => { d.network.genesisHash = key('bad-genesis'); }],
    ['programId', d => { d.network.programId = key('bad-program'); }],
    ['programData', d => { d.network.programDataAddress = key('bad-pd'); }],
    ['escrow address', d => { d.escrow.address = key('bad-escrow'); }],
    ['escrow bump', d => { d.escrow.bump = (d.escrow.bump + 1) % 256; }],
    ['vault address', d => { d.vault.address = key('bad-vault'); }],
    ['vault bump', d => { d.vault.bump = (d.vault.bump + 1) % 256; }],
    ['mint', d => { d.asset.mint = key('bad-mint'); }],
    ['Token-2022 asset', d => { d.asset.tokenProgram = SPL_2022_PROGRAM; }],
    ['wrapped SOL asset', d => { d.asset.mint = WSOL; }],
    ['decimals invalid', d => { d.asset.decimals = 25; }],
    ['buyer role swapped', d => { d.roles.buyer = SELLER.address; }],
    ['buyer ATA tampered', d => { d.recipientAtas.buyer.address = ata(SELLER.address, MINT); }],
    ['seller ATA tampered', d => { d.recipientAtas.seller.address = ata(BUYER.address, MINT); }],
    ['termsHash tampered', d => { d.termsHash = 'f'.repeat(64); }],
    ['termsBytesBase64 tampered', d => { d.termsBytesBase64 = encodeBase64(new Uint8Array([1, 2, 3])); }],
    ['extra field', d => { d.extra = 1; }],
    ['wrong format version', d => { d.format = 'p2p-offramp/solana-spl-escrow-recovery/v2'; }],
  ];
  for (const [name, mutate] of mutations) {
    const tampered = clone();
    mutate(tampered);
    assert.throws(() => parseSplRecoveryDocument(tampered), thrown => Boolean(thrown?.code), name);
  }
  assert.throws(
    () => parseSplRecoveryDocumentBytes(new Uint8Array(MAX_SPL_RECOVERY_DOCUMENT_BYTES + 1)),
    thrown => thrown?.code === 'LIMIT_EXCEEDED',
  );
  assert.throws(
    () => parseSplRecoveryDocumentBytes(enc.encode('{"version":1,"version":1}')),
    thrown => thrown?.code === 'INVALID_INPUT',
  );
});

test('original-recipient canonical ATA verification enforces exact recipient ATA and payout readiness', () => {
  const { doc, trade } = makeSplWorld();
  const buyerAta = ata(BUYER.address, MINT);
  const sellerAta = ata(SELLER.address, MINT);

  // Released -> buyer canonical ATA, absent account => create-ata-idempotent.
  const relAbsent = ok(verifyOriginalRecipientAta(doc, 'released', buyerAta, {
    recipientAccount: null, ataRentLamports: '2039280',
  }));
  assert.equal(relAbsent.recipient, BUYER.address);
  assert.equal(relAbsent.expectedAta.address, buyerAta);
  assert.deepEqual(relAbsent.payoutPlan, {
    kind: 'create-ata-idempotent', destination: buyerAta, owner: BUYER.address,
    mint: MINT, rentLamports: '2039280',
  });

  // Refunded -> seller canonical ATA, initialized account => ready.
  const refReady = ok(verifyOriginalRecipientAta(doc, 'refunded', sellerAta, {
    recipientAccount: {
      owner: SPL_PROGRAM, executable: false, lamports: 2_039_280, dataLength: 165,
      data: tokenBytes({ mint: MINT, owner: SELLER.address, amount: 0 }),
    },
  }));
  assert.equal(refReady.recipient, SELLER.address);
  assert.deepEqual(refReady.payoutPlan, { kind: 'ready', destination: sellerAta });

  // Frozen destination and vault-frozen blockers surfaced accurately.
  const frozenDest = ok(verifyOriginalRecipientAta(doc, 'released', buyerAta, {
    recipientAccount: {
      owner: SPL_PROGRAM, executable: false, lamports: 2_039_280, dataLength: 165,
      data: tokenBytes({ mint: MINT, owner: BUYER.address, state: 2 }),
    },
  }));
  assert.deepEqual(frozenDest.payoutPlan, {
    kind: 'blocked', destination: buyerAta, reason: 'destination-frozen',
  });
  const frozenVault = ok(verifyOriginalRecipientAta(doc, 'released', buyerAta, {
    recipientAccount: null, custodyBlockedBy: ['vault-frozen'],
  }));
  assert.deepEqual(frozenVault.payoutPlan, { kind: 'blocked', destination: buyerAta, reason: 'vault-frozen' });

  // Wrong recipient ATAs (swapped buyer/seller, attacker, escrow, vault) refused with UNAUTHORIZED!
  for (const badAta of [sellerAta, key('attacker-ata'), doc.escrow.address, doc.vault.address]) {
    error(verifyOriginalRecipientAta(doc, 'released', badAta), 'UNAUTHORIZED');
  }
  error(verifyOriginalRecipientAta(doc, 'refunded', buyerAta), 'UNAUTHORIZED');

  // verifySplRecoveryPayoutMessage refuses wrong destination, bundled release+payout, and wrong trade.
  const wrongDestMsg = compileLegacyMessage(BUYER.address, [ok(buildPayout(trade, 'refunded'))], BLOCKHASH);
  error(verifySplRecoveryPayoutMessage(doc, trade, 'released', 'buyer', wrongDestMsg), 'UNAUTHORIZED');
  const bundled = compileLegacyMessage(
    SELLER.address, [ok(buildRelease(trade)), ok(buildPayout(trade, 'released'))], BLOCKHASH,
  );
  error(verifySplRecoveryPayoutMessage(doc, trade, 'released', 'seller', bundled), 'INVALID_INPUT');
  const okWithAta = compileLegacyMessage(SELLER.address, [
    buildCreateAtaIdempotent(SELLER.address, SELLER.address, MINT), ok(buildPayout(trade, 'refunded')),
  ], BLOCKHASH);
  assert.equal(ok(verifySplRecoveryPayoutMessage(doc, trade, 'refunded', 'seller', okWithAta)).destinationAta,
    sellerAta);
});

test('uncertain-signature and blockhash-expiry recovery classification never allows automatic resend', () => {
  const { trade } = makeSplWorld();

  // 1. Local unsigned prepared vs foreign-profile (backup-restored) unsigned prepared.
  const localPrep = makeIntent(trade, { id: intentId(1), state: 'prepared', originProfileId: LOCAL_PROFILE });
  const cLocal = ok(classifySplRecoveryIntent(localPrep, trade, { currentProfileId: LOCAL_PROFILE }));
  assert.equal(cLocal.kind, 'local-unsigned-cancellable');
  assert.equal(cLocal.canCancelLocally, true);
  assert.equal(cLocal.automaticResendAllowed, false);

  const cForeign = ok(classifySplRecoveryIntent(localPrep, trade, { currentProfileId: FOREIGN_PROFILE }));
  assert.equal(cForeign.kind, 'foreign-unsigned-observe-only');
  assert.equal(cForeign.canCancelLocally, false);
  assert.equal(cForeign.requiresReconciliation, true);

  // Expired unsigned prepared.
  const cExpPrep = ok(classifySplRecoveryIntent(localPrep, trade, {
    currentProfileId: LOCAL_PROFILE,
    evidence: { finalizedBlockHeight: '351', finalizedSlot: '600', signatureStatus: null },
  }));
  assert.equal(cExpPrep.kind, 'expired-unsigned-droppable');
  assert.equal(cExpPrep.blockhashExpiredOnFinalizedHeight, true);

  // 2. Legacy signed cancellation ALWAYS requires reconciliation.
  const legacySigned = makeIntent(trade, { id: intentId(2), state: 'cancelled', signed: true });
  const cLegacy = ok(classifySplRecoveryIntent(legacySigned, trade, { currentProfileId: LOCAL_PROFILE }));
  assert.equal(cLegacy.kind, 'legacy-signed-reconcile-required');
  assert.equal(cLegacy.requiresReconciliation, true);
  assert.equal(cLegacy.automaticResendAllowed, false);

  // 3. Uncertain sendMarked / unknown signature classifications.
  const uncertain = makeIntent(trade, { id: intentId(3), state: 'unknown' });
  // Within blockhash window -> stays open.
  assert.equal(ok(classifySplRecoveryIntent(uncertain, trade, {
    evidence: { finalizedBlockHeight: '350', finalizedSlot: '550', signatureStatus: null },
  })).kind, 'uncertain-within-blockhash-window');

  // Unfinalized signature status -> await finalization.
  assert.equal(ok(classifySplRecoveryIntent(uncertain, trade, {
    evidence: {
      finalizedBlockHeight: '300', finalizedSlot: '500',
      signatureStatus: { finalized: false, slot: '410', err: null, contextSlot: '500' },
    },
  })).kind, 'uncertain-await-finalization');

  // Finalized ok -> corroborate; finalized err -> reconcilable failure.
  assert.equal(ok(classifySplRecoveryIntent(uncertain, trade, {
    evidence: {
      finalizedBlockHeight: '300', finalizedSlot: '500',
      signatureStatus: { finalized: true, slot: '410', err: null, contextSlot: '500' },
    },
  })).kind, 'finalized-landed-corroborate');
  assert.equal(ok(classifySplRecoveryIntent(uncertain, trade, {
    evidence: {
      finalizedBlockHeight: '300', finalizedSlot: '500',
      signatureStatus: { finalized: true, slot: '410', err: 'InstructionError:0:Custom:6005', contextSlot: '500' },
    },
  })).kind, 'finalized-failed-reconcilable');

  // Past expiry WITH full evidence (invalid finalized+processed, unbroken history) -> definitively dropped!
  const cDrop = ok(classifySplRecoveryIntent(uncertain, trade, {
    evidence: {
      finalizedBlockHeight: '351', finalizedSlot: '600', blockhashValidFinalized: false,
      blockhashValidProcessed: false, firstAvailableBlock: '400', signatureStatus: null,
    },
  }));
  assert.equal(cDrop.kind, 'definitively-dropped-rebuild-required');
  assert.equal(cDrop.requiresExplicitRebuild, true);
  assert.equal(cDrop.automaticResendAllowed, false);

  // Past expiry with PRUNED history (firstAvailableBlock > blockhashSlot) -> uncertain-history-insufficient!
  const cPruned = ok(classifySplRecoveryIntent(uncertain, trade, {
    evidence: {
      finalizedBlockHeight: '351', finalizedSlot: '600', blockhashValidFinalized: false,
      blockhashValidProcessed: false, firstAvailableBlock: '401', signatureStatus: null,
    },
  }));
  assert.equal(cPruned.kind, 'uncertain-history-insufficient');
  assert.equal(cPruned.requiresExplicitRebuild, false);

  // Terminal dropped requires explicit rebuild; tampered evidence slot < blockhashSlot fails closed.
  const dropped = makeIntent(trade, { id: intentId(4), state: 'dropped' });
  assert.equal(ok(classifySplRecoveryIntent(dropped, trade)).kind, 'terminal-dropped-rebuild-required');
  error(classifySplRecoveryIntent(uncertain, trade, {
    evidence: { finalizedBlockHeight: '350', finalizedSlot: '399', signatureStatus: null },
  }), 'INTEGRITY_FAILURE');
});

test('journal migration compatibility inspects v1/v2 snapshots, capacity, rebuild targets, and retirement', () => {
  const { trade } = makeSplWorld();
  const droppedFund = makeIntent(trade, { id: intentId(10), action: 'fund', state: 'dropped', createdAt: 100 });
  const legacyCancel = makeIntent(trade, {
    id: intentId(11), action: 'release', state: 'cancelled', signed: true, createdAt: 200,
  });

  // v1 snapshot eligible for migration when port supports it.
  const v1 = { revision: 4, records: [droppedFund, legacyCancel] };
  const r1 = ok(assessSplJournalCompatibility(v1, trade, {
    portSupportsMigration: true, currentProfileId: FOREIGN_PROFILE,
  }));
  assert.equal(r1.journalVersion, 1);
  assert.equal(r1.migrationEligible, true);
  assert.deepEqual(r1.migrationBlockers, []);
  assert.equal(r1.requiresExplicitConfirmation, true);
  assert.equal(r1.rebuildReferenceMode, 'v1-intent-id');
  assert.equal(r1.legacySignedCancellationCount, 1);
  assert.equal(r1.unresolvedCount, 1);
  assert.equal(r1.foreignProfileRecordCount, 2);
  assert.deepEqual(r1.pendingRebuildTargets, [{ action: 'fund', intentId: droppedFund.intentId, identity: null }]);

  // v1 without port support -> blocked by port-unsupported.
  const rNoPort = ok(assessSplJournalCompatibility(v1, trade, { portSupportsMigration: false }));
  assert.equal(rNoPort.migrationEligible, false);
  assert.deepEqual(rNoPort.migrationBlockers, ['port-unsupported']);

  // v1 near MAX_SAFE_INTEGER -> blocked by revision-capacity-exceeded.
  const rCap = ok(assessSplJournalCompatibility(
    { revision: Number.MAX_SAFE_INTEGER - 2, records: [droppedFund, legacyCancel] },
    trade,
    { portSupportsMigration: true },
  ));
  assert.equal(rCap.migrationEligible, false);
  assert.deepEqual(rCap.migrationBlockers, ['revision-capacity-exceeded']);

  // v2 snapshot: already-v2, full v2 reservation identity for rebuild target, and retirement count!
  const c1 = makeIntent(trade, { id: intentId(1), action: 'fund', state: 'cancelled', createdAt: 10 });
  const c2 = makeIntent(trade, { id: intentId(2), action: 'fund', state: 'dropped', createdAt: 20 });
  const v2 = {
    version: 2, revision: 5,
    entries: [
      { generation: 1, intent: c1, replaces: null },
      { generation: 2, intent: c2, replaces: null },
    ],
  };
  const r2 = ok(assessSplJournalCompatibility(v2, trade, {
    portSupportsMigration: true, currentProfileId: LOCAL_PROFILE,
  }));
  assert.equal(r2.journalVersion, 2);
  assert.equal(r2.migrationEligible, false);
  assert.deepEqual(r2.migrationBlockers, ['already-v2']);
  assert.equal(r2.rebuildReferenceMode, 'v2-reservation-identity');
  assert.equal(r2.retirementEligibleCount, 1);
  assert.equal(r2.pendingRebuildTargets.length, 1);
  assert.equal(r2.pendingRebuildTargets[0].identity.generation, 2);
  assert.equal(r2.pendingRebuildTargets[0].identity.intentId, c2.intentId);
});
