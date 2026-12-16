import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveTradeStatus, TRADE_STATUSES, TRADE_STATUS_MODEL, TRADE_PROGRESS_STEPS } from '../index.ts';

const ACCEPT = '1000', EXPIRY = '5000';
const fresh = (state, finality = 'finalized') => ({ state, finality, freshness: 'fresh' });
const base = (overrides = {}) => ({
  role: 'seller', negotiation: 'accepted', peerAcceptance: 'verified', chain: fresh('absent'), pendingActions: [],
  chainTimeSeconds: '500', acceptBeforeSeconds: ACCEPT, escrowExpirySeconds: EXPIRY, ...overrides,
});
const SUCCESS = new Set(['completed']);

test('status vocabulary and machine-readable model agree exactly', () => {
  assert.deepEqual([...TRADE_STATUSES].sort(), Object.keys(TRADE_STATUS_MODEL.statuses).sort());
  assert.deepEqual([...TRADE_PROGRESS_STEPS], ['agree', 'fund', 'pay', 'release', 'done']);
  for (const [status, entry] of Object.entries(TRADE_STATUS_MODEL.statuses)) {
    assert.equal(typeof entry.terminal, 'boolean', status);
    assert.ok(['none', 'local', 'peer-signed', 'chain-provisional', 'chain-finalized'].includes(entry.minimumEvidence), status);
  }
  assert.ok(Object.isFrozen(TRADE_STATUS_MODEL) && Object.isFrozen(TRADE_STATUSES));
  // Statuses the basic escrow cannot evidence are documented, not emitted.
  assert.deepEqual(Object.keys(TRADE_STATUS_MODEL.notRepresented).sort(), ['disputed', 'payment-reported', 'payment-verified']);
});

test('negotiation without chain funding stays proposed and tells each role what to do', () => {
  const offered = deriveTradeStatus(base({ negotiation: 'offered', peerAcceptance: 'absent' }));
  assert.equal(offered.status, 'proposed'); assert.equal(offered.nextAction, 'wait-for-acceptance'); assert.equal(offered.evidence, 'local');
  assert.equal(deriveTradeStatus(base({ role: 'buyer', negotiation: 'offered', peerAcceptance: 'absent' })).nextAction, 'review-offer');
  assert.equal(deriveTradeStatus(base({ negotiation: 'taken', peerAcceptance: 'absent' })).nextAction, 'send-offer');
  assert.equal(deriveTradeStatus(base({ role: 'buyer', negotiation: 'taken', peerAcceptance: 'absent' })).nextAction, 'wait-for-offer');
  assert.equal(offered.progress.current, 'agree');
});

test('accepted agreement: seller funds, buyer must not pay yet', () => {
  const seller = deriveTradeStatus(base());
  assert.equal(seller.status, 'accepted'); assert.equal(seller.nextAction, 'fund-escrow'); assert.equal(seller.evidence, 'peer-signed');
  assert.equal(seller.progress.current, 'fund');
  const buyer = deriveTradeStatus(base({ role: 'buyer' }));
  assert.equal(buyer.nextAction, 'wait-for-funding'); assert.equal(buyer.paymentGuidance, 'do-not-pay');
});

test('chain time at or past the acceptance deadline expires an unfunded agreement (chain clock, not device clock)', () => {
  assert.equal(deriveTradeStatus(base({ chainTimeSeconds: '999' })).status, 'accepted');
  const expired = deriveTradeStatus(base({ chainTimeSeconds: ACCEPT }));
  assert.equal(expired.status, 'expired'); assert.equal(expired.terminal, true); assert.equal(expired.nextAction, 'start-new-negotiation');
  assert.equal(deriveTradeStatus(base({ role: 'buyer', chainTimeSeconds: '4000' })).paymentGuidance, 'do-not-pay');
});

test('rejected or cancelled negotiations are cancelled when nothing was funded', () => {
  for (const negotiation of ['rejected', 'cancelled']) {
    const view = deriveTradeStatus(base({ negotiation, peerAcceptance: 'absent' }));
    assert.equal(view.status, 'cancelled'); assert.equal(view.terminal, true); assert.equal(view.progress, null);
  }
});

test('finalized funding is in escrow; buyer may follow instructions before expiry, seller checks bank', () => {
  const seller = deriveTradeStatus(base({ chain: fresh('funded') }));
  assert.equal(seller.status, 'in-escrow'); assert.equal(seller.evidence, 'chain-finalized');
  assert.equal(seller.nextAction, 'check-bank-then-release'); assert.equal(seller.progress.current, 'pay');
  const buyer = deriveTradeStatus(base({ role: 'buyer', chain: fresh('funded') }));
  assert.equal(buyer.nextAction, 'pay-with-agreed-instructions'); assert.equal(buyer.paymentGuidance, 'follow-agreed-instructions');
  const requirements = Object.fromEntries(seller.releaseRequirements.map(item => [item.id, item.state]));
  assert.deepEqual(requirements, { 'escrow-funded': 'met', 'no-pending-transactions': 'met', 'before-refund-deadline': 'met', 'seller-confirmed-bank-receipt': 'manual' });
});

