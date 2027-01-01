import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  EXPIRY_SAFETY_MARGIN_SECONDS,
  createQrEnvelope,
  createReplayLedger,
  encodeQrMatrix,
  encodeQrText,
} from '../../../packages/qr/index.ts';
import { TRADE_DRAFT_LIBRARY_FORMAT } from '../../../packages/schemas/index.ts';
import { CandidateAttemptAdmission } from '../src/content-policy/local-policy.ts';
import { decodeQrPixels } from '../src/qr/decoder.ts';
import { createCameraCapture } from '../src/qr/capture-controller.ts';
import { createQrReviewController } from '../src/qr/review-controller.ts';
import {
  DEFAULT_FIELD_NAMES,
  DRAFT_FIELD_NAMES,
  createTradeDraftController,
} from '../src/trade/draft-controller.ts';

const BACKUP_FIXTURE = JSON.parse(
  await readFile(new URL('../../../packages/storage/test/fixtures/vault-python-v1.json', import.meta.url), 'utf8'),
);

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

function randBytes(rng, len) {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = Math.floor(rng() * 256);
  return out;
}

function randHex(rng, len) {
  const alphabet = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[Math.floor(rng() * 16)];
  return out;
}

function rasterizeMatrix(matrix, { scale = 4, inverted = false, rotate = false } = {}) {
  const size = matrix.size;
  const width = (size + 8) * scale;
  const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
  for (let y = 0; y < width; y++) {
    for (let x = 0; x < width; x++) {
      const r = Math.floor(y / scale) - 4;
      const c = Math.floor(x / scale) - 4;
      const inBounds = r >= 0 && r < size && c >= 0 && c < size;
      const dark = inBounds ? matrix.rows[r][c] === '1' : false;
      const v = dark !== inverted ? 0 : 255;
      const at = (rotate ? x * width + (width - 1 - y) : y * width + x) * 4;
      pixels[at] = v;
      pixels[at + 1] = v;
      pixels[at + 2] = v;
      pixels[at + 3] = 255;
    }
  }
  return { width, height: width, pixels };
}

const nodeSha256 = async (bytes) => {
  const digest = createHash('sha256').update(bytes).digest();
  return digest.buffer.slice(digest.byteOffset, digest.byteOffset + digest.byteLength);
};

