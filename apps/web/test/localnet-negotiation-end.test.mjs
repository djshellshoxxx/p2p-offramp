import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { transformWithOxc } from 'vite';
import { parseLocalnetCommand } from '../src/localnet/validation.ts';
import { EncryptedVaultService } from '../../../packages/storage/index.ts';
import { CandidatePeerReplayLedger } from '../../../packages/wallet/localnet.ts';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { PASS, RESTORED_PASS, world, negotiate, until } from './support/localnet-resumption-fixture.mjs';

const end = (session, type = 'session.cancel') => ({ type, sessionId: session.id, endId: session.endId, tradeId: session.tradeId });
const select = async party => {
  await party.command({ type: 'session.select', sessionId: party.snapshot.sessions[0].id });
  return party.snapshot.sessions[0];
};
async function taken(w) {
  await w.seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  await until(() => w.buyer.snapshot.ads.length === 1);
  await w.buyer.command({ type: 'ad.take', adKey: w.buyer.snapshot.ads[0].key });
  await until(() => w.seller.snapshot.sessions.length === 1);
}

test('end commands require an exact selected session and terms, with no reason, wallet or free text fields', () => {
  const valid = { type: 'session.reject', sessionId: 'active', endId: 'ab'.repeat(16), tradeId: 'cd'.repeat(32) };
  assert.deepEqual(parseLocalnetCommand(valid), valid);
  const cancel = { ...valid, type: 'session.cancel', tradeId: null };
  assert.deepEqual(parseLocalnetCommand(cancel), cancel);
  for (const invalid of [{ tradeId: null }, { tradeId: undefined }, { tradeId: 'dead' }, { endId: '' },
    { sessionId: 'a'.repeat(301) }, { reason: 'personal details' }, { walletRequests: [] }]) {
    assert.throws(() => parseLocalnetCommand({ ...valid, ...invalid }));
  }
});

test('taken cancellation retires a matching seller offer review and a repeated take needs a new selection', async t => {
  const w = await world(t), { buyer, seller, chain } = w;
  await taken(w);
  const session = await select(buyer), sellerView = await select(seller), before = { ...chain.counts };
  await seller.command({ type: 'review.prepare', action: 'offer', sessionId: sellerView.id, fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'Synthetic' });
  const reviewId = seller.snapshot.review.id;
  await buyer.command(end(session));
  await until(() => seller.snapshot.sessions[0]?.state === 'cancelled');
  assert.equal(seller.snapshot.review, null);
  assert.equal((await seller.controller.dispatch({ type: 'review.confirm', reviewId })).ok, false);
  assert.equal(buyer.snapshot.trades.length, 0);
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads[0].key });
  await until(() => seller.snapshot.sessions[0]?.state === 'taken');
  assert.equal(seller.snapshot.sessions[0].selected, false);
  assert.equal(buyer.snapshot.sessions[0].selected, false);
  const next = await select(buyer);
  assert.notEqual(session.id, next.id);
  assert.equal(next.id, seller.snapshot.sessions[0].id);
  assert.notEqual(session.endId, next.endId);
  await buyer.command(end(session), false);
  assert.equal(buyer.snapshot.sessions[0].state, 'taken');
  await seller.command(end(await select(seller)));
  await until(() => buyer.snapshot.sessions[0].state === 'cancelled');
  assert.deepEqual(chain.counts, before);
});

test('a delayed seller cancellation cannot end the next unanswered take or clear its selection', async t => {
  const w = await world(t), { buyer, seller, chain, hub } = w;
  await taken(w);
  const first = await select(buyer), original = await select(seller), before = { ...chain.counts };
  hub.delayNext();
  await seller.command(end(original));
  assert.equal(buyer.snapshot.sessions[0].state, 'taken');
  await buyer.command(end(first));
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads[0].key });
  await until(() => seller.snapshot.sessions[0]?.state === 'taken');
  const next = await select(buyer), replacement = await select(seller);
  hub.deliverDelayed();
  // A later genuine message on this relay gives a positive ordering barrier for the delayed wrap.
  await seller.command({ type: 'review.prepare', action: 'offer', sessionId: replacement.id,
    fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'Synthetic' });
  assert.deepEqual(chain.counts, before);
  await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'));
  await until(() => buyer.snapshot.phase === 'ready' && buyer.snapshot.sessions[0]?.state !== 'taken');
  const current = buyer.snapshot.sessions[0];
  assert.equal(current.state, 'offered');
  assert.equal(current.id, next.id);
  assert.notEqual(current.id, first.id);
  assert.equal(current.selected, true);
  assert.equal(current.endId, next.endId);
  assert.equal(chain.counts.sends, before.sends);
  await buyer.command(end(next), false);
  assert.equal(buyer.snapshot.sessions[0].state, 'offered');
});

