import test from 'node:test';
import assert from 'node:assert/strict';
import { settlementEvidenceFromDeferredPayout, settlementViewOf } from '../src/trade-status.ts';
import { deriveTradeStatus, recommendedFundingDeadline, BUYER_PAYMENT_CUTOFF_SECONDS, BUYER_MIN_PAYMENT_WINDOW_SECONDS, SELLER_FUNDING_CUTOFF_SECONDS, FUNDING_SUBMISSION_MARGIN_SECONDS, TRADE_STATUSES, TRADE_STATUS_MODEL, TRADE_PROGRESS_STEPS } from '../index.ts';

const ACCEPT = '1000', EXPIRY = '5000';
const fresh = (state, finality = 'finalized') => ({ state, finality, freshness: 'fresh' });
const base = (overrides = {}) => ({
  role: 'seller', negotiation: 'accepted', peerAcceptance: 'verified', chain: fresh('absent'), pendingActions: [],
  chainTimeSeconds: '500', deviceTimeSeconds: null, acceptBeforeSeconds: ACCEPT, escrowExpirySeconds: EXPIRY, ...overrides,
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
  // Release is impossible after expiry, so no release checklist is offered.
  assert.deepEqual(seller.releaseRequirements, []); assert.deepEqual(buyer.releaseRequirements, []);
});

test('the buyer is told to pay only while the payment cutoff remains; the seller may still release until expiry', () => {
  assert.equal(BUYER_PAYMENT_CUTOFF_SECONDS, 1800);
  const at = time => deriveTradeStatus(base({ role: 'buyer', chain: fresh('funded'), chainTimeSeconds: time }));
  const last = at(String(5000 - 1800));
  assert.equal(last.nextAction, 'pay-with-agreed-instructions'); assert.equal(last.paymentGuidance, 'follow-agreed-instructions');
  for (const time of [String(5000 - 1799), '4999']) {
    const late = at(time);
    assert.equal(late.status, 'in-escrow'); assert.equal(late.nextAction, 'too-late-to-pay'); assert.equal(late.paymentGuidance, 'do-not-pay');
  }
  const seller = deriveTradeStatus(base({ chain: fresh('funded'), chainTimeSeconds: '4999' }));
  assert.equal(seller.nextAction, 'check-bank-then-release');
  assert.equal(seller.releaseRequirements.find(item => item.id === 'before-refund-deadline').state, 'met');
});

test('a refunded seller is told to return any payment; terminal views never claim nothing else is needed', () => {
  assert.equal(deriveTradeStatus(base({ chain: fresh('refunded') })).nextAction, 'check-refund-return-payment');
  assert.equal(deriveTradeStatus(base({ chain: fresh('released') })).nextAction, 'keep-receipt');
});

test('the G16 funding window decides whether an accepted agreement can still be funded', () => {
  // Fundable while t < acceptBefore and 1800 <= expiry - t <= 604800 (BasicEscrow._bind).
  const terms = { acceptBeforeSeconds: '700000', escrowExpirySeconds: '800000' };
  const at = (time, extra = {}) => deriveTradeStatus(base({ ...terms, chainTimeSeconds: time, ...extra }));
  assert.equal(at(String(800000 - 604801)).nextAction, 'wait-to-fund');
  assert.equal(at(String(800000 - 604801), { role: 'buyer' }).nextAction, 'wait-for-funding');
  assert.equal(at(String(800000 - 604800)).nextAction, 'fund-escrow');
  // The contract accepts funding until acceptBefore; the app stops recommending it FUNDING_SUBMISSION_MARGIN_SECONDS earlier.
  assert.equal(at('699879').nextAction, 'fund-escrow');
  for (const time of ['699880', '699999']) assert.equal(at(time).nextAction, 'too-late-to-fund', time);
  assert.equal(at('700000').status, 'expired');
  const short = { acceptBeforeSeconds: '4900', escrowExpirySeconds: '5000' };
  // Inside the last 45 minutes the contract still accepts funding, but a buyer would be left too little time to pay.
  assert.equal(deriveTradeStatus(base({ ...short, chainTimeSeconds: '3200' })).nextAction, 'too-late-to-fund');
  for (const time of ['3201', '4899']) assert.equal(deriveTradeStatus(base({ ...short, chainTimeSeconds: time })).status, 'expired', time);
});

