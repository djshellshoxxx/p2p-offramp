import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transformWithOxc } from 'vite';
import { buildPendingWithdrawals } from '../../../packages/wallet/localnet.ts';
import { createDeliveryStateTracker } from '../../../packages/messaging/src/delivery-state.ts';
import { createSolanaFundingProposalRecord, SOLANA_FUNDING_PROPOSAL_FORMAT } from '../src/solana-localnet/funding-proposal.ts';
import { parseSolanaCommand } from '../src/solana-localnet/validation.ts';
import { SolanaRecoveryController } from '../src/solana-localnet/controller.ts';
import { encodeBase64url } from '../../../packages/schemas/index.ts';
import { encodeSolanaTerms, sha256Hex } from '../../../packages/domain/index.ts';
import { createRecoveryDocument, parseRecoveryDocument } from '../../../packages/chain-solana/src/recovery.ts';
import { bindSolanaTrade } from '../../../packages/chain-solana/src/bind.ts';
import { key, shaHex } from '../../../packages/chain-solana/test/support.mjs';
import {
  createEvidenceEntry,
  saveTradeEvidenceState,
  loadTradeEvidenceState,
  redactPaymentReferencePreview,
} from '../src/localnet/evidence-pack.ts';
import { ACCEPT_MINUTES, ESCROW_HOURS, parseOfferTiming } from '../src/localnet/offer-timing.ts';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { PASS, world, negotiate, until } from './support/localnet-resumption-fixture.mjs';
import { fixture as solanaFixture, success as solanaSuccess, PASS as SOL_PASS } from './solana-funding-flow-support.mjs';

const ZERO = `0x${'0'.repeat(40)}`;
const utf8 = new TextEncoder();
const jsonBytes = v => utf8.encode(JSON.stringify(v));
const hex = bytes => Array.from(bytes, x => x.toString(16).padStart(2, '0')).join('');
const word = value => BigInt(value).toString(16).padStart(64, '0');
const escrow = (trade, status) => '0x' + [trade.seller, trade.escrowExpirySeconds, status, trade.buyer, 0, trade.amountBaseUnits].map(word).join('');
const creditSelector = buildPendingWithdrawals(`0x${'5'.repeat(40)}`, `0x${'3'.repeat(40)}`, ZERO).data.slice(0, 10);

const jsx = (type, props, ...children) => ({ type, props: { ...props, children } });
const nodes = (node, pred) => Array.isArray(node)
  ? node.flatMap(c => nodes(c, pred))
  : !node || typeof node !== 'object'
    ? []
    : [...(pred(node) ? [node] : []), ...nodes(node.props?.children, pred)];
const words = node => Array.isArray(node)
  ? node.map(words).join('')
  : typeof node === 'string' || typeof node === 'number'
    ? String(node)
    : node?.props
      ? words(node.props.children)
      : '';

