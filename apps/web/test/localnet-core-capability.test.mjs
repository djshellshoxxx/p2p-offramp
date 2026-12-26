/**
 * D4: this core supports no optional capability. A counterparty running other software signs terms that carry one
 * (hashes recomputed, wallet statements valid); the unmodified controller must refuse them before any wallet prompt.
 * The hostile seller is built from public package facades over the seller fixture's messaging identity and wallet.
 *
 * A saved trade with a capability is set aside at unlock and never becomes a usable trade.
 * The same unsupported-capability check in the buyer payment check has no case here: neither path below puts capability
 * terms into the usable trades, so they never reach it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PASS, world, until } from './support/localnet-resumption-fixture.mjs';
import { confirmManualRisk } from '../../../scripts/lib/localnet-manual-risk.mjs';
import { encodeCapabilities, encodePrivateAgreement, reviewTermsBytes, sha256Hex, TERMS_REVIEW_FORMAT } from '../../../packages/domain/index.ts';
import { createTermsExchange } from '../../../packages/exchange/index.ts';
import { createLocalNobleNostrProvider, createRelayEventCrypto } from '../../../packages/nostr-crypto/index.ts';
import { AD_KIND, createOrderBook } from '../../../packages/relay/index.ts';
import { decodeBase64url, decodeIdentityPayload, encodeBase64url } from '../../../packages/schemas/index.ts';
import { EncryptedVaultService } from '../../../packages/storage/index.ts';
import { createEvmPeerAcceptancePorts, evmTermsFromReviewed, evmTermsHash, EvmWalletAdapter } from '../../../packages/wallet/localnet.ts';

const CAPABILITY = { id: 'synthetic.optional-capability', version: '1', policyHash: 'cd'.repeat(32) };
const ZERO = `0x${'0'.repeat(40)}`;
const hex = bytes => Buffer.from(bytes).toString('hex');
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const domainOf = reviewed => ({ chainId: reviewed.network.chainId, verifyingContract: reviewed.deployment.address });
const value = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const walletPrompts = party => party.external.calls.filter(call => /^(eth_sign|eth_sendTransaction|personal_sign|wallet_)/.test(call.method)).length;

async function termsBytes(w, session, capabilities) {
  const network = w.config.network, seconds = w.chain.now;
  const agreement = { v: 1, orderId: session.orderId, revision: '1', fiatCurrency: 'USD', fiatMinorUnits: '1000', fiatScale: 2,
    paymentInstructions: 'Synthetic confidential payment instructions', capabilities, agreementSalt: random() };
  return new TextEncoder().encode(JSON.stringify({ format: TERMS_REVIEW_FORMAT, terms: { orderId: session.orderId, revision: '1', networkId: network.id,
    deploymentId: network.deployments[0].id, seller: w.addresses[0], buyer: session.buyerAddress, assetKind: 'native', asset: ZERO, amountBaseUnits: '1000',
    privateAgreementHash: await sha256Hex(encodePrivateAgreement(agreement)), capabilitiesHash: await sha256Hex(encodeCapabilities(capabilities)),
    sellerNonce: random(), acceptBeforeSeconds: String(seconds + 900), escrowExpirySeconds: String(seconds + 3600) }, privateAgreement: agreement }));
}
/** The seller controller's encrypted vault, opened beside it: what another client holding the same profile can do. */
async function sellerVault(t, w, profileId) {
  const vault = new EncryptedVaultService(w.seller.store, crypto, { lifecycle: false });
  t.after(() => vault.dispose());
  const session = value(await vault.unlock(profileId, PASS));
  const [record] = value(await vault.list(session.sessionId, 'identity'));
  const identity = decodeIdentityPayload(record.payload);
  return { vault, session, publicKey: identity.publicKey, secret: decodeBase64url(identity.secretKey, 32, 32) };
}
/** Real advert and take, then the seller side is played by a second exchange client that sends `capabilities`. */
async function counterpartyOffer(t, capabilities) {
  const w = await world(t), { seller, buyer } = w;
  await seller.command({ type: 'ad.publish', assetId: 'native', amountBaseUnits: '1000', currency: 'USD' });
  await until(() => buyer.snapshot.ads.length === 1);
  await buyer.command({ type: 'ad.take', adKey: buyer.snapshot.ads[0].key });
  await until(() => seller.snapshot.sessions.length === 1);
  const profileId = seller.snapshot.profileId;
  await seller.command({ type: 'profile.lock' });

  const own = await sellerVault(t, w, profileId), provider = createLocalNobleNostrProvider(), nowSeconds = () => w.chain.now;
  const eventCrypto = await createRelayEventCrypto(provider, own.secret);
  const book = createOrderBook({ verifier: eventCrypto, nowSeconds, maxOrders: 8 });
  for (const event of w.hub.events.filter(event => event.kind === AD_KIND)) book.ingest(event);
  const request = args => seller.external.request(args);
  const ports = createEvmPeerAcceptancePorts({ registry: w.config.registry, request, vault: own.vault, session: own.session });
  const exchange = createTermsExchange({ provider, selfPublicKey: own.publicKey, ads: book, registry: w.config.registry,
    hashTerms: reviewed => evmTermsHash(domainOf(reviewed), evmTermsFromReviewed(reviewed)), now: nowSeconds, peerAcceptance: ports });
  t.after(() => { exchange.close(); ports.dispose(); });
  let sessionId = null;
  for (const wrap of w.hub.events.filter(event => event.kind === 1059)) {
    const received = await exchange.receive(wrap, own.secret);
    if (received.ok && received.value.type === 'take-request') sessionId = received.value.sessionId;
  }
  const session = exchange.session(sessionId); assert.notEqual(session, null);
  value(exchange.select(sessionId));

  const bytes = await termsBytes(w, session, capabilities);
  const reviewed = value(await reviewTermsBytes(w.config.registry, bytes));
  assert.deepEqual(reviewed.unsupportedCapabilities, capabilities.map(capability => capability.id), 'terms are otherwise valid');
  const adapter = new EvmWalletAdapter(seller.external, 'synthetic-counterparty-wallet', w.config.registry);
  const wallet = value(await adapter.connect(w.config.network.id));
  const terms = evmTermsFromReviewed(reviewed);
  const binding = value(await exchange.acceptanceStatement(sessionId, bytes, reviewed.acceptBeforeSeconds)).binding;
  const signature = value(await adapter.signTerms(wallet, domainOf(reviewed), terms, 'seller'));
  const peer = value(await adapter.signPeerAcceptance(wallet, terms, { role: binding.role, ownMessagingKey: binding.ownMessagingKey,
    counterpartyMessagingKey: binding.counterpartyMessagingKey, notAfterSeconds: binding.notAfterSeconds, nowSeconds: String(nowSeconds()) }));
  const offered = value(await exchange.offerWithAcceptance(sessionId, bytes,
    { binding, termsSignature: `0x${hex(signature)}`, bindingSignature: `0x${hex(peer.bindingSignature)}` }, own.secret));
  const before = { signatures: w.chain.counts.signatures, sends: w.chain.counts.sends, prompts: walletPrompts(buyer) };
  w.hub.connect().send(JSON.stringify(['EVENT', offered.recipientWrap]));
  await until(() => buyer.snapshot.error !== null || buyer.snapshot.trades.length === 1, 'buyer processed the offer');
  const tradeId = evmTermsHash(domainOf(reviewed), terms);
  const untouched = () => {
    assert.equal(w.chain.counts.signatures, before.signatures, 'no wallet signature');
    assert.equal(w.chain.counts.sends, before.sends, 'no wallet send');
    assert.equal(walletPrompts(buyer), before.prompts, 'no wallet prompt of any kind');
  };
  return { w, sessionId: buyer.snapshot.sessions[0].id, tradeId, untouched };
}

