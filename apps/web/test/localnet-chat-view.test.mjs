import test from 'node:test';
import assert from 'node:assert/strict';
import { formatChatTimestamp, projectTradeChat } from '../src/localnet/chat-view.ts';

const TS_BASE = 1_767_225_600; // 2026-01-01T00:00:00Z

test('projectTradeChat orders messages deterministically by createdAt, id, and direction regardless of input permutation', () => {
  const m1 = { id: '0002', direction: 'outbound', text: 'First outbound', createdAt: TS_BASE };
  const m2 = { id: '0001', direction: 'inbound', text: 'Same second, lower id', createdAt: TS_BASE };
  const m3 = { id: '0003', direction: 'inbound', text: 'Later inbound', createdAt: TS_BASE + 120 };
  const m4 = { id: '0004', direction: 'outbound', text: 'Latest outbound', createdAt: TS_BASE + 300 };

  const forward = projectTradeChat(
    { chat: [m4, m1, m3, m2], chatUnavailable: false, chatRefusal: null },
    { locale: 'en-US', timeZone: 'UTC' },
  );
  const reversed = projectTradeChat(
    { chat: [m2, m3, m1, m4], chatUnavailable: false, chatRefusal: null },
    { locale: 'en-US', timeZone: 'UTC' },
  );

  assert.deepEqual(forward.entries.map(e => e.id), ['0001', '0002', '0003', '0004']);
  assert.deepEqual(reversed.entries.map(e => e.id), ['0001', '0002', '0003', '0004']);
  assert.deepEqual(forward.entries.map(e => e.sequence), [1, 2, 3, 4]);
  assert.equal(forward.totalCount, 4);
  assert.equal(forward.commsStatus, 'healthy');
  assert.equal(forward.economicAuthority, false);
  assert.equal(forward.independentEscrowRecoveryAvailable, true);
});

test('projectTradeChat deduplicates repeated message IDs and assigns honest local delivery indicators', () => {
  const outbound = { id: 'aa'.repeat(16), direction: 'outbound', text: 'Hello from seller', createdAt: TS_BASE + 10 };
  const inbound = { id: 'bb'.repeat(16), direction: 'inbound', text: 'Reply from buyer', createdAt: TS_BASE + 20 };

  const view = projectTradeChat(
    { chat: [inbound, outbound, { ...outbound }], chatUnavailable: false, chatRefusal: null },
    { locale: 'en-US', timeZone: 'UTC' },
  );

  assert.equal(view.entries.length, 2);
  const [first, second] = view.entries;
  assert.equal(first.senderLabel, 'You');
  assert.equal(first.deliveryIndicator, 'saved-local');
  assert.equal(first.deliveryState, 'unknown');
  assert.match(first.deliveryLabel, /saved locally/i);
  assert.doesNotMatch(first.deliveryLabel, /delivered|verified by relay/i);
  assert.equal(first.authoritative, false);

  assert.equal(second.senderLabel, 'Peer');
  assert.equal(second.deliveryIndicator, 'peer-received');
  assert.equal(second.deliveryState, 'accepted');
  assert.match(second.deliveryLabel, /received from peer/i);
  assert.equal(second.authoritative, false);
});

test('projectTradeChat sanitizes BiDi overrides, null bytes, and unsafe control characters via packages/messaging', () => {
  const hostile = `Account \u202E1234\u0000\u0007\nLine 2`;
  const view = projectTradeChat(
    {
      chat: [{ id: 'cc'.repeat(16), direction: 'inbound', text: hostile, createdAt: TS_BASE }],
      chatUnavailable: false,
      chatRefusal: null,
    },
    { locale: 'en-US', timeZone: 'UTC' },
  );

  assert.equal(view.sanitizedCount, 1);
  assert.equal(view.entries[0].sanitized, true);
  assert.equal(view.entries[0].text, 'Account 1234\nLine 2');
  assert.deepEqual(view.entries[0].controlFlags, ['bidi-override', 'control-character', 'null-byte']);
});