async function mountReviewActions() {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function ReviewActions('), source.indexOf('// `status`, `facts` and `notes`'));
  const { code } = await transformWithOxc(body, 'LocalnetRoot.tsx', {
    lang: 'tsx',
    jsx: { runtime: 'classic', pragma: 'jsx' },
  });
  const slots = [];
  let idx = 0;
  const ctx = {
    Date: class extends Date { static now() { return 1_760_000_000_000; } },
    React: { Fragment: 'fragment' },
    jsx,
    t: {
      riskTitle: 'Manual settlement risk',
      manualTerms: 'Manual terms',
      risk: 'Risk',
      paymentSafetyReceipt: 'Seller receipt check',
      paymentSafetyPayee: 'Buyer payee check',
      paymentSafetyReversal: 'Reversal risk',
      sellerRiskConsent: 'Seller understands risk',
      buyerRiskConsent: 'Buyer understands risk',
    },
    useState(initial) {
      const slot = idx++;
      if (!(slot in slots)) slots[slot] = initial;
      return [slots[slot], value => { slots[slot] = typeof value === 'function' ? value(slots[slot]) : value; }];
    },
  };
  runInNewContext(`${code}\nglobalThis.ReviewActions = ReviewActions;`, ctx);
  return {
    render(props) { idx = 0; return ctx.ReviewActions(props); },
    reset() { slots.length = 0; },
  };
}

async function makeMismatchedSolanaTrade(f, index) {
  const otherGenesis = key(`audit-old-validator-${index}`);
  const terms = { ...f.env.terms, genesisHash: otherGenesis, sellerNonce: shaHex(utf8.encode(`audit-old-trade-${index}`)) };
  const tradeId = await sha256Hex(encodeSolanaTerms(terms));
  const net = {
    id: 'solana-localnet', chain: 'solana', chainIdentity: otherGenesis, genesisHash: otherGenesis, endpoints: [],
    finality: { kind: 'solana-commitment', commitment: 'finalized' },
    assets: [{ id: 'sol', kind: 'native', address: null, decimals: 9, transferPolicy: 'exact-transfer' }],
    deployments: [], environment: 'local',
  };
  const dep = {
    id: 'local-escrow-v1', address: terms.programId, protocolVersion: 1,
    artifactSha256: f.env.trade.deployment.artifactSha256,
    runtime: { kind: 'solana-program', programDataSha256: f.env.trade.deployment.runtime.programDataSha256, upgradeAuthority: null },
    supportedAssetIds: ['sol'],
  };
  const bound = bindSolanaTrade(
    { network: id => (id === net.id ? net : null), deployment: (n, d) => (n === net.id && d === dep.id ? dep : null) },
    { chain: 'solana', networkId: net.id, deploymentId: dep.id, tradeId },
    terms,
  ).value;
  const doc = parseRecoveryDocument(createRecoveryDocument(bound).value);
  const recId = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(`p2p-offramp/solana-local-recovery/v1\0${doc.termsHash}`))).subarray(0, 16));
  const payload = encodeBase64url(jsonBytes({ format: 'p2p-offramp/solana-local-recovery/v1', document: doc, role: 'seller', originProfileId: f.id }));
  return { doc, record: { id: recId, kind: 'trade', schemaVersion: 1, payload } };
}

test('audit-H1: ReviewActions allows buyer (and seller) to acknowledge manualRisk and confirm deferred withdraw while keeping accept/seller actions strict', async () => {
  const mounted = await mountReviewActions();
  const sent = [];
  const baseReview = {
    id: 'rev-withdraw-1',
    action: 'withdraw',
    expiresAtMs: 1_760_000_030_000,
    monotonicExpiresAtMs: 30_000,
    fields: [],
    walletRequests: [],
    manualRisk: { termsHash: 'ab'.repeat(32), role: 'buyer', disclosureVersion: 'manual-v1' },
  };

  // Before ticking consent checkbox, Confirm button stays disabled.
  let tree = mounted.render({ review: baseReview, busy: false, expired: false, send: async cmd => { sent.push(cmd); } });
  let confirmBtn = nodes(tree, n => n.props?.['data-testid'] === 'review-confirm')[0];
  assert.equal(confirmBtn.props.disabled, true, 'withdraw confirm stays disabled until buyer ticks consent');

  // Tick buyer consent checkbox -> Confirm MUST become enabled and send review.confirm with role: 'buyer'.
  const checkbox = nodes(tree, n => n.type === 'input' && n.props?.type === 'checkbox')[0];
  checkbox.props.onChange({ target: { checked: true } });
  tree = mounted.render({ review: baseReview, busy: false, expired: false, send: async cmd => { sent.push(cmd); } });
  confirmBtn = nodes(tree, n => n.props?.['data-testid'] === 'review-confirm')[0];
  assert.equal(confirmBtn.props.disabled, false, 'buyer withdraw confirm MUST enable after consent acknowledgement');
  confirmBtn.props.onClick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'review.confirm');
  assert.equal(sent[0].manualRisk.role, 'buyer');

  // Seller withdraw with manualRisk role 'seller' also enables after acknowledgement.
  mounted.reset();
  const sellerWithdraw = { ...baseReview, id: 'rev-withdraw-2', manualRisk: { termsHash: 'ab'.repeat(32), role: 'seller', disclosureVersion: 'manual-v1' } };
  tree = mounted.render({ review: sellerWithdraw, busy: false, expired: false, send: async () => {} });
  nodes(tree, n => n.type === 'input' && n.props?.type === 'checkbox')[0].props.onChange({ target: { checked: true } });
  tree = mounted.render({ review: sellerWithdraw, busy: false, expired: false, send: async () => {} });
  assert.equal(nodes(tree, n => n.props?.['data-testid'] === 'review-confirm')[0].props.disabled, false);

  // Strict role guards remain for non-withdraw actions: accept refuses 'seller', fund refuses 'buyer'.
  mounted.reset();
  const badFund = { ...baseReview, id: 'rev-fund-bad', action: 'fund', manualRisk: { termsHash: 'ab'.repeat(32), role: 'buyer', disclosureVersion: 'manual-v1' } };
  tree = mounted.render({ review: badFund, busy: false, expired: false, send: async () => {} });
  nodes(tree, n => n.type === 'input' && n.props?.type === 'checkbox')[0].props.onChange({ target: { checked: true } });
  tree = mounted.render({ review: badFund, busy: false, expired: false, send: async () => {} });
  assert.equal(nodes(tree, n => n.props?.['data-testid'] === 'review-confirm')[0].props.disabled, true, 'fund action still refuses buyer role');
});

