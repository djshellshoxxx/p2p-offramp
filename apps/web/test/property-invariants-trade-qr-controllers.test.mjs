import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  EXPIRY_SAFETY_MARGIN_SECONDS,
  MAX_QR_TEXT_LENGTH,
  createQrEnvelope,
  createReplayLedger,
  encodeQrMatrix,
  encodeQrText,
} from '../../../packages/qr/index.ts';
import { MAX_TERMS_REVIEW_BYTES, RegistryService } from '../../../packages/domain/index.ts';
import { TRADE_DRAFT_LIBRARY_FORMAT } from '../../../packages/schemas/index.ts';
import { CandidateAttemptAdmission } from '../src/content-policy/local-policy.ts';
import { decodeQrPixels } from '../src/qr/decoder.ts';
import { MAX_IMAGE_BYTES, MAX_PUBLIC_FILE_BYTES } from '../src/qr/protocol.ts';
import { createCameraCapture } from '../src/qr/capture-controller.ts';
import { createQrReviewController } from '../src/qr/review-controller.ts';
import {
  DEFAULT_FIELD_NAMES,
  DRAFT_FIELD_NAMES,
  createTradeDraftController,
} from '../src/trade/draft-controller.ts';
import {
  MAX_SESSION_REVIEWS,
  createTradeReviewController,
  noApprovedRegistry,
} from '../src/trade/review-controller.ts';

const BACKUP_FIXTURE = JSON.parse(
  await readFile(new URL('../../../packages/storage/test/fixtures/vault-python-v1.json', import.meta.url), 'utf8'),
);
const LOCAL_EVM_REGISTRY_BYTES = new Uint8Array(
  await readFile(new URL('../../../packages/domain/test/fixtures/local-evm-scenario/registry.json', import.meta.url)),
);
const LOCAL_EVM_REGISTRY_SHA256 = createHash('sha256').update(LOCAL_EVM_REGISTRY_BYTES).digest('hex');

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

test('PBT: QR pixel decoder round-trip, inversion/rotation, multi-code, QR_TOO_LARGE, isolated dimension/intrinsic guards, and caller non-mutation', () => {
  const SEED = 0x5d010001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=qr-decoder`;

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

  // Diagonal dual-scale two-QR frame deterministically triggers pass-2 MULTIPLE_CODES (decoder.ts:24)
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

  // QR_TOO_LARGE: valid v40 alphanumeric QR with 4200 chars (> MAX_CANDIDATE_TEXT_CHARS=4096) at 740x740 (<= 1024 edge & <= 1M pixels)
  const bigMat = encodeQrMatrix('A'.repeat(4200), { ecLevel: 'L' });
  assert.equal(bigMat.ok, true, `${tag}: 4200-char alphanumeric matrix encoded`);
  const bigFrame = rasterizeMatrix(bigMat.matrix, { scale: 4 });
  assert.ok(bigFrame.width <= 1024 && bigFrame.width * bigFrame.height <= 1_000_000, `${tag}: bigFrame within pixel limits`);
  assert.throws(
    () => decodeQrPixels(bigFrame),
    (err) => err?.code === 'QR_TOO_LARGE',
    `${tag}: decoded payload > 4096 chars refused with QR_TOO_LARGE`,
  );

  // Isolated IMAGE_TOO_LARGE sub-guards (protocol.ts:52): width-only, height-only, and area-only (both edges <= 1024)
  for (const [label, w, h] of [
    ['width-only > 1024', 1025, 1],
    ['height-only > 1024', 1, 1025],
    ['area-only > 1_000_000', 1001, 1000],
  ]) {
    assert.throws(
      () => decodeQrPixels({ width: w, height: h, pixels: new Uint8ClampedArray(0) }),
      (err) => err?.code === 'IMAGE_TOO_LARGE',
      `${tag}: ${label} refused with IMAGE_TOO_LARGE`,
    );
  }

  // Invalid dimensions, non-Uint8ClampedArray, mismatched length, and spoofed byteLength getter (protocol.ts:51,60-63)
  assert.throws(
    () => decodeQrPixels({ width: 0, height: 1, pixels: new Uint8ClampedArray(0) }),
    (err) => err?.code === 'INVALID_INPUT',
    `${tag}: width=0 refused with INVALID_INPUT`,
  );
  assert.throws(
    () => decodeQrPixels({ width: 4, height: 4, pixels: new Uint8Array(64) }),
    (err) => err?.code === 'INVALID_INPUT',
    `${tag}: non-Uint8ClampedArray refused with INVALID_INPUT`,
  );
  assert.throws(
    () => decodeQrPixels({ width: 4, height: 4, pixels: new Uint8ClampedArray(12) }),
    (err) => err?.code === 'INVALID_INPUT',
    `${tag}: mismatched pixel byteLength refused with INVALID_INPUT`,
  );
  const spoofedPixels = new Uint8ClampedArray(12);
  Object.defineProperty(spoofedPixels, 'byteLength', { configurable: true, get: () => 64 });
  assert.throws(
    () => decodeQrPixels({ width: 4, height: 4, pixels: spoofedPixels }),
    (err) => err?.code === 'INVALID_INPUT',
    `${tag}: intrinsic byteLength ignores spoofed getter`,
  );
});

test('PBT: camera capture singleton physical-slot exclusivity across cancel/dispose, reentrancy, error cleanup, and seeded lifecycles', async () => {
  const SEED = 0x5d010002;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=camera-capture`;

  const makeStream = (id, { firstTrackThrows = false, getTracksThrows = false } = {}, stoppedTracks = []) => ({
    id,
    getTracks() {
      if (getTracksThrows) throw new Error('native-getTracks-boom');
      return [
        {
          stop() {
            stoppedTracks.push(`${id}:t0`);
            if (firstTrackThrows) throw new Error('track-stop-boom');
          },
        },
        {
          stop() {
            stoppedTracks.push(`${id}:t1`);
          },
        },
      ];
    },
  });

  // 1. Seeded randomized lifecycle trials: start -> live BUSY guard -> cancel/dispose -> detach & track-stop accounting
  for (let iter = 0; iter < 6; iter++) {
    let attached = 0;
    let detached = 0;
    let listenerSawLive = false;
    const stoppedTracks = [];
    const throwDetach = iter % 2 === 1;
    const firstTrackThrows = iter % 3 === 1;
    const sId = `s-${iter}-${randHex(rng, 4)}`;
    const c = createCameraCapture({
      request: async () => makeStream(sId, { firstTrackThrows }, stoppedTracks),
      attach() { attached++; },
      detach() {
        detached++;
        if (throwDetach) throw new Error('detach-boom');
      },
    });
    const unsubThrow = c.subscribe(() => { throw new Error('rogue-observer'); });
    const unsubCheck = c.subscribe(() => {
      if (c.getSnapshot().state === 'live') listenerSawLive = true;
    });
    try {
      assert.deepEqual(await c.start(), { ok: true }, `${tag}: iter=${iter} start ok`);
      assert.equal(attached, 1, `${tag}: iter=${iter} attached=1`);
      assert.equal(listenerSawLive, true, `${tag}: iter=${iter} healthy observer ran despite throwing observer`);
      assert.equal(c.getSnapshot().state, 'live', `${tag}: iter=${iter} live`);

      // Starting while live returns BUSY and preserves live state (capture-controller.ts:33,45)
      assert.deepEqual(await c.start(), { ok: false, code: 'BUSY' }, `${tag}: iter=${iter} live start -> BUSY`);
      assert.equal(c.getSnapshot().state, 'live', `${tag}: iter=${iter} BUSY preserves live state`);

      if (iter % 2 === 0) {
        c.cancel();
        assert.equal(c.getSnapshot().state, 'idle', `${tag}: iter=${iter} cancel -> idle`);
        assert.equal(detached, 1, `${tag}: iter=${iter} cancel invoked detach once`);
        assert.deepEqual(stoppedTracks, [`${sId}:t0`, `${sId}:t1`], `${tag}: iter=${iter} all tracks stopped even if t0 throws`);
      }
    } finally {
      unsubThrow();
      unsubCheck();
      c.dispose();
    }
    assert.ok(stoppedTracks.includes(`${sId}:t0`) && stoppedTracks.includes(`${sId}:t1`), `${tag}: iter=${iter} tracks stopped`);
    assert.ok(detached >= 1, `${tag}: iter=${iter} detach invoked`);
    assert.deepEqual(await c.start(), { ok: false, code: 'CANCELLED' }, `${tag}: iter=${iter} disposed start -> CANCELLED`);
  }

  // 2. Physical-slot exclusivity across cancel() AND dispose()/remount while request() is unsettled (H3, M2)
  {
    const stoppedTracks = [];
    let c1Detached = 0;
    let c2Requested = 0;
    let c3Requested = 0;
    let pendingReq = Promise.withResolvers();
    let settled = false;
    const settlePending = (stream) => {
      if (!settled) {
        settled = true;
        pendingReq.resolve(stream);
      }
    };

    const c1 = createCameraCapture({
      request: () => pendingReq.promise,
      attach() {},
      detach() { c1Detached++; },
    });
    const c2 = createCameraCapture({
      request: async () => { c2Requested++; return makeStream('c2-live', {}, stoppedTracks); },
      attach() {},
      detach() {},
    });
    const c3 = createCameraCapture({
      request: async () => { c3Requested++; return makeStream('c3-live', {}, stoppedTracks); },
      attach() {},
      detach() {},
    });

    try {
      const startP = c1.start();
      assert.equal(c1.getSnapshot().state, 'requesting', `${tag}: c1 requesting`);

      // Concurrent c2 while requesting -> BUSY without calling c2.request()
      assert.deepEqual(await c2.start(), { ok: false, code: 'BUSY' }, `${tag}: c2 BUSY during c1 requesting`);
      assert.equal(c2Requested, 0, `${tag}: c2.request not called`);

      // cancel() on c1 while request() unsettled MUST NOT release module-level permissionOwner (capture-controller.ts:22)!
      c1.cancel();
      assert.equal(c1.getSnapshot().state, 'idle', `${tag}: c1 idle after mid-request cancel`);
      assert.equal(c1Detached, 1, `${tag}: c1 cancel detached`);
      assert.deepEqual(await c2.start(), { ok: false, code: 'BUSY' }, `${tag}: physical slot still held after c1.cancel()`);
      assert.equal(c2Requested, 0, `${tag}: c2.request still not called after c1.cancel()`);

      // Even after c1.dispose() (remount), a fresh c3 STILL sees BUSY until native getUserMedia settles!
      c1.dispose();
      assert.deepEqual(await c3.start(), { ok: false, code: 'BUSY' }, `${tag}: physical slot still held after c1.dispose() remount`);
      assert.equal(c3Requested, 0, `${tag}: c3.request not called while unsettled`);

      // Settling late request stops late stream tracks, detaches (capture-controller.ts:43), returns CANCELLED, keeps state idle, and releases slot
      const detachedBeforeSettle = c1Detached;
      settlePending(makeStream('late-stream', {}, stoppedTracks));
      assert.deepEqual(await startP, { ok: false, code: 'CANCELLED' }, `${tag}: cancelled request resolves CANCELLED`);
      assert.equal(c1.getSnapshot().state, 'idle', `${tag}: late cancellation does not overwrite idle with error`);
      assert.deepEqual(stoppedTracks, ['late-stream:t0', 'late-stream:t1'], `${tag}: late stream tracks stopped`);
      assert.equal(c1Detached, detachedBeforeSettle + 1, `${tag}: late obtained stream triggered exact detach cleanup`);

      // Now physical slot is released and c2 can acquire camera cleanly
      assert.deepEqual(await c2.start(), { ok: true }, `${tag}: c2 succeeds after late promise settled`);
      assert.equal(c2Requested, 1, `${tag}: c2.request invoked once`);
      assert.equal(c2.getSnapshot().state, 'live', `${tag}: c2 live`);
    } finally {
      settlePending(makeStream('cleanup-stream', {}, stoppedTracks));
      c1.dispose();
      c2.dispose();
      c3.dispose();
    }
  }

  // 3. Request failure (no detach) vs attach failure (stops tracks + detaches) + throwing getTracks + re-entrant cancel
  {
    let reqFailDetach = 0;
    const cFailReq = createCameraCapture({
      request: async () => { throw new Error('permission-denied'); },
      attach() {},
      detach() { reqFailDetach++; },
    });
    let attachFailDetach = 0;
    const attachStopped = [];
    const cFailAttach = createCameraCapture({
      request: async () => makeStream('attach-fail', {}, attachStopped),
      attach() { throw new Error('attach-boom'); },
      detach() { attachFailDetach++; },
    });
    const cBadTracks = createCameraCapture({
      request: async () => makeStream('bad-tracks', { getTracksThrows: true }, []),
      attach() { throw new Error('attach-boom-2'); },
      detach() {},
    });

    let reentrantReqCalls = 0;
    const cCancelInRequesting = createCameraCapture({
      request: async () => { reentrantReqCalls++; return makeStream('never', {}, []); },
      attach() {},
      detach() {},
    });
    cCancelInRequesting.subscribe(() => {
      if (cCancelInRequesting.getSnapshot().state === 'requesting') cCancelInRequesting.cancel();
    });

    const reentrantAttachStopped = [];
    let reentrantAttachDetach = 0;
    const cCancelInAttach = createCameraCapture({
      request: async () => makeStream('re-attach', {}, reentrantAttachStopped),
      attach() { cCancelInAttach.cancel(); },
      detach() { reentrantAttachDetach++; },
    });

    try {
      assert.deepEqual(await cFailReq.start(), { ok: false, code: 'CAMERA_UNAVAILABLE' }, `${tag}: request reject -> CAMERA_UNAVAILABLE`);
      assert.equal(cFailReq.getSnapshot().state, 'error', `${tag}: cFailReq state=error`);
      assert.equal(cFailReq.getSnapshot().error, 'CAMERA_UNAVAILABLE', `${tag}: cFailReq error=CAMERA_UNAVAILABLE`);
      assert.equal(reqFailDetach, 0, `${tag}: request failure does not call detach (no obtained stream)`);

      assert.deepEqual(await cFailAttach.start(), { ok: false, code: 'CAMERA_UNAVAILABLE' }, `${tag}: attach throw -> CAMERA_UNAVAILABLE`);
      assert.equal(cFailAttach.getSnapshot().state, 'error', `${tag}: cFailAttach state=error`);
      assert.equal(cFailAttach.getSnapshot().error, 'CAMERA_UNAVAILABLE', `${tag}: cFailAttach error=CAMERA_UNAVAILABLE`);
      assert.equal(attachFailDetach, 1, `${tag}: attach failure detaches once`);
      assert.deepEqual(attachStopped, ['attach-fail:t0', 'attach-fail:t1'], `${tag}: attach failure stops tracks`);

      assert.deepEqual(await cBadTracks.start(), { ok: false, code: 'CAMERA_UNAVAILABLE' }, `${tag}: throwing getTracks contained`);

      // Re-entrant cancel during requesting skips options.request() (capture-controller.ts:35)
      assert.deepEqual(await cCancelInRequesting.start(), { ok: false, code: 'CANCELLED' }, `${tag}: re-entrant cancel in requesting -> CANCELLED`);
      assert.equal(reentrantReqCalls, 0, `${tag}: re-entrant cancel skipped options.request()`);

      // Re-entrant cancel during attach stops obtained stream and calls detach both in cancel() and catch (capture-controller.ts:21,43)
      assert.deepEqual(await cCancelInAttach.start(), { ok: false, code: 'CANCELLED' }, `${tag}: re-entrant cancel in attach -> CANCELLED`);
      assert.deepEqual(reentrantAttachStopped, ['re-attach:t0', 're-attach:t1'], `${tag}: re-entrant attach cancel stopped tracks`);
      assert.equal(reentrantAttachDetach, 2, `${tag}: re-entrant attach cancel detached in cancel() and catch cleanup`);
    } finally {
      cFailReq.dispose();
      cFailAttach.dispose();
      cBadTracks.dispose();
      cCancelInRequesting.dispose();
      cCancelInAttach.dispose();
    }
  }
});