test('projectTradeChat handles chatUnavailable, chatRefusal, relay degradation, and invalid timestamps safely', () => {
  const unavailable = projectTradeChat({
    chat: [{ id: '01', direction: 'inbound', text: 'must stay hidden', createdAt: TS_BASE }],
    chatUnavailable: true,
    chatRefusal: null,
  });
  assert.equal(unavailable.unavailable, true);
  assert.deepEqual(unavailable.entries, []);
  assert.equal(unavailable.totalCount, 0);
  assert.equal(unavailable.commsStatus, 'unavailable');
  assert.equal(unavailable.independentEscrowRecoveryAvailable, true);

  const full = projectTradeChat({
    chat: [{ id: '01', direction: 'outbound', text: 'last message', createdAt: TS_BASE }],
    chatUnavailable: false,
    chatRefusal: 'CHAT_HISTORY_FULL',
  });
  assert.equal(full.refusal, 'CHAT_HISTORY_FULL');
  assert.equal(full.commsStatus, 'degraded');
  assert.equal(full.entries.length, 1);

  assert.equal(projectTradeChat({ chat: [], chatUnavailable: false, chatRefusal: null }, { relayState: 'backoff' }).commsStatus, 'degraded');
  assert.equal(projectTradeChat({ chat: [], chatUnavailable: false, chatRefusal: null }, { relayState: 'closed' }).commsStatus, 'unavailable');

  // Timestamp formatting handles both Unix seconds and Date.now()-scale Unix milliseconds without throwing or year-57953 overflow.
  assert.match(formatChatTimestamp(TS_BASE, { locale: 'en-US', timeZone: 'UTC' }), /1\/1\/26/);
  assert.match(formatChatTimestamp(TS_BASE * 1000, { locale: 'en-US', timeZone: 'UTC' }), /1\/1\/26/);
  assert.doesNotMatch(formatChatTimestamp(TS_BASE * 1000, { locale: 'en-US', timeZone: 'UTC' }), /579\d\d/);
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 9_000_000_000_000_000]) {
    assert.equal(formatChatTimestamp(bad, { locale: 'en-US', timeZone: 'UTC' }), 'Time unavailable');
  }
  assert.equal(formatChatTimestamp(TS_BASE, { locale: 'not-a-valid-locale-tag-!!!' }), 'Time unavailable');
});

test('Trade UI renders ordered chat sequence badges and honest delivery labels', async () => {
  const { readFile } = await import('node:fs/promises');
  const { runInNewContext } = await import('node:vm');
  const { transformWithOxc } = await import('vite');
  const source = await readFile(new URL('../src/localnet/LocalnetRoot.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function Trade('), source.indexOf('export function LocalnetRoot'));
  const { code } = await transformWithOxc(body, 'LocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } });
  const jsx = (type, props, ...children) => ({ type, props: { ...props, children } });
  const nodes = (node, pred) => Array.isArray(node) ? node.flatMap(c => nodes(c, pred))
    : !node || typeof node !== 'object' ? [] : [...(pred(node) ? [node] : []), ...nodes(node.props?.children, pred)];
  const context = {
    React: { Fragment: 'fragment' },
    jsx,
    useState: initial => [initial, () => {}],
    useEffect() {},
    projectTradeChat,
  };
  runInNewContext(`${code}\nglobalThis.Trade = Trade;`, context);
  const trade = {
    id: 'ab'.repeat(32),
    role: 'seller',
    restored: false,
    chainState: 'funded',
    amountBaseUnits: '1000',
    assetId: 'native',
    seller: '0x1',
    buyer: '0x2',
    fiatMinorUnits: '1000',
    fiatCurrency: 'USD',
    fiatScale: 2,
    acceptBeforeSeconds: '100',
    escrowExpirySeconds: '200',
    peerAcceptance: 'both-verified',
    manualRiskAcknowledged: true,
    canCheckPayment: false,
    canApprove: false,
    canFund: false,
    canRelease: false,
    canRefund: false,
    canResume: false,
    canArchive: false,
    resumption: 'not-required',
    intents: [],
    approval: null,
    tokenReadError: false,
    chatUnavailable: false,
    chatRefusal: null,
    chat: [
      { id: '0002', direction: 'outbound', text: 'Second', createdAt: TS_BASE + 60 },
      { id: '0001', direction: 'inbound', text: 'First', createdAt: TS_BASE },
    ],
  };
  const tree = context.Trade({ trade, busy: false, send: async () => undefined });
  const items = nodes(tree, n => n.type === 'li' && n.props?.['data-chat-seq'] !== undefined);
  assert.equal(items.length, 2);
  assert.deepEqual(items.map(i => [i.props['data-chat-seq'], i.props['data-delivery']]), [
    [1, 'peer-received'],
    [2, 'saved-local'],
  ]);
});

test('packages/relay/index.ts cleanly re-exports multi-relay resilience and retransmit APIs', async () => {
  const relay = await import('../../../packages/relay/index.ts');
  for (const name of [
    'createRelayPool',
    'createOrderBook',
    'createMultiRelayCoordinator',
    'auditPublicAdMetadata',
    'auditGiftWrapMetadata',
    'auditGiftWrapBatch',
    'MULTI_RELAY_LIMITS',
    'createRetransmitStore',
    'RETRANSMIT_LIMITS',
  ]) {
    assert.ok(name in relay, `packages/relay/index.ts must export ${name}`);
  }
});