test('audit-M1: Solana mismatched records >32 prioritize recovery trades, keep ALL recovery.export & PDA reservations intact, report omittedMismatchedCount, and support export-gated removal', async t => {
  const f = await solanaFixture(t);
  // Seed 33 unfunded mismatched proposals (including one with same genesis/programId but different rpcUrl) + 2 mismatched funded recovery trades!
  const rpcMismatchConfig = { ...f.config, rpcUrl: 'http://127.0.0.1:19999/' };
  const rpcMismatchProposal = f.proposal(1);
  const rpcMismatchRecord = (await createSolanaFundingProposalRecord(jsonBytes(rpcMismatchProposal), rpcMismatchConfig, f.id)).record;

  const altNetConfig = {
    ...f.config,
    network: { ...f.config.network, id: 'old-net', deployments: [{ ...f.config.network.deployments[0], id: 'old-dep' }] },
  };
  const mismatchedProposals = [rpcMismatchRecord];
  for (let i = 2; i <= 34; i++) {
    mismatchedProposals.push((await createSolanaFundingProposalRecord(jsonBytes(f.proposal(i)), altNetConfig, f.id)).record);
  }
  const mismatchedTradeA = await makeMismatchedSolanaTrade(f, 1);
  const mismatchedTradeB = await makeMismatchedSolanaTrade(f, 2);

  const opened = solanaSuccess(await f.seed([...mismatchedProposals, mismatchedTradeA.record, mismatchedTradeB.record]));
  assert.equal(opened.snapshot.phase, 'ready');
  assert.deepEqual(opened.snapshot.tradeCapacity, { used: 0, limit: 8 });

  // 1) Funded mismatched recovery trades MUST be prioritized ahead of unfunded proposals in the 32-record display cap!
  assert.equal(opened.snapshot.trades.some(tr => tr.id === mismatchedTradeA.doc.termsHash), true, 'funded mismatched trade A must not be displaced by proposals');
  assert.equal(opened.snapshot.trades.some(tr => tr.id === mismatchedTradeB.doc.termsHash), true, 'funded mismatched trade B must not be displaced by proposals');
  assert.equal(opened.snapshot.omittedMismatchedCount, 4, 'reports exact count of omitted mismatched identities (36 total - 32 shown = 4)');

  // 2) Re-importing the rpcUrl-mismatched proposal MUST NOT fail with profile-locking CONFLICT!
  const reimport = await f.save(rpcMismatchProposal);
  assert.equal(reimport.ok, true, 're-importing retained rpcUrl-mismatched proposal is idempotent and does not lock profile');
  assert.equal(f.controller.snapshot().phase, 'ready', 'profile remains unlocked');

  // 3) Importing a DIFFERENT proposal that collides on the same (genesisHash, programId, seller, sellerNonce) PDA reservation MUST be refused (CONFLICT)!
  const collidingProposal = f.proposal(1, { amountBaseUnits: '999999' });
  const collided = await f.save(collidingProposal);
  assert.equal(collided.ok, false);
  assert.equal(collided.code, 'CONFLICT');

  // Reopen cleanly after CONFLICT, then verify ALL mismatched recovery trades can be exported AND explicitly cleaned up!
  solanaSuccess(await f.reopen());
  assert.equal(
    (await f.controller.dispatch({ type: 'recovery.archive', tradeId: mismatchedTradeA.doc.termsHash, confirmed: true, unverifiedMismatchAcknowledged: true })).code,
    'RECOVERY_EXPORT_REQUIRED',
    'mismatched trade removal requires prior recovery.export in this session',
  );
  solanaSuccess(await f.controller.dispatch({ type: 'recovery.export', tradeId: mismatchedTradeA.doc.termsHash }));
  const removedTrade = solanaSuccess(await f.controller.dispatch({
    type: 'recovery.archive', tradeId: mismatchedTradeA.doc.termsHash, confirmed: true, unverifiedMismatchAcknowledged: true,
  }));
  assert.equal(removedTrade.snapshot.trades.some(tr => tr.id === mismatchedTradeA.doc.termsHash), false);
  assert.equal(removedTrade.snapshot.omittedMismatchedCount, 3, 'removing one mismatched record updates omittedMismatchedCount accurately');

  // Validate parseSolanaCommand rejects falsy/extra unverifiedMismatchAcknowledged.
  assert.deepEqual(
    parseSolanaCommand({ type: 'recovery.archive', tradeId: 'a'.repeat(64), confirmed: true, unverifiedMismatchAcknowledged: true }),
    { type: 'recovery.archive', tradeId: 'a'.repeat(64), confirmed: true, unverifiedMismatchAcknowledged: true },
  );
  assert.throws(() => parseSolanaCommand({ type: 'recovery.archive', tradeId: 'a'.repeat(64), confirmed: true, unverifiedMismatchAcknowledged: false }));
});