test('buyer rejection tombstones both peers, survives fresh-key restore and cannot authorize funding', async t => {
  const w = await world(t), { buyer, seller, chain } = w, tradeId = await negotiate(w, { complete: false });
  const session = await select(buyer), before = { ...chain.counts };
  await seller.command(end(seller.snapshot.sessions[0], 'session.reject'), false);
  await buyer.command({ ...end(session), tradeId: null }, false);
  await buyer.command({ ...end(session), tradeId: '00'.repeat(32) }, false);
  await buyer.command({ type: 'review.prepare', action: 'accept', sessionId: session.id });
  await buyer.command(end(session, 'session.reject'), false);
  assert.equal(buyer.snapshot.sessions[0].state, 'offered');
  await buyer.command({ type: 'review.cancel' });
  await buyer.command(end(session, 'session.reject'));
  await until(() => seller.snapshot.trades[0].peerAcceptance === 'withdrawn');
  for (const owner of [buyer, seller]) {
    assert.equal(owner.snapshot.sessions[0].state, 'rejected');
    assert.equal(owner.snapshot.sessions[0].endId, null);
    assert.equal(owner.snapshot.trades[0].peerAcceptance, 'withdrawn');
    assert.equal(owner.snapshot.trades[0].canFund, false);
    await owner.command({ type: 'refresh' });
    assert.equal(owner.snapshot.trades[0].peerAcceptance, 'withdrawn');
  }
  await buyer.command(end(session), false);
  await buyer.command({ type: 'review.prepare', action: 'accept', sessionId: session.id }, false);
  await seller.command({ type: 'review.prepare', action: 'fund', tradeId }, false);
  const backup = (await seller.command({ type: 'backup.export' })).backupBytes;
  const restored = await w.party(0);
  await restored.command({ type: 'backup.restore', bytes: backup, sourcePassphrase: PASS, destinationPassphrase: RESTORED_PASS });
  const { profileId, trades } = restored.snapshot;
  assert.equal(trades[0].canFund, false);
  await restored.command({ type: 'profile.lock' });
  const vault = new EncryptedVaultService(restored.store, crypto, { lifecycle: false });
  try {
    const opened = await vault.unlock(profileId, RESTORED_PASS);
    assert.ok(opened.ok);
    const ledger = new CandidatePeerReplayLedger(vault, opened.value);
    try {
      const status = await ledger.status(tradeId, String(chain.now), trades[0].acceptBeforeSeconds);
      assert.ok(status.ok && status.value.tombstoned && !status.value.retired);
      assert.equal(status.value.seller, false);
      assert.equal(status.value.buyer, false);
    } finally { ledger.dispose(); }
  } finally { vault.dispose(); }
  assert.deepEqual(chain.counts, before);
});

test('seller cancellation invalidates a pending acceptance review without reopening the wallet', async t => {
  const w = await world(t), { seller, buyer, chain } = w;
  await negotiate(w, { complete: false });
  const before = { ...chain.counts };
  await buyer.command({ type: 'review.prepare', action: 'accept', sessionId: buyer.snapshot.sessions[0].id });
  assert.ok(buyer.snapshot.review);
  await seller.command(end(await select(seller)));
  await until(() => buyer.snapshot.trades[0].peerAcceptance === 'withdrawn');
  assert.equal(buyer.snapshot.review, null);
  assert.equal(seller.snapshot.trades[0].peerAcceptance, 'withdrawn');
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads[0].key });
  await until(() => seller.snapshot.sessions[0].state === 'taken');
  for (const party of [buyer, seller]) {
    await party.command({ type: 'refresh' });
    assert.equal(party.snapshot.trades[0].peerAcceptance, 'withdrawn');
    assert.equal(party.snapshot.trades[0].sessionId, null);
  }
  assert.deepEqual(chain.counts, before);
});

test('lock during escrow observation revokes an unfinished cancellation', async t => {
  const w = await world(t), { seller, buyer, chain, hub } = w;
  await negotiate(w, { complete: false });
  const before = { ...chain.counts }, events = hub.events.length;
  let release;
  chain.hold = () => new Promise(resolve => { release = resolve; });
  const pending = seller.controller.dispatch(end(seller.snapshot.sessions[0]));
  try {
    await until(() => !!release);
    await seller.controller.dispatch({ type: 'profile.lock' });
    chain.hold = null; release();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.snapshot.phase, 'locked');
    assert.deepEqual(result.snapshot.sessions, []);
    assert.deepEqual(result.snapshot.trades, []);
    assert.equal(buyer.snapshot.sessions[0].state, 'offered');
    assert.equal(hub.events.length, events);
    assert.deepEqual(chain.counts, before);
  } finally { chain.hold = null; release?.(); }
});

