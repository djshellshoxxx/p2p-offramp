import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { transformWithOxc } from 'vite';
import { LocalnetController } from '../src/localnet/controller.ts';
import { localnetConfigDocument, parseLocalnetConfig } from '../src/localnet/config.ts';
import { encodeCapabilities, encodePrivateAgreement } from '../../../packages/domain/index.ts';
import { EncryptedVaultService } from '../../../packages/storage/index.ts';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { PASS, world, until } from './support/localnet-resumption-fixture.mjs';

const word = value => BigInt(value).toString(16).padStart(64, '0');
/** Escrow storage as getTrade returns it. Status: 1 funded, 2 released, 3 refunded. */
const escrow = (trade, status) => '0x' + [trade.seller, trade.escrowExpirySeconds, status, trade.buyer, 0, trade.amountBaseUnits].map(word).join('');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
const decode = text => JSON.parse(Buffer.from(text, 'base64url').toString());
/** One advert, take, offer and, unless `complete` is false, acceptance beside earlier rounds. */
async function round({ seller, buyer }, { assetId = 'native', complete = true } = {}) {
  const adverts = new Set(buyer.snapshot.ads.map(ad => ad.key)), known = new Set(seller.snapshot.trades.map(trade => trade.id));
  const earlier = new Set(seller.snapshot.sessions.map(session => session.id));
  await seller.command({ type: 'ad.publish', assetId, amountBaseUnits: '1000', currency: 'USD' });
  const next = () => buyer.snapshot.ads.find(ad => !adverts.has(ad.key));
  await until(next, 'new advert');
  await buyer.command({ type: 'ad.take', adKey: next().key });
  const session = () => seller.snapshot.sessions.find(item => !earlier.has(item.id));
  await until(session, 'new session');
  const sessionId = session().id;
  await seller.command({ type: 'session.select', sessionId });
  await seller.command({ type: 'review.prepare', action: 'offer', sessionId, fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'Synthetic private bank details' });
  await seller.command(confirmManualRisk(seller.snapshot.review, 'seller'));
  const { id } = seller.snapshot.trades.find(trade => !known.has(trade.id));
  const byId = party => party.snapshot.trades.find(trade => trade.id === id);
  await until(() => byId(buyer)?.peerAcceptance === 'seller-verified', 'offer');
  if (complete) {
    await buyer.command({ type: 'review.prepare', action: 'accept', sessionId });
    await buyer.command(confirmManualRisk(buyer.snapshot.review, 'buyer'));
    await until(() => byId(seller)?.peerAcceptance === 'both-verified', 'acceptance');
  }
  return id;
}
/** The same build with a registry that `change` edited. */
async function rebuilt(config, change) {
  const raw = JSON.parse(new TextDecoder().decode(config.registryBytes)); change(raw.networks[0]);
  const registryJson = JSON.stringify(raw);
  return parseLocalnetConfig(localnetConfigDocument({ registryJson, registrySha256: sha256(registryJson), escrowLayouts: config.escrowLayouts, relayUrl: config.relayUrl }));
}
const withoutToken = network => { network.assets.pop(); network.deployments[0].supportedAssetIds.pop(); };
const otherDeployment = network => { network.deployments[0].id = 'escrow-local-v2'; };
/** Locks the party and opens its stored profile with another build. */
async function reopen(t, w, party, config, expected = true) {
  const { profileId } = party.snapshot.profileId ? party.snapshot : { profileId: party.snapshot.profileIds[0] };
  await party.command({ type: 'profile.lock' });
  const { external } = party;
  const controller = new LocalnetController(config, { request: input => external.request(input), on: external.on, removeListener: external.removeListener },
    { store: party.store, now: () => w.chain.now * 1000, connectRelay: w.hub.connect });
  t.after(() => controller.dispose());
  const command = async (input, ok = true) => {
    await until(() => controller.snapshot().phase !== 'working');
    const result = await controller.dispatch(structuredClone(input)); assert.equal(result.ok, ok, JSON.stringify(result)); return result;
  };
  await command({ type: 'status' });
  const opened = await command({ type: 'profile.unlock', profileId, passphrase: PASS }, expected);
  return { command, opened, profileId, dispose: () => controller.dispose(), get snapshot() { return controller.snapshot(); } };
}
/** Edits the decrypted records of a locked profile through the real vault. */
async function edit(party, work) {
  const { profileId } = party.snapshot.profileId ? party.snapshot : { profileId: party.snapshot.profileIds[0] };
  await party.command({ type: 'profile.lock' });
  const vault = new EncryptedVaultService(party.store, crypto, { lifecycle: false });
  try {
    const { value: session } = await vault.unlock(profileId, PASS), { value: records } = await vault.list(session.sessionId);
    const puts = await work(records.filter(record => record.kind === 'trade' && /localnet-private-trade/.test(Buffer.from(record.payload, 'base64url').toString())));
    const saved = await vault.commit(session.sessionId, session.revision, puts.map(record => ({ op: 'put', record }))); assert.ok(saved.ok, JSON.stringify(saved));
  } finally { vault.dispose(); }
}
const recordId = index => index.toString(16).padStart(32, 'c');

