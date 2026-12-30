import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  decodeMessage,
  encodeMessage,
  MAX_MESSAGE_BYTES,
  MAX_TEXT_BYTES,
  sanitizeDisplayText,
} from '../index.ts';

const NOW = 1_800_000_000;
const binding = Object.freeze({
  chain: 'evm',
  networkId: 'eip155:8453',
  deploymentId: 'escrow-v1',
  tradeId: 'ab'.repeat(32),
});
const sender = '11'.repeat(32);
const recipient = '22'.repeat(32);

const ok = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const bad = (result, code) => {
  assert.equal(result.ok, false, 'expected failure');
  assert.equal(result.error.code, code);
  assert.doesNotMatch(JSON.stringify(result), /SECRET_BODY|iban|password/i);
};

function makePayload(overrides = {}) {
  return {
    format: 'p2p-offramp-message',
    version: 1,
    binding,
    termsHash: binding.tradeId,
    messageId: '34'.repeat(16),
    sender,
    recipient,
    kind: 'text',
    createdAt: NOW - 60,
    body: 'SECRET_BODY: routine trade update',
    ...overrides,
  };
}

test('rejects expired envelopes and excessive future clock skew while honoring exact boundaries', () => {
  const bytes = ok(encodeMessage(makePayload({ createdAt: NOW - 600 })));

  // Exact age === maxAge (600 === 600) is accepted.
  const exactEdge = ok(decodeMessage(bytes, { binding, sender, recipient, now: NOW, maxAge: 600, maxFutureSkew: 300 }));
  assert.equal(exactEdge.createdAt, NOW - 600);

  // 1 second past maxAge -> EXPIRED.
  bad(decodeMessage(bytes, { binding, sender, recipient, now: NOW + 1, maxAge: 600, maxFutureSkew: 300 }), 'EXPIRED');

  // Future timestamp at exact skew boundary is accepted; +1s beyond is rejected.
  const futureBytes = ok(encodeMessage(makePayload({ createdAt: NOW + 300 })));
  ok(decodeMessage(futureBytes, { binding, sender, recipient, now: NOW, maxAge: 600, maxFutureSkew: 300 }));
  bad(decodeMessage(futureBytes, { binding, sender, recipient, now: NOW - 1, maxAge: 600, maxFutureSkew: 300 }), 'INVALID_INPUT');
});

test('malformed, extra-key, getter-trap and revoked-proxy expectations fail closed without leaking secrets', () => {
  const bytes = ok(encodeMessage(makePayload()));
  for (const invalidExpected of [
    { binding, sender, recipient, maxAge: 60 }, // missing now
    { binding, sender, recipient, maxFutureSkew: 60 }, // missing now
    { binding, sender, recipient, now: -1, maxAge: 60 },
    { binding, sender, recipient, now: NOW, maxAge: 1.5 },
    { binding, sender, recipient, now: NOW, maxFutureSkew: Number.NaN },
    { binding, sender, recipient, now: NOW, extra: true },
    { binding, sender, recipient: sender }, // sender === recipient
    Object.assign(Object.create({ inherited: 1 }), { binding, sender, recipient }),
  ]) {
    bad(decodeMessage(bytes, invalidExpected), 'INVALID_INPUT');
  }

  const getter = { binding, sender, recipient };
  Object.defineProperty(getter, 'now', { enumerable: true, get() { assert.fail('getter must not run'); } });
  bad(decodeMessage(bytes, getter), 'INVALID_INPUT');

  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  bad(decodeMessage(bytes, revoked.proxy), 'INVALID_INPUT');
});

test('cross-chain, cross-network, cross-deployment, cross-trade and swapped-identity replays fail UNAUTHORIZED', () => {
  const bytes = ok(encodeMessage(makePayload()));
  for (const wrongBinding of [
    { ...binding, chain: 'solana' },
    { ...binding, networkId: 'eip155:1' },
    { ...binding, deploymentId: 'escrow-v2' },
    { ...binding, tradeId: 'cd'.repeat(32) },
  ]) {
    bad(decodeMessage(bytes, { binding: wrongBinding, sender, recipient }), 'UNAUTHORIZED');
  }
  bad(decodeMessage(bytes, { binding, sender: recipient, recipient: sender }), 'UNAUTHORIZED');
  bad(decodeMessage(bytes, { binding, sender: '99'.repeat(32), recipient }), 'UNAUTHORIZED');
});

test('UTF-8 BOM, trailing bytes, prototype pollution, multi-byte UTF-8 caps and raw BiDi digest integrity', () => {
  const canonical = ok(encodeMessage(makePayload()));
  // Leading UTF-8 BOM (EF BB BF) must be rejected.
  const withBom = new Uint8Array(3 + canonical.byteLength);
  withBom.set([0xef, 0xbb, 0xbf], 0);
  withBom.set(canonical, 3);
  bad(decodeMessage(withBom), 'INVALID_INPUT');

  // Trailing whitespace/bytes after valid JSON must be rejected.
  const withTrailing = new TextEncoder().encode(new TextDecoder().decode(canonical) + ' {}');
  bad(decodeMessage(withTrailing), 'INVALID_INPUT');

  // Prototype pollution key rejected before schema checks.
  const polluted = new TextEncoder().encode(
    new TextDecoder().decode(canonical).replace('"kind":"text"', '"__proto__":{"polluted":true},"kind":"text"'),
  );
  bad(decodeMessage(polluted), 'INVALID_INPUT');

  // Exact multi-byte UTF-8 byte boundary: 4-byte emoji ('🌍' = 4 UTF-8 bytes)
  const exactMaxEmoji = '🌍'.repeat(MAX_TEXT_BYTES / 4);
  assert.equal(new TextEncoder().encode(exactMaxEmoji).byteLength, MAX_TEXT_BYTES);
  const encodedMax = ok(encodeMessage(makePayload({ body: exactMaxEmoji })));
  assert.ok(encodedMax.byteLength <= MAX_MESSAGE_BYTES);
  assert.equal(ok(decodeMessage(encodedMax)).body, exactMaxEmoji);

  // +1 byte over MAX_TEXT_BYTES rejected with LIMIT_EXCEEDED.
  bad(encodeMessage(makePayload({ body: exactMaxEmoji + 'a' })), 'LIMIT_EXCEEDED');

  // BiDi overrides & null bytes survive raw envelope verification intact so SHA-256 digest matches,
  // while sanitizeDisplayText strips/flags them cleanly for safe UI rendering.
  const tricky = 'Check \u202E1234\u202C\u0000 ref';
  const trickyBytes = ok(encodeMessage(makePayload({ body: tricky })));
  const decoded = ok(decodeMessage(trickyBytes, { binding, sender, recipient, now: NOW, maxAge: 3600 }));
  assert.equal(decoded.body, tricky);
  const display = sanitizeDisplayText(decoded.body);
  assert.equal(display.sanitized, true);
  assert.deepEqual(display.flags, ['bidi-override', 'null-byte']);
  assert.equal(display.displayText, 'Check 1234 ref');
  assert.equal(display.rawSha256, createHash('sha256').update(Buffer.from(tricky, 'utf8')).digest('hex'));
});