test('failed relay delivery keeps a local cancellation and cannot cause repeat publication', async t => {
  const w = await world(t), { seller, buyer, chain, hub } = w;
  await negotiate(w, { complete: false });
  const before = { ...chain.counts }, command = end(seller.snapshot.sessions[0]);
  let attempts = 0;
  hub.events.push = () => { attempts++; throw new Error('Synthetic relay failure'); };
  const result = await seller.command(command, false);
  assert.equal(result.code, 'NEGOTIATION_DELIVERY_UNKNOWN');
  assert.equal(result.snapshot.sessions[0].state, 'cancelled');
  assert.equal(result.snapshot.trades[0].peerAcceptance, 'withdrawn');
  assert.equal(buyer.snapshot.sessions[0].state, 'offered');
  await seller.command(command, false);
  assert.equal(attempts, 1);
  assert.deepEqual(chain.counts, before);
});

test('accepted sessions cannot end, even from an offered snapshot captured before acceptance', async t => {
  const w = await world(t), { seller, buyer, chain } = w;
  await negotiate(w, { complete: false });
  const command = end(seller.snapshot.sessions[0]);
  await buyer.command({ type: 'review.prepare', action: 'accept', sessionId: command.sessionId });
  await buyer.command(confirmManualRisk(buyer.snapshot.review, 'buyer'));
  await until(() => seller.snapshot.trades[0].peerAcceptance === 'both-verified');
  const before = { ...chain.counts };
  assert.equal(seller.snapshot.sessions[0].endId, null);
  await seller.command(command, false);
  assert.equal(seller.snapshot.trades[0].canFund, true);
  assert.deepEqual(chain.counts, before);
});

test('a newly funded escrow refuses stale cancellation and keeps its exit', async t => {
  const w = await world(t), { seller, chain } = w, id = await negotiate(w, { complete: false });
  const command = end(seller.snapshot.sessions[0]), trade = seller.snapshot.trades[0], before = { ...chain.counts };
  const word = value => BigInt(value).toString(16).padStart(64, '0');
  chain.escrows.set(id, '0x' + [trade.seller, trade.escrowExpirySeconds, 1, trade.buyer, 0, trade.amountBaseUnits].map(word).join(''));
  await seller.command(command, false);
  assert.equal(seller.snapshot.sessions[0].endId, null);
  assert.equal(seller.snapshot.trades[0].canRelease, true);
  assert.equal(seller.snapshot.trades[0].peerAcceptance, 'seller-verified');
  assert.deepEqual(chain.counts, before);
});

test('funding visible only at latest vetoes cancellation without granting a finalized exit', async t => {
  const w = await world(t), { seller, chain, hub } = w, id = await negotiate(w, { complete: false });
  const command = end(seller.snapshot.sessions[0]), trade = seller.snapshot.trades[0], before = { ...chain.counts };
  const previous = seller.external.request, events = hub.events.length;
  chain.finalizedLag = 1;
  let checked = false;
  seller.external.request = async request => {
    if (request.method === 'eth_call' && request.params[1].blockHash === '0x' + '13'.repeat(32)) {
      assert.equal(request.params[0].data.slice(10), id);
      assert.equal(request.params[1].requireCanonical, true);
      checked = true;
      return '0x' + [trade.seller, trade.escrowExpirySeconds, 1, trade.buyer, 0, trade.amountBaseUnits]
        .map(value => BigInt(value).toString(16).padStart(64, '0')).join('');
    }
    return previous(request);
  };
  const refused = await seller.command(command, false);
  assert.equal(refused.code, 'SESSION_CHANGED');
  assert.ok(checked);
  assert.equal(seller.snapshot.sessions[0].state, 'offered');
  assert.equal(seller.snapshot.trades[0].canRelease, false);
  assert.equal(seller.snapshot.trades[0].peerAcceptance, 'seller-verified');
  assert.equal(hub.events.length, events);
  assert.deepEqual(chain.counts, before);
});