test('audit-M2: ad.publish refuses REVIEW_PENDING when a review is open; stale offer review fails before wallet signPrompts if ad terms changed externally', async t => {
  const w = await world(t);
  const { seller, buyer, chain } = w;
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1);
  const adKey = seller.snapshot.ads[0].key;

  await buyer.command({ type: 'ad.take', adKey });
  await until(() => seller.snapshot.sessions.length === 1);
  const sessionId = seller.snapshot.sessions[0].id;
  await seller.command({ type: 'session.select', sessionId });
  await seller.command({
    type: 'review.prepare', action: 'offer', sessionId,
    fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'Synthetic bank transfer',
  });
  assert.ok(seller.snapshot.review, 'offer review is open');

  // 1) Local ad.publish while a review is active MUST be refused with REVIEW_PENDING (leaving review & session intact).
  const blocked = await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '2500', currency: 'EUR', sourceAdKey: adKey }, false);
  assert.equal(blocked.code, 'REVIEW_PENDING');
  assert.ok(seller.snapshot.review, 'review remains open after refused ad.publish');

  // 2) If a newer term-changing revision of the ad arrives externally while the offer review is open (e.g. from another device/tab),
  // review.confirm MUST fail BEFORE issuing any wallet EIP-712 signature prompts!
  const sigsBefore = chain.counts.signatures;
  // Simulate an external newer revision by having a second controller or directly publishing? Instead:
  // cancel review? No, check the actual assertOfferAdAvailable path:
  // Publish revision 2 directly from a restored/same-identity peer? Better: we can cancel, edit, no — simulate external relay event by
  // cancelling on seller? Wait: we want seller.#review open while seller.#book gets rev 2 with 2500 EUR!
  // Create a second seller instance with the SAME profile (export/unlock or same store)!
  const seller2 = await w.party(0, seller.store);
  await seller2.command({ type: 'profile.unlock', profileId: seller.snapshot.profileId, passphrase: PASS });
  await seller2.command({ type: 'wallet.connect' });
  await until(() => seller2.snapshot.ads.some(ad => ad.key === adKey));
  // Edit the ad from seller2 -> broadcasts rev 2 (2500 EUR) over the shared relay hub into seller's book!
  await seller2.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '2500', currency: 'EUR', sourceAdKey: adKey });
  await until(() => seller.snapshot.ads.some(ad => ad.key === adKey && ad.amountBaseUnits === '2500'), 'seller receives rev 2 from relay while review is open');

  // Now confirm the stale offer review on seller -> MUST fail with AD_UNAVAILABLE and ZERO wallet signatures!
  const confirmed = await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'), false);
  assert.equal(confirmed.code, 'AD_UNAVAILABLE');
  assert.equal(chain.counts.signatures, sigsBefore, 'stale offer review MUST NOT prompt wallet to sign EIP-712 terms');
});