test('funding is recommended only while the buyer would still get a payment window; both roles see the same limit', () => {
  assert.equal(BUYER_MIN_PAYMENT_WINDOW_SECONDS, 900);
  assert.equal(SELLER_FUNDING_CUTOFF_SECONDS, BUYER_PAYMENT_CUTOFF_SECONDS + BUYER_MIN_PAYMENT_WINDOW_SECONDS);
  const terms = { acceptBeforeSeconds: '799000', escrowExpirySeconds: '800000' };
  const at = (time, role = 'seller') => deriveTradeStatus(base({ ...terms, role, chainTimeSeconds: time }));
  assert.equal(at('797299').nextAction, 'fund-escrow');
  assert.equal(at('797299', 'buyer').nextAction, 'wait-for-funding');
  for (const time of ['797300', '798200']) {
    for (const role of ['seller', 'buyer']) {
      const view = at(time, role);
      assert.equal(view.status, 'accepted'); assert.equal(view.nextAction, 'too-late-to-fund'); assert.notEqual(view.paymentGuidance, 'follow-agreed-instructions');
      // No current step and no release checklist next to advice not to lock.
      assert.equal(view.progress, null); assert.deepEqual(view.releaseRequirements, []);
    }
  }
  assert.equal(at('798201').status, 'expired');
  assert.equal(recommendedFundingDeadline('790000', '800000'), '789880');
  assert.equal(recommendedFundingDeadline('799000', '800000'), '797300');
  assert.equal(recommendedFundingDeadline('120', '2700'), '0');
  for (const [accept, expiry] of [['120', '2699'], ['119', '800000'], ['01', '800000'], [null, '800000'], ['1', 'x'], [1, '800000'], ['1', 800000n]]) assert.equal(recommendedFundingDeadline(accept, expiry), null);
});

test('localnet default terms (accept within 900 s, escrow 3600 s) recommend funding until the funding margin', () => {
  // Regression: a 3600 s funding cutoff once told both people "too late" for every default localnet trade.
  const T = 1_700_000_000n, terms = { acceptBeforeSeconds: String(T + 900n), escrowExpirySeconds: String(T + 3600n) };
  const margin = BigInt(FUNDING_SUBMISSION_MARGIN_SECONDS);
  for (let offset = 0n; offset < 900n; offset += 1n) {
    const chainTimeSeconds = String(T + offset), open = offset < 900n - margin;
    assert.equal(deriveTradeStatus(base({ ...terms, chainTimeSeconds })).nextAction, open ? 'fund-escrow' : 'too-late-to-fund', chainTimeSeconds);
    assert.equal(deriveTradeStatus(base({ ...terms, role: 'buyer', chainTimeSeconds })).nextAction, open ? 'wait-for-funding' : 'too-late-to-fund', chainTimeSeconds);
  }
  assert.equal(recommendedFundingDeadline(terms.acceptBeforeSeconds, terms.escrowExpirySeconds), String(T + 900n - margin));
  assert.equal(deriveTradeStatus(base({ ...terms, chainTimeSeconds: String(T + 900n) })).status, 'expired');
});

test('funding is not recommended inside the funding margin before the acceptance deadline', () => {
  assert.equal(FUNDING_SUBMISSION_MARGIN_SECONDS, 120);
  const terms = { acceptBeforeSeconds: '2000', escrowExpirySeconds: '6000' };
  const at = (time, role = 'seller') => deriveTradeStatus(base({ ...terms, role, chainTimeSeconds: time }));
  assert.equal(at('1879').nextAction, 'fund-escrow');
  for (const time of ['1880', '1999']) for (const role of ['seller', 'buyer']) {
    const view = at(time, role);
    assert.equal(view.status, 'accepted'); assert.equal(view.nextAction, 'too-late-to-fund'); assert.equal(view.progress, null);
    assert.deepEqual(view.releaseRequirements, []);
  }
  assert.equal(at('2000').status, 'expired');
  assert.equal(recommendedFundingDeadline(terms.acceptBeforeSeconds, terms.escrowExpirySeconds), '1880');
});

