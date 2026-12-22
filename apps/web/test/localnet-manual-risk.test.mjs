import test from 'node:test';
import assert from 'node:assert/strict';
import { EncryptedVaultService } from '../../../packages/storage/src/vault-service.ts';
import { VaultStorageError } from '../../../packages/storage/src/idb-vault-store.ts';
import { openEnvelope, disposeMaterial } from '../../../packages/storage/src/vault-crypto.ts';
import { decodeBase64url, encodeBase64url } from '../../../packages/schemas/index.ts';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { world, negotiate, until, PASS } from './support/localnet-resumption-fixture.mjs';
import { localnetTradeStatus } from '../src/localnet/trade-status.ts';

async function offerDraft({ seller, buyer }) {
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1);
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads[0].key });
  await until(() => seller.snapshot.sessions.length === 1);
  const sessionId = seller.snapshot.sessions[0].id;
  await seller.command({ type: 'session.select', sessionId });
  const draft = { type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'Synthetic bank instructions' };
  await seller.command(draft);
  return draft;
}
function consents(records) {
  return records.filter(record => record.kind === 'preference').map(record => ({
    record, raw: JSON.parse(new TextDecoder().decode(decodeBase64url(record.payload, 1, 262144))),
  })).filter(({ raw }) => raw.disclosureVersion === 'manual-v1');
}
async function readConsents(owner) {
  const envelope = await owner.store.get(owner.snapshot.profileId);
  assert.doesNotMatch(JSON.stringify(envelope), /manual-v1|sellerWithholdingAcknowledged/);
  const opened = await openEnvelope(envelope, PASS, crypto);
  try { return consents(opened.snapshot.records).map(({ raw }) => raw); }
  finally { disposeMaterial(opened.material); }
}
async function rejectMissingOrStale(owner, role) {
  const review = owner.snapshot.review, approved = confirmManualRisk(review, role);
  const before = owner.external.calls.length, initial = await owner.store.get(owner.snapshot.profileId);
  const bare = { type: 'review.confirm', reviewId: review.id };
  assert.equal((await owner.command(bare, false)).code, 'UNAUTHORIZED');
  for (const change of [{ termsHash: '00'.repeat(32) }, { role: role === 'seller' ? 'buyer' : 'seller' },
    { disclosureVersion: 'manual-v0' }, { sellerWithholdingAcknowledged: false }, { railReversibilityAcknowledged: false },
    { deadlineRiskAcknowledged: false }, { deadlineRiskAcknowledged: 1 }, { acceptedAtLocalMs: 1000 }, { fiatReceiptConfirmed: true }]) {
    const refused = await owner.command({ ...bare, manualRisk: { ...approved.manualRisk, ...change } }, false);
    assert.ok(['INVALID_INPUT', 'UNAUTHORIZED'].includes(refused.code));
  }
  assert.deepEqual(await owner.store.get(owner.snapshot.profileId), initial, 'no consent or terms are committed on refusal');
  assert.equal(owner.external.calls.length, before, 'invalid acknowledgement causes no wallet calls');
  return approved;
}

test('each role must opt in to the current terms and disclosure before signing, even after a fresh review', async t => {
  const w = await world(t), { seller, buyer, chain } = w, draft = await offerDraft(w);
  const original = await rejectMissingOrStale(seller, 'seller');
  await seller.command({ type: 'review.cancel' });
  assert.deepEqual(await readConsents(seller), []);
  assert.equal(chain.counts.signatures, 0);
  await seller.command({ ...draft, fiatMinorUnits: '1100' });
  const sale = confirmManualRisk(seller.snapshot.review, 'seller');
  assert.notEqual(sale.manualRisk.termsHash, original.manualRisk.termsHash);
  assert.equal((await seller.command({ ...original, reviewId: sale.reviewId }, false)).code, 'UNAUTHORIZED');
  assert.equal((await seller.command(original, false)).code, 'REVIEW_EXPIRED');
  // Inspect each real encrypted profile at its first sign request, before the response is available.
  const checks = [];
  chain.hold = async request => {
    if (request.method !== 'eth_signTypedData_v4' || chain.counts.signatures % 2) return;
    const owner = chain.counts.signatures === 0 ? seller : buyer;
    checks.push(await readConsents(owner));
  };
  await seller.command(sale);
  await until(() => buyer.snapshot.trades[0]?.peerAcceptance === 'seller-verified');
  assert.equal(buyer.snapshot.trades[0].manualRiskAcknowledged, false);
  await buyer.command({ type: 'review.prepare', action: 'accept', sessionId: draft.sessionId });
  const purchase = await rejectMissingOrStale(buyer, 'buyer');
  assert.equal(purchase.manualRisk.termsHash, sale.manualRisk.termsHash);
  await buyer.command(purchase);
  await until(() => seller.snapshot.trades[0]?.peerAcceptance === 'both-verified');
  assert.equal(chain.counts.signatures, 4);
  assert.deepEqual(checks, [sale, purchase].map(({ manualRisk }) => [{ version: 1, ...manualRisk, acceptedAtLocalMs: chain.now * 1000 }]));
  for (const owner of [seller, buyer]) {
    assert.equal(owner.snapshot.trades[0].manualRiskAcknowledged, true);
    assert.doesNotMatch(JSON.stringify(owner.snapshot), /sellerWithholdingAcknowledged|acceptedAtLocalMs/);
  }
  assert.doesNotMatch(JSON.stringify(w.hub.events), /manual-v1|sellerWithholdingAcknowledged/);
  assert.equal(chain.counts.sends, 0);
});