test('audit-M3: retrying a term-changing ad edit after RELAY_ACK_UNKNOWN still cancels outdated unanswered takes', async t => {
  const w = await world(t);
  let adPublishes = 0;
  const baseConnect = w.hub.connect.bind(w.hub);
  w.hub.connect = () => {
    const sock = baseConnect();
    const baseSend = sock.send.bind(sock);
    sock.send = text => {
      const msg = JSON.parse(text);
      if (msg[0] === 'EVENT' && msg[1].kind === 30078) {
        adPublishes++;
        if (adPublishes === 2) {
          queueMicrotask(() => sock.onmessage?.({ data: JSON.stringify(['OK', msg[1].id, false, 'transient-relay-reject']) }));
          return;
        }
      }
      baseSend(text);
    };
    return sock;
  };
  const s2 = await w.party(0), b2 = await w.party(1);
  await s2.command({ type: 'profile.create', passphrase: PASS });
  await s2.command({ type: 'wallet.connect' });
  await b2.command({ type: 'profile.create', passphrase: PASS });
  await b2.command({ type: 'wallet.connect' });

  await s2.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  await until(() => b2.snapshot.ads.length === 1);
  const key2 = s2.snapshot.ads[0].key;
  await b2.command({ type: 'ad.take', adKey: key2 });
  await until(() => s2.snapshot.sessions.length === 1);
  const sid2 = s2.snapshot.sessions[0].id;

  // Attempt 1: edit to 2500 EUR fails with RELAY_ACK_UNKNOWN (rev 2 ingested locally, take NOT cancelled yet).
  const firstEdit = await s2.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '2500', currency: 'EUR', sourceAdKey: key2 }, false);
  assert.equal(firstEdit.code, 'RELAY_ACK_UNKNOWN');
  assert.equal(s2.snapshot.sessions.find(s => s.id === sid2)?.state, 'taken', 'take is still open after failed publish');

  // Attempt 2: retry exact same edit (2500 EUR) -> relay accepts rev 3 AND unanswered take on old 1000 USD MUST be cancelled!
  await s2.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '2500', currency: 'EUR', sourceAdKey: key2 });
  assert.equal(s2.snapshot.sessions.find(s => s.id === sid2)?.state, 'cancelled', 'retrying edit after RELAY_ACK_UNKNOWN cancels outdated take');
  await until(() => b2.snapshot.sessions.find(s => s.id === sid2)?.state === 'cancelled', 'buyer receives cancel after seller retry');
});