test('open discussions inside the funding margin before the acceptance deadline do not invite acceptance', () => {
  const terms = { acceptBeforeSeconds: '2000', escrowExpirySeconds: '6000', peerAcceptance: 'absent' };
  for (const [negotiation, role] of [['taken', 'seller'], ['taken', 'buyer'], ['offered', 'seller'], ['offered', 'buyer']]) {
    const inside = deriveTradeStatus(base({ ...terms, negotiation, role, chainTimeSeconds: '1880' }));
    assert.equal(inside.status, 'proposed', `${negotiation}/${role}`); assert.equal(inside.nextAction, 'too-late-to-fund', `${negotiation}/${role}`);
    assert.equal(inside.progress, null);
    assert.notEqual(deriveTradeStatus(base({ ...terms, negotiation, role, chainTimeSeconds: '1879' })).nextAction, 'too-late-to-fund', `${negotiation}/${role}`);
  }
});

test('a device clock ahead of chain time only makes advice more cautious; chain time alone decides status labels', () => {
  // Chain time lags real time (finality delay, an idle chain); the app checks its funding margin on the device clock.
  const accepted = (chainTimeSeconds, deviceTimeSeconds, role = 'seller') => deriveTradeStatus(base({ acceptBeforeSeconds: '2000', escrowExpirySeconds: '6000', chainTimeSeconds, deviceTimeSeconds, role }));
  assert.equal(accepted('1700', null).nextAction, 'fund-escrow');
  assert.equal(accepted('1700', '1500').nextAction, 'fund-escrow', 'an earlier device clock is ignored');
  for (const role of ['seller', 'buyer']) assert.equal(accepted('1700', '1880', role).nextAction, 'too-late-to-fund', role);
  // Past the acceptance deadline on the device clock only: still accepted (not expired), but no funding advice.
  const deviceLate = accepted('1700', '2500');
  assert.equal(deviceLate.status, 'accepted'); assert.equal(deviceLate.nextAction, 'too-late-to-fund');
  assert.equal(accepted('2000', '1000').status, 'expired', 'an earlier device clock cannot reopen a closed window');
  assert.equal(accepted('1700', '3301').nextAction, 'too-late-to-fund', 'the expiry cutoff also uses the later clock');
  // Funded escrow: the buyer payment cutoff uses the later clock; refund-available needs chain time.
  const funded = (chainTimeSeconds, deviceTimeSeconds, role = 'buyer') => deriveTradeStatus(base({ chain: fresh('funded'), chainTimeSeconds, deviceTimeSeconds, role }));
  assert.equal(funded('3000', null).nextAction, 'pay-with-agreed-instructions');
  const late = funded('3000', '3201');
  assert.equal(late.status, 'in-escrow'); assert.equal(late.nextAction, 'too-late-to-pay'); assert.equal(late.paymentGuidance, 'do-not-pay');
  assert.equal(funded('3000', '9000').status, 'in-escrow', 'the device clock never declares the escrow expired');
  assert.equal(funded('3000', '9000', 'seller').nextAction, 'check-bank-then-release');
  assert.equal(funded('3000', '2000').nextAction, 'pay-with-agreed-instructions');
  for (const bad of ['01', '', '1e3', 3000, '-1']) assert.equal(funded('3000', bad).reason, 'invalid-input', String(bad));
});