test('a removed asset quarantines only its trade, and the exit of another funded trade still works', async t => {
  const w = await world(t), { seller, chain } = w, native = await round(w), token = await round(w, { assetId: 'test-usd' });
  chain.escrows.set(native, escrow(seller.snapshot.trades.find(trade => trade.id === native), 1));
  const app = await reopen(t, w, seller, await rebuilt(w.config, withoutToken));
  assert.deepEqual(app.snapshot.trades.map(trade => trade.id), [native]);
  const [saved, ...rest] = app.snapshot.quarantinedTrades;
  assert.equal(rest.length, 0);
  assert.deepEqual([saved.termsHash, saved.reason, saved.role, saved.asset, saved.amountBaseUnits],
    [token, 'UNSUPPORTED_ASSET', 'seller', `0x${'7a'.repeat(20)}`, '1000']);
  assert.doesNotMatch(JSON.stringify(app.snapshot.quarantinedTrades), /Synthetic private/);
  assert.deepEqual(app.snapshot.tradeCapacity, { used: 2, limit: 8 });

  await app.command({ type: 'wallet.connect' });
  const before = { ...chain.counts }, events = w.hub.events.length;
  const hash = `0x${'34'.repeat(32)}`;
  for (const command of [...['approve', 'fund', 'refund'].map(action => ({ type: 'review.prepare', action, tradeId: token })),
    { type: 'review.prepare', action: 'release', tradeId: token, fiatReceiptConfirmed: true }, { type: 'trade.resume', tradeId: token },
    { type: 'payment.check', tradeId: token }, { type: 'receipt.check', tradeId: token, hash }, { type: 'chat.send', tradeId: token, text: 'x' },
    { type: 'trade.archive', tradeId: token, confirmed: true }]) await app.command(command, false);
  assert.deepEqual(chain.counts, before); assert.equal(w.hub.events.length, events);
  assert.equal(app.snapshot.review, null); assert.equal(app.snapshot.quarantinedTrades.length, 1);

  assert.equal(app.snapshot.trades[0].canRelease, true);
  await app.command({ type: 'review.prepare', action: 'release', tradeId: native, fiatReceiptConfirmed: true });
  await app.command({ type: 'review.confirm', reviewId: app.snapshot.review.id });
  assert.equal(chain.counts.sends, before.sends + 1);
  await app.command({ type: 'profile.lock' });
  assert.equal(app.snapshot.quarantinedTrades, undefined);
});

test('an unsent approval left on a trade that becomes quarantined refuses neither the unlock nor the exit of another trade', async t => {
  const w = await world(t), { seller, chain } = w, native = await round(w), token = await round(w, { assetId: 'test-usd' });
  chain.escrows.set(native, escrow(seller.snapshot.trades.find(trade => trade.id === native), 1));
  const address = `0x${'7a'.repeat(20)}`; chain.tokens.set(address, { allowance: 0, balance: 1000 }); chain.codes.set(address, '0x6000');
  await seller.command({ type: 'wallet.connect' });
  await seller.command({ type: 'review.prepare', action: 'approve', tradeId: token });
  const sends = chain.counts.sends, build = await rebuilt(w.config, withoutToken);
  // Locking leaves the reviewed approval in the journal, prepared and never sent.
  const app = await reopen(t, w, seller, build);
  assert.deepEqual(app.snapshot.trades.map(trade => trade.id), [native]);
  assert.deepEqual(app.snapshot.quarantinedTrades.map(trade => [trade.termsHash, trade.reason]), [[token, 'UNSUPPORTED_ASSET']]);
  assert.equal(chain.counts.sends, sends, 'opening the profile sends nothing');
  await app.command({ type: 'wallet.connect' });
  // Both transactions would use the same account nonce, so a held approval would refuse this review.
  await app.command({ type: 'review.prepare', action: 'release', tradeId: native, fiatReceiptConfirmed: true });
  await app.command({ type: 'review.confirm', reviewId: app.snapshot.review.id });
  assert.equal(chain.counts.sends, sends + 1, 'only the confirmed release is sent');
  // The original build lists the trade again. Its cancelled approval was never sent and is not revived.
  app.dispose();
  const original = await reopen(t, w, seller, w.config);
  assert.deepEqual(new Set(original.snapshot.trades.map(trade => trade.id)), new Set([native, token]));
  assert.equal(chain.counts.sends, sends + 1);
});