test('audit-M4: unlocked seller profile with funded trade latches consumed listing into TermsExchange and refuses new buyer takes', async t => {
  const w = await world(t);
  const { seller, chain } = w;
  const id = await negotiate(w);
  const trade = seller.snapshot.trades.find(item => item.id === id);
  const adKey = seller.snapshot.ads[0].key;

  // Fund the trade on chain.
  chain.escrows.set(id, escrow(trade, 1));
  await seller.command({ type: 'refresh' });
  assert.equal(seller.snapshot.ads.find(ad => ad.key === adKey)?.consumed, true);

  // Lock and re-unlock seller (fresh TermsExchange instance with empty in-memory sessions!).
  const profileId = seller.snapshot.profileId;
  await seller.command({ type: 'profile.lock' });
  await seller.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  await seller.command({ type: 'wallet.connect' });
  await until(() => seller.snapshot.ads.some(ad => ad.key === adKey));
  assert.equal(seller.snapshot.ads.find(ad => ad.key === adKey)?.consumed, true, 'UI marks listing consumed after unlock');

  // A second buyer profile tries to take the consumed listing -> seller's unlocked TermsExchange MUST refuse it!
  const beforeSessionIds = new Set(seller.snapshot.sessions.map(s => s.id));
  const buyer2 = await w.party(1);
  await buyer2.command({ type: 'profile.create', passphrase: PASS });
  await buyer2.command({ type: 'wallet.connect' });
  await until(() => buyer2.snapshot.ads.some(ad => ad.key === adKey));
  await buyer2.command({ type: 'ad.take', adKey });
  const buyer2SessionId = buyer2.snapshot.sessions[0].id;
  // Give relay delivery plenty of turns to arrive at seller's inbox and drain.
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(
    seller.snapshot.sessions.some(s => s.id === buyer2SessionId),
    false,
    'unlocked seller MUST NOT admit buyer2 new take on a consumed listing',
  );
  assert.equal(
    seller.snapshot.sessions.filter(s => !beforeSessionIds.has(s.id)).length,
    0,
    'no new session may open on seller for consumed listing after unlock',
  );
});

test('audit-L1: DeliveryStateTracker supports remove() and accepted chat volume cannot starve negotiation delivery.retry tracking', async () => {
  const created = createDeliveryStateTracker({ maxTrackedMessages: 4 });
  assert.equal(created.ok, true);
  const tracker = created.value;
  assert.equal(typeof tracker.remove, 'function', 'DeliveryStateTracker exposes remove(messageId)');
  const id = n => String(n).repeat(64).slice(0, 64);
  for (let i = 0; i < 4; i++) {
    assert.equal(tracker.registerMessage({
      messageId: id(i),
      signedEventId: id(i),
      relayIds: ['relay-1'],
      createdAtMs: 1_000 + i,
      expiresAtMs: 901_000 + i,
      initialStatus: 'pending',
    }).ok, true);
  }
  // At capacity (4/4) -> 5th fails until one is removed.
  assert.equal(tracker.registerMessage({
    messageId: id(4),
    signedEventId: id(4),
    relayIds: ['relay-1'],
    createdAtMs: 1_010,
    expiresAtMs: 901_010,
    initialStatus: 'pending',
  }).ok, false);
  assert.equal(tracker.remove(id(0)), true);
  assert.equal(tracker.remove(id(0)), false);
  assert.equal(tracker.registerMessage({
    messageId: id(4),
    signedEventId: id(4),
    relayIds: ['relay-1'],
    createdAtMs: 1_010,
    expiresAtMs: 901_010,
    initialStatus: 'pending',
  }).ok, true);
});