test('each half of each funding threshold is pinned to the right clock', () => {
  const view = (terms, chainTimeSeconds, deviceTimeSeconds, extra = {}) => deriveTradeStatus(base({ ...terms, chainTimeSeconds, deviceTimeSeconds, ...extra }));
  // Expiry cutoff (2700 s) on the later clock, isolated from the acceptance margin (acceptBefore is far away).
  const wide = { acceptBeforeSeconds: '4000', escrowExpirySeconds: '6000' };
  assert.equal(view(wide, '3000', null).nextAction, 'fund-escrow');
  for (const extra of [{}, { role: 'buyer' }, { negotiation: 'offered', role: 'buyer', peerAcceptance: 'absent' }]) {
    assert.equal(view(wide, '3000', '3300', extra).nextAction, 'too-late-to-fund', JSON.stringify(extra));
  }
  // The 7-day upper bound (wait-to-fund) is a contract rule: chain time alone, so a device clock ahead cannot open it.
  const far = { acceptBeforeSeconds: '1800300000', escrowExpirySeconds: String(1_800_000_000 + 604_830) };
  assert.equal(view(far, '1800000000', null).nextAction, 'wait-to-fund');
  assert.equal(view(far, '1800000000', '1800000060').nextAction, 'wait-to-fund');
  assert.equal(view(far, '1800000000', String(1_800_000_000 + 86_400)).nextAction, 'wait-to-fund');
  // The expiry half of the closed window is chain-only too: a device clock past it gives no terminal label.
  const late = view({ acceptBeforeSeconds: '3000', escrowExpirySeconds: '6000' }, '1700', '4300');
  assert.equal(late.status, 'accepted'); assert.equal(late.nextAction, 'too-late-to-fund'); assert.equal(late.evidence, 'peer-signed'); assert.equal(late.terminal, false);
  // Release checks and the refund-window requirement follow chain time as well.
  const funded = view({}, '3000', '9000', { chain: fresh('funded') });
  assert.deepEqual(funded.releaseRequirements.map(r => [r.id, r.state]),
    [['escrow-funded', 'met'], ['no-pending-transactions', 'met'], ['before-refund-deadline', 'met'], ['seller-confirmed-bank-receipt', 'manual']]);
});

test('negotiation records keep precedence over an expired funding window', () => {
  const closed = { chainTimeSeconds: ACCEPT };
  for (const negotiation of ['rejected', 'cancelled']) {
    const view = deriveTradeStatus(base({ ...closed, negotiation, peerAcceptance: 'absent' }));
    assert.equal(view.status, 'cancelled', negotiation);
    assert.equal(deriveTradeStatus(base({ ...closed, negotiation })).reason, 'conflicting-records', negotiation);
  }
  const invalid = deriveTradeStatus(base({ ...closed, peerAcceptance: 'invalid' }));
  assert.equal(invalid.status, 'indeterminate'); assert.equal(invalid.reason, 'acceptance-invalid');
});

test('dead ends that cannot continue list no release checks', () => {
  for (const input of [{ negotiation: 'none', peerAcceptance: 'absent' }, { negotiation: 'none', peerAcceptance: 'unknown' }, { peerAcceptance: 'invalid' }]) {
    const view = deriveTradeStatus(base(input));
    assert.equal(view.nextAction, 'start-new-negotiation', JSON.stringify(input)); assert.deepEqual(view.releaseRequirements, [], JSON.stringify(input));
  }
});

test('open discussions whose terms could only be funded too late do not invite an offer or an acceptance', () => {
  const terms = { acceptBeforeSeconds: '4000', escrowExpirySeconds: '5000', chainTimeSeconds: '2300' };
  for (const [negotiation, role] of [['taken', 'seller'], ['taken', 'buyer'], ['offered', 'seller'], ['offered', 'buyer'], ['accepted', 'seller']]) {
    const view = deriveTradeStatus(base({ ...terms, negotiation, role, peerAcceptance: 'absent' }));
    assert.equal(view.status, 'proposed', `${negotiation}/${role}`); assert.equal(view.nextAction, 'too-late-to-fund', `${negotiation}/${role}`);
    assert.equal(view.progress, null);
  }
  // An unverifiable acceptance still reads as unknown first: the app cannot tell which terms bind.
  assert.equal(deriveTradeStatus(base({ ...terms, peerAcceptance: 'unknown' })).reason, 'acceptance-unverified');
  // One second earlier the same discussion is still open.
  assert.equal(deriveTradeStatus(base({ ...terms, chainTimeSeconds: '2299', negotiation: 'offered', role: 'buyer', peerAcceptance: 'absent' })).nextAction, 'review-offer');
});