test('PBT: QR review-controller lifecycle, reviewImage, withQrFile admission/zeroing/singleton, BUSY/cancel, TOCTOU replay, admission saturation & fingerprint comparison', async () => {
  const SEED = 0x5d010003;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=qr-review-controller`;

  let nowSec = 1_800_000_000;
  let scope = 'profile-a';
  let chains = ['evm:31337'];
  const ledger = createReplayLedger({ nowSeconds: () => nowSec });
  let admitNowMs = 0;
  const admission = new CandidateAttemptAdmission(() => (admitNowMs += 20_000));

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
    assert.equal(created.ok, true, `${tag}: createQrEnvelope ok`);
    const encoded = await encodeQrText(created.envelope, { sha256: nodeSha256, nowSeconds: () => nowSec });
    assert.equal(encoded.ok, true, `${tag}: encodeQrText ok`);
    return { text: encoded.text, envelope: created.envelope };
  };

  let nextImageDecode = async () => ({ ok: true, value: null });
  let nextPixelDecode = async () => ({ ok: false, code: 'NO_CODE' });
  const ctrl = createQrReviewController({
    context: () => ({ scope, chains }),
    sha256: nodeSha256,
    nowSeconds: () => nowSec,
    randomBytes: (n) => randBytes(rng, n),
    admission,
    ledger,
    decodeImage: (bytes, signal) => nextImageDecode(bytes, signal),
    decodePixels: (px, signal) => nextPixelDecode(px, signal),
  });

  const makeBackupBytes = (envelope) => {
    const checksum = createHash('sha256').update(JSON.stringify(envelope)).digest('hex');
    return new TextEncoder().encode(JSON.stringify({ format: 'p2p-offramp-backup', version: 1, envelope, checksum }));
  };
  const trackedFile = (bytes, claimedSize = bytes.byteLength) => {
    const backing = new Uint8Array(bytes);
    let reads = 0;
    return {
      backing,
      reads: () => reads,
      file: {
        size: claimedSize,
        async arrayBuffer() {
          reads++;
          return backing.buffer;
        },
      },
    };
  };

  try {
    // 1. Seeded multi-iteration reviewText -> unconfirmed confirmedText fail-closed cancel -> confirm -> replay refusal
    for (let i = 0; i < 3; i++) {
      const env = await makeEnvelopeText({ payment: i % 2 === 1 });
      assert.deepEqual(await ctrl.reviewText(env.text), { ok: true }, `${tag}: iter=${i} reviewText ok`);
      assert.equal(ctrl.getSnapshot().phase, 'review', `${tag}: iter=${i} phase review`);
      assert.deepEqual(ctrl.confirmedText(), { ok: false, code: 'REVIEW_REQUIRED' }, `${tag}: iter=${i} unconfirmed confirmedText refused`);
      assert.equal(ctrl.getSnapshot().phase, 'idle', `${tag}: iter=${i} unconfirmed confirmedText cancels review fail-closed`);

      assert.deepEqual(await ctrl.reviewText(env.text), { ok: true }, `${tag}: iter=${i} re-review ok before admit`);
      assert.deepEqual(await ctrl.confirm(), { ok: true }, `${tag}: iter=${i} confirm ok`);
      assert.deepEqual(ctrl.confirmedText(), { ok: true, value: env.text }, `${tag}: iter=${i} confirmedText exact`);
      assert.deepEqual(await ctrl.reviewText(env.text), { ok: false, code: 'REPLAYED' }, `${tag}: iter=${i} replay refused`);
    }

    // 2. Context change (scope and chains) between review/confirm and after confirm; expiry safety margin
    const envCtx = await makeEnvelopeText();
    assert.deepEqual(await ctrl.reviewText(envCtx.text), { ok: true }, `${tag}: envCtx review ok`);
    scope = 'profile-b';
    assert.deepEqual(await ctrl.confirm(), { ok: false, code: 'CONTEXT_CHANGED' }, `${tag}: scope change rejects confirm`);

    const envChain = await makeEnvelopeText({ payment: true });
    assert.deepEqual(await ctrl.reviewText(envChain.text), { ok: true }, `${tag}: envChain review ok`);
    assert.deepEqual(await ctrl.confirm(), { ok: true }, `${tag}: envChain confirm ok`);
    chains = [];
    assert.deepEqual(ctrl.confirmedText(), { ok: false, code: 'CONTEXT_CHANGED' }, `${tag}: chains change revokes confirmedText`);
    assert.equal(ctrl.getSnapshot().phase, 'idle', `${tag}: confirmedText context change resets idle`);
    chains = ['evm:31337'];

    const envExp = await makeEnvelopeText({ payment: true, lifetimeSeconds: EXPIRY_SAFETY_MARGIN_SECONDS + 120 });
    assert.deepEqual(await ctrl.reviewText(envExp.text), { ok: true }, `${tag}: envExp review ok`);
    assert.deepEqual(await ctrl.confirm(), { ok: true }, `${tag}: envExp confirm ok`);
    nowSec += 119;
    assert.deepEqual(ctrl.confirmedText(), { ok: true, value: envExp.text }, `${tag}: 1s before safety margin still valid`);
    nowSec += 1;
    assert.deepEqual(ctrl.confirmedText(), { ok: false, code: 'EXPIRED' }, `${tag}: safety margin triggers EXPIRED`);

    // 3. reviewText > MAX_QR_TEXT_LENGTH -> QR_TOO_LARGE; non-string -> INVALID_INPUT
    assert.deepEqual(await ctrl.reviewText('A'.repeat(MAX_QR_TEXT_LENGTH + 1)), { ok: false, code: 'QR_TOO_LARGE' }, `${tag}: >MAX_QR_TEXT_LENGTH`);
    assert.deepEqual(await ctrl.reviewText(12345), { ok: false, code: 'INVALID_INPUT' }, `${tag}: non-string reviewText`);

    // 4. reviewImage: valid decode + buffer zeroed, null -> NO_CODE, error forwarding, MAX_IMAGE_BYTES -> FILE_TOO_LARGE (0 reads),
    //    BUSY + mid-async cancel() + mid-async CONTEXT_CHANGED + missing decodeImage -> UNAVAILABLE
    const envImg = await makeEnvelopeText();
    const imgOk = trackedFile(randBytes(rng, 32));
    imgOk.backing[0] = 0x55;
    nextImageDecode = async () => ({ ok: true, value: envImg.text });
    assert.deepEqual(await ctrl.reviewImage(imgOk.file), { ok: true }, `${tag}: reviewImage valid ok`);
    assert.equal(imgOk.backing.every((b) => b === 0), true, `${tag}: reviewImage zeroed backing buffer`);

    nextImageDecode = async () => ({ ok: true, value: null });
    assert.deepEqual(await ctrl.reviewImage(trackedFile(new Uint8Array([1, 2])).file), { ok: false, code: 'NO_CODE' }, `${tag}: reviewImage null -> NO_CODE`);

    nextImageDecode = async () => ({ ok: false, code: 'MULTIPLE_CODES' });
    assert.deepEqual(await ctrl.reviewImage(trackedFile(new Uint8Array([1, 2])).file), { ok: false, code: 'MULTIPLE_CODES' }, `${tag}: reviewImage forwards error`);

    const bigImg = trackedFile(new Uint8Array([1]), MAX_IMAGE_BYTES + 1);
    assert.deepEqual(await ctrl.reviewImage(bigImg.file), { ok: false, code: 'FILE_TOO_LARGE' }, `${tag}: >MAX_IMAGE_BYTES refused`);
    assert.equal(bigImg.reads(), 0, `${tag}: oversized image not read`);

    // Mid-async BUSY & cancel() on reviewImage (with Promise.withResolvers settled in finally)
    {
      const entered = Promise.withResolvers();
      const gate = Promise.withResolvers();
      let signalAborted = false;
      const imgCancel = trackedFile(new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]));
      nextImageDecode = async (_bytes, signal) => {
        signal.addEventListener('abort', () => { signalAborted = true; }, { once: true });
        entered.resolve();
        await gate.promise;
        return { ok: true, value: envImg.text };
      };
      const pending = ctrl.reviewImage(imgCancel.file);
      await entered.promise;
      try {
        assert.deepEqual(await ctrl.reviewText('x'), { ok: false, code: 'BUSY' }, `${tag}: concurrent reviewText -> BUSY`);
        const busyPx = new Uint8ClampedArray(16).fill(0x99);
        assert.deepEqual(await ctrl.reviewPixels({ width: 2, height: 2, pixels: busyPx }), { ok: false, code: 'BUSY' }, `${tag}: reviewPixels while BUSY`);
        assert.equal(busyPx.every((b) => b === 0), true, `${tag}: reviewPixels zeroes caller buffer even on BUSY`);

        ctrl.cancel();
        assert.equal(signalAborted, true, `${tag}: cancel aborted decode signal`);
        assert.equal(ctrl.getSnapshot().busy, true, `${tag}: busy remains true until physical work settles`);
        assert.deepEqual(await ctrl.reviewText('y'), { ok: false, code: 'BUSY' }, `${tag}: still BUSY after cancel until promise settles`);
      } finally {
        gate.resolve();
      }
      assert.deepEqual(await pending, { ok: false, code: 'CANCELLED' }, `${tag}: cancelled reviewImage resolves CANCELLED`);
      assert.equal(ctrl.getSnapshot().phase, 'idle', `${tag}: phase returns idle after cancel settles`);
      assert.equal(ctrl.getSnapshot().busy, false, `${tag}: busy false after settle`);
      assert.equal(imgCancel.backing.every((b) => b === 0), true, `${tag}: aborted file buffer zeroed`);
    }

    // Mid-async CONTEXT_CHANGED inside reviewImage (review-controller.ts:76)
    {
      const entered = Promise.withResolvers();
      const gate = Promise.withResolvers();
      nextImageDecode = async () => {
        entered.resolve();
        await gate.promise;
        return { ok: true, value: envImg.text };
      };
      const pending = ctrl.reviewImage(trackedFile(new Uint8Array([1, 2, 3])).file);
      await entered.promise;
      try {
        scope = 'profile-switched-mid-decode';
      } finally {
        gate.resolve();
      }
      assert.deepEqual(await pending, { ok: false, code: 'CONTEXT_CHANGED' }, `${tag}: mid-async scope change -> CONTEXT_CHANGED`);
    }

    // Missing decodeImage -> UNAVAILABLE
    const noDecCtrl = createQrReviewController({
      context: () => ({ scope, chains }),
      sha256: nodeSha256,
      nowSeconds: () => nowSec,
      admission: new CandidateAttemptAdmission(() => 0),
    });
    try {
      assert.deepEqual(await noDecCtrl.reviewImage(trackedFile(new Uint8Array([1])).file), { ok: false, code: 'UNAVAILABLE' }, `${tag}: missing decodeImage -> UNAVAILABLE`);
    } finally {
      noDecCtrl.dispose();
    }

    // 5. readEnvelopeFile / withQrFile: valid file + zeroed, invalid UTF-8 + zeroed, size<1, >MAX_PUBLIC_FILE_BYTES,
    //    spoofed size (length !== size -> INVALID_INPUT, length > max -> FILE_TOO_LARGE), and cross-controller singleton BUSY (file-input.ts:6)
    const envFile = await makeEnvelopeText();
    const okEnvFile = trackedFile(new TextEncoder().encode(envFile.text));
    assert.deepEqual(await ctrl.readEnvelopeFile(okEnvFile.file), { ok: true }, `${tag}: readEnvelopeFile valid ok`);
    assert.equal(okEnvFile.backing.every((b) => b === 0), true, `${tag}: valid envelope file buffer zeroed`);

    const badUtf8 = trackedFile(new Uint8Array([0xff, 0xfe, 0xfd]));
    assert.deepEqual(await ctrl.readEnvelopeFile(badUtf8.file), { ok: false, code: 'INVALID_UNICODE' }, `${tag}: bad UTF-8 -> INVALID_UNICODE`);
    assert.equal(badUtf8.backing.every((b) => b === 0), true, `${tag}: invalid UTF-8 file buffer zeroed`);

    assert.deepEqual(await ctrl.readEnvelopeFile(trackedFile(new Uint8Array([1]), 0).file), { ok: false, code: 'INVALID_INPUT' }, `${tag}: size=0 -> INVALID_INPUT`);
    const bigEnv = trackedFile(new Uint8Array([1]), MAX_PUBLIC_FILE_BYTES + 1);
    assert.deepEqual(await ctrl.readEnvelopeFile(bigEnv.file), { ok: false, code: 'FILE_TOO_LARGE' }, `${tag}: >MAX_PUBLIC_FILE_BYTES`);
    assert.equal(bigEnv.reads(), 0, `${tag}: >MAX_PUBLIC_FILE_BYTES not read`);

    const spoofMismatch = trackedFile(new Uint8Array([1, 2, 3, 4]), 2);
    assert.deepEqual(await ctrl.readEnvelopeFile(spoofMismatch.file), { ok: false, code: 'INVALID_INPUT' }, `${tag}: spoofed smaller size -> INVALID_INPUT`);
    assert.equal(spoofMismatch.backing.every((b) => b === 0), true, `${tag}: spoofed mismatch buffer zeroed`);

    const spoofOversize = trackedFile(new Uint8Array(MAX_PUBLIC_FILE_BYTES + 1).fill(0x41), 10);
    assert.deepEqual(await ctrl.readEnvelopeFile(spoofOversize.file), { ok: false, code: 'FILE_TOO_LARGE' }, `${tag}: spoofed oversize actual bytes -> FILE_TOO_LARGE`);
    assert.equal(spoofOversize.backing.every((b) => b === 0), true, `${tag}: spoofed oversize buffer zeroed`);

    // Cross-controller withQrFile singleton physicalOwner across remount (file-input.ts:6)
    {
      const readEntered = Promise.withResolvers();
      const readGate = Promise.withResolvers();
      const ctrlA = createQrReviewController({
        context: () => ({ scope, chains }),
        sha256: nodeSha256,
        nowSeconds: () => nowSec,
        admission: new CandidateAttemptAdmission(() => 0),
      });
      const ctrlB = createQrReviewController({
        context: () => ({ scope, chains }),
        sha256: nodeSha256,
        nowSeconds: () => nowSec,
        admission: new CandidateAttemptAdmission(() => 0),
      });
      try {
        const heldFile = {
          size: 4,
          async arrayBuffer() {
            readEntered.resolve();
            await readGate.promise;
            return new Uint8Array([1, 2, 3, 4]).buffer;
          },
        };
        const pA = ctrlA.readEnvelopeFile(heldFile);
        await readEntered.promise;
        ctrlA.dispose();
        assert.deepEqual(
          await ctrlB.readEnvelopeFile(trackedFile(new Uint8Array([1, 2])).file),
          { ok: false, code: 'BUSY' },
          `${tag}: cross-controller physicalOwner holds BUSY across dispose until file promise settles`,
        );
        readGate.resolve();
        assert.deepEqual(await pA, { ok: false, code: 'CANCELLED' }, `${tag}: disposed ctrlA read resolves CANCELLED`);
      } finally {
        readGate.resolve();
        ctrlA.dispose();
        ctrlB.dispose();
      }
    }

    // 6. reviewPixels: zeroes caller buffer on success, null -> NO_CODE, and error
    const envPx = await makeEnvelopeText();
    const pxOk = new Uint8ClampedArray(64).fill(0xab);
    nextPixelDecode = async () => ({ ok: true, value: envPx.text });
    assert.deepEqual(await ctrl.reviewPixels({ width: 4, height: 4, pixels: pxOk }), { ok: true }, `${tag}: reviewPixels success`);
    assert.equal(pxOk.every((b) => b === 0), true, `${tag}: reviewPixels zeroes caller buffer on success`);

    const pxNull = new Uint8ClampedArray(64).fill(0xcd);
    nextPixelDecode = async () => ({ ok: true, value: null });
    assert.deepEqual(await ctrl.reviewPixels({ width: 4, height: 4, pixels: pxNull }), { ok: false, code: 'NO_CODE' }, `${tag}: reviewPixels null -> NO_CODE`);
    assert.equal(pxNull.every((b) => b === 0), true, `${tag}: reviewPixels zeroes caller buffer on NO_CODE`);

    // 7. createFingerprint + compareFingerprint + confirmedText while physical===true + non-fingerprint refusal + CONTEXT_CHANGED
    const backupA = makeBackupBytes(BACKUP_FIXTURE.envelope);
    const altEnvelope = structuredClone(BACKUP_FIXTURE.envelope);
    altEnvelope.revision = (altEnvelope.revision ?? 0) + 1;
    const backupB = makeBackupBytes(altEnvelope);

    assert.deepEqual(
      await ctrl.createFingerprint(trackedFile(backupA).file, 'unknown-format'),
      { ok: false, code: 'FILE_FORMAT' },
      `${tag}: invalid fingerprint format -> FILE_FORMAT`,
    );

    // Non-fingerprint confirmed review refuses compareFingerprint
    const nonFp = await makeEnvelopeText();
    assert.deepEqual(await ctrl.reviewText(nonFp.text), { ok: true }, `${tag}: non-fp review ok`);
    assert.deepEqual(await ctrl.confirm(), { ok: true }, `${tag}: non-fp confirm ok`);
    assert.deepEqual(await ctrl.compareFingerprint(trackedFile(backupA).file), { ok: false, code: 'REVIEW_REQUIRED' }, `${tag}: compareFingerprint on non-fingerprint refused`);

    // Valid fingerprint creation & comparison
    const fpCtrl = createQrReviewController({
      context: () => ({ scope, chains }),
      sha256: nodeSha256,
      nowSeconds: () => nowSec,
      randomBytes: (n) => randBytes(rng, n),
      admission: new CandidateAttemptAdmission(() => 0),
      ledger,
    });
    try {
      const fCreate = trackedFile(backupA);
      assert.deepEqual(await fpCtrl.createFingerprint(fCreate.file, 'p2p-offramp-backup/v1'), { ok: true }, `${tag}: createFingerprint ok`);
      assert.equal(fCreate.backing.every((b) => b === 0), true, `${tag}: createFingerprint zeroed file buffer`);
      assert.deepEqual(await fpCtrl.compareFingerprint(trackedFile(backupA).file), { ok: false, code: 'REVIEW_REQUIRED' }, `${tag}: compareFingerprint before confirm refused`);
      assert.deepEqual(await fpCtrl.confirm(), { ok: true }, `${tag}: confirm fingerprint ok`);
      assert.deepEqual(await fpCtrl.compareFingerprint(trackedFile(backupA).file), { ok: true }, `${tag}: compare match ok`);
      assert.equal(fpCtrl.getSnapshot().comparison, 'match', `${tag}: comparison === match`);
      assert.deepEqual(await fpCtrl.compareFingerprint(trackedFile(backupB).file), { ok: true }, `${tag}: compare different ok`);
      assert.equal(fpCtrl.getSnapshot().comparison, 'different', `${tag}: comparison === different`);
      assert.deepEqual(
        await fpCtrl.compareFingerprint(trackedFile(new TextEncoder().encode('not-a-backup')).file),
        { ok: false, code: 'FILE_FORMAT' },
        `${tag}: malformed compare file -> FILE_FORMAT`,
      );

      // Re-create & confirm fingerprint, then hold compareFingerprint to test BOTH confirmedText() while physical===true AND CONTEXT_CHANGED!
      assert.deepEqual(await fpCtrl.createFingerprint(trackedFile(backupA).file, 'p2p-offramp-backup/v1'), { ok: true }, `${tag}: re-create fingerprint ok`);
      assert.deepEqual(await fpCtrl.confirm(), { ok: true }, `${tag}: re-confirm fingerprint ok`);
      const cmpEntered = Promise.withResolvers();
      const cmpGate = Promise.withResolvers();
      const heldCmpFile = {
        size: backupA.byteLength,
        async arrayBuffer() {
          cmpEntered.resolve();
          await cmpGate.promise;
          return Uint8Array.from(backupA).buffer;
        },
      };
      const cmpP = fpCtrl.compareFingerprint(heldCmpFile);
      await cmpEntered.promise;
      try {
        // snapshot.confirmed is true here, so ONLY physical===true trips review-controller.ts:186!
        assert.deepEqual(fpCtrl.confirmedText(), { ok: false, code: 'REVIEW_REQUIRED' }, `${tag}: confirmedText while physical===true -> REVIEW_REQUIRED`);
        scope = 'profile-fp-changed';
      } finally {
        cmpGate.resolve();
      }
      assert.deepEqual(await cmpP, { ok: false, code: 'CANCELLED' }, `${tag}: confirmedText cancelled in-flight compareFingerprint`);

      // Context change before compareFingerprint hits line 171 CONTEXT_CHANGED
      assert.deepEqual(await fpCtrl.createFingerprint(trackedFile(backupA).file, 'p2p-offramp-backup/v1'), { ok: true }, `${tag}: fp3 create ok`);
      assert.deepEqual(await fpCtrl.confirm(), { ok: true }, `${tag}: fp3 confirm ok`);
      scope = 'profile-fp-switched';
      assert.deepEqual(await fpCtrl.compareFingerprint(trackedFile(backupA).file), { ok: false, code: 'CONTEXT_CHANGED' }, `${tag}: compareFingerprint context switch -> CONTEXT_CHANGED`);
    } finally {
      fpCtrl.dispose();
    }

    // 8. TOCTOU replay at confirm() across two controllers sharing a ledger (review-controller.ts:162)
    {
      const sharedLedger = createReplayLedger({ nowSeconds: () => nowSec });
      const cA = createQrReviewController({ context: () => ({ scope, chains }), sha256: nodeSha256, nowSeconds: () => nowSec, admission: new CandidateAttemptAdmission(() => 0), ledger: sharedLedger });
      const cB = createQrReviewController({ context: () => ({ scope, chains }), sha256: nodeSha256, nowSeconds: () => nowSec, admission: new CandidateAttemptAdmission(() => 0), ledger: sharedLedger });
      try {
        const raceEnv = await makeEnvelopeText();
        assert.deepEqual(await cA.reviewText(raceEnv.text), { ok: true }, `${tag}: TOCTOU cA review ok`);
        assert.deepEqual(await cB.reviewText(raceEnv.text), { ok: true }, `${tag}: TOCTOU cB review ok before admit`);
        assert.deepEqual(await cA.confirm(), { ok: true }, `${tag}: TOCTOU cA confirm ok`);
        assert.deepEqual(await cB.confirm(), { ok: false, code: 'REPLAYED' }, `${tag}: TOCTOU cB confirm refused REPLAYED`);
      } finally {
        cA.dispose();
        cB.dispose();
      }
    }

    // 9. CandidateAttemptAdmission saturation -> LOCAL_LIMIT_REACHED, while confirm()/compareFingerprint() bypass admission (admit=false)!
    {
      const satAdmission = new CandidateAttemptAdmission(() => 0);
      const satCtrl = createQrReviewController({
        context: () => ({ scope, chains }),
        sha256: nodeSha256,
        nowSeconds: () => nowSec,
        randomBytes: (n) => randBytes(rng, n),
        admission: satAdmission,
        ledger: createReplayLedger({ nowSeconds: () => nowSec }),
      });
      try {
        // Consume 9 candidate attempts with bad text, then 10th with a valid fingerprint
        for (let i = 0; i < 9; i++) {
          assert.equal((await satCtrl.reviewText(`bad-attempt-${i}`)).ok, false, `${tag}: attempt ${i} fails decode`);
        }
        assert.deepEqual(await satCtrl.createFingerprint(trackedFile(backupA).file, 'p2p-offramp-backup/v1'), { ok: true }, `${tag}: 10th attempt succeeds`);
        // Confirm and compareFingerprint MUST still succeed despite saturated candidate budget (admit=false)
        assert.deepEqual(await satCtrl.confirm(), { ok: true }, `${tag}: confirm bypasses saturated candidate budget`);
        assert.deepEqual(await satCtrl.compareFingerprint(trackedFile(backupA).file), { ok: true }, `${tag}: compareFingerprint bypasses saturated candidate budget`);
        assert.equal(satCtrl.getSnapshot().comparison, 'match', `${tag}: compareFingerprint match under saturated budget`);
        // 11th candidate attempt MUST hit LOCAL_LIMIT_REACHED!
        assert.deepEqual(await satCtrl.reviewText((await makeEnvelopeText()).text), { ok: false, code: 'LOCAL_LIMIT_REACHED' }, `${tag}: 11th candidate hits LOCAL_LIMIT_REACHED`);
      } finally {
        satCtrl.dispose();
      }
    }
  } finally {
    ctrl.dispose();
  }
  assert.deepEqual(await ctrl.reviewText('x'), { ok: false, code: 'CANCELLED' }, `${tag}: disposed reviewText CANCELLED`);
  const disposedPx = new Uint8ClampedArray(16).fill(0x77);
  assert.deepEqual(await ctrl.reviewPixels({ width: 2, height: 2, pixels: disposedPx }), { ok: false, code: 'CANCELLED' }, `${tag}: disposed reviewPixels CANCELLED`);
  assert.equal(disposedPx.every((b) => b === 0), true, `${tag}: disposed reviewPixels still zeroes caller buffer`);
});

test('PBT: trade draft-controller 7-default projection, preview/commit/cancel/review variants, observer retirement, lock UNKNOWN_OUTCOME, and dispose cleanup', async () => {
  const SEED = 0x5d010004;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=trade-draft-controller`;

  assert.equal(DRAFT_FIELD_NAMES.length, 12, `${tag}: 12 draft fields`);
  assert.equal(DEFAULT_FIELD_NAMES.length, 7, `${tag}: 7 default fields`);

  let unlocked = true;
  let scope = 1;
  let revision = 3;
  let registryReady = true;
  const portListeners = new Set();
  const slotDefaults = new Map([
    [1, {
      networkId: 'local-evm',
      deploymentId: 'escrow-local-v1',
      assetId: 'native',
      amountBaseUnits: '1000000000000000000',
      fiatCurrency: 'USD',
      fiatMinorUnits: '5000',
      fiatScale: 2,
    }],
    [2, {
      networkId: 'local-evm',
      deploymentId: 'escrow-local-v1',
      assetId: 'native',
      amountBaseUnits: '250000000000000000',
      fiatCurrency: 'EUR',
      fiatMinorUnits: '1250',
      fiatScale: 2,
    }],
  ]);
  let nextPreviewOverride = null;
  let nextCommitOverride = null;
  let cancelCalls = 0;

  const port = {
    getSnapshot: () => ({ state: unlocked ? 'unlocked' : 'locked' }),
    selectionScope: () => scope,
    subscribe(fn) { portListeners.add(fn); return () => { portListeners.delete(fn); }; },
    notify() { for (const fn of [...portListeners]) fn(); },
    async loadTradeTemplates() {
      return {
        ok: true,
        value: {
          revision,
          library: {
            format: TRADE_DRAFT_LIBRARY_FORMAT,
            version: 1,
            repeatDefaultSlot: 1,
            templates: [...slotDefaults.entries()].map(([slot, defaults]) => ({ slot, defaults })),
          },
        },
      };
    },
    async previewTradeTemplateChange(expectedRevision, change) {
      if (nextPreviewOverride) {
        const fn = nextPreviewOverride;
        nextPreviewOverride = null;
        return fn(expectedRevision, change);
      }
      return {
        ok: true,
        value: {
          previewId: randHex(rng, 32),
          revision: expectedRevision,
          change,
          affectedTemplateCount: 1,
          clearsRepeatDefault: change.kind === 'remove-template' && change.slot === 1,
          logicalOnly: true,
          backupAndRemoteCopiesUnaffected: true,
        },
      };
    },
    async commitTradeTemplateChange(previewId, expectedRevision, consent, signal) {
      if (nextCommitOverride) {
        const fn = nextCommitOverride;
        nextCommitOverride = null;
        return fn(previewId, expectedRevision, consent, signal);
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
  let nextReviewOutcome = async () => ({ kind: 'accepted', localId: 'draft-rev-1' });
  const trade = {
    resolveDraftDefaults(input) {
      if (!registryReady || !input || input.networkId !== 'local-evm') return null;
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
          amountBaseUnits: '250000',
          agreement: { fiatCurrency: 'EUR', fiatMinorUnits: '1250', fiatScale: 2 },
        },
      };
    },
    reviewDraft(input, isCurrent, signal) { return nextReviewOutcome(input, isCurrent, signal); },
    cancel() { cancelledReview++; },
    remove(id) { removedReviews.push(id); },
  };

  const populateAllPrivateFields = (ctrl, iter) => {
    ctrl.edit('seller', `0x${randHex(rng, 40)}`);
    ctrl.edit('buyer', `0x${randHex(rng, 40)}`);
    ctrl.edit('paymentInstructions', `Private bank memo #${iter}-${randHex(rng, 8)}`);
    ctrl.edit('acceptBeforeSeconds', String(1_800_000_600 + iter * 10));
    ctrl.edit('escrowExpirySeconds', String(1_800_007_200 + iter * 10));
  };

  const assertAllDefaultsAndWipedPrivates = (fields, expected, label) => {
    for (const k of DEFAULT_FIELD_NAMES) {
      assert.equal(fields[k], String(expected[k]), `${label}: default field ${k} populated`);
    }
    for (const priv of ['seller', 'buyer', 'paymentInstructions', 'acceptBeforeSeconds', 'escrowExpirySeconds']) {
      assert.equal(fields[priv], '', `${label}: private field ${priv} wiped`);
    }
  };

  const ctrl = createTradeDraftController(port, trade);
  let releasePendingCommit = null;
  let releasePendingReview = null;
  try {
    // 1. edit() enforces 128-char cap on regular fields and 4096-char cap on paymentInstructions
    const sellerVal = `0x${'a'.repeat(40)}`;
    ctrl.edit('seller', sellerVal);
    ctrl.edit('seller', 'x'.repeat(129));
    assert.equal(ctrl.getSnapshot().fields.seller, sellerVal, `${tag}: >128 regular field ignored`);
    ctrl.edit('paymentInstructions', 'p'.repeat(4096));
    assert.equal(ctrl.getSnapshot().fields.paymentInstructions.length, 4096, `${tag}: 4096 paymentInstructions accepted`);
    ctrl.edit('paymentInstructions', 'q'.repeat(4097));
    assert.equal(ctrl.getSnapshot().fields.paymentInstructions.length, 4096, `${tag}: 4097 paymentInstructions ignored`);
    ctrl.edit('notAField', 'bad');
    assert.equal('notAField' in ctrl.getSnapshot().fields, false, `${tag}: unknown field ignored`);

    // 2. preview before load() -> CONFLICT (draft-controller.ts:101)
    await ctrl.preview({ kind: 'remove-template', slot: 1 });
    assert.equal(ctrl.getSnapshot().code, 'CONFLICT', `${tag}: preview without library -> CONFLICT`);

    // 3. Seeded multi-iteration applyRepeatDefault(), apply(slot), useReviewedDefaults(), startBlank(), currentIdentity() (H1, H5)
    await ctrl.load();
    assert.equal(ctrl.getSnapshot().library?.revision, revision, `${tag}: library loaded`);
    for (let iter = 0; iter < 3; iter++) {
      populateAllPrivateFields(ctrl, iter);
      ctrl.applyRepeatDefault();
      assertAllDefaultsAndWipedPrivates(ctrl.getSnapshot().fields, slotDefaults.get(1), `${tag}: iter=${iter} applyRepeatDefault`);
      assert.equal(ctrl.currentIdentity()?.chainId, '31337', `${tag}: iter=${iter} currentIdentity valid`);

      populateAllPrivateFields(ctrl, iter + 10);
      ctrl.apply(2);
      assertAllDefaultsAndWipedPrivates(ctrl.getSnapshot().fields, slotDefaults.get(2), `${tag}: iter=${iter} apply(2)`);

      populateAllPrivateFields(ctrl, iter + 20);
      ctrl.useReviewedDefaults('rev-1');
      assertAllDefaultsAndWipedPrivates(
        ctrl.getSnapshot().fields,
        { networkId: 'local-evm', deploymentId: 'escrow-local-v1', assetId: 'native', amountBaseUnits: '250000', fiatCurrency: 'EUR', fiatMinorUnits: '1250', fiatScale: 2 },
        `${tag}: iter=${iter} useReviewedDefaults`,
      );
    }

    // Negative checks for apply / useReviewedDefaults / startBlank
    ctrl.apply(0);
    assert.equal(ctrl.getSnapshot().code, 'NOT_FOUND', `${tag}: apply missing slot -> NOT_FOUND`);
    ctrl.useReviewedDefaults('missing-local-id');
    assert.equal(ctrl.getSnapshot().code, 'NOT_FOUND', `${tag}: useReviewedDefaults missing -> NOT_FOUND`);
    registryReady = false;
    ctrl.apply(1);
    assert.equal(ctrl.getSnapshot().code, 'REGISTRY_NOT_READY', `${tag}: apply retired registry -> REGISTRY_NOT_READY`);
    ctrl.useReviewedDefaults('rev-1');
    assert.equal(ctrl.getSnapshot().code, 'REGISTRY_NOT_READY', `${tag}: useReviewedDefaults retired registry -> REGISTRY_NOT_READY`);
    assert.equal(ctrl.currentIdentity(), null, `${tag}: currentIdentity null when registry retired`);
    registryReady = true;

    ctrl.startBlank();
    for (const f of DRAFT_FIELD_NAMES) assert.equal(ctrl.getSnapshot().fields[f], '', `${tag}: startBlank wipes ${f}`);

    // 4. preview variants (put-template, remove-template, set-repeat-default), REGISTRY_NOT_READY, protocol violations (H5)
    ctrl.apply(1);
    await ctrl.preview({ kind: 'put-template', slot: 1, defaults: { ...slotDefaults.get(1), networkId: 'unknown-net' } });
    assert.equal(ctrl.getSnapshot().code, 'REGISTRY_NOT_READY', `${tag}: put-template unknown net -> REGISTRY_NOT_READY`);

    nextPreviewOverride = (rev, ch) => ({
      ok: true,
      value: { previewId: randHex(rng, 32), revision: rev + 1, change: ch, affectedTemplateCount: 1, clearsRepeatDefault: false, logicalOnly: true, backupAndRemoteCopiesUnaffected: true },
    });
    await ctrl.previewPut(1);
    assert.equal(ctrl.getSnapshot().code, 'PROTOCOL_ERROR', `${tag}: preview mismatched revision -> PROTOCOL_ERROR`);

    nextPreviewOverride = (rev, ch) => ({
      ok: true,
      value: { previewId: randHex(rng, 32), revision: rev, change: { ...ch, slot: 2 }, affectedTemplateCount: 1, clearsRepeatDefault: false, logicalOnly: true, backupAndRemoteCopiesUnaffected: true },
    });
    await ctrl.previewPut(1);
    assert.equal(ctrl.getSnapshot().code, 'PROTOCOL_ERROR', `${tag}: preview mutated change -> PROTOCOL_ERROR`);

    // Valid remove-template preview -> cancel() calls port.cancelTradeTemplateChange()
    await ctrl.preview({ kind: 'remove-template', slot: 1 });
    assert.ok(ctrl.getSnapshot().preview !== null, `${tag}: remove-template preview set`);
    await ctrl.cancel();
    assert.equal(cancelCalls, 1, `${tag}: cancel idle preview called cancelTradeTemplateChange`);
    assert.equal(ctrl.getSnapshot().preview, null, `${tag}: preview cleared after cancel`);

    // Valid set-repeat-default preview -> commit(false) ignored -> commit(true) changed:false delta +0 ok vs +1 PROTOCOL_ERROR, sessionCurrent:false PROTOCOL_ERROR
    await ctrl.preview({ kind: 'set-repeat-default', slot: 2 });
    await ctrl.commit(false);
    assert.ok(ctrl.getSnapshot().preview !== null, `${tag}: commit(false) ignored`);
    nextCommitOverride = (_p, rev) => ({ ok: true, value: { persisted: true, sessionCurrent: true, changed: false, revision: rev } });
    await ctrl.commit(true);
    assert.equal(ctrl.getSnapshot().status, 'saved', `${tag}: changed:false with +0 delta saved`);
    assert.equal(ctrl.getSnapshot().library, null, `${tag}: library cleared after commit`);

    for (const [label, receiptFn] of [
      ['changed=true rev+2', (_p, rev) => ({ ok: true, value: { persisted: true, sessionCurrent: true, changed: true, revision: rev + 2 } })],
      ['changed=false rev+1', (_p, rev) => ({ ok: true, value: { persisted: true, sessionCurrent: true, changed: false, revision: rev + 1 } })],
      ['sessionCurrent=false', (_p, rev) => ({ ok: true, value: { persisted: true, sessionCurrent: false, changed: true, revision: rev + 1 } })],
    ]) {
      await ctrl.load();
      await ctrl.previewPut(1);
      nextCommitOverride = receiptFn;
      await ctrl.commit(true);
      assert.equal(ctrl.getSnapshot().status, 'failed', `${tag}: ${label} failed`);
      assert.equal(ctrl.getSnapshot().code, 'PROTOCOL_ERROR', `${tag}: ${label} -> PROTOCOL_ERROR`);
    }

    // 5. review(consent) full matrix + rejected/stale/throwing outcomes + synchronous observer retirement + cancel during busy review (H5, M3)
    await ctrl.load();
    ctrl.apply(1);
    assert.equal(ctrl.getSnapshot().status, 'idle', `${tag}: apply(1) succeeded`);
    populateAllPrivateFields(ctrl, 99);
    ctrl.edit('paymentInstructions', '');
    assert.equal(await ctrl.review({ amounts: false, identities: true, emptyInstructions: true }), null, `${tag}: missing amounts refused`);
    assert.equal(ctrl.getSnapshot().code, 'INVALID_INPUT', `${tag}: missing amounts INVALID_INPUT`);
    assert.equal(await ctrl.review({ amounts: true, identities: false, emptyInstructions: true }), null, `${tag}: missing identities refused`);
    assert.equal(ctrl.getSnapshot().code, 'INVALID_INPUT', `${tag}: missing identities INVALID_INPUT`);
    assert.equal(await ctrl.review({ amounts: true, identities: true, emptyInstructions: false }), null, `${tag}: empty instructions without consent refused`);

    // Non-empty instructions ALLOWED with emptyInstructions: false!
    ctrl.edit('paymentInstructions', 'Pay via SEPA');
    assert.equal(await ctrl.review({ amounts: true, identities: true, emptyInstructions: false }), 'draft-rev-1', `${tag}: non-empty instructions accepted with emptyInstructions=false`);
    ctrl.edit('paymentInstructions', 'Edited SEPA');
    assert.deepEqual(removedReviews, ['draft-rev-1'], `${tag}: edit dropped ownedReview`);

    // Rejected, stale, throwing reviewDraft
    nextReviewOutcome = async () => ({ kind: 'rejected', code: 'TERMS_EXPIRED' });
    assert.equal(await ctrl.review({ amounts: true, identities: true, emptyInstructions: false }), null, `${tag}: rejected review -> null`);
    assert.equal(ctrl.getSnapshot().code, 'TERMS_EXPIRED', `${tag}: rejected code surfaced`);

    nextReviewOutcome = async () => ({ kind: 'stale' });
    assert.equal(await ctrl.review({ amounts: true, identities: true, emptyInstructions: false }), null, `${tag}: stale review -> null`);
    assert.equal(ctrl.getSnapshot().code, 'CANCELLED', `${tag}: stale -> CANCELLED`);

    nextReviewOutcome = async () => { throw new Error('review-crash'); };
    assert.equal(await ctrl.review({ amounts: true, identities: true, emptyInstructions: false }), null, `${tag}: throwing review -> null`);
    assert.equal(ctrl.getSnapshot().code, 'PROTOCOL_ERROR', `${tag}: throwing review -> PROTOCOL_ERROR`);

    // Synchronous observer retirement during review() publication (draft-controller.ts:191-192)
    nextReviewOutcome = async () => ({ kind: 'accepted', localId: 'draft-retired-1' });
    const unsubRetire = ctrl.subscribe(() => {
      if (ctrl.getSnapshot().busy === null && removedReviews.indexOf('draft-retired-1') === -1) {
        scope++;
        ctrl.syncSelection();
      }
    });
    const retiredResult = await ctrl.review({ amounts: true, identities: true, emptyInstructions: false });
    unsubRetire();
    assert.equal(retiredResult, null, `${tag}: synchronous observer retirement returns null`);
    assert.ok(removedReviews.includes('draft-retired-1'), `${tag}: observer retirement dropped ownedReview`);

    // Lock during busy review() triggers trade.cancel() (M3: cancelledReview exercised!)
    await ctrl.load();
    ctrl.apply(1);
    assert.equal(ctrl.getSnapshot().fields.networkId, 'local-evm', `${tag}: defaults reloaded before busy review`);
    populateAllPrivateFields(ctrl, 100);
    const revEntered = Promise.withResolvers();
    const revGate = Promise.withResolvers();
    releasePendingReview = () => revGate.resolve({ kind: 'stale' });
    nextReviewOutcome = async () => {
      revEntered.resolve();
      return revGate.promise;
    };
    const busyRevP = ctrl.review({ amounts: true, identities: true, emptyInstructions: false });
    await revEntered.promise;
    scope++;
    ctrl.syncSelection();
    assert.equal(cancelledReview, 1, `${tag}: selection change during busy review called trade.cancel()`);
    releasePendingReview();
    releasePendingReview = null;
    assert.equal(await busyRevP, null, `${tag}: cancelled busy review returns null`);

    // 6. Lock during held VALID commit (persisted: true!) -> UNKNOWN_OUTCOME, signal aborted, ALL 12 fields wiped,
    //    AND late valid commit resolution MUST NOT overwrite UNKNOWN_OUTCOME or fields (H2, M2)
    await ctrl.load();
    ctrl.apply(1);
    populateAllPrivateFields(ctrl, 101);
    await ctrl.previewPut(1);
    const commitEntered = Promise.withResolvers();
    const commitGate = Promise.withResolvers();
    let commitSignal = null;
    releasePendingCommit = () => commitGate.resolve({
      ok: true,
      value: { persisted: true, sessionCurrent: true, changed: true, revision: revision + 1 },
    });
    nextCommitOverride = (_p, _rev, _c, signal) => {
      commitSignal = signal;
      commitEntered.resolve();
      return commitGate.promise;
    };
    const commitP = ctrl.commit(true);
    await commitEntered.promise;
    unlocked = false;
    scope++;
    port.notify();
    assert.equal(commitSignal.aborted, true, `${tag}: lock aborted held commit signal`);
    assert.equal(ctrl.getSnapshot().unlocked, false, `${tag}: snapshot unlocked=false`);
    assert.equal(ctrl.getSnapshot().status, 'failed', `${tag}: lock during commit status=failed`);
    assert.equal(ctrl.getSnapshot().code, 'UNKNOWN_OUTCOME', `${tag}: lock during commit code=UNKNOWN_OUTCOME`);
    for (const f of DRAFT_FIELD_NAMES) assert.equal(ctrl.getSnapshot().fields[f], '', `${tag}: lock wiped field ${f}`);

    // Now settle late VALID commit receipt and verify draft-controller.ts:150 blocks late state mutation!
    releasePendingCommit();
    releasePendingCommit = null;
    await commitP;
    assert.equal(ctrl.getSnapshot().status, 'failed', `${tag}: late valid commit must not overwrite status=failed`);
    assert.equal(ctrl.getSnapshot().code, 'UNKNOWN_OUTCOME', `${tag}: late valid commit must preserve UNKNOWN_OUTCOME`);
    assert.equal(ctrl.getSnapshot().unlocked, false, `${tag}: late valid commit keeps unlocked=false`);
    assert.equal(ctrl.getSnapshot().busy, null, `${tag}: late valid commit keeps busy=null`);
    for (const f of DRAFT_FIELD_NAMES) assert.equal(ctrl.getSnapshot().fields[f], '', `${tag}: late valid commit keeps field ${f} blank`);

    // Re-unlock clears UNKNOWN_OUTCOME; cancel() during held commit sets UNKNOWN_OUTCOME and subsequent lock preserves it (draft-controller.ts:55)!
    unlocked = true;
    scope++;
    port.notify();
    assert.equal(ctrl.getSnapshot().status, 'idle', `${tag}: unlock clears UNKNOWN_OUTCOME`);
    assert.equal(ctrl.getSnapshot().code, null, `${tag}: unlock clears error code`);

    await ctrl.load();
    ctrl.apply(1);
    await ctrl.previewPut(1);
    const c2Entered = Promise.withResolvers();
    const c2Gate = Promise.withResolvers();
    releasePendingCommit = () => c2Gate.resolve({ ok: true, value: { persisted: true, sessionCurrent: true, changed: true, revision: revision + 1 } });
    nextCommitOverride = () => { c2Entered.resolve(); return c2Gate.promise; };
    const c2P = ctrl.commit(true);
    await c2Entered.promise;
    await ctrl.cancel();
    assert.equal(ctrl.getSnapshot().code, 'UNKNOWN_OUTCOME', `${tag}: cancel during held commit sets UNKNOWN_OUTCOME`);
    unlocked = false;
    scope++;
    port.notify();
    assert.equal(ctrl.getSnapshot().code, 'UNKNOWN_OUTCOME', `${tag}: lock preserves prior UNKNOWN_OUTCOME`);
    releasePendingCommit();
    releasePendingCommit = null;
    await c2P;

    // 7. dispose() with an idle preview cancels native preview via port, unsubscribes, wipes fields, and blocks subsequent calls (H5)
    unlocked = true;
    scope++;
    port.notify();
    await ctrl.load();
    ctrl.apply(1);
    populateAllPrivateFields(ctrl, 102);
    await ctrl.previewPut(1);
    const cancelsBeforeDispose = cancelCalls;
    ctrl.dispose();
    assert.equal(cancelCalls, cancelsBeforeDispose + 1, `${tag}: dispose cancelled idle preview on port`);
    assert.equal(portListeners.size, 0, `${tag}: dispose unsubscribed from port`);
    assert.equal(ctrl.getSnapshot().unlocked, false, `${tag}: dispose sets unlocked=false`);
    for (const f of DRAFT_FIELD_NAMES) assert.equal(ctrl.getSnapshot().fields[f], '', `${tag}: dispose wipes ${f}`);
    ctrl.edit('seller', '0x1234');
    assert.equal(ctrl.getSnapshot().fields.seller, '', `${tag}: post-dispose edit ignored`);
    assert.equal(await ctrl.review({ amounts: true, identities: true, emptyInstructions: true }), null, `${tag}: post-dispose review returns null`);
  } finally {
    releasePendingCommit?.();
    releasePendingReview?.();
    ctrl.dispose();
  }
});

test('PBT: trade review-controller session eviction, loadSaved/deleteSaved/openFavorite, corrupt buffer wiping, lock clearing, and draft/cancel races', async () => {
  const SEED = 0x5d010005;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=trade-review-controller`;

  const registry = new RegistryService();
  assert.equal((await registry.load(LOCAL_EVM_REGISTRY_BYTES, LOCAL_EVM_REGISTRY_SHA256)).ok, true, `${tag}: real local-evm registry loaded`);
  const makeReviewValue = (label, salt) => ({
    terms: {
      termsHash: createHash('sha256').update(`${label}:${salt}`).digest('hex'),
      amountBaseUnits: String(1_000_000 + salt),
    },
    network: { id: 'local-evm' },
    deployment: { id: 'escrow-local-v1' },
    asset: { id: 'native' },
    privateAgreement: { fiatCurrency: 'USD', fiatMinorUnits: '500', fiatScale: 2 },
  });

  // 1. Unavailable default registry refuses importFile
  const unavail = createTradeReviewController({ source: noApprovedRegistry });
  try {
    await unavail.loadRegistry();
    assert.equal(unavail.getSnapshot().registry.kind, 'unavailable', `${tag}: noApprovedRegistry -> unavailable`);
    const out = await unavail.importFile({ size: 4, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer });
    assert.deepEqual(out, { kind: 'rejected', code: 'REGISTRY_NOT_READY' }, `${tag}: unavailable refuses import`);
  } finally {
    unavail.dispose();
  }

  let nowSec = 1_800_000_000n;
  let customReviewHook = null;
  let releaseSlowImport = null;
  let preDisposeBuf = null;
  const ctrl = createTradeReviewController({
    source: async () => ({
      kind: 'ready',
      label: 'local-evm-pbt',
      registry,
      samples: [{ id: 's1', label: 'S1', load: async (t) => new TextEncoder().encode(`sample-${t}`) }],
    }),
    nowSeconds: () => nowSec,
    randomBytes: (n) => randBytes(rng, n),
    review: async (_reg, bytes) => {
      const text = new TextDecoder().decode(bytes);
      if (customReviewHook) {
        const res = await customReviewHook(text, bytes);
        if (res !== undefined) return res;
      }
      if (text.startsWith('CORRUPT:')) return { ok: false, code: 'INVALID_TERMS' };
      return { ok: true, value: makeReviewValue(text, text.length) };
    },
  });

  try {
    await ctrl.loadRegistry();
    assert.equal(ctrl.getSnapshot().registry.kind, 'ready', `${tag}: registry ready`);
    assert.equal(ctrl.nowSeconds(), '1800000000', `${tag}: nowSeconds matches injected clock`);

    // 2. Oversize file refused BEFORE arrayBuffer(); spoofed small size with oversize bytes refused TOO_LARGE & buffer zeroed (M4)
    let oversizeReads = 0;
    const oversizeRes = await ctrl.importFile({
      size: MAX_TERMS_REVIEW_BYTES + 1,
      async arrayBuffer() { oversizeReads++; return new ArrayBuffer(0); },
    });
    assert.deepEqual(oversizeRes, { kind: 'rejected', code: 'TOO_LARGE' }, `${tag}: >MAX_TERMS_REVIEW_BYTES -> TOO_LARGE`);
    assert.equal(oversizeReads, 0, `${tag}: oversize file never invoked arrayBuffer()`);

    const spoofBuf = new Uint8Array(MAX_TERMS_REVIEW_BYTES + 1).fill(0x5a);
    const spoofRes = await ctrl.importFile({ size: 10, async arrayBuffer() { return spoofBuf.buffer; } });
    assert.deepEqual(spoofRes, { kind: 'rejected', code: 'TOO_LARGE' }, `${tag}: spoofed oversize actual bytes -> TOO_LARGE`);
    assert.equal(spoofBuf.every((b) => b === 0), true, `${tag}: spoofed oversize buffer zeroed`);

    // 3. Seeded eviction at MAX_SESSION_REVIEWS (8) wipes evicted bytes; duplicate reuses localId; importSample & remove() invariants
    const createdIds = [];
    const createdBuffers = [];
    let lastPayloadBytes = null;
    for (let i = 0; i < MAX_SESSION_REVIEWS + 3; i++) {
      const payload = new TextEncoder().encode(`trade-item-${i}-${randHex(rng, 8)}`);
      lastPayloadBytes = new Uint8Array(payload);
      const res = await ctrl.importFile({ size: payload.byteLength, arrayBuffer: async () => payload.buffer });
      assert.equal(res.kind, 'accepted', `${tag}: iter=${i} accepted`);
      createdIds.push(res.localId);
      createdBuffers.push(ctrl.find(res.localId).bytes);
    }
    assert.equal(ctrl.getSnapshot().reviews.length, MAX_SESSION_REVIEWS, `${tag}: capped at MAX_SESSION_REVIEWS=${MAX_SESSION_REVIEWS}`);
    for (let e = 0; e < 3; e++) {
      assert.equal(ctrl.find(createdIds[e]), null, `${tag}: evicted idx=${e} absent`);
      assert.equal(createdBuffers[e].every((b) => b === 0), true, `${tag}: evicted idx=${e} buffer zeroed`);
    }
    assert.ok(ctrl.find(createdIds.at(-1)) !== null, `${tag}: newest retained`);

    // Duplicate re-import reuses identical localId without adding a second entry
    const dupBytes = new Uint8Array(lastPayloadBytes);
    const dupRes = await ctrl.importFile({ size: dupBytes.byteLength, arrayBuffer: async () => dupBytes.buffer });
    assert.deepEqual(dupRes, { kind: 'accepted', localId: createdIds.at(-1) }, `${tag}: duplicate import reuses localId`);
    assert.equal(ctrl.getSnapshot().reviews.length, MAX_SESSION_REVIEWS, `${tag}: duplicate does not increase review count`);

    // importSample: unknown sample fails FILE_UNREADABLE; 's1' uses injected clock and sets accepted job
    assert.deepEqual(await ctrl.importSample('missing-sample'), { kind: 'rejected', code: 'FILE_UNREADABLE' }, `${tag}: unknown sample -> FILE_UNREADABLE`);
    const sampleRes = await ctrl.importSample('s1');
    assert.equal(sampleRes.kind, 'accepted', `${tag}: importSample('s1') accepted`);
    assert.equal(ctrl.find(sampleRes.localId)?.source, 'synthetic-sample', `${tag}: sample source tagged`);
    assert.equal(
      ctrl.find(sampleRes.localId)?.review.terms.termsHash,
      makeReviewValue(`sample-${nowSec}`, `sample-${nowSec}`.length).terms.termsHash,
      `${tag}: sample loader received injected nowSeconds`,
    );

    const lastAcceptedId = sampleRes.localId;
    assert.deepEqual(ctrl.getSnapshot().job, { kind: 'accepted', localId: lastAcceptedId }, `${tag}: job points at sample review before remove()`);
    const lastBytesRef = ctrl.find(lastAcceptedId).bytes;
    ctrl.remove(lastAcceptedId);
    assert.equal(ctrl.find(lastAcceptedId), null, `${tag}: remove() evicted review`);
    assert.equal(lastBytesRef.every((b) => b === 0), true, `${tag}: remove() zeroed retained buffer`);
    assert.equal(ctrl.getSnapshot().job.kind, 'idle', `${tag}: remove() reset accepted job pointing at removed review`);

    // 4. resolveDraftDefaults & reviewDraft + local-draft save refusal + synchronous observer retirement (H6)
    const validDraftDefaults = {
      networkId: 'local-evm',
      deploymentId: 'escrow-local-v1',
      assetId: 'native',
      amountBaseUnits: '1000000000000000000',
      fiatCurrency: 'USD',
      fiatMinorUnits: '100',
      fiatScale: 2,
    };
    assert.equal(ctrl.resolveDraftDefaults(validDraftDefaults)?.chainId, '31337', `${tag}: resolveDraftDefaults valid`);
    assert.equal(ctrl.resolveDraftDefaults({ ...validDraftDefaults, networkId: 'bad-net' }), null, `${tag}: resolveDraftDefaults unknown net -> null`);
    const draftInput = {
      ...validDraftDefaults,
      seller: `0x${'11'.repeat(20)}`,
      buyer: `0x${'22'.repeat(20)}`,
      paymentInstructions: 'Fresh local draft memo',
      acceptBeforeSeconds: String(nowSec + 600n),
      escrowExpirySeconds: String(nowSec + 7200n),
    };
    const draftRes = await ctrl.reviewDraft(draftInput, () => true);
    assert.equal(draftRes.kind, 'accepted', `${tag}: reviewDraft accepted`);

    // Synchronous observer retirement during reviewDraft removes newly published local-draft review (review-controller.ts:235-240)
    let draftStillCurrent = true;
    const unsubDraftRetire = ctrl.subscribe(() => {
      if (ctrl.getSnapshot().job.kind === 'accepted') draftStillCurrent = false;
    });
    const retiredDraftRes = await ctrl.reviewDraft({ ...draftInput, paymentInstructions: 'Retired draft memo' }, () => draftStillCurrent);
    unsubDraftRetire();
    assert.deepEqual(retiredDraftRes, { kind: 'stale' }, `${tag}: observer retirement returns stale`);
    assert.equal(ctrl.getSnapshot().job.kind, 'idle', `${tag}: observer retirement resets job to idle`);

    // 5. Persistent store: saveToProfile (local-draft INVALID_INPUT, invalid recordId PROTOCOL_ERROR, copy zeroed),
    //    loadSaved (valid + unreviewable isolation + corrupt list wiping ALL buffers), deleteSaved (loaded vs session + NOT_FOUND),
    //    loadFavorites / setReviewFavorite (CONFLICT, REVIEW_MISSING, LIMIT_EXCEEDED, PROTOCOL_ERROR), openFavorite (valid, unreviewable, missing) (H6)
    let unlocked = true;
    let scope = 1;
    let favRev = 0;
    let favIds = [];
    const savedRows = new Map();
    const portListeners = new Set();
    let saveOverride = null;
    let listOverride = null;
    let favListOverride = null;
    let favSetOverride = null;
    const capturedSaveCopies = [];

    const persistencePort = {
      getSnapshot: () => ({ state: unlocked ? 'unlocked' : 'locked' }),
      selectionScope: () => scope,
      subscribe(fn) { portListeners.add(fn); return () => { portListeners.delete(fn); }; },
      notify() { for (const fn of [...portListeners]) fn(); },
      async saveTermsReview(source, bytes, signal) {
        capturedSaveCopies.push(bytes);
        if (saveOverride) { const fn = saveOverride; saveOverride = null; return fn(source, bytes, signal); }
        const recordId = randHex(rng, 32);
        savedRows.set(recordId, { recordId, source, bytes: new Uint8Array(bytes) });
        return { ok: true, value: { recordId } };
      },
      async listTermsReviews(signal) {
        if (listOverride) { const fn = listOverride; listOverride = null; return fn(signal); }
        return {
          ok: true,
          value: {
            items: [...savedRows.values()].map((r) => ({ recordId: r.recordId, source: r.source, bytes: new Uint8Array(r.bytes) })),
            skipped: 0,
          },
        };
      },
      async deleteTermsReview(recordId) {
        if (!savedRows.has(recordId)) return { ok: false, error: { code: 'NOT_FOUND', messageKey: 'runtime.error.not_found' } };
        savedRows.delete(recordId);
        return { ok: true, value: { recordId } };
      },
      async listFavoriteReviews(signal) {
        if (favListOverride) { const fn = favListOverride; favListOverride = null; return fn(signal); }
        return { ok: true, value: { revision: favRev, recordIds: [...favIds] } };
      },
      async setReviewFavorite(recordId, favorite, expectedRevision, signal) {
        if (favSetOverride) { const fn = favSetOverride; favSetOverride = null; return fn(recordId, favorite, expectedRevision, signal); }
        if (expectedRevision !== favRev) return { ok: false, error: { code: 'CONFLICT', messageKey: 'runtime.error.conflict' } };
        favRev++;
        favIds = favorite ? [...favIds, recordId] : favIds.filter((id) => id !== recordId);
        return { ok: true, value: { recordId, favorite, revision: favRev } };
      },
    };

    // Standalone forgetSaved() (while port === null): drops loaded reviews and demotes session savedId
    const prePortPay = new TextEncoder().encode('session-before-port');
    const prePortRes = await ctrl.importFile({ size: prePortPay.byteLength, arrayBuffer: async () => prePortPay.buffer });
    await ctrl.saveToProfile(draftRes.localId, persistencePort);
    assert.equal(ctrl.getSnapshot().saved.code, 'INVALID_INPUT', `${tag}: local-draft refused by saveToProfile`);
    await ctrl.saveToProfile(prePortRes.localId, persistencePort);
    assert.equal(ctrl.getSnapshot().saved.kind, 'done', `${tag}: pre-port session review saved`);
    assert.equal(capturedSaveCopies.at(-1).every((b) => b === 0), true, `${tag}: saveToProfile zeroed transient copy`);
    ctrl.forgetSaved();
    assert.equal(ctrl.find(prePortRes.localId)?.savedId, null, `${tag}: standalone forgetSaved demoted session review`);

    // Attach persistence port -> clears session cleanly
    ctrl.setPersistence(persistencePort);
    assert.equal(ctrl.getSnapshot().reviews.length, 0, `${tag}: setPersistence clears prior session reviews`);

    // Import fresh review, test invalid recordId PROTOCOL_ERROR, then valid save
    const fPay = new TextEncoder().encode('saved-review-alpha');
    const fRes = await ctrl.importFile({ size: fPay.byteLength, arrayBuffer: async () => fPay.buffer });
    saveOverride = async () => ({ ok: true, value: { recordId: 'not-32-hex' } });
    await ctrl.save(fRes.localId);
    assert.equal(ctrl.getSnapshot().saved.code, 'PROTOCOL_ERROR', `${tag}: malformed recordId -> PROTOCOL_ERROR`);

    savedRows.clear();
    await ctrl.save(fRes.localId);
    const alphaRecId = ctrl.find(fRes.localId).savedId;
    assert.match(alphaRecId, /^[0-9a-f]{32}$/, `${tag}: valid savedId assigned`);

    // Seed an additional valid saved record + 1 unreviewable corrupt saved record in store
    const bravoRecId = randHex(rng, 32);
    const badRecId = randHex(rng, 32);
    savedRows.set(bravoRecId, { recordId: bravoRecId, source: 'file', bytes: new TextEncoder().encode('saved-review-bravo') });
    savedRows.set(badRecId, { recordId: badRecId, source: 'file', bytes: new TextEncoder().encode('CORRUPT:bad-terms') });

    await ctrl.loadSaved();
    assert.equal(ctrl.getSnapshot().saved.code, 'INVALID_SAVED_REVIEW', `${tag}: partial unreviewable sets INVALID_SAVED_REVIEW`);
    assert.deepEqual(ctrl.getSnapshot().unreviewable.map((u) => u.recordId), [badRecId], `${tag}: corrupt record isolated in unreviewable`);
    assert.ok(ctrl.getSnapshot().reviews.some((r) => r.savedId === bravoRecId && r.loaded === true), `${tag}: valid bravo review NOT hidden by corrupt record`);
    assert.ok(ctrl.getSnapshot().reviews.some((r) => r.savedId === alphaRecId && r.loaded === false), `${tag}: session alpha review retained`);

    // Corrupt list reply validation wipes ALL transferred item.bytes buffers! (H6)
    const corruptListCases = [
      ['>MAX_SESSION_REVIEWS', Array.from({ length: MAX_SESSION_REVIEWS + 1 }, () => ({ recordId: randHex(rng, 32), source: 'file', bytes: new Uint8Array([1, 2, 3]) }))],
      ['duplicate-recordId', [{ recordId: alphaRecId, source: 'file', bytes: new Uint8Array([4, 5]) }, { recordId: alphaRecId, source: 'file', bytes: new Uint8Array([6, 7]) }]],
      ['bad-source-local-draft', [{ recordId: randHex(rng, 32), source: 'local-draft', bytes: new Uint8Array([8, 9]) }]],
    ];
    for (const [label, items] of corruptListCases) {
      listOverride = async () => ({ ok: true, value: { items, skipped: 0 } });
      await ctrl.loadSaved();
      assert.equal(ctrl.getSnapshot().saved.code, 'INVALID_SAVED_REVIEW', `${tag}: corrupt list ${label} -> INVALID_SAVED_REVIEW`);
      for (const item of items) {
        assert.equal(item.bytes.every((b) => b === 0), true, `${tag}: corrupt list ${label} zeroed transferred buffer`);
      }
    }

    // Favorites: corrupt loadFavorites reply -> PROTOCOL_ERROR; valid loadFavorites -> setReviewFavorite guards -> openFavorite!
    favListOverride = async () => ({ ok: true, value: { revision: -1, recordIds: [] } });
    await ctrl.loadFavorites();
    assert.equal(ctrl.getSnapshot().favorites.code, 'PROTOCOL_ERROR', `${tag}: negative favorite revision -> PROTOCOL_ERROR`);

    // setReviewFavorite before favorites ready -> CONFLICT
    await ctrl.setReviewFavorite(alphaRecId, true, persistencePort);
    assert.equal(ctrl.getSnapshot().favorites.code, 'CONFLICT', `${tag}: setReviewFavorite when not ready -> CONFLICT`);

    // Valid loadFavorites & setReviewFavorite
    await ctrl.loadFavorites();
    assert.equal(ctrl.getSnapshot().favorites.kind, 'ready', `${tag}: favorites ready`);
    await ctrl.setReviewFavorite(randHex(rng, 32), true, persistencePort);
    assert.equal(ctrl.getSnapshot().favorites.code, 'REVIEW_MISSING', `${tag}: unsaved favorite -> REVIEW_MISSING`);

    // Reload ready favorites, test store CAS mismatch (CONFLICT), PROTOCOL_ERROR on wrong delta, then valid favorite + openFavorite!
    await ctrl.loadFavorites();
    favRev += 5; // cause expectedRevision CAS mismatch in store
    await ctrl.setReviewFavorite(alphaRecId, true, persistencePort);
    assert.equal(ctrl.getSnapshot().favorites.code, 'CONFLICT', `${tag}: store CAS mismatch -> CONFLICT`);

    await ctrl.loadFavorites();
    favSetOverride = async (id, fav, expRev) => ({ ok: true, value: { recordId: id, favorite: fav, revision: expRev + 5 } });
    await ctrl.setReviewFavorite(alphaRecId, true, persistencePort);
    assert.equal(ctrl.getSnapshot().favorites.code, 'PROTOCOL_ERROR', `${tag}: wrong favorite revision delta -> PROTOCOL_ERROR`);

    await ctrl.loadFavorites();
    await ctrl.setReviewFavorite(bravoRecId, true, persistencePort);
    assert.equal(ctrl.getSnapshot().favorites.kind, 'ready', `${tag}: bravo favorited`);
    assert.deepEqual(ctrl.getSnapshot().favorites.recordIds, [bravoRecId], `${tag}: bravo in favorites`);

    // LIMIT_EXCEEDED when favorites list is already at MAX_SESSION_REVIEWS (review-controller.ts:449)
    favListOverride = async () => ({ ok: true, value: { revision: favRev, recordIds: Array.from({ length: MAX_SESSION_REVIEWS }, () => randHex(rng, 32)) } });
    await ctrl.loadFavorites();
    await ctrl.setReviewFavorite(alphaRecId, true, persistencePort);
    assert.equal(ctrl.getSnapshot().favorites.code, 'LIMIT_EXCEEDED', `${tag}: >MAX_SESSION_REVIEWS favorites -> LIMIT_EXCEEDED`);

    // openFavorite: valid -> reloads & returns localId; unreviewable -> INVALID_SAVED_REVIEW; missing -> REVIEW_MISSING
    await ctrl.loadFavorites();
    const openedId = await ctrl.openFavorite(bravoRecId, persistencePort);
    assert.ok(openedId !== null && ctrl.find(openedId)?.savedId === bravoRecId, `${tag}: openFavorite valid returned localId`);

    // Make bravo unreviewable -> openFavorite returns null and sets INVALID_SAVED_REVIEW
    savedRows.set(bravoRecId, { recordId: bravoRecId, source: 'file', bytes: new TextEncoder().encode('CORRUPT:bravo-now-bad') });
    assert.equal(await ctrl.openFavorite(bravoRecId, persistencePort), null, `${tag}: openFavorite unreviewable -> null`);
    assert.equal(ctrl.getSnapshot().saved.code, 'INVALID_SAVED_REVIEW', `${tag}: openFavorite unreviewable sets INVALID_SAVED_REVIEW`);

    // Remove bravo from store -> openFavorite returns null and sets REVIEW_MISSING
    savedRows.delete(bravoRecId);
    assert.equal(await ctrl.openFavorite(bravoRecId, persistencePort), null, `${tag}: openFavorite disappeared -> null`);
    assert.equal(ctrl.getSnapshot().saved.code, 'REVIEW_MISSING', `${tag}: openFavorite missing sets REVIEW_MISSING`);

    // deleteSaved: demotes session review (loaded:false), evicts+wipes loaded review (loaded:true), handles NOT_FOUND cleanly
    const charlieRecId = randHex(rng, 32);
    savedRows.set(charlieRecId, { recordId: charlieRecId, source: 'file', bytes: new TextEncoder().encode('saved-review-charlie') });
    savedRows.delete(badRecId);
    await ctrl.loadSaved();
    const charlieLoaded = ctrl.getSnapshot().reviews.find((r) => r.savedId === charlieRecId);
    assert.ok(charlieLoaded && charlieLoaded.loaded === true, `${tag}: charlie loaded`);
    const charlieBytesRef = charlieLoaded.bytes;
    await ctrl.deleteSaved(charlieRecId, persistencePort);
    assert.equal(ctrl.getSnapshot().reviews.some((r) => r.savedId === charlieRecId), false, `${tag}: deleteSaved evicted loaded review`);
    assert.equal(charlieBytesRef.every((b) => b === 0), true, `${tag}: deleteSaved zeroed evicted loaded review bytes`);

    await ctrl.deleteSaved(alphaRecId, persistencePort);
    assert.equal(ctrl.find(fRes.localId)?.savedId, null, `${tag}: deleteSaved demoted session review without deleting from memory`);
    await ctrl.deleteSaved(randHex(rng, 32), persistencePort);
    assert.equal(ctrl.getSnapshot().saved.kind, 'done', `${tag}: deleteSaved NOT_FOUND completes cleanly`);

    // 6. Superseded slow import discards late result AND zeroes its bytes (M2, M4)
    {
      const slowEntered = Promise.withResolvers();
      const slowGate = Promise.withResolvers();
      let slowSeenBytes = null;
      releaseSlowImport = () => slowGate.resolve({ ok: true, value: makeReviewValue('slow-one', 8) });
      customReviewHook = async (text, bytes) => {
        if (text === 'slow-one') {
          slowSeenBytes = bytes;
          slowEntered.resolve();
          return slowGate.promise;
        }
        return undefined;
      };
      const slowBytes = new TextEncoder().encode('slow-one');
      const fastBytes = new TextEncoder().encode('fast-two');
      const slowP = ctrl.importFile({ size: slowBytes.byteLength, arrayBuffer: async () => slowBytes.buffer });
      await slowEntered.promise;
      const fastRes = await ctrl.importFile({ size: fastBytes.byteLength, arrayBuffer: async () => fastBytes.buffer });
      assert.equal(fastRes.kind, 'accepted', `${tag}: fast import supersedes slow`);
      releaseSlowImport();
      releaseSlowImport = null;
      customReviewHook = null;
      assert.deepEqual(await slowP, { kind: 'stale' }, `${tag}: superseded slow import returns stale`);
      assert.equal(slowSeenBytes.every((b) => b === 0), true, `${tag}: superseded review buffer zeroed`);
      const slowHash = makeReviewValue('slow-one', 8).terms.termsHash;
      assert.equal(ctrl.getSnapshot().reviews.some((r) => r.review.terms.termsHash === slowHash), false, `${tag}: slow-one absent from reviews`);
    }

    // 7. cancel() during busy save & busy favorites sets UNKNOWN_OUTCOME and aborts signal; saved reviews survive unsaved eviction;
    //    scope lock discards non-empty late loadSaved & wipes its bytes (H1); dispose() wipes non-empty retained buffers (M2)
    {
      // Busy save cancel() (review-controller.ts:293)
      const busySavePay = new TextEncoder().encode(`busy-save-${randHex(rng, 8)}`);
      const busySaveRes = await ctrl.importFile({ size: busySavePay.byteLength, arrayBuffer: async () => busySavePay.buffer });
      assert.equal(busySaveRes.kind, 'accepted', `${tag}: busySave review imported`);
      const saveEntered = Promise.withResolvers();
      const saveGate = Promise.withResolvers();
      let saveSignal = null;
      saveOverride = async (_source, _bytes, signal) => {
        saveSignal = signal;
        saveEntered.resolve();
        await saveGate.promise;
        return { ok: true, value: { recordId: randHex(rng, 32) } };
      };
      const saveP = ctrl.save(busySaveRes.localId);
      await saveEntered.promise;
      try {
        ctrl.cancel();
        assert.equal(saveSignal.aborted, true, `${tag}: cancel aborted busy save signal`);
        assert.equal(ctrl.getSnapshot().saved.kind, 'failed', `${tag}: cancel busy save -> failed`);
        assert.equal(ctrl.getSnapshot().saved.action, 'save', `${tag}: cancel busy save action=save`);
        assert.equal(ctrl.getSnapshot().saved.code, 'UNKNOWN_OUTCOME', `${tag}: cancel busy save -> UNKNOWN_OUTCOME`);
      } finally {
        saveGate.resolve();
      }
      await saveP;
      assert.equal(ctrl.getSnapshot().saved.code, 'UNKNOWN_OUTCOME', `${tag}: late save reply discarded after cancel`);
      assert.equal(ctrl.find(busySaveRes.localId)?.savedId, null, `${tag}: late save reply did not mark savedId`);

      // Saved review survives unsaved eviction past MAX_SESSION_REVIEWS (review-controller.ts:150-154)
      await ctrl.save(busySaveRes.localId);
      const survivedSavedId = ctrl.find(busySaveRes.localId)?.savedId;
      assert.match(survivedSavedId, /^[0-9a-f]{32}$/, `${tag}: saved review persisted before eviction test`);
      const extraUnsavedBufs = [];
      for (let i = 0; i < MAX_SESSION_REVIEWS + 2; i++) {
        const p = new TextEncoder().encode(`unsaved-evict-${i}-${randHex(rng, 6)}`);
        const r = await ctrl.importFile({ size: p.byteLength, arrayBuffer: async () => p.buffer });
        assert.equal(r.kind, 'accepted', `${tag}: extra unsaved ${i} accepted`);
        extraUnsavedBufs.push(ctrl.find(r.localId).bytes);
      }
      assert.ok(ctrl.find(busySaveRes.localId)?.savedId === survivedSavedId, `${tag}: saved review survived unsaved eviction`);
      assert.equal(ctrl.getSnapshot().reviews.filter((r) => r.savedId === null).length, MAX_SESSION_REVIEWS, `${tag}: unsaved capped at MAX_SESSION_REVIEWS`);
      assert.equal(extraUnsavedBufs[0].every((b) => b === 0), true, `${tag}: oldest extra unsaved buffer zeroed on eviction`);

      // Busy favorites cancel() (review-controller.ts:294)
      const favEntered = Promise.withResolvers();
      const favGate = Promise.withResolvers();
      let favSignal = null;
      favListOverride = async (signal) => {
        favSignal = signal;
        favEntered.resolve();
        await favGate.promise;
        return { ok: true, value: { revision: favRev, recordIds: [] } };
      };
      const favP = ctrl.loadFavorites();
      await favEntered.promise;
      try {
        ctrl.cancel();
        assert.equal(favSignal.aborted, true, `${tag}: cancel aborted busy favorites signal`);
        assert.equal(ctrl.getSnapshot().favorites.code, 'UNKNOWN_OUTCOME', `${tag}: cancel busy favorites -> UNKNOWN_OUTCOME`);
      } finally {
        favGate.resolve();
      }
      await favP;
      assert.equal(ctrl.getSnapshot().favorites.code, 'UNKNOWN_OUTCOME', `${tag}: late favorites reply discarded after cancel`);

      // Lock/scope switch triggers clearSession(): wipes retained review buffers, aborts pending loadSaved,
      // AND discards a NON-EMPTY late loadSaved reply while zeroing its transferred buffer (review-controller.ts:349-351,395-397)!
      const retainedBuffers = ctrl.getSnapshot().reviews.map((r) => r.bytes);
      assert.ok(retainedBuffers.length >= 1, `${tag}: at least 1 retained review before lock`);
      const loadEntered = Promise.withResolvers();
      const loadGate = Promise.withResolvers();
      let loadSignal = null;
      const lateLoadedBuf = new TextEncoder().encode(`late-saved-after-lock-${randHex(rng, 8)}`);
      listOverride = async (signal) => {
        loadSignal = signal;
        loadEntered.resolve();
        await loadGate.promise;
        return { ok: true, value: { items: [{ recordId: randHex(rng, 32), source: 'file', bytes: lateLoadedBuf }], skipped: 0 } };
      };
      const loadP = ctrl.loadSaved();
      await loadEntered.promise;
      try {
        unlocked = false;
        scope++;
        persistencePort.notify();
        assert.equal(loadSignal.aborted, true, `${tag}: lock aborted in-flight loadSaved`);
        assert.equal(ctrl.getSnapshot().reviews.length, 0, `${tag}: lock cleared session reviews`);
        for (const buf of retainedBuffers) {
          assert.equal(buf.every((b) => b === 0), true, `${tag}: lock zeroed retained review buffer`);
        }
      } finally {
        loadGate.resolve();
      }
      await loadP;
      assert.equal(ctrl.getSnapshot().reviews.length, 0, `${tag}: non-empty late loadSaved after lock did not repopulate reviews`);
      assert.equal(lateLoadedBuf.every((b) => b === 0), true, `${tag}: late loadSaved transferred buffer zeroed after lock`);

      // Re-unlock and import a fresh review so ctrl.dispose() wipes a NON-EMPTY retained buffer!
      unlocked = true;
      scope++;
      persistencePort.notify();
      const preDisposePay = new TextEncoder().encode(`pre-dispose-${randHex(rng, 8)}`);
      const preDisposeRes = await ctrl.importFile({ size: preDisposePay.byteLength, arrayBuffer: async () => preDisposePay.buffer });
      assert.equal(preDisposeRes.kind, 'accepted', `${tag}: pre-dispose review accepted`);
      preDisposeBuf = ctrl.find(preDisposeRes.localId).bytes;
      assert.equal(preDisposeBuf.some((b) => b !== 0), true, `${tag}: pre-dispose buffer non-zero before dispose()`);
    }
  } finally {
    releaseSlowImport?.();
    ctrl.dispose();
  }
  assert.equal(preDisposeBuf.every((b) => b === 0), true, `${tag}: dispose() zeroed non-empty retained review buffer`);
  assert.deepEqual(
    await ctrl.importFile({ size: 2, arrayBuffer: async () => new Uint8Array([1, 2]).buffer }),
    { kind: 'stale' },
    `${tag}: disposed controller returns stale`,
  );
});