test('chain authority wins over negotiation labels once funding is observed', () => {
  for (const negotiation of ['none', 'taken', 'offered', 'accepted', 'rejected', 'cancelled'])
    assert.equal(deriveTradeStatus(base({ negotiation, peerAcceptance: 'absent', chain: fresh('funded') })).status, 'in-escrow');
});

test('at or after the refund deadline the escrow becomes refundable and the buyer must not pay', () => {
  const seller = deriveTradeStatus(base({ chain: fresh('funded'), chainTimeSeconds: EXPIRY }));
  assert.equal(seller.status, 'refund-available'); assert.equal(seller.nextAction, 'refund-escrow');
  const buyer = deriveTradeStatus(base({ role: 'buyer', chain: fresh('funded'), chainTimeSeconds: '9000' }));
  assert.equal(buyer.status, 'refund-available'); assert.equal(buyer.paymentGuidance, 'do-not-pay'); assert.equal(buyer.nextAction, 'do-not-pay-contact-seller');
  assert.equal(seller.releaseRequirements.find(item => item.id === 'before-refund-deadline').state, 'unmet');
});

test('unknown chain time never opens the release window or the refund path', () => {
  const view = deriveTradeStatus(base({ chain: fresh('funded'), chainTimeSeconds: null }));
  assert.equal(view.status, 'in-escrow');
  assert.equal(view.releaseRequirements.find(item => item.id === 'before-refund-deadline').state, 'unknown');
  assert.equal(view.nextAction, 'refresh');
  assert.equal(deriveTradeStatus(base({ role: 'buyer', chain: fresh('funded'), chainTimeSeconds: null })).paymentGuidance, 'do-not-pay');
});

test('provisional chain results or unresolved transactions are "awaiting confirmation", never success', () => {
  for (const state of ['funded', 'released', 'refunded']) {
    const view = deriveTradeStatus(base({ chain: fresh(state, 'provisional') }));
    assert.equal(view.status, 'awaiting-confirmation', state); assert.equal(view.evidence, 'chain-provisional'); assert.equal(view.terminal, false);
    assert.equal(view.nextAction, 'wait-for-confirmation');
  }
  const pending = deriveTradeStatus(base({ chain: fresh('funded'), pendingActions: ['release'] }));
  assert.equal(pending.status, 'awaiting-confirmation'); assert.equal(pending.nextAction, 'reconcile-pending'); assert.equal(pending.progress.current, 'release');
  assert.equal(deriveTradeStatus(base({ pendingActions: ['fund'] })).progress.current, 'fund');
  assert.equal(deriveTradeStatus(base({ pendingActions: ['other'] })).progress, null);
  assert.equal(deriveTradeStatus(base({ role: 'buyer', chain: fresh('funded'), pendingActions: ['refund'] })).paymentGuidance, 'do-not-pay');
});

test('finalized release completes; finalized refund is refunded; both are terminal with receipts', () => {
  const done = deriveTradeStatus(base({ chain: fresh('released') }));
  assert.equal(done.status, 'completed'); assert.equal(done.terminal, true); assert.equal(done.progress.current, 'done'); assert.equal(done.progress.path, 'release');
  assert.equal(deriveTradeStatus(base({ role: 'buyer', chain: fresh('released') })).nextAction, 'check-wallet-keep-receipt');
  const refunded = deriveTradeStatus(base({ chain: fresh('refunded') }));
  assert.equal(refunded.status, 'refunded'); assert.equal(refunded.terminal, true); assert.equal(refunded.progress.path, 'refund');
  assert.equal(deriveTradeStatus(base({ role: 'buyer', chain: fresh('refunded') })).nextAction, 'if-paid-contact-seller');
});

test('unhealthy chain reads veto every historical label, including terminal ones', () => {
  for (const freshness of ['loading', 'stale', 'unavailable', 'reorged']) {
    for (const state of ['absent', 'funded', 'released', 'refunded']) for (const role of ['seller', 'buyer']) {
      const view = deriveTradeStatus(base({ role, chain: { state, finality: 'finalized', freshness } }));
      assert.equal(view.status, 'indeterminate'); assert.equal(view.reason, `chain-${freshness}`); assert.equal(view.evidence, 'none');
      assert.equal(view.paymentGuidance, role === 'buyer' ? 'do-not-pay' : 'not-applicable');
      assert.equal(view.nextAction, 'refresh');
    }
  }
});

test('a restored agreement without verified acceptance cannot proceed', () => {
  const view = deriveTradeStatus(base({ negotiation: 'none', peerAcceptance: 'absent' }));
  assert.equal(view.status, 'indeterminate'); assert.equal(view.reason, 'acceptance-unverified'); assert.equal(view.nextAction, 'start-new-negotiation');
  assert.equal(deriveTradeStatus(base({ negotiation: 'none', peerAcceptance: 'verified' })).status, 'accepted');
  assert.equal(deriveTradeStatus(base({ negotiation: 'accepted', peerAcceptance: 'invalid' })).reason, 'acceptance-invalid');
});