test('terms with no usable negotiation record still expire once the funding window closes', () => {
  for (const peerAcceptance of ['absent', 'unknown']) {
    const closed = deriveTradeStatus(base({ negotiation: 'none', peerAcceptance, chainTimeSeconds: ACCEPT }));
    assert.equal(closed.status, 'expired', peerAcceptance); assert.equal(closed.nextAction, 'start-new-negotiation');
    const open = deriveTradeStatus(base({ negotiation: 'none', peerAcceptance, chainTimeSeconds: '500' }));
    assert.equal(open.status, 'indeterminate', peerAcceptance); assert.equal(open.reason, 'acceptance-unverified');
  }
});

test('release checks disappear whenever release is impossible; too-late-to-pay points at the release step', () => {
  const after = { chainTimeSeconds: '6000' };
  for (const extra of [{ pendingActions: ['refund'] }, { chain: fresh('refunded', 'provisional') }, { pendingActions: ['release'] }]) {
    const view = deriveTradeStatus(base({ chain: fresh('funded'), ...after, ...extra }));
    assert.deepEqual(view.releaseRequirements, [], JSON.stringify(extra));
  }
  const late = deriveTradeStatus(base({ role: 'buyer', chain: fresh('funded'), chainTimeSeconds: '4999' }));
  assert.deepEqual(late.progress, { current: 'release', path: 'release' });
});

test('an unknown acceptance on an accepted negotiation reads as status unknown, not a discussion', () => {
  const view = deriveTradeStatus(base({ peerAcceptance: 'unknown', chainTimeSeconds: '500' }));
  assert.equal(view.status, 'indeterminate'); assert.equal(view.reason, 'acceptance-unverified'); assert.equal(view.nextAction, 'refresh');
  assert.equal(deriveTradeStatus(base({ peerAcceptance: 'absent', chainTimeSeconds: '500' })).status, 'proposed');
});

test('an unfunded negotiation in any open state expires once it can no longer be funded', () => {
  for (const negotiation of ['taken', 'offered', 'accepted']) for (const peerAcceptance of ['absent', 'unknown']) {
    const view = deriveTradeStatus(base({ negotiation, peerAcceptance, chainTimeSeconds: ACCEPT }));
    assert.equal(view.status, 'expired', `${negotiation}/${peerAcceptance}`); assert.equal(view.nextAction, 'start-new-negotiation');
  }
  assert.equal(deriveTradeStatus(base({ negotiation: 'accepted', peerAcceptance: 'unknown', chainTimeSeconds: '999' })).nextAction, 'refresh');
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
  const times = [null, '0', '999', ACCEPT, '3200', '3201', '4999', EXPIRY, '18446744073709551615'];
  let count = 0;
  for (const role of roles) for (const negotiation of negotiations) for (const peerAcceptance of acceptances)
    for (const chainOption of [null, ...states.flatMap(state => finalities.flatMap(finality => freshnesses.map(freshness => ({ state, finality, freshness }))))])
      for (const pendingActions of pendings) for (const chainTimeSeconds of times) for (const deviceTimeSeconds of [null, '3201']) {
        const input = { role, negotiation, peerAcceptance, chain: chainOption, pendingActions, chainTimeSeconds, deviceTimeSeconds, acceptBeforeSeconds: ACCEPT, escrowExpirySeconds: EXPIRY };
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
          assert.ok(chainTimeSeconds !== null && BigInt(EXPIRY) - BigInt(chainTimeSeconds) >= BigInt(BUYER_PAYMENT_CUTOFF_SECONDS));
          assert.ok(deviceTimeSeconds === null || BigInt(EXPIRY) - BigInt(deviceTimeSeconds) >= BigInt(BUYER_PAYMENT_CUTOFF_SECONDS), JSON.stringify(input));
        }
        // Without settlement evidence no status, label or combination claims a credit or a delivery.
        assert.equal(view.settlement !== null, view.status === 'completed' || view.status === 'refunded');
        if (view.settlement) assert.deepEqual([view.settlement.credit, view.settlement.delivery], ['unknown', 'unknown']);
        if (role === 'seller') assert.equal(view.paymentGuidance, 'not-applicable');
        if (view.status === 'refund-available' || view.terminal) assert.deepEqual(view.releaseRequirements, []);
        if (!healthy && chainOption !== null) assert.equal(view.status, 'indeterminate');
        assert.notEqual(view.reason, 'invalid-input', JSON.stringify(input));
      }
  assert.ok(count > 10000, `exercised ${count} combinations`);
});