test('PBT: QR pixel decoder round-trip, inversion/rotation, blank frame, multi-code refusal, and caller non-mutation', () => {
  const SEED = 0x5d010001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)}`;

  for (let i = 0; i < 8; i++) {
    const payload = `P2P-QR-PBT-${i}-${randHex(rng, randInt(rng, 8, 48))}`;
    const encoded = encodeQrMatrix(payload);
    assert.equal(encoded.ok, true, `${tag}: iter=${i} encodeQrMatrix ok`);
    const frame = rasterizeMatrix(encoded.matrix, { scale: 4, inverted: i % 2 === 1, rotate: i % 3 === 1 });
    const snapshot = new Uint8ClampedArray(frame.pixels);
    assert.equal(decodeQrPixels(frame), payload, `${tag}: iter=${i} decodeQrPixels round-trip`);
    assert.deepEqual(frame.pixels, snapshot, `${tag}: iter=${i} caller pixel buffer untouched`);
  }

  // Blank white frame returns null
  const blank = { width: 64, height: 64, pixels: new Uint8ClampedArray(64 * 64 * 4).fill(255) };
  assert.equal(decodeQrPixels(blank), null, `${tag}: blank frame returns null`);

  // Two distinct QR symbols placed diagonally at distinct scales deterministically trigger pass-2 MULTIPLE_CODES (decoder.ts:24)
  const m1 = encodeQrMatrix('P2P-CODE-LEFT-0001');
  const m2 = encodeQrMatrix('P2P-CODE-RIGHT-0002');
  assert.equal(m1.ok && m2.ok, true, `${tag}: dual matrices encoded`);
  const f1 = rasterizeMatrix(m1.matrix, { scale: 6 });
  const f2 = rasterizeMatrix(m2.matrix, { scale: 3 });
  const gap = 40;
  const width = f1.width + gap + f2.width;
  const height = f1.height + gap + f2.height;
  const combined = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < f1.height; y++) {
    combined.set(f1.pixels.subarray(y * f1.width * 4, (y + 1) * f1.width * 4), y * width * 4);
  }
  for (let y = 0; y < f2.height; y++) {
    combined.set(
      f2.pixels.subarray(y * f2.width * 4, (y + 1) * f2.width * 4),
      ((y + f1.height + gap) * width + f1.width + gap) * 4,
    );
  }
  const combinedSnapshot = new Uint8ClampedArray(combined);
  assert.throws(
    () => decodeQrPixels({ width, height, pixels: combined }),
    (err) => err?.code === 'MULTIPLE_CODES',
    `${tag}: two distinct QR codes deterministically refused with MULTIPLE_CODES`,
  );
  assert.deepEqual(combined, combinedSnapshot, `${tag}: caller pixels untouched on MULTIPLE_CODES refusal`);

  // Invalid frame shapes refused cleanly with exact error codes
  assert.throws(
    () => decodeQrPixels({ width: 0, height: 0, pixels: new Uint8ClampedArray(0) }),
    (err) => err?.code === 'INVALID_INPUT',
    `${tag}: 0x0 frame refused with INVALID_INPUT`,
  );
  assert.throws(
    () => decodeQrPixels({ width: 4, height: 4, pixels: new Uint8ClampedArray(12) }),
    (err) => err?.code === 'INVALID_INPUT',
    `${tag}: mismatched pixel byteLength refused with INVALID_INPUT`,
  );
  assert.throws(
    () => decodeQrPixels({ width: 5000, height: 5000, pixels: new Uint8ClampedArray(0) }),
    (err) => err?.code === 'IMAGE_TOO_LARGE',
    `${tag}: oversized frame dimensions refused before allocation with IMAGE_TOO_LARGE`,
  );
});

test('PBT: camera capture singleton permission exclusivity, mid-request cancel, attach failure cleanup, and dispose lifecycle', async () => {
  const tag = 'seed=0x0 tag=camera-capture';
  let attached = 0;
  let detached = 0;
  let stoppedTracks = [];
  const makeStream = (id, firstThrows = false) => ({
    id,
    getTracks() {
      return [
        { stop() { stoppedTracks.push(`${id}:t1`); if (firstThrows) throw new Error('track stop boom'); } },
        { stop() { stoppedTracks.push(`${id}:t2`); } },
      ];
    },
  });

  // 1. Singleton permissionOwner exclusivity across two independent controllers + live start -> cancel cleanup
  let c1, c2;
  try {
    let pendingReq = Promise.withResolvers();
    c1 = createCameraCapture({
      request: () => pendingReq.promise,
      attach() { attached++; },
      detach() { detached++; },
    });
    c2 = createCameraCapture({
      request: async () => makeStream('s2'),
      attach() { attached++; },
      detach() { detached++; },
    });

    const p1 = c1.start();
    assert.equal(c1.getSnapshot().state, 'requesting', `${tag}: c1 requesting`);
    // Concurrent c2.start() must fail BUSY and leave c2 idle (never error!)
    assert.deepEqual(await c2.start(), { ok: false, code: 'BUSY' }, `${tag}: c2 blocked by c1 permissionOwner`);
    assert.equal(c2.getSnapshot().state, 'idle', `${tag}: BUSY keeps c2 idle`);

    pendingReq.resolve(makeStream('s1', true));
    assert.deepEqual(await p1, { ok: true }, `${tag}: c1 live ok`);
    assert.equal(c1.getSnapshot().state, 'live', `${tag}: c1 state live`);
    assert.equal(attached, 1, `${tag}: attached once`);
    // Live stream still blocks c2
    assert.deepEqual(await c2.start(), { ok: false, code: 'BUSY' }, `${tag}: live c1 still blocks c2`);

    // Cancel stops BOTH tracks even when track 1 throws, detaches, and releases permissionOwner!
    c1.cancel();
    assert.deepEqual(stoppedTracks, ['s1:t1', 's1:t2'], `${tag}: all tracks stopped despite track 1 throw`);
    assert.equal(c1.getSnapshot().state, 'idle', `${tag}: c1 idle after cancel`);

    // 2. Mid-request cancel stops late-resolving stream and returns CANCELLED!
    stoppedTracks = [];
    pendingReq = Promise.withResolvers();
    const pCancel = c1.start();
    c1.cancel();
    pendingReq.resolve(makeStream('late'));
    assert.deepEqual(await pCancel, { ok: false, code: 'CANCELLED' }, `${tag}: mid-request cancel returns CANCELLED`);
    assert.deepEqual(stoppedTracks, ['late:t1', 'late:t2'], `${tag}: late stream tracks stopped immediately`);

    // 3. request() rejection and attach() failure transition to error and clean up obtained stream!
    stoppedTracks = [];
    const cFailReq = createCameraCapture({
      request: async () => { throw new Error('denied'); },
      attach() {},
      detach() {},
    });
    assert.deepEqual(await cFailReq.start(), { ok: false, code: 'CAMERA_UNAVAILABLE' }, `${tag}: request throw CAMERA_UNAVAILABLE`);
    assert.equal(cFailReq.getSnapshot().state, 'error', `${tag}: error state on request throw`);
    cFailReq.dispose();

    const cFailAttach = createCameraCapture({
      request: async () => makeStream('attachFail'),
      attach() { throw new Error('attach boom'); },
      detach() { detached++; },
    });
    assert.deepEqual(await cFailAttach.start(), { ok: false, code: 'CAMERA_UNAVAILABLE' }, `${tag}: attach throw CAMERA_UNAVAILABLE`);
    assert.deepEqual(stoppedTracks, ['attachFail:t1', 'attachFail:t2'], `${tag}: failed attach stops obtained tracks`);
    assert.equal(cFailAttach.getSnapshot().state, 'error', `${tag}: error state on attach throw`);
    cFailAttach.dispose();

    // 4. dispose() permanently closes controller (start returns CANCELLED) and stops live tracks
    stoppedTracks = [];
    assert.deepEqual(await c2.start(), { ok: true }, `${tag}: c2 acquires singleton after c1 released`);
    c2.dispose();
    assert.deepEqual(stoppedTracks, ['s2:t1', 's2:t2'], `${tag}: dispose stops live tracks`);
    assert.deepEqual(await c2.start(), { ok: false, code: 'CANCELLED' }, `${tag}: disposed controller refuses start`);
  } finally {
    c1?.dispose();
    c2?.dispose();
  }
});

test('PBT: QR review-controller lifecycle, replay ledger, context/expiry revocation, pixel zeroization, and fingerprint comparison', async () => {
  const SEED = 0x5d010002;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)}`;

  let nowSec = 1_800_000_000;
  let scope = 'profile-a';
  let chains = ['evm:31337'];
  const ledger = createReplayLedger({ nowSeconds: () => nowSec });
  const admission = new CandidateAttemptAdmission(() => 0);
  const makeEnvelopeText = async (opts = {}) => {
    const input = opts.payment
      ? {
          type: 'payment-request',
          chain: 'evm:31337',
          payload: {
            recipient: `0x${randHex(rng, 40)}`,
            asset: 'native',
            amount: String(randInt(rng, 1000, 999999)),
          },
          lifetimeSeconds: opts.lifetimeSeconds ?? 900,
        }
      : {
          type: 'release-fingerprint',
          chain: null,
          payload: {
            channel: 'testnet',
            releaseId: `v0.12.${randInt(rng, 1, 99)}-rc.1`,
            sequence: randInt(rng, 1, 9999),
            manifestSha256: randHex(rng, 64),
          },
        };
    const created = await createQrEnvelope(
      input,
      { sha256: nodeSha256, nowSeconds: () => nowSec, randomBytes: (n) => randBytes(rng, n) },
    );
    assert.equal(created.ok, true, `${tag}: createQrEnvelope ok (${JSON.stringify(created)})`);
    const encoded = await encodeQrText(created.envelope, { sha256: nodeSha256, nowSeconds: () => nowSec });
    assert.equal(encoded.ok, true, `${tag}: encodeQrText ok`);
    return { text: encoded.text, envelope: created.envelope };
  };

  const ctrl = createQrReviewController({
    context: () => ({ scope, chains }),
    sha256: nodeSha256,
    nowSeconds: () => nowSec,
    randomBytes: (n) => randBytes(rng, n),
    admission,
    ledger,
    decodeImage: async (_bytes) => ({ ok: true, value: null }),
    decodePixels: async (_px) => ({ ok: false, code: 'NO_CODE' }),
  });

  try {
    // 1. confirm() / confirmedText() before review fail REVIEW_REQUIRED
    assert.deepEqual(await ctrl.confirm(), { ok: false, code: 'REVIEW_REQUIRED' }, `${tag}: confirm before review`);
    assert.deepEqual(ctrl.confirmedText(), { ok: false, code: 'REVIEW_REQUIRED' }, `${tag}: confirmedText before confirm`);

    // 2. reviewText -> unconfirmed confirmedText() fails closed and cancels -> re-review -> confirm -> confirmedText -> replay refused!
    const env1 = await makeEnvelopeText();
    assert.deepEqual(await ctrl.reviewText(env1.text), { ok: true }, `${tag}: reviewText ok`);
    assert.equal(ctrl.getSnapshot().phase, 'review', `${tag}: phase review`);
    assert.equal(ctrl.getSnapshot().confirmed, false, `${tag}: not confirmed yet`);
    assert.deepEqual(ctrl.confirmedText(), { ok: false, code: 'REVIEW_REQUIRED' }, `${tag}: unconfirmed text refused`);
    assert.equal(ctrl.getSnapshot().phase, 'idle', `${tag}: unconfirmed confirmedText() cancels review fail-closed`);

    assert.deepEqual(await ctrl.reviewText(env1.text), { ok: true }, `${tag}: re-review after cancel ok (not yet admitted to ledger)`);
    assert.deepEqual(await ctrl.confirm(), { ok: true }, `${tag}: confirm ok`);
    assert.equal(ctrl.getSnapshot().phase, 'confirmed', `${tag}: phase confirmed`);
    assert.deepEqual(ctrl.confirmedText(), { ok: true, value: env1.text }, `${tag}: confirmedText returns exact text`);

    // Replaying exact same text after confirmation must fail REPLAYED!
    assert.deepEqual(await ctrl.reviewText(env1.text), { ok: false, code: 'REPLAYED' }, `${tag}: replayed requestId refused`);

    // 3. Context change between review and confirm refuses CONTEXT_CHANGED; context change after confirm revokes confirmedText!
    const env2 = await makeEnvelopeText();
    assert.deepEqual(await ctrl.reviewText(env2.text), { ok: true }, `${tag}: env2 review ok`);
    scope = 'profile-b';
    assert.deepEqual(await ctrl.confirm(), { ok: false, code: 'CONTEXT_CHANGED' }, `${tag}: confirm rejects context switch`);

    const env3 = await makeEnvelopeText();
    assert.deepEqual(await ctrl.reviewText(env3.text), { ok: true }, `${tag}: env3 review ok`);
    assert.deepEqual(await ctrl.confirm(), { ok: true }, `${tag}: env3 confirm ok`);
    scope = 'profile-c';
    assert.deepEqual(ctrl.confirmedText(), { ok: false, code: 'CONTEXT_CHANGED' }, `${tag}: confirmedText rejects context switch`);
    assert.equal(ctrl.getSnapshot().phase, 'idle', `${tag}: confirmedText context switch cancels review`);

    // 4. Expiry safety margin revokes confirmedText (payment-request expires at createdAt + lifetimeSeconds)
    const env4 = await makeEnvelopeText({ payment: true, lifetimeSeconds: EXPIRY_SAFETY_MARGIN_SECONDS + 120 });
    assert.deepEqual(await ctrl.reviewText(env4.text), { ok: true }, `${tag}: env4 review ok`);
    assert.deepEqual(await ctrl.confirm(), { ok: true }, `${tag}: env4 confirm ok`);
    nowSec += 119;
    assert.deepEqual(ctrl.confirmedText(), { ok: true, value: env4.text }, `${tag}: 1s before safety margin still valid`);
    nowSec += 1;
    assert.deepEqual(ctrl.confirmedText(), { ok: false, code: 'EXPIRED' }, `${tag}: exact safety margin triggers EXPIRED`);

    // 5. createFingerprint + compareFingerprint ('match' vs 'different', FILE_FORMAT refusal, REVIEW_REQUIRED before confirm)
    const makeBackupBytes = (envelope) => {
      const checksum = createHash('sha256').update(JSON.stringify(envelope)).digest('hex');
      return new TextEncoder().encode(JSON.stringify({ format: 'p2p-offramp-backup', version: 1, envelope, checksum }));
    };
    const asFile = (bytes) => ({ size: bytes.byteLength, arrayBuffer: async () => Uint8Array.from(bytes).buffer });
    const backupA = makeBackupBytes(BACKUP_FIXTURE.envelope);
    const altEnvelope = structuredClone(BACKUP_FIXTURE.envelope);
    altEnvelope.revision = (altEnvelope.revision ?? 0) + 1;
    const backupB = makeBackupBytes(altEnvelope);

    assert.deepEqual(
      await ctrl.createFingerprint(asFile(backupA), 'p2p-offramp-backup/v1'),
      { ok: true },
      `${tag}: createFingerprint ok`,
    );
    assert.equal(ctrl.getSnapshot().review?.type, 'recovery-fingerprint', `${tag}: review is recovery-fingerprint`);
    assert.deepEqual(
      await ctrl.compareFingerprint(asFile(backupA)),
      { ok: false, code: 'REVIEW_REQUIRED' },
      `${tag}: compareFingerprint before confirm refused`,
    );
    assert.deepEqual(await ctrl.confirm(), { ok: true }, `${tag}: confirm fingerprint ok`);
    assert.deepEqual(await ctrl.compareFingerprint(asFile(backupA)), { ok: true }, `${tag}: compareFingerprint matching file ok`);
    assert.equal(ctrl.getSnapshot().comparison, 'match', `${tag}: exact backup file reports match`);
    assert.deepEqual(await ctrl.compareFingerprint(asFile(backupB)), { ok: true }, `${tag}: compareFingerprint different file ok`);
    assert.equal(ctrl.getSnapshot().comparison, 'different', `${tag}: altered backup file reports different`);
    assert.deepEqual(
      await ctrl.compareFingerprint(asFile(new TextEncoder().encode('not-a-backup'))),
      { ok: false, code: 'FILE_FORMAT' },
      `${tag}: malformed comparison file refused FILE_FORMAT`,
    );

    // 6. reviewPixels ALWAYS zeroes caller pixel buffer even when decodePixels fails
    const px = new Uint8ClampedArray(64).fill(0xab);
    assert.deepEqual(await ctrl.reviewPixels({ width: 4, height: 4, pixels: px }), { ok: false, code: 'NO_CODE' }, `${tag}: decodePixels NO_CODE`);
    assert.equal(px.every((b) => b === 0), true, `${tag}: caller pixels zeroed on error`);

    // 7. readEnvelopeFile rejects invalid UTF-8 with INVALID_UNICODE
    const badUtf8File = { size: 3, arrayBuffer: async () => new Uint8Array([0xff, 0xfe, 0xfd]).buffer };
    assert.deepEqual(await ctrl.readEnvelopeFile(badUtf8File), { ok: false, code: 'INVALID_UNICODE' }, `${tag}: bad UTF-8 INVALID_UNICODE`);
    assert.deepEqual(await ctrl.reviewText(12345), { ok: false, code: 'INVALID_INPUT' }, `${tag}: non-string reviewText INVALID_INPUT`);
  } finally {
    ctrl.dispose();
  }
  assert.deepEqual(await ctrl.reviewText('x'), { ok: false, code: 'CANCELLED' }, `${tag}: disposed controller CANCELLED`);
});