test('not-yet-read chain leaves an accepted agreement at accepted with a refresh, never funded', () => {
  const view = deriveTradeStatus(base({ chain: null }));
  assert.equal(view.status, 'accepted'); assert.equal(view.nextAction, 'refresh');
  assert.equal(deriveTradeStatus(base({ role: 'buyer', chain: null })).paymentGuidance, 'do-not-pay');
});

test('malformed or hostile input fails safe to indeterminate/invalid-input', () => {
  const hostile = [
    null, 42, [], base({ role: 'arbiter' }), base({ negotiation: 'paid' }), base({ peerAcceptance: true }),
    base({ chain: { state: 'funded', finality: 'final', freshness: 'fresh' } }), base({ chain: { state: 'funded', finality: 'finalized' } }),
    base({ pendingActions: 'fund' }), base({ pendingActions: ['steal'] }), base({ pendingActions: new Array(65).fill('fund') }),
    base({ chainTimeSeconds: '-1' }), base({ chainTimeSeconds: '01' }), base({ chainTimeSeconds: 12 }), base({ acceptBeforeSeconds: '1e3' }),
    base({ escrowExpirySeconds: '18446744073709551616' }), base({ escrowExpirySeconds: ' 5000' }), base({ acceptBeforeSeconds: '6000' }),
    Object.assign(Object.create({ role: 'seller' }), base()),
  ];
  for (const input of hostile) {
    const view = deriveTradeStatus(input);
    assert.equal(view.status, 'indeterminate'); assert.equal(view.reason, 'invalid-input'); assert.equal(view.authorizes, false);
    assert.equal(view.paymentGuidance, 'do-not-pay');
  }
  // Getters are never invoked: an accessor cannot report one value to validation and another to derivation.
  let reads = 0;
  const trap = base(); Object.defineProperty(trap, 'role', { enumerable: true, get() { reads++; return 'seller'; } });
  assert.equal(deriveTradeStatus(trap).reason, 'invalid-input'); assert.equal(reads, 0);
});

test('property: every valid combination yields one frozen, non-authorizing view; success only with finalized fresh chain evidence', () => {
  const roles = ['seller', 'buyer'], negotiations = ['none', 'taken', 'offered', 'accepted', 'rejected', 'cancelled'];
  const acceptances = ['absent', 'verified', 'invalid', 'unknown'], states = ['absent', 'funded', 'released', 'refunded'];
  const finalities = ['finalized', 'provisional'], freshnesses = ['fresh', 'loading', 'stale', 'unavailable', 'reorged'];
  const pendings = [[], ['approve'], ['fund'], ['release'], ['refund'], ['other'], ['fund', 'release']];
  const times = [null, '0', '999', ACCEPT, '4999', EXPIRY, '18446744073709551615'];
  let count = 0;
  for (const role of roles) for (const negotiation of negotiations) for (const peerAcceptance of acceptances)
    for (const chainOption of [null, ...states.flatMap(state => finalities.flatMap(finality => freshnesses.map(freshness => ({ state, finality, freshness }))))])
      for (const pendingActions of pendings) for (const chainTimeSeconds of times) {
        const input = { role, negotiation, peerAcceptance, chain: chainOption, pendingActions, chainTimeSeconds, acceptBeforeSeconds: ACCEPT, escrowExpirySeconds: EXPIRY };
        const view = deriveTradeStatus(input); count++;
        assert.ok(TRADE_STATUSES.includes(view.status));
        assert.ok(Object.isFrozen(view) && Object.isFrozen(view.releaseRequirements));
        assert.equal(view.authorizes, false);
        assert.equal(view.terminal, TRADE_STATUS_MODEL.statuses[view.status].terminal);
        const healthy = chainOption !== null && chainOption.freshness === 'fresh';
        if (SUCCESS.has(view.status) || view.status === 'refunded' || view.status === 'in-escrow' || view.status === 'refund-available') {
          assert.ok(healthy && chainOption.finality === 'finalized' && pendingActions.length === 0, JSON.stringify(input));
          assert.equal(view.evidence, 'chain-finalized');
        }
        if (view.paymentGuidance === 'follow-agreed-instructions') {
          assert.equal(role, 'buyer'); assert.equal(view.status, 'in-escrow');
          assert.ok(chainTimeSeconds !== null && BigInt(chainTimeSeconds) < BigInt(EXPIRY));
        }
        if (role === 'seller') assert.equal(view.paymentGuidance, 'not-applicable');
        if (!healthy && chainOption !== null) assert.equal(view.status, 'indeterminate');
      }
  assert.ok(count > 10000, `exercised ${count} combinations`);
});

test('docs/ux/trade-status-model.json is the exact published copy of TRADE_STATUS_MODEL', async () => {
  const { readFile } = await import('node:fs/promises');
  const published = JSON.parse(await readFile(new URL('../../../docs/ux/trade-status-model.json', import.meta.url), 'utf8'));
  assert.deepEqual(published, JSON.parse(JSON.stringify(TRADE_STATUS_MODEL)));
  assert.deepEqual(Object.keys(published.statuses).sort(), [...TRADE_STATUSES].sort());
});