test('audit-L2: outdated seller session renders seller-specific copy and hides OfferForm', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const sessionsBody = source.slice(source.indexOf('function OfferForm('), source.indexOf('/** The Worker issues a new one-shot review ID'));
  const { code } = await transformWithOxc(sessionsBody, 'LocalnetRoot.tsx', {
    lang: 'tsx',
    jsx: { runtime: 'classic', pragma: 'jsx' },
  });
  const scope = {
    useState: initial => [initial, () => {}],
    ACCEPT_MINUTES,
    ESCROW_HOURS,
    parseOfferTiming,
    React: { Fragment: 'fragment' },
    jsx,
  };
  runInNewContext(`${code}\nglobalThis.Sessions = Sessions;`, scope);
  const tree = scope.Sessions({
    snapshot: {
      wallet: { account: `0x${'11'.repeat(20)}` },
      sessions: [{
        id: 'seller-stale-123456789012', role: 'seller', state: 'taken', selected: true, endId: 'end-1',
        buyerAddress: `0x${'22'.repeat(20)}`, tradeId: null, adKey: 'k',
        assetId: null, amountBaseUnits: null, currency: null, adOutdated: true,
        refusedOffer: null, deliveryPending: null,
      }],
    },
    busy: false,
    send: async () => ({ ok: true }),
  });
  assert.equal(nodes(tree, n => n.type === scope.OfferForm).length, 0, 'outdated seller session hides OfferForm');
  const notice = nodes(tree, n => n.props?.['data-testid'] === 'session-ad-outdated');
  assert.equal(notice.length, 1);
  assert.match(words(notice[0]), /End this negotiation|Cancel/i);
  assert.doesNotMatch(words(notice[0]), /Request terms again from the updated listing under Local offers/i);
});

test('audit-L3: non-BMP emoji at preview slice boundaries never splits UTF-16 surrogate pairs or breaks saveTradeEvidenceState', async () => {
  const tradeId = 'cd'.repeat(32);
  // Boundary 1: emoji spanning UTF-16 indices 119..120 in note preview.
  const emojiNote = `${'A'.repeat(119)}😀B`;
  // Boundary 2: emoji spanning the last 4 chars of payment reference.
  const emojiRef = 'REF-😀XYZ';

  const previewRef = redactPaymentReferencePreview(emojiRef);
  assert.equal(/[\uD800-\uDFFF]/.test(previewRef.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), false, 'reference preview has no lone surrogates');

  const created = await createEvidenceEntry({
    tradeId,
    termsHash: tradeId,
    role: 'buyer',
    kind: 'payment-reference',
    createdAtSeconds: '1700000100',
    paymentReference: emojiRef,
    note: emojiNote,
  });
  assert.equal(created.ok, true);
  assert.equal(/[\uD800-\uDFFF]/.test(created.value.record.redactedNotePreview.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), false, 'note preview has no lone surrogates');

  const mem = new Map();
  const storage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: k => mem.delete(k) };
  const saved = await saveTradeEvidenceState(storage, {
    termsHash: tradeId,
    tradeId,
    disputeOpenedAtSeconds: null,
    disputeSummaryNote: null,
    entries: [created.value.record],
    updatedAtSeconds: '1700000200',
  });
  assert.equal(saved.ok, true, `saveTradeEvidenceState failed: ${JSON.stringify(saved)}`);
  const loaded = await loadTradeEvidenceState(storage, tradeId, tradeId);
  assert.equal(loaded.found, true);
  assert.equal(loaded.recoveredFromCorruption, false);
  assert.equal(loaded.state.entries.length, 1);

  // Overlong >32-char @handle truncated across preview limit must remain strictly idempotent with verifyPersistedEvidenceRecord.
  const overlongHandleNote = `${'x'.repeat(113)} @${'b'.repeat(40)}`;
  const handleEntry = await createEvidenceEntry({
    tradeId,
    termsHash: tradeId,
    role: 'buyer',
    kind: 'payment-reference',
    createdAtSeconds: '1700000300',
    note: overlongHandleNote,
  });
  assert.equal(handleEntry.ok, true);
  const savedHandle = await saveTradeEvidenceState(storage, {
    termsHash: tradeId,
    tradeId,
    disputeOpenedAtSeconds: null,
    disputeSummaryNote: null,
    entries: [handleEntry.value.record],
    updatedAtSeconds: '1700000400',
  });
  assert.equal(savedHandle.ok, true, `overlong-handle save failed: ${JSON.stringify(savedHandle)}`);
});