test('control: the same counterparty without a capability is admitted and can be accepted', async t => {
  const { w, sessionId, tradeId, untouched } = await counterpartyOffer(t, []);
  assert.equal(w.buyer.snapshot.error, null);
  assert.equal(w.buyer.snapshot.trades[0].id, tradeId);
  await w.buyer.command({ type: 'review.prepare', action: 'accept', sessionId });
  assert.equal(w.buyer.snapshot.review.action, 'accept');
  untouched();
  await w.buyer.command(confirmManualRisk(w.buyer.snapshot.review, 'buyer'));
  assert.equal(w.buyer.snapshot.trades[0].peerAcceptance, 'both-verified');
});

test('counterparty terms with one capability are refused on receipt, at accept and for payment, with no wallet prompt', async t => {
  const { w, sessionId, tradeId, untouched } = await counterpartyOffer(t, [CAPABILITY]);
  const { buyer } = w;
  assert.equal(buyer.snapshot.error, 'UNSUPPORTED_ASSET');
  assert.equal(buyer.snapshot.sessions[0].tradeId, tradeId, 'the signed offer did reach the buyer exchange');
  assert.deepEqual(buyer.snapshot.trades, []);
  const accept = await buyer.command({ type: 'review.prepare', action: 'accept', sessionId }, false);
  assert.equal(accept.code, 'UNAUTHORIZED');
  assert.equal(accept.snapshot.review, null);
  for (const action of ['approve', 'fund'])
    assert.equal((await buyer.command({ type: 'review.prepare', action, tradeId }, false)).code, 'TRADE_NOT_FOUND');
  assert.equal((await buyer.command({ type: 'payment.check', tradeId }, false)).code, 'UNAUTHORIZED');
  untouched();
  const profileId = buyer.snapshot.profileId;
  await buyer.command({ type: 'profile.lock' });
  await buyer.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  assert.deepEqual(buyer.snapshot.trades, [], 'nothing was persisted for the refused terms');
  untouched();
});