test('an unlisted or moved deployment keeps the agreed terms hash for both roles, and the original build opens the trade again', async t => {
  const w = await world(t), id = await round(w), open = await round(w, { complete: false });
  const cases = [[otherDeployment, 'UNKNOWN_DEPLOYMENT'], [network => { network.id = 'local-evm-2'; }, 'UNKNOWN_NETWORK'],
    [network => { network.deployments[0].address = `0x${'6e'.repeat(20)}`; }, 'DEPLOYMENT_CHANGED']];
  for (const [change, reason] of cases) for (const party of [w.seller, w.buyer]) {
    const app = await reopen(t, w, party, await rebuilt(w.config, change)), listed = app.snapshot.quarantinedTrades;
    const agreed = listed.find(trade => trade.termsHash === id);
    assert.equal(agreed.reason, reason); assert.equal(agreed.role, party === w.seller ? 'seller' : 'buyer');
    assert.equal(app.snapshot.trades.some(trade => trade.id === id), false);
    assert.equal(app.snapshot.tradeCapacity.used, 2);
    // Terms without a complete acceptance could never be funded. Their hash is not guessed.
    if (reason !== 'DEPLOYMENT_CHANGED') assert.deepEqual(listed.filter(trade => trade !== agreed).map(trade => trade.termsHash), [null]);
    app.dispose();
  }
  const app = await reopen(t, w, w.seller, w.config);
  assert.equal(app.snapshot.quarantinedTrades, undefined);
  assert.deepEqual(new Set(app.snapshot.trades.map(trade => trade.id)), new Set([id, open]));
});