test('a changed finalized anchor during the latest check blocks withdrawal', async t => {
  const w = await world(t), { seller, chain, hub } = w;
  await negotiate(w, { complete: false });
  const previous = seller.external.request, events = hub.events.length;
  chain.finalizedLag = 1;
  let sawLatest = false, rechecked = false;
  seller.external.request = async request => {
    const result = await previous(request);
    if (request.method === 'eth_getBlockByNumber') {
      if (request.params[0] === 'latest') sawLatest = true;
      if (sawLatest && request.params[0] === '0x10') {
        rechecked = true;
        return { ...result, hash: '0x' + '14'.repeat(32) };
      }
    }
    return result;
  };
  const result = await seller.command(end(seller.snapshot.sessions[0]), false);
  assert.equal(result.code, 'SESSION_CHANGED');
  assert.ok(rechecked);
  assert.equal(seller.snapshot.sessions[0].state, 'offered');
  assert.equal(hub.events.length, events);
});

test('a failed local tombstone write never reports success or publishes a cancellation', async t => {
  const w = await world(t), { seller, buyer, chain, hub } = w;
  await negotiate(w, { complete: false });
  const before = { ...chain.counts }, messages = hub.events.length;
  seller.store.compareAndSwap = async () => { throw new Error('Synthetic storage failure'); };
  const refused = await seller.command(end(seller.snapshot.sessions[0]), false);
  assert.notEqual(refused.code, 'NEGOTIATION_DELIVERY_UNKNOWN');
  assert.notEqual(refused.snapshot.sessions[0]?.state, 'cancelled');
  assert.equal(buyer.snapshot.sessions[0].state, 'offered');
  assert.equal(hub.events.length, messages);
  assert.deepEqual(chain.counts, before);
});

test('session UI sends only selected negotiation commands and removes actions from ended sessions', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function Sessions('), source.indexOf('function Trade('));
  const emitted = (await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } })).code;
  const context = { useState: initial => [initial, () => {}], jsx: (type, props, ...children) => ({ type, props, children }) };
  runInNewContext(emitted + '\nglobalThis.render = Sessions;', context);
  const calls = [], send = async command => { calls.push(structuredClone(command)); };
  const session = { id: 'active', endId: 'aa'.repeat(16), tradeId: 'bb'.repeat(32), role: 'buyer', state: 'offered', selected: true };
  const render = (patch = {}, busy = false) => context.render({ snapshot: { sessions: [{ ...session, ...patch }] }, busy, send });
  const button = (node, label) => {
    if (Array.isArray(node)) return node.map(child => button(child, label)).find(Boolean);
    if (!node || typeof node !== 'object') return undefined;
    return node.type === 'button' && node.children.includes(label) ? node : button(node.children, label);
  };
  assert.equal(button(render({}, true), 'Cancel negotiation').props.disabled, true);
  assert.equal(button(render({ role: 'seller' }), 'Reject these terms'), undefined);
  assert.equal(button(render({ selected: false }), 'Cancel negotiation'), undefined);
  assert.deepEqual(calls, []);
  button(render(), 'Reject these terms').props.onClick();
  button(render({ tradeId: null, state: 'taken' }), 'Cancel negotiation').props.onClick();
  assert.deepEqual(calls, [end(session, 'session.reject'), end({ ...session, tradeId: null })]);
  assert.equal(button(render(), 'Retry delivery'), undefined);
  calls.length = 0;
  const rumorId = 'cc'.repeat(32), waiting = { state: 'accepted', endId: null, selected: false, deliveryPending: { rumorId, retriesLeft: 2 } };
  assert.equal(button(render(waiting, true), 'Retry delivery').props.disabled, true);
  assert.equal(button(render({ ...waiting, deliveryPending: { rumorId, retriesLeft: 0 } }), 'Retry delivery').props.disabled, true);
  const shown = render(waiting);
  assert.match(JSON.stringify(shown), /After a lock or reload it is unavailable: cancel the negotiation if that is still offered/);
  assert.match(JSON.stringify(shown), /signs nothing and moves no funds/);
  assert.deepEqual(calls, [], 'rendering never retries');
  button(shown, 'Retry delivery').props.onClick();
  assert.deepEqual(calls, [{ type: 'delivery.retry', sessionId: 'active', rumorId }]);
  for (const state of ['cancelled', 'rejected', 'accepted']) {
    const tree = render({ state, endId: null });
    for (const label of ['Reject these terms', 'Cancel negotiation', 'Review terms to accept']) assert.equal(button(tree, label), undefined);
    assert.equal(button(render({ state, role: 'seller', tradeId: null, endId: null }), 'Review terms to offer'), undefined);
  }
});