test('docs/ux/trade-status-model.json is the exact published copy of TRADE_STATUS_MODEL', async () => {
  const { readFile } = await import('node:fs/promises');
  const published = JSON.parse(await readFile(new URL('../../../docs/ux/trade-status-model.json', import.meta.url), 'utf8'));
  assert.deepEqual(published, JSON.parse(JSON.stringify(TRADE_STATUS_MODEL)));
  assert.deepEqual(Object.keys(published.statuses).sort(), [...TRADE_STATUSES].sort());
});

const EVM_EVIDENCE = [
  // payout, withdrawal, credit, delivery
  ['unknown', 'none', 'unknown', 'unknown'], ['pushed', 'none', 'not-created', 'received'], ['deferred', 'none', 'created', 'awaiting-withdrawal'],
  ['deferred', 'unproven', 'created', 'withdrawal-unproven'], ['deferred', 'provisional', 'created', 'provisional'], ['deferred', 'finalized', 'created', 'received'],
];
const SOLANA_EVIDENCE = [['unknown', 'unknown'], ['not-observed', 'awaiting-payout'], ['provisional', 'provisional'], ['finalized', 'received']];

test('L11-5 decision, credit and delivery are three facts, and each chain keeps its own payout model', () => {
  for (const [state, recipient, status] of [['released', 'buyer', 'completed'], ['refunded', 'seller', 'refunded']]) {
    const settled = settlement => deriveTradeStatus(base({ role: 'buyer', chain: fresh(state), ...(settlement === undefined ? {} : { settlement }) }));
    for (const none of [undefined, null]) {
      assert.deepEqual(settled(none).settlement, { chain: null, decision: state, recipient, credit: 'unknown', delivery: 'unknown' });
    }
    for (const [payout, withdrawal, credit, delivery] of EVM_EVIDENCE) {
      const view = settled({ chain: 'evm', payout, withdrawal });
      assert.equal(view.status, status);
      assert.deepEqual(view.settlement, { chain: 'evm', decision: state, recipient, credit, delivery });
      assert.ok(Object.isFrozen(view.settlement));
    }
    for (const [payout, delivery] of SOLANA_EVIDENCE) {
      assert.deepEqual(settled({ chain: 'solana', payout }).settlement, { chain: 'solana', decision: state, recipient, credit: 'not-used', delivery });
    }
  }
  // The buyer is sent to look at their wallet until this trade's own delivery is final.
  const next = settlement => deriveTradeStatus(base({ role: 'buyer', chain: fresh('released'), settlement })).nextAction;
  assert.equal(next(null), 'check-wallet-keep-receipt');
  assert.equal(next({ chain: 'evm', payout: 'deferred', withdrawal: 'unproven' }), 'check-wallet-keep-receipt');
  assert.equal(next({ chain: 'solana', payout: 'not-observed' }), 'check-wallet-keep-receipt');
  assert.equal(next({ chain: 'evm', payout: 'pushed', withdrawal: 'none' }), 'keep-receipt');
});