test('PBT: trade draft-controller field bounds, 7-default projection, consent guards, commit revision check, and lock wiping', async () => {
  const SEED = 0x5d010003;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)}`;

  assert.equal(DRAFT_FIELD_NAMES.length, 12, `${tag}: 12 draft fields`);
  assert.equal(DEFAULT_FIELD_NAMES.length, 7, `${tag}: 7 default fields`);

  let unlocked = true;
  let scope = 1;
  let revision = 3;
  const portListeners = new Set();
  const validDefaults = {
    networkId: 'local-evm',
    deploymentId: 'escrow-local-v1',
    assetId: 'native',
    amountBaseUnits: '1000000000000000000',
    fiatCurrency: 'USD',
    fiatMinorUnits: '5000',
    fiatScale: 2,
  };
  let nextCommitReceipt = null;
  let cancelCalls = 0;
  const port = {
    getSnapshot: () => ({ state: unlocked ? 'unlocked' : 'locked' }),
    selectionScope: () => scope,
    subscribe(fn) { portListeners.add(fn); return () => { portListeners.delete(fn); }; },
    async loadTradeTemplates() {
      return {
        ok: true,
        value: {
          revision,
          library: {
            format: TRADE_DRAFT_LIBRARY_FORMAT,
            version: 1,
            repeatDefaultSlot: 1,
            templates: [{ slot: 1, defaults: validDefaults }],
          },
        },
      };
    },
    async previewTradeTemplateChange(expectedRevision, change) {
      return {
        ok: true,
        value: {
          previewId: randHex(rng, 32),
          revision: expectedRevision,
          change,
          affectedTemplateCount: 1,
          clearsRepeatDefault: false,
          logicalOnly: true,
          backupAndRemoteCopiesUnaffected: true,
        },
      };
    },
    async commitTradeTemplateChange(_previewId, expectedRevision) {
      if (nextCommitReceipt) {
        const fn = nextCommitReceipt;
        nextCommitReceipt = null;
        return fn(expectedRevision);
      }
      revision = expectedRevision + 1;
      return { ok: true, value: { persisted: true, sessionCurrent: true, changed: true, revision } };
    },
    async cancelTradeTemplateChange() {
      cancelCalls++;
      return { ok: true, value: { cancelled: true } };
    },
  };

  let cancelledReview = 0;
  const removedReviews = [];
  const trade = {
    resolveDraftDefaults(input) {
      if (!input || input.networkId !== 'local-evm') return null;
      return {
        defaults: input,
        chainId: '31337',
        deploymentAddress: `0x${'5e'.repeat(20)}`,
        assetAddress: null,
        assetDecimals: 18,
      };
    },
    find(localId) {
      if (localId !== 'rev-1') return null;
      return {
        localId: 'rev-1',
        review: {
          network: { id: 'local-evm' },
          deployment: { id: 'escrow-local-v1' },
          asset: { id: 'native' },
          terms: { amountBaseUnits: '250000' },
          privateAgreement: { fiatCurrency: 'EUR', fiatMinorUnits: '1250', fiatScale: 2 },
        },
      };
    },
    async reviewDraft() { return { kind: 'accepted', localId: 'draft-rev-1' }; },
    cancel() { cancelledReview++; },
    remove(id) { removedReviews.push(id); },
  };

  const ctrl = createTradeDraftController(port, trade);
  try {
    // 1. edit() enforces 128-char cap on regular fields and 4096-char cap on paymentInstructions
    ctrl.edit('seller', '0x' + 'a'.repeat(40));
    ctrl.edit('seller', 'x'.repeat(129));
    assert.equal(ctrl.getSnapshot().fields.seller, '0x' + 'a'.repeat(40), `${tag}: >128 regular field edit ignored`);
    ctrl.edit('paymentInstructions', 'p'.repeat(4096));
    assert.equal(ctrl.getSnapshot().fields.paymentInstructions.length, 4096, `${tag}: 4096 paymentInstructions accepted`);
    ctrl.edit('paymentInstructions', 'q'.repeat(4097));
    assert.equal(ctrl.getSnapshot().fields.paymentInstructions.length, 4096, `${tag}: 4097 paymentInstructions ignored`);
    ctrl.edit('notAField', 'bad');
    assert.equal('notAField' in ctrl.getSnapshot().fields, false, `${tag}: unknown field ignored`);

    // 2. load() -> applyRepeatDefault() retains ONLY the 7 defaults, wiping seller/buyer/paymentInstructions/deadlines!
    await ctrl.load();
    assert.equal(ctrl.getSnapshot().library?.revision, 3, `${tag}: library loaded rev=3`);
    ctrl.applyRepeatDefault();
    const afterApply = ctrl.getSnapshot().fields;
    assert.equal(afterApply.networkId, 'local-evm', `${tag}: default networkId populated`);
    assert.equal(afterApply.amountBaseUnits, '1000000000000000000', `${tag}: default amount populated`);
    assert.equal(afterApply.seller, '', `${tag}: apply wipes seller`);
    assert.equal(afterApply.buyer, '', `${tag}: apply wipes buyer`);
    assert.equal(afterApply.paymentInstructions, '', `${tag}: apply wipes paymentInstructions`);
    assert.equal(afterApply.acceptBeforeSeconds, '', `${tag}: apply wipes acceptBeforeSeconds`);
    assert.equal(afterApply.escrowExpirySeconds, '', `${tag}: apply wipes escrowExpirySeconds`);

    // 3. previewPut -> commit(false) ignored -> commit(true) succeeds and clears library (forces fresh load)
    await ctrl.previewPut(1);
    assert.ok(ctrl.getSnapshot().preview !== null, `${tag}: preview populated`);
    await ctrl.commit(false);
    assert.ok(ctrl.getSnapshot().preview !== null, `${tag}: commit(false) ignored`);
    await ctrl.commit(true);
    assert.equal(ctrl.getSnapshot().status, 'saved', `${tag}: commit(true) saved`);
    assert.equal(ctrl.getSnapshot().library, null, `${tag}: library cleared after commit`);

    // 4. Protocol-violation receipt (wrong revision delta) fails PROTOCOL_ERROR!
    await ctrl.load();
    await ctrl.previewPut(1);
    nextCommitReceipt = (rev) => ({ ok: true, value: { persisted: true, sessionCurrent: true, changed: true, revision: rev + 2 } });
    await ctrl.commit(true);
    assert.equal(ctrl.getSnapshot().status, 'failed', `${tag}: wrong revision delta failed`);
    assert.equal(ctrl.getSnapshot().code, 'PROTOCOL_ERROR', `${tag}: wrong revision delta PROTOCOL_ERROR`);

    // 5. review(consent) enforces amounts, identities, and emptyInstructions consents!
    ctrl.edit('seller', `0x${'1'.repeat(40)}`);
    ctrl.edit('buyer', `0x${'2'.repeat(40)}`);
    ctrl.edit('acceptBeforeSeconds', '1700000600');
    ctrl.edit('escrowExpirySeconds', '1700003600');
    assert.equal(await ctrl.review({ amounts: false, identities: true, emptyInstructions: true }), null, `${tag}: missing amounts consent refused`);
    assert.equal(ctrl.getSnapshot().code, 'INVALID_INPUT', `${tag}: missing amounts INVALID_INPUT`);
    assert.equal(await ctrl.review({ amounts: true, identities: true, emptyInstructions: false }), null, `${tag}: empty instructions without consent refused`);
    assert.equal(ctrl.getSnapshot().code, 'INVALID_INPUT', `${tag}: empty instructions INVALID_INPUT`);
    assert.equal(await ctrl.review({ amounts: true, identities: true, emptyInstructions: true }), 'draft-rev-1', `${tag}: valid review returns localId`);
    // Subsequent edit drops ownedReview via trade.remove
    ctrl.edit('paymentInstructions', 'Pay via bank');
    assert.deepEqual(removedReviews, ['draft-rev-1'], `${tag}: edit removes owned draft review`);

    // 6. Locking mid-commit wipes fields and sets UNKNOWN_OUTCOME!
    await ctrl.load();
    await ctrl.previewPut(1);
    let releaseCommit;
    const commitEntered = Promise.withResolvers();
    nextCommitReceipt = () => new Promise((resolve) => {
      releaseCommit = () => resolve({ ok: true, value: { sessionCurrent: true, changed: true, revision: revision + 1 } });
      commitEntered.resolve();
    });
    const commitP = ctrl.commit(true);
    await commitEntered.promise;
    unlocked = false;
    for (const fn of [...portListeners]) fn();
    assert.equal(ctrl.getSnapshot().unlocked, false, `${tag}: locked`);
    assert.equal(ctrl.getSnapshot().code, 'UNKNOWN_OUTCOME', `${tag}: lock mid-commit flags UNKNOWN_OUTCOME`);
    assert.equal(ctrl.getSnapshot().fields.seller, '', `${tag}: lock wipes all fields`);
    releaseCommit();
    await commitP;
  } finally {
    ctrl.dispose();
  }
});

test('PBT: trade review-controller session eviction, buffer wiping, save/load/favorites CAS, and disposal invariants', async () => {
  const {
    MAX_SESSION_REVIEWS,
    createTradeReviewController,
    noApprovedRegistry,
  } = await import('../src/trade/review-controller.ts');
  const { MAX_TERMS_REVIEW_BYTES } = await import('../../../packages/domain/index.ts');

  const SEED = 0x5d010004;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)}`;
  assert.equal(MAX_SESSION_REVIEWS, 8, `${tag}: MAX_SESSION_REVIEWS === 8`);

  // 1. Default noApprovedRegistry -> unavailable; importFile refuses REGISTRY_NOT_READY
  const unavailCtrl = createTradeReviewController({ source: noApprovedRegistry });
  await unavailCtrl.loadRegistry();
  assert.equal(unavailCtrl.getSnapshot().registry.kind, 'unavailable', `${tag}: noApprovedRegistry unavailable`);
  const noReg = await unavailCtrl.importFile({ size: 2, arrayBuffer: async () => new Uint8Array([1, 2]).buffer });
  assert.deepEqual(noReg, { kind: 'rejected', code: 'REGISTRY_NOT_READY' }, `${tag}: REGISTRY_NOT_READY`);
  unavailCtrl.dispose();

  // 2. Stateful review controller with mocked fast review() verifying 8-unsaved eviction, saved retention, buffer wiping, and CAS favorites!
  let nowSec = 1_700_000_000n;
  let reviewHook = async (_reg, bytes) => {
    const id = new TextDecoder().decode(bytes);
    return {
      ok: true,
      value: {
        id,
        network: { id: 'local-evm' },
        deployment: { id: 'escrow-local-v1' },
        asset: { id: 'native' },
        terms: { amountBaseUnits: '1000' },
        privateAgreement: { fiatCurrency: 'USD', fiatMinorUnits: '100', fiatScale: 2 },
      },
    };
  };
  const ctrl = createTradeReviewController({
    source: async () => ({
      kind: 'ready',
      label: 'synthetic-demo',
      registry: { network: () => null, deployment: () => null },
      samples: [],
    }),
    nowSeconds: () => nowSec,
    randomBytes: (len) => randBytes(rng, len),
    review: (reg, bytes) => reviewHook(reg, bytes),
  });
  try {
    await ctrl.loadRegistry();
    assert.equal(ctrl.getSnapshot().registry.kind, 'ready', `${tag}: registry ready`);

    // Invalid file sizes and spoofed file.size returning oversized arrayBuffer rejected cleanly
    assert.deepEqual(await ctrl.importFile({ size: -1, arrayBuffer: async () => new ArrayBuffer(0) }), { kind: 'rejected', code: 'FILE_UNREADABLE' }, `${tag}: negative size`);
    assert.deepEqual(await ctrl.importFile({ size: MAX_TERMS_REVIEW_BYTES + 1, arrayBuffer: async () => new ArrayBuffer(0) }), { kind: 'rejected', code: 'TOO_LARGE' }, `${tag}: declared too large`);
    const spoofBuf = new Uint8Array(MAX_TERMS_REVIEW_BYTES + 1).fill(0x55);
    assert.deepEqual(await ctrl.importFile({ size: 10, arrayBuffer: async () => spoofBuf.buffer }), { kind: 'rejected', code: 'TOO_LARGE' }, `${tag}: spoofed size TOO_LARGE`);
    assert.equal(spoofBuf.every((b) => b === 0), true, `${tag}: spoofed oversized buffer zeroed`);

    // Import 1 review and save it to profile (so it MUST survive unsaved eviction!)
    const savedRecId = randHex(rng, 32);
    const saveStore = {
      async saveTermsReview() { return { ok: true, value: { recordId: savedRecId, revision: 1 } }; },
      async listTermsReviews() { return { ok: true, value: { items: [], skipped: 0 } }; },
      async deleteTermsReview() { return { ok: true, value: { recordId: savedRecId, revision: 2 } }; },
      async listFavoriteReviews() { return { ok: true, value: { revision: 1, recordIds: [] } }; },
      async setReviewFavorite(recordId, favorite, expectedRevision) {
        return { ok: true, value: { recordId, favorite, revision: expectedRevision + 1 } };
      },
    };
    const r0 = await ctrl.importFile({ size: 7, arrayBuffer: async () => new TextEncoder().encode('saved-0').buffer });
    assert.equal(r0.kind, 'accepted', `${tag}: r0 accepted`);
    await ctrl.saveToProfile(r0.localId, saveStore);
    assert.equal(ctrl.find(r0.localId)?.savedId, savedRecId, `${tag}: r0 savedId attached`);

    // Import 10 distinct unsaved reviews: only the newest 8 unsaved survive, oldest 2 unsaved are evicted AND their bytes zeroed, while saved r0 survives!
    const unsavedIds = [];
    const unsavedBufs = [];
    for (let i = 0; i < 10; i++) {
      const payload = new TextEncoder().encode(`unsaved-${i}`);
      const res = await ctrl.importFile({ size: payload.byteLength, arrayBuffer: async () => payload.buffer });
      assert.equal(res.kind, 'accepted', `${tag}: unsaved ${i} accepted`);
      unsavedIds.push(res.localId);
      unsavedBufs.push(ctrl.find(res.localId).bytes);
    }
    assert.equal(ctrl.getSnapshot().reviews.length, 9, `${tag}: 1 saved + 8 newest unsaved retained`);
    assert.ok(ctrl.find(r0.localId) !== null, `${tag}: saved review never evicted`);
    assert.equal(ctrl.find(unsavedIds[0]), null, `${tag}: oldest unsaved[0] evicted`);
    assert.equal(ctrl.find(unsavedIds[1]), null, `${tag}: oldest unsaved[1] evicted`);
    assert.equal(unsavedBufs[0].every((b) => b === 0), true, `${tag}: evicted unsaved[0] bytes zeroed`);
    assert.equal(unsavedBufs[1].every((b) => b === 0), true, `${tag}: evicted unsaved[1] bytes zeroed`);

    // Duplicate identical import returns same localId without adding a duplicate entry
    const dupPayload = new TextEncoder().encode('unsaved-9');
    const dupRes = await ctrl.importFile({ size: dupPayload.byteLength, arrayBuffer: async () => dupPayload.buffer });
    assert.deepEqual(dupRes, { kind: 'accepted', localId: unsavedIds[9] }, `${tag}: duplicate review deduplicated`);

    // Favorites load -> setReviewFavorite -> CAS mismatch rejected -> openFavorite reloads cleanly
    await ctrl.loadFavorites(saveStore);
    assert.equal(ctrl.getSnapshot().favorites.kind, 'ready', `${tag}: favorites ready`);
    await ctrl.setReviewFavorite(savedRecId, true, saveStore);
    assert.deepEqual(ctrl.getSnapshot().favorites.recordIds, [savedRecId], `${tag}: favorite added`);
    assert.equal(ctrl.getSnapshot().favorites.revision, 2, `${tag}: favorite revision incremented`);

    // Protocol violation on setReviewFavorite (wrong revision increment) -> failed PROTOCOL_ERROR
    await ctrl.setReviewFavorite(savedRecId, false, {
      ...saveStore,
      async setReviewFavorite(recordId, favorite, expectedRevision) {
        return { ok: true, value: { recordId, favorite, revision: expectedRevision + 5 } };
      },
    });
    assert.equal(ctrl.getSnapshot().favorites.kind, 'failed', `${tag}: bad favorite revision failed`);
    assert.equal(ctrl.getSnapshot().favorites.code, 'PROTOCOL_ERROR', `${tag}: bad favorite revision PROTOCOL_ERROR`);

    // Superseding an in-flight import returns { kind: 'stale' } for the older call
    let finishSlow;
    const slowEntered = Promise.withResolvers();
    reviewHook = async (reg, bytes) => {
      const label = new TextDecoder().decode(bytes);
      if (label === 'slow-one') {
        await new Promise((resolve) => { finishSlow = resolve; slowEntered.resolve(); });
      }
      return {
        ok: true,
        value: {
          id: label,
          network: { id: 'local-evm' },
          deployment: { id: 'escrow-local-v1' },
          asset: { id: 'native' },
          terms: { amountBaseUnits: '1000' },
          privateAgreement: { fiatCurrency: 'USD', fiatMinorUnits: '100', fiatScale: 2 },
        },
      };
    };
    const slowP = ctrl.importFile({ size: 8, arrayBuffer: async () => new TextEncoder().encode('slow-one').buffer });
    await slowEntered.promise;
    const fastRes = await ctrl.importFile({ size: 8, arrayBuffer: async () => new TextEncoder().encode('fast-two').buffer });
    assert.equal(fastRes.kind, 'accepted', `${tag}: superseding fast import accepted`);
    finishSlow();
    assert.deepEqual(await slowP, { kind: 'stale' }, `${tag}: superseded slow import stale`);

    // dispose() zeroes all retained buffers!
    const retainedBufs = ctrl.getSnapshot().reviews.map((r) => r.bytes);
    ctrl.dispose();
    assert.equal(retainedBufs.every((buf) => buf.every((b) => b === 0)), true, `${tag}: dispose zeroes all retained review buffers`);
  } finally {
    ctrl.dispose();
  }
});