test('duet-2c25328b7d: fundingObserver vetoes incoming remote reject/cancel when funded at latest block and refresh latches funding observation', async t => {
  // Case 1: latest-block funding (unfinalized) vetoes an in-flight remote buyer reject before seller refreshes.
  {
    const w = await world(t), { seller, buyer, chain, hub } = w, id = await negotiate(w, { complete: false });
    const trade = seller.snapshot.trades[0];
    const buyerSession = await select(buyer);
    hub.delayNext();
    await buyer.command(end(buyerSession, 'session.reject'));
    assert.equal(buyer.snapshot.sessions[0].state, 'rejected');

    // Escrow is now funded only at the latest block (not yet finalized).
    chain.finalizedLag = 1;
    const previous = seller.external.request;
    let latestChecks = 0;
    const word = value => BigInt(value).toString(16).padStart(64, '0');
    const fundedReturn = '0x' + [trade.seller, trade.escrowExpirySeconds, 1, trade.buyer, 0, trade.amountBaseUnits].map(word).join('');
    seller.external.request = async request => {
      if (request.method === 'eth_call' && request.params[1]?.blockHash === `0x${'13'.repeat(32)}` && request.params[0].data.slice(10) === id) {
        latestChecks++;
        return fundedReturn;
      }
      return previous(request);
    };

    hub.deliverDelayed();
    // Wait until seller finishes draining the delivered wrap.
    await until(() => latestChecks > 0 && seller.snapshot.phase === 'ready');
    assert.equal(seller.snapshot.sessions[0].state, 'offered', 'funded latest-block observation must veto remote reject');
    assert.equal(seller.snapshot.trades[0].peerAcceptance, 'seller-verified', 'funded trade must not be marked withdrawn');

    // Confirm no D1 tombstone was written on seller.
    const profileId = seller.snapshot.profileId;
    await seller.command({ type: 'profile.lock' });
    const vault = new EncryptedVaultService(seller.store, crypto, { lifecycle: false });
    try {
      const opened = await vault.unlock(profileId, PASS);
      assert.ok(opened.ok);
      const ledger = new CandidatePeerReplayLedger(vault, opened.value);
      try {
        const status = await ledger.status(id, String(chain.now), trade.acceptBeforeSeconds);
        assert.ok(status.ok && status.value.tombstoned === false, 'vetoed remote reject must never tombstone funded terms');
      } finally { ledger.dispose(); }
    } finally { vault.dispose(); }
  }

  // Case 2: refresh on finalized funded escrow calls recordFundingObservation so the latch vetoes later remote reject even if latest RPC later reads absent.
  {
    const w = await world(t), { seller, buyer, chain, hub } = w, id = await negotiate(w, { complete: false });
    const trade = seller.snapshot.trades[0];
    const buyerSession = await select(buyer);
    hub.delayNext();
    await buyer.command(end(buyerSession, 'session.reject'));

    const word = value => BigInt(value).toString(16).padStart(64, '0');
    chain.escrows.set(id, '0x' + [trade.seller, trade.escrowExpirySeconds, 1, trade.buyer, 0, trade.amountBaseUnits].map(word).join(''));
    await seller.command({ type: 'refresh' });
    assert.equal(seller.snapshot.trades[0].chainState, 'funded');

    // Clear mock escrow so only the latched recordFundingObservation can veto the delayed remote reject.
    chain.escrows.delete(id);
    hub.deliverDelayed();
    // Send a barrier message (buyer re-take) or wait a tick for drain to finish cleanly.
    await new Promise(resolve => setTimeout(resolve, 60));
    await until(() => seller.snapshot.phase === 'ready');
    assert.equal(seller.snapshot.sessions[0].state, 'offered', 'latched funding observation must veto remote reject');
    assert.equal(seller.snapshot.trades[0].peerAcceptance, 'seller-verified');
  }
});

test('duet-89d1755c1f: chain-31337 localnet allows idle blocks up to 24h and maps stale-block beyond that to STALE_BLOCK', async t => {
  const w = await world(t), { seller, chain } = w;
  // 30 minutes without a block (> 900s non-local default, < 86400s localnet bound) still completes negotiation.
  chain.lag = 1800;
  const tradeId = await negotiate(w, { complete: true });
  assert.ok(tradeId);

  // Over 24 hours without a block fails closed with explicit STALE_BLOCK code.
  const w2 = await world(t);
  await taken(w2);
  const sellerSession = await select(w2.seller);
  await w2.seller.command({ type: 'review.prepare', action: 'offer', sessionId: sellerSession.id, fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'Synthetic' });
  w2.chain.lag = 86_401;
  const stale = await w2.seller.command(confirmManualRisk(w2.seller.snapshot.review, 'seller'), false);
  assert.equal(stale.code, 'STALE_BLOCK');
});