test('L11-5 a credit balance, a mixed-chain shape or an impossible withdrawal is refused, never read as delivery', () => {
  let reads = 0;
  const trap = { chain: 'evm', withdrawal: 'none' }; Object.defineProperty(trap, 'payout', { enumerable: true, get() { reads++; return 'pushed'; } });
  for (const [index, settlement] of [
    { chain: 'evm', payout: 'deferred', withdrawal: 'none', creditOf: '0' }, { chain: 'evm', creditOf: '0' }, { chain: 'evm', payout: 'deferred' },
    { chain: 'solana', payout: 'deferred' }, { chain: 'solana', payout: 'finalized', withdrawal: 'none' }, { chain: 'evm', payout: 'finalized', withdrawal: 'none' },
    { chain: 'evm', payout: 'pushed', withdrawal: 'finalized' }, { chain: 'evm', payout: 'unknown', withdrawal: 'provisional' },
    { payout: 'pushed', withdrawal: 'none' }, { chain: 'other', payout: 'pushed', withdrawal: 'none' }, 'paid', true, [], trap,
  ].entries()) {
    const view = deriveTradeStatus(base({ chain: fresh('released'), settlement }));
    assert.deepEqual([view.status, view.reason, view.settlement], ['indeterminate', 'invalid-input', null], `case ${index}`);
  }
  assert.equal(reads, 0);
});

test('L11-5 settlement evidence never settles, unblocks or outruns the escrow read', () => {
  const pushed = { chain: 'evm', payout: 'pushed', withdrawal: 'none' }, paid = { chain: 'solana', payout: 'finalized' };
  for (const settlement of [pushed, paid]) {
    for (const freshness of ['loading', 'stale', 'unavailable', 'reorged']) {
      const view = deriveTradeStatus(base({ chain: { ...fresh('released'), freshness }, settlement }));
      assert.deepEqual([view.status, view.settlement], ['indeterminate', null]);
    }
    assert.equal(deriveTradeStatus(base({ chain: fresh('released', 'provisional'), settlement })).status, 'awaiting-confirmation');
    assert.equal(deriveTradeStatus(base({ chain: fresh('released'), pendingActions: ['other'], settlement })).settlement, null);
    // A finalized escrow that is still open contradicts a finalized settlement: nobody is told to pay, fund or release.
    for (const state of ['absent', 'funded']) for (const role of ['seller', 'buyer']) {
      const view = deriveTradeStatus(base({ role, chain: fresh(state), settlement }));
      assert.deepEqual([view.status, view.reason, view.nextAction, view.settlement], ['indeterminate', 'conflicting-records', 'refresh', null]);
    }
  }
  // Evidence that claims nothing changes nothing.
  for (const settlement of [null, { chain: 'evm', payout: 'unknown', withdrawal: 'none' }, { chain: 'solana', payout: 'not-observed' }]) {
    assert.deepEqual(deriveTradeStatus(base({ chain: fresh('funded'), settlement })), deriveTradeStatus(base({ chain: fresh('funded') })));
  }
});

test('L11-5 every deferred-payout status keeps its own meaning, and only finalized trade evidence is received', () => {
  const statuses = ['push-settled', 'deferred-pending', 'credit-change-unproven', 'withdrawn-provisional', 'withdrawn-finalized'];
  const views = statuses.map(status => settlementViewOf('released', settlementEvidenceFromDeferredPayout(status)));
  assert.deepEqual(views.map(view => view.delivery), ['received', 'awaiting-withdrawal', 'withdrawal-unproven', 'provisional', 'received']);
  assert.equal(new Set(views.map(view => `${view.credit}/${view.delivery}`)).size, statuses.length);
  for (const unknown of ['paid', 'toString', undefined, null]) assert.equal(settlementEvidenceFromDeferredPayout(unknown), null);
  const model = TRADE_STATUS_MODEL.settlement;
  assert.deepEqual(Object.keys(model.credit).sort(), [...new Set([...EVM_EVIDENCE.map(row => row[2]), 'not-used'])].sort());
  assert.deepEqual(Object.keys(model.delivery).sort(), [...new Set([...EVM_EVIDENCE.map(row => row[3]), ...SOLANA_EVIDENCE.map(row => row[1])])].sort());
  assert.deepEqual([...model.appliesTo], ['completed', 'refunded']);
});