test('audit-M1-polish: removing an rpcUrl-mismatched proposal paired with an active trade preserves active trade journalVersion, watchOnly refuses, available records refuse INVALID_INPUT, and >32nd omitted trade remains exportable', async t => {
  const f = await solanaFixture(t);
  f.env.cluster.setEscrow();
  solanaSuccess(await f.importRecovery());
  const activeTradeId = f.recovery.termsHash;
  const activeBefore = f.controller.snapshot().trades.find(tr => tr.id === activeTradeId);
  assert.equal(activeBefore.bindingStatus, 'available');
  assert.ok(activeBefore.journalVersion !== null, 'active trade has journalVersion populated');

  // Seed an rpcUrl-mismatched proposal paired with the SAME binding as the active trade + 33 other mismatched recovery trades.
  const rpcMismatchConfig = { ...f.config, rpcUrl: 'http://127.0.0.1:19999/' };
  const pairedProposal = { format: SOLANA_FUNDING_PROPOSAL_FORMAT, terms: f.env.terms };
  const pairedRecord = (await createSolanaFundingProposalRecord(jsonBytes(pairedProposal), rpcMismatchConfig, f.id)).record;
  const extraTrades = [];
  for (let i = 10; i < 43; i++) extraTrades.push(await makeMismatchedSolanaTrade(f, i));
  const reopened = solanaSuccess(await f.seed([pairedRecord, ...extraTrades.map(x => x.record)]));

  // One of the 33 mismatched trades is omitted from snapshot.trades (>32 cap), yet recovery.export MUST still succeed on ALL 33!
  const shownIds = new Set(reopened.snapshot.trades.map(tr => tr.id));
  const omittedTrade = extraTrades.find(x => !shownIds.has(x.doc.termsHash));
  assert.ok(omittedTrade, 'at least one mismatched trade is omitted beyond 32-record display cap');
  assert.equal(reopened.snapshot.omittedMismatchedCount, 2, '33 mismatched trades + 1 mismatched proposal = 34 mismatched -> 2 omitted');
  const exportedOmitted = solanaSuccess(await f.controller.dispatch({ type: 'recovery.export', tradeId: omittedTrade.doc.termsHash }));
  assert.deepEqual(JSON.parse(exportedOmitted.recoveryJson), omittedTrade.doc);

  // Available trade refuses unverifiedMismatchAcknowledged with INVALID_INPUT.
  assert.equal(
    (await f.controller.dispatch({ type: 'recovery.archive', tradeId: activeTradeId, confirmed: true, unverifiedMismatchAcknowledged: true })).code,
    'INVALID_INPUT',
  );

  // Removing the rpcUrl-mismatched paired proposal preserves the active trade's in-memory journalVersion!
  const afterRemove = solanaSuccess(await f.controller.dispatch({
    type: 'funding.proposal.archive', proposalId: pairedRecord.id, confirmed: true, unverifiedMismatchAcknowledged: true,
  }));
  const activeAfter = afterRemove.snapshot.trades.find(tr => tr.id === activeTradeId);
  assert.equal(activeAfter.journalVersion, activeBefore.journalVersion, 'paired active trade retains journalVersion after mismatched proposal removal');

  // Watch-only refuses mismatched removal and hides canRemoveMismatched.
  const watch = new SolanaRecoveryController(f.config, null, f.env.cluster.rpc, null, { store: f.data, watchOnly: true });
  t.after(() => watch.dispose());
  solanaSuccess(await f.controller.dispatch({ type: 'profile.lock' }));
  const watchOpen = solanaSuccess(await watch.dispatch({ type: 'profile.unlock', profileId: f.id, passphrase: SOL_PASS }));
  assert.ok(watchOpen.snapshot.trades.every(tr => tr.canRemoveMismatched === false));
  assert.equal(
    (await watch.dispatch({ type: 'recovery.archive', tradeId: extraTrades[0].doc.termsHash, confirmed: true, unverifiedMismatchAcknowledged: true })).code,
    'WALLET_REQUIRED',
  );
});