test('records over the capacity and unsupported capabilities are quarantined, and every slot counts', async t => {
  const w = await world(t), { seller } = w; await round(w);
  const variant = (record, index, change) => {
    const outer = decode(record.payload), inner = decode(outer.terms); inner.terms.sellerNonce = index.toString(16).padStart(64, '0'); change?.(inner);
    return { ...record, id: recordId(index), payload: encode({ ...outer, terms: encode(inner) }) };
  };
  await edit(seller, ([record]) => [...Array.from({ length: 8 }, (_, index) => variant(record, index + 1)), variant(record, 20, inner => {
    inner.privateAgreement.capabilities = [{ id: 'optional-proof', version: '1', policyHash: 'ab'.repeat(32) }];
    inner.terms.capabilitiesHash = sha256(encodeCapabilities(inner.privateAgreement.capabilities));
    inner.terms.privateAgreementHash = sha256(encodePrivateAgreement(inner.privateAgreement));
  })]);
  const app = await reopen(t, w, seller, w.config);
  assert.equal(app.snapshot.trades.length, 8);
  assert.deepEqual(app.snapshot.quarantinedTrades.map(trade => trade.reason).sort(), ['OVER_CAPACITY', 'UNSUPPORTED_CAPABILITY']);
  for (const trade of app.snapshot.quarantinedTrades) assert.match(trade.termsHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(app.snapshot.tradeCapacity, { used: 10, limit: 8 });
});

test('quarantined trades use up slots for new terms', async t => {
  const w = await world(t), { seller, buyer } = w; await round(w, { assetId: 'test-usd' });
  await edit(seller, ([record]) => Array.from({ length: 7 }, (_, index) => {
    const outer = decode(record.payload), inner = decode(outer.terms); inner.terms.sellerNonce = word(index + 1);
    return { ...record, id: recordId(index + 1), payload: encode({ ...outer, terms: encode(inner) }) };
  }));
  const app = await reopen(t, w, seller, await rebuilt(w.config, withoutToken));
  assert.equal(app.snapshot.trades.length, 0); assert.deepEqual(app.snapshot.tradeCapacity, { used: 8, limit: 8 });
  await app.command({ type: 'wallet.connect' });
  const known = new Set(buyer.snapshot.ads.map(ad => ad.key));
  await app.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  const ad = () => buyer.snapshot.ads.find(entry => !known.has(entry.key));
  await until(ad, 'advert'); await buyer.command({ type: 'ad.take', adKey: ad().key });
  const session = () => app.snapshot.sessions.find(entry => entry.adKey === ad().key);
  await until(session, 'session');
  await app.command({ type: 'session.select', sessionId: session().id });
  const signatures = w.chain.counts.signatures;
  const refused = await app.command({ type: 'review.prepare', action: 'offer', sessionId: session().id, fiatMinorUnits: '1000', fiatScale: 2, paymentInstructions: 'x' }, false);
  assert.equal(refused.code, 'LIMIT_EXCEEDED'); assert.equal(w.chain.counts.signatures, signatures);
});

test('a damaged record still aborts the whole unlock, with a supported and with an unlisted deployment', async t => {
  const w = await world(t), { seller } = w; await round(w);
  const builds = [w.config, await rebuilt(w.config, otherDeployment)];
  const outer = change => record => { const value = decode(record.payload); change(value); return { ...record, payload: encode(value) }; };
  const inner = change => outer(value => { const terms = decode(value.terms); change(terms); value.terms = encode(terms); });
  let original;
  const damage = {
    'not UTF-8': record => ({ ...record, payload: Buffer.from([0xff, ...Buffer.from('p2p-offramp/localnet-private-trade/v1')]).toString('base64url') }), 'not JSON': record => ({ ...record, payload: encode('{') }),
    'an extra field': outer(value => { value.extra = 1; }), 'a missing field': outer(value => { delete value.role; }),
    'another own key': outer(value => { value.ownPublicKey = 'ab'.repeat(32); }), 'an own-key counterparty': outer(value => { value.counterpartyPublicKey = value.ownPublicKey; }),
    'an unknown role': outer(value => { value.role = 'arbiter'; }), 'undecodable terms': outer(value => { value.terms = '*'; }),
    'terms that are not JSON': outer(value => { value.terms = encode('{'); }), 'an unknown terms format': inner(value => { value.format += 'x'; }),
    'malformed terms': inner(value => { value.terms.amountBaseUnits = '01'; }), 'an extra terms field': inner(value => { value.terms.extra = '1'; }),
    'changed private terms': inner(value => { value.privateAgreement.paymentInstructions += 'x'; }),
    'a second copy': record => ({ ...record, id: recordId(1) }),
  };
  for (const [name, change] of Object.entries(damage)) {
    await edit(seller, records => { original ??= records[0]; return [change(original)]; }).catch(error => { throw new Error(`${name}: ${error.message}`); });
    for (const config of builds) {
      const app = await reopen(t, w, seller, config, false);
      assert.equal(app.snapshot.phase, 'locked', name); assert.equal(app.snapshot.profileId, null, name);
      assert.deepEqual(app.snapshot.trades, [], name); assert.equal(app.snapshot.quarantinedTrades, undefined, name);
      app.dispose();
    }
    if (name !== 'a second copy') await edit(seller, () => [original]);
  }
});

test('the quarantined card is read-only: it names the reason, the terms hash and the recovery guide, with no control', async () => {
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const { code } = await transformWithOxc(source.slice(source.indexOf('function TradeList(')), 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  const context = { jsx: createElement }; runInNewContext(`${code}\nglobalThis.TradeList = TradeList;`, context);
  const trade = { key: 'k', termsHash: 'ab'.repeat(32), reason: 'UNKNOWN_DEPLOYMENT', role: 'seller', networkId: 'local-evm', deploymentId: 'escrow-local-v1',
    seller: `0x${'2'.repeat(40)}`, buyer: `0x${'3'.repeat(40)}`, assetKind: 'native', asset: `0x${'0'.repeat(40)}`, amountBaseUnits: '1000', escrowExpirySeconds: '9' };
  const render = patch => renderToStaticMarkup(createElement(context.TradeList, { busy: false, send() { assert.fail('no command'); },
    snapshot: { trades: [], sessions: [], quarantinedTrades: [{ ...trade, ...patch }] } }));
  const html = render();
  assert.match(html, /UNKNOWN_DEPLOYMENT/); assert.match(html, new RegExp(trade.termsHash));
  assert.match(html, /docs\/recovery\/CANONICAL-EVM\.md/); assert.match(html, /read-only/);
  assert.doesNotMatch(html, /<(button|input|form|textarea|a|details)\b/);
  assert.match(render({ termsHash: null }), /Unknown\. This profile has no complete acceptance proof/);
  for (const reason of ['UNKNOWN_NETWORK', 'UNSUPPORTED_ASSET', 'UNSUPPORTED_CAPABILITY', 'DEPLOYMENT_CHANGED', 'OVER_CAPACITY']) assert.doesNotMatch(render({ reason }), /undefined/);
});