test('failed or expired consent commit stops the first terms prompt', async t => {
  for (const expire of [false, true]) {
    const w = await world(t), { seller, chain } = w;
    await offerDraft(w);
    const confirm = confirmManualRisk(seller.snapshot.review, 'seller');
    const before = seller.external.calls.length, swap = seller.store.compareAndSwap;
    seller.store.compareAndSwap = (...args) => {
      if (!expire) throw new VaultStorageError('STORAGE_UNAVAILABLE');
      chain.now += 31;
      return swap(...args);
    };
    const result = await seller.command(confirm, false);
    assert.equal(result.code, expire ? 'CANCELLED' : 'STORAGE_UNAVAILABLE');
    assert.equal(seller.external.calls.length, before);
    assert.equal(chain.counts.signatures, 0);
    assert.equal(seller.snapshot.review, null);
  }
});

async function editSavedConsent(owner, change) {
  const profileId = owner.snapshot.profileId;
  await owner.command({ type: 'profile.lock' });
  const vault = new EncryptedVaultService(owner.store, crypto, { lifecycle: false });
  try {
    const session = await vault.unlock(profileId, PASS); assert.equal(session.ok, true);
    const listed = await vault.list(session.value.sessionId, 'preference'); assert.equal(listed.ok, true);
    const [{ record, raw }] = consents(listed.value);
    const mutation = change === null ? { op: 'delete', id: record.id } : { op: 'put', record: { ...record,
      payload: encodeBase64url(new TextEncoder().encode(JSON.stringify({ ...raw, ...change }))) } };
    assert.equal((await vault.commit(session.value.sessionId, session.value.revision, [mutation])).ok, true);
  } finally { vault.dispose(); }
  await owner.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  await owner.command({ type: 'wallet.connect' });
}

test('legacy recovery observes funded escrow without consent, withholds payment advice and requires a fresh opt-in before a reviewed exit', async t => {
  const w = await world(t), id = await negotiate(w), { seller, buyer, chain } = w;
  const saved = seller.snapshot.trades[0], word = value => BigInt(value).toString(16).padStart(64, '0');
  chain.escrows.set(id, '0x' + [saved.seller, saved.escrowExpirySeconds, 1, saved.buyer, 0, saved.amountBaseUnits].map(word).join(''));
  await editSavedConsent(seller, null);
  await editSavedConsent(buyer, { disclosureVersion: 'manual-v0' });
  for (const owner of [seller, buyer]) {
    const trade = owner.snapshot.trades[0];
    assert.equal(trade.chainState, 'funded');
    assert.equal(trade.manualRiskAcknowledged, false);
  }
  const buyerView = localnetTradeStatus(buyer.snapshot.trades[0], buyer.snapshot.sessions, chain.now * 1000);
  assert.equal(buyerView.status, 'in-escrow'); assert.equal(buyerView.paymentGuidance, 'do-not-pay');
  assert.equal(seller.snapshot.trades[0].canRelease, true);
  assert.equal((await seller.command({ type: 'review.prepare', action: 'release', tradeId: id }, false)).code, 'FIAT_RECEIPT_CONFIRMATION_REQUIRED');
  await seller.command({ type: 'review.prepare', action: 'release', tradeId: id, fiatReceiptConfirmed: true });
  const approved = await rejectMissingOrStale(seller, 'seller');
  assert.equal(chain.counts.sends, 0);
  await seller.command(approved);
  assert.equal(chain.counts.sends, 1);
  assert.equal(seller.snapshot.trades[0].manualRiskAcknowledged, true);
  assert.deepEqual(await readConsents(seller), [{ version: 1, ...approved.manualRisk, acceptedAtLocalMs: chain.now * 1000 }]);
});