/** A saved trade in the existing record format, as a build that accepted the capability would have left it. */
async function savedSellerTrade(t, capabilities) {
  const w = await world(t), { seller } = w, profileId = seller.snapshot.profileId, publicKey = seller.snapshot.publicKey;
  const counterpartyPublicKey = w.buyer.snapshot.publicKey;
  await seller.command({ type: 'profile.lock' });
  const bytes = await termsBytes(w, { orderId: random(), buyerAddress: w.addresses[1] }, capabilities);
  const own = await sellerVault(t, w, profileId);
  const payload = encodeBase64url(new TextEncoder().encode(JSON.stringify({ format: 'p2p-offramp/localnet-private-trade/v1',
    terms: encodeBase64url(bytes), ownPublicKey: publicKey, counterpartyPublicKey, role: 'seller' })));
  value(await own.vault.commit(own.session.sessionId, own.session.revision,
    [{ op: 'put', record: { id: random().slice(0, 32), kind: 'trade', schemaVersion: 1, payload } }]));
  const reviewed = value(await reviewTermsBytes(w.config.registry, bytes));
  return { w, profileId, tradeId: evmTermsHash(domainOf(reviewed), evmTermsFromReviewed(reviewed)) };
}

test('control: a saved seller trade without a capability loads', async t => {
  const { w, profileId, tradeId } = await savedSellerTrade(t, []);
  await w.seller.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  assert.equal(w.seller.snapshot.trades[0].id, tradeId);
});

test('a saved trade with one capability is set aside read-only, with no fund preparation or wallet prompt', async t => {
  const { w, profileId, tradeId } = await savedSellerTrade(t, [CAPABILITY]);
  const atUnlock = { ...w.chain.counts }, atUnlockPrompts = walletPrompts(w.seller);
  const unlocked = await w.seller.command({ type: 'profile.unlock', profileId, passphrase: PASS });
  assert.deepEqual(unlocked.snapshot.trades, []);
  assert.deepEqual(unlocked.snapshot.quarantinedTrades.map(trade => [trade.termsHash, trade.reason]), [[tradeId, 'UNSUPPORTED_CAPABILITY']]);
  assert.deepEqual(w.chain.counts, atUnlock, 'unlocking connects, signs and sends nothing');
  assert.equal(walletPrompts(w.seller), atUnlockPrompts);
  await w.seller.command({ type: 'wallet.connect' });
  const before = { ...w.chain.counts }, prompts = walletPrompts(w.seller);
  for (const command of [...['approve', 'fund', 'refund'].map(action => ({ type: 'review.prepare', action, tradeId })),
    { type: 'review.prepare', action: 'release', tradeId, fiatReceiptConfirmed: true }, { type: 'trade.resume', tradeId }]) {
    const result = await w.seller.command(command, false);
    assert.equal(result.code, command.type === 'trade.resume' ? 'RESUMPTION_UNAVAILABLE' : 'TRADE_NOT_FOUND', command.action ?? command.type);
    assert.equal(result.snapshot.review, null);
  }
  assert.deepEqual(w.chain.counts, before, 'no wallet signature or send');
  assert.equal(walletPrompts(w.seller), prompts, 'no wallet prompt of any kind');
});
