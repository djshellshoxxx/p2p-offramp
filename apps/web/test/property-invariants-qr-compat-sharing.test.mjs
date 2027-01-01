import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  MAX_CANDIDATE_TEXT_CHARS,
  MAX_DECODE_EDGE,
  MAX_DECODE_PIXELS,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_EDGE,
  MAX_IMAGE_PIXELS,
  QR_APP_CODES,
  QrAppError,
  arrayBufferBytes,
  checkPixelDimensions,
  copyQrPixels,
  fixedFailure,
} from '../src/qr/protocol.ts';
import { boundedDecodeDimensions, inspectQrImage } from '../src/qr/image-header.ts';
import { withQrFile } from '../src/qr/file-input.ts';
import { copyPublicQrText } from '../src/qr/public-export.ts';
import { trustedQrContext } from '../src/qr/trusted-context.ts';
import {
  COMPATIBILITY_LIMITS,
  OPTIONAL_CAPABILITIES,
  REQUIRED_CAPABILITIES,
  CompatibilityError,
  createCompatibilityCatalog,
  emptyCompatibilityCatalog,
  getCompatibility,
  parseCompatibilityQuery,
  parseCompatibilityRecord,
} from '../src/compatibility/model.ts';
import { probeStartupCapabilities } from '../src/compatibility/probe.ts';
import { requiredApiStatus, startWithRequiredApis } from '../src/compatibility/startup.ts';
import { deriveGenericAppLink } from '../src/sharing/generic-app-link.ts';
import { SCREEN_CATEGORIES, createScreenCounts } from '../src/analytics/screen-counts.ts';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const utf8 = new TextEncoder();
const HEX = '0123456789abcdef';
const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));
const codeUnitCmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function randHex(rng, length) {
  let out = '';
  for (let i = 0; i < length; i++) out += HEX[Math.floor(rng() * 16)];
  return out;
}

function shuffle(rng, list) {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = randInt(rng, 0, i);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

const sha256Hex = bytes => Buffer.from(sha256(bytes)).toString('hex');

function assertQrThrows(fn, code, ctx) {
  assert.throws(fn, err => err instanceof QrAppError && err.code === code, ctx);
}

async function assertQrRejects(fn, code, ctx) {
  await assert.rejects(fn, err => err instanceof QrAppError && err.code === code, ctx);
}

function assertCompatThrows(fn, code, ctx) {
  assert.throws(fn, err => err instanceof CompatibilityError && err.code === code, ctx);
}

async function assertCompatRejects(fn, code, ctx) {
  await assert.rejects(fn, err => err instanceof CompatibilityError && err.code === code, ctx);
}

function makePngChunk(type, payload) {
  const chunk = new Uint8Array(12 + payload.byteLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, payload.byteLength);
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(payload, 8);
  return chunk;
}

function buildValidPng(width, height, extraChunks = [], trailing = new Uint8Array(0)) {
  const sig = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrData = new Uint8Array(13);
  const v = new DataView(ihdrData.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const parts = [
    sig,
    makePngChunk('IHDR', ihdrData),
    ...extraChunks,
    makePngChunk('IDAT', Uint8Array.from([0x78, 0x9c, 0x03, 0x00])),
    makePngChunk('IEND', new Uint8Array(0)),
    trailing,
  ];
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function buildValidJpeg(width, height, {
  sofMarker = 0xc0,
  precision = 8,
  components = 3,
  includeScan = true,
  includeStuffed = false,
  trailing = [],
} = {}) {
  const sofLen = 8 + 3 * components;
  const sof = [
    0xff, sofMarker, (sofLen >> 8) & 0xff, sofLen & 0xff,
    precision,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    components,
    ...Array.from({ length: 3 * components }, (_, idx) => (idx % 3 === 0 ? Math.floor(idx / 3) + 1 : 0x11)),
  ];
  const sos = includeScan
    ? [
      0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
      ...(includeStuffed ? [0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56] : [0x12, 0x34]),
    ]
    : [];
  return Uint8Array.from([0xff, 0xd8, ...sof, ...sos, 0xff, 0xd9, ...trailing]);
}

test('PBT: QR image-header parser, bounded decode dimensions, pixel/file/clipboard guards, and trustedQrContext enforce strict decompression, concurrency, and expiry invariants', async () => {
  // 1) PNG & JPEG header parsing + boundedDecodeDimensions non-degenerate tightness & aspect-ratio invariants.
  {
    const rng = mulberry32(0x9a010001);
    const fixedDims = [
      [1, 1],
      [MAX_DECODE_EDGE, MAX_DECODE_EDGE], // 1024x1024 = 1_048_576 > MAX_DECODE_PIXELS (1_000_000) -> downscales to 1000x1000!
      [1000, 1000], // exact MAX_DECODE_PIXELS -> unscaled (1000x1000)
      [MAX_IMAGE_EDGE, 488], // 4096 * 488 = 1_998_848 <= MAX_IMAGE_PIXELS
      [488, MAX_IMAGE_EDGE],
      [1414, 1414], // 1_999_396 <= MAX_IMAGE_PIXELS
    ];

    for (let i = 0; i < 40; i++) {
      const ctx = `seed=0x9a010001 tag=qr-header iter=${i}`;
      let w;
      let h;
      if (i < fixedDims.length) {
        [w, h] = fixedDims[i];
      } else {
        w = randInt(rng, 1, MAX_IMAGE_EDGE);
        const maxH = Math.min(MAX_IMAGE_EDGE, Math.floor(MAX_IMAGE_PIXELS / w));
        h = randInt(rng, 1, Math.max(1, maxH));
      }

      const pngBytes = buildValidPng(w, h, i % 3 === 0 ? [makePngChunk('tEXt', utf8.encode('k\0v'))] : []);
      const pngHdr = inspectQrImage(pngBytes);
      assert.deepEqual(pngHdr, { format: 'png', width: w, height: h }, `${ctx} valid PNG parsed`);
      assert.equal(Object.isFrozen(pngHdr), true, `${ctx} PNG header frozen`);

      const jpegBytes = buildValidJpeg(w, h, {
        sofMarker: i % 2 === 0 ? 0xc0 : 0xc2,
        components: pick(rng, [1, 3, 4]),
        includeStuffed: i % 2 === 1,
      });
      const jpegHdr = inspectQrImage(jpegBytes);
      assert.deepEqual(jpegHdr, { format: 'jpeg', width: w, height: h }, `${ctx} valid JPEG parsed`);
      assert.equal(Object.isFrozen(jpegHdr), true, `${ctx} JPEG header frozen`);

      // Independent boundedDecodeDimensions specification invariants (defeating degenerate {1,1} downscalers!):
      const scaled = boundedDecodeDimensions(w, h);
      assert.equal(Object.isFrozen(scaled), true, `${ctx} scaled frozen`);
      assert.equal(Number.isSafeInteger(scaled.width) && scaled.width >= 1 && scaled.width <= MAX_DECODE_EDGE, true, `${ctx} scaled width in [1, 1024]`);
      assert.equal(Number.isSafeInteger(scaled.height) && scaled.height >= 1 && scaled.height <= MAX_DECODE_EDGE, true, `${ctx} scaled height in [1, 1024]`);
      assert.equal(scaled.width * scaled.height <= MAX_DECODE_PIXELS, true, `${ctx} scaled pixels <= 1_000_000`);
      assert.equal(scaled.width <= w && scaled.height <= h, true, `${ctx} never upscales`);
      if (w <= MAX_DECODE_EDGE && h <= MAX_DECODE_EDGE && w * h <= MAX_DECODE_PIXELS) {
        assert.deepEqual(scaled, { width: w, height: h }, `${ctx} already within decode limits -> exact identity`);
      } else {
        // Near-tightness: scaling must come within <= 2px of an active decode ceiling (edge or pixel limit)!
        const tight =
          scaled.width + 2 > MAX_DECODE_EDGE ||
          scaled.height + 2 > MAX_DECODE_EDGE ||
          (scaled.width + 2) * (scaled.height + 2) > MAX_DECODE_PIXELS;
        assert.equal(tight, true, `${ctx} downscale is near-tight (${w}x${h} -> ${scaled.width}x${scaled.height})`);
        // Integer floor aspect-ratio bounds when both scaled edges > 1:
        if (scaled.width > 1 && scaled.height > 1) {
          assert.equal(scaled.width * h <= w * (scaled.height + 1), true, `${ctx} upper aspect bound`);
          assert.equal(w * scaled.height <= (scaled.width + 1) * h, true, `${ctx} lower aspect bound`);
        }
      }
      assert.deepEqual(boundedDecodeDimensions(scaled.width, scaled.height), scaled, `${ctx} boundedDecodeDimensions idempotent`);
    }

    // Exact PNG/JPEG & boundedDecodeDimensions security refusals:
    const ctxE = 'seed=0x0 tag=qr-header-edges';
    assertQrThrows(() => boundedDecodeDimensions(0, 16), 'IMAGE_FORMAT', `${ctxE} boundedDecodeDimensions 0 width`);
    assertQrThrows(() => boundedDecodeDimensions(16, -1), 'IMAGE_FORMAT', `${ctxE} boundedDecodeDimensions negative height`);
    assertQrThrows(() => boundedDecodeDimensions(1.5, 16), 'IMAGE_FORMAT', `${ctxE} boundedDecodeDimensions non-int`);
    assertQrThrows(() => boundedDecodeDimensions(MAX_IMAGE_EDGE + 1, 1), 'IMAGE_TOO_LARGE', `${ctxE} boundedDecodeDimensions > MAX_IMAGE_EDGE`);
    assertQrThrows(() => boundedDecodeDimensions(2000, 1001), 'IMAGE_TOO_LARGE', `${ctxE} boundedDecodeDimensions > MAX_IMAGE_PIXELS`);

    assertQrThrows(() => inspectQrImage(new Uint8Array(0)), 'IMAGE_FORMAT', `${ctxE} empty bytes`);
    assertQrThrows(() => inspectQrImage('not-bytes'), 'IMAGE_FORMAT', `${ctxE} non-Uint8Array`);
    assertQrThrows(() => inspectQrImage(new Uint8Array(MAX_IMAGE_BYTES + 1)), 'IMAGE_TOO_LARGE', `${ctxE} > MAX_IMAGE_BYTES`);
    assertQrThrows(() => inspectQrImage(buildValidPng(16, 16, [makePngChunk('acTL', new Uint8Array(8))])), 'IMAGE_FORMAT', `${ctxE} APNG acTL refused`);
    assertQrThrows(() => inspectQrImage(buildValidPng(16, 16, [makePngChunk('fcTL', new Uint8Array(26))])), 'IMAGE_FORMAT', `${ctxE} APNG fcTL refused`);
    assertQrThrows(() => inspectQrImage(buildValidPng(16, 16, [makePngChunk('fdAT', new Uint8Array(8))])), 'IMAGE_FORMAT', `${ctxE} APNG fdAT refused`);
    assertQrThrows(() => inspectQrImage(buildValidPng(16, 16, [makePngChunk('IHDR', new Uint8Array(13))])), 'IMAGE_FORMAT', `${ctxE} duplicate IHDR refused`);
    assertQrThrows(() => inspectQrImage(buildValidPng(16, 16, [], Uint8Array.from([0x00]))), 'IMAGE_FORMAT', `${ctxE} PNG trailing byte refused`);
    assertQrThrows(() => inspectQrImage(buildValidPng(MAX_IMAGE_EDGE + 1, 1)), 'IMAGE_TOO_LARGE', `${ctxE} PNG width > 4096`);
    assertQrThrows(() => inspectQrImage(buildValidPng(2000, 1001)), 'IMAGE_TOO_LARGE', `${ctxE} PNG pixels 2_002_000 > 2_000_000`);
    assertQrThrows(() => inspectQrImage(buildValidPng(0, 16)), 'IMAGE_FORMAT', `${ctxE} PNG 0 width refused`);

    const pngNoIdat = Uint8Array.from([
      137, 80, 78, 71, 13, 10, 26, 10,
      ...makePngChunk('IHDR', Uint8Array.from([0, 0, 0, 8, 0, 0, 0, 8, 8, 2, 0, 0, 0])),
      ...makePngChunk('IEND', new Uint8Array(0)),
    ]);
    assertQrThrows(() => inspectQrImage(pngNoIdat), 'IMAGE_FORMAT', `${ctxE} PNG missing IDAT refused`);

    assertQrThrows(() => inspectQrImage(buildValidJpeg(16, 16, { sofMarker: 0xc1 })), 'IMAGE_FORMAT', `${ctxE} unsupported SOF1 marker`);
    assertQrThrows(() => inspectQrImage(buildValidJpeg(16, 16, { precision: 12 })), 'IMAGE_FORMAT', `${ctxE} 12-bit JPEG precision refused`);
    assertQrThrows(() => inspectQrImage(buildValidJpeg(16, 16, { components: 2 })), 'IMAGE_FORMAT', `${ctxE} 2-component JPEG refused`);
    assertQrThrows(() => inspectQrImage(buildValidJpeg(16, 16, { includeScan: false })), 'IMAGE_FORMAT', `${ctxE} JPEG missing SOS refused`);
    assertQrThrows(() => inspectQrImage(buildValidJpeg(16, 16, { trailing: [0x00] })), 'IMAGE_FORMAT', `${ctxE} JPEG trailing byte refused`);
    assertQrThrows(() => inspectQrImage(buildValidJpeg(MAX_IMAGE_EDGE + 1, 1)), 'IMAGE_TOO_LARGE', `${ctxE} JPEG width > 4096`);
    assertQrThrows(() => inspectQrImage(buildValidJpeg(1415, 1415)), 'IMAGE_TOO_LARGE', `${ctxE} JPEG pixels > 2_000_000`);
  }

  // 2) qr/protocol.ts: copyQrPixels, checkPixelDimensions, arrayBufferBytes, fixedFailure (lying typed arrays, zero-getter & frozen checks).
  {
    const ctx = 'seed=0x0 tag=qr-proto';
    const px = new Uint8ClampedArray(4 * 4 * 4).fill(0x7f);
    const copied = copyQrPixels({ width: 4, height: 4, pixels: px });
    assert.deepEqual(copied.pixels, px, `${ctx} pixel copy matches`);
    px[0] = 0x00;
    assert.equal(copied.pixels[0], 0x7f, `${ctx} copied pixels isolated from caller mutation`);

    class LyingClamped extends Uint8ClampedArray {
      get byteLength() { return 64; }
      get length() { return 64; }
    }
    assertQrThrows(() => copyQrPixels({ width: 4, height: 4, pixels: new LyingClamped(16) }), 'INVALID_INPUT', `${ctx} lying Uint8ClampedArray length refused`);
    assertQrThrows(() => copyQrPixels({ width: 4, height: 4, pixels: new Uint8Array(64) }), 'INVALID_INPUT', `${ctx} Uint8Array (not Clamped) refused`);
    assertQrThrows(() => checkPixelDimensions(MAX_DECODE_EDGE + 1, 1), 'IMAGE_TOO_LARGE', `${ctx} width > 1024 refused`);
    assertQrThrows(() => checkPixelDimensions(1000, 1001), 'IMAGE_TOO_LARGE', `${ctx} pixels > 1_000_000 refused`);
    assertQrThrows(() => checkPixelDimensions(0, 10), 'INVALID_INPUT', `${ctx} zero dimension refused`);
    assert.equal(arrayBufferBytes(new ArrayBuffer(12)), 12, `${ctx} valid ArrayBuffer byteLength`);
    assertQrThrows(() => arrayBufferBytes(new SharedArrayBuffer(12)), 'INVALID_INPUT', `${ctx} SharedArrayBuffer refused`);
    assertQrThrows(() => arrayBufferBytes({ byteLength: 12 }), 'INVALID_INPUT', `${ctx} plain object refused`);

    for (const code of QR_APP_CODES) {
      const f = fixedFailure(new QrAppError(code));
      assert.deepEqual(f, { ok: false, code }, `${ctx} fixedFailure ${code}`);
      assert.equal(Object.isFrozen(f), true, `${ctx} fixedFailure ${code} frozen`);
    }
    const foreign = fixedFailure(new Error('SECRET_DIAG'));
    assert.deepEqual(foreign, { ok: false, code: 'UNAVAILABLE' }, `${ctx} foreign error normalized`);
    assert.equal(Object.isFrozen(foreign), true, `${ctx} foreign failure frozen`);

    let getterHits = 0;
    const forgedErr = new QrAppError('BUSY');
    Object.defineProperty(forgedErr, 'code', { enumerable: true, get() { getterHits++; return 'INVALID_INPUT'; } });
    const forgedRes = fixedFailure(forgedErr);
    assert.deepEqual(forgedRes, { ok: false, code: 'UNAVAILABLE' }, `${ctx} getter code normalized to UNAVAILABLE`);
    assert.equal(Object.isFrozen(forgedRes), true, `${ctx} forged failure frozen`);
    assert.equal(getterHits, 0, `${ctx} fixedFailure never invokes getter on error.code`);
  }

  // 3) qr/file-input.ts (withQrFile): concurrency BUSY, lying file.size vs actual ArrayBuffer, abort-during-read & abort-during-consume lock retention + zeroing + guaranteed try/finally cleanup!
  {
    const ctx = 'seed=0x0 tag=qr-file';
    let seenBytes = null;
    const out = await withQrFile(
      { size: 8, async arrayBuffer() { return Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]).buffer; } },
      16,
      new AbortController().signal,
      async bytes => { seenBytes = bytes; return bytes[7]; },
    );
    assert.equal(out, 8, `${ctx} valid read returned`);
    assert.equal(seenBytes.every(b => b === 0), true, `${ctx} buffer wiped after return`);

    await assertQrRejects(() => withQrFile({ size: 0, async arrayBuffer() { return new ArrayBuffer(0); } }, 16, new AbortController().signal, async () => 1), 'INVALID_INPUT', `${ctx} 0-byte refused`);
    await assertQrRejects(() => withQrFile({ size: 17, async arrayBuffer() { return new ArrayBuffer(17); } }, 16, new AbortController().signal, async () => 1), 'FILE_TOO_LARGE', `${ctx} size > max refused`);
    const lyingOver = new Uint8Array(20).fill(0xaa);
    await assertQrRejects(() => withQrFile({ size: 8, async arrayBuffer() { return lyingOver.buffer; } }, 16, new AbortController().signal, async () => 1), 'FILE_TOO_LARGE', `${ctx} lying size actual > max refused`);
    assert.equal(lyingOver.every(b => b === 0), true, `${ctx} lying over buffer wiped`);
    const lyingDiff = new Uint8Array(10).fill(0xbb);
    await assertQrRejects(() => withQrFile({ size: 8, async arrayBuffer() { return lyingDiff.buffer; } }, 16, new AbortController().signal, async () => 1), 'INVALID_INPUT', `${ctx} actual !== size refused`);
    assert.equal(lyingDiff.every(b => b === 0), true, `${ctx} mismatched length buffer wiped`);

    // (a) Abort during pending consume() with deterministic consumeEntered sync + try/finally lock release!
    let releaseConsume = () => {};
    let consumeJob;
    try {
      let markConsumeEntered;
      const consumeEntered = new Promise(r => { markConsumeEntered = r; });
      const gate = new Promise(r => { releaseConsume = r; });
      const ac = new AbortController();
      let liveBuf = null;
      consumeJob = withQrFile(
        { size: 8, async arrayBuffer() { return new Uint8Array(8).fill(0x55).buffer; } },
        16,
        ac.signal,
        async bytes => {
          liveBuf = bytes;
          markConsumeEntered();
          await gate;
          return 'done';
        },
      );
      await consumeEntered;
      await assertQrRejects(() => withQrFile({ size: 4, async arrayBuffer() { return new ArrayBuffer(4); } }, 16, new AbortController().signal, async () => 1), 'BUSY', `${ctx} concurrent read -> BUSY`);
      ac.abort();
      assert.equal(liveBuf.every(b => b === 0), true, `${ctx} abort synchronously wiped consume buffer`);
      await assertQrRejects(() => withQrFile({ size: 4, async arrayBuffer() { return new ArrayBuffer(4); } }, 16, new AbortController().signal, async () => 1), 'BUSY', `${ctx} lock held post-abort until consume settles`);
      releaseConsume();
      await assertQrRejects(() => consumeJob, 'CANCELLED', `${ctx} aborted consume rejects CANCELLED`);
      consumeJob = undefined;
    } finally {
      releaseConsume();
      await consumeJob?.catch(() => {});
    }

    // (b) Abort during pending file.arrayBuffer() -> lock stays BUSY until arrayBuffer settles, consume never called, late buffer wiped, rejects CANCELLED!
    let resolveRead = () => {};
    let readJob;
    try {
      let markReadEntered;
      const readEntered = new Promise(r => { markReadEntered = r; });
      const readGate = new Promise(r => { resolveRead = r; });
      const readAc = new AbortController();
      let consumeCalled = false;
      const lateReadBuf = new Uint8Array(12).fill(0x66);
      readJob = withQrFile(
        {
          size: 12,
          arrayBuffer() {
            markReadEntered();
            return readGate;
          },
        },
        16,
        readAc.signal,
        async () => { consumeCalled = true; return 'never'; },
      );
      await readEntered;
      readAc.abort();
      await assertQrRejects(() => withQrFile({ size: 4, async arrayBuffer() { return new ArrayBuffer(4); } }, 16, new AbortController().signal, async () => 1), 'BUSY', `${ctx} lock held while aborted arrayBuffer pending`);
      resolveRead(lateReadBuf.buffer);
      await assertQrRejects(() => readJob, 'CANCELLED', `${ctx} abort during arrayBuffer rejects CANCELLED`);
      readJob = undefined;
      assert.equal(consumeCalled, false, `${ctx} consume never called after abort during arrayBuffer`);
      assert.equal(lateReadBuf.every(b => b === 0), true, `${ctx} late arrayBuffer wiped in finally`);
    } finally {
      resolveRead(new ArrayBuffer(12));
      await readJob?.catch(() => {});
    }

    // Verify physicalOwner lock actually unlocked after both aborted jobs!
    const followUp = await withQrFile(
      { size: 4, async arrayBuffer() { return Uint8Array.from([9, 8, 7, 6]).buffer; } },
      16,
      new AbortController().signal,
      async bytes => bytes[0],
    );
    assert.equal(followUp, 9, `${ctx} post-settle follow-up succeeds after lock release`);
  }

  // 4) qr/public-export.ts (copyPublicQrText) & qr/trusted-context.ts (trustedQrContext) with deterministic clock stub & safe global restoration!
  {
    const ctx = 'seed=0x0 tag=qr-export-ctx';
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    let releaseWrite = () => {};
    let pendingCopy;
    try {
      const written = [];
      let pendingGate = null;
      let shouldReject = false;
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          clipboard: {
            async writeText(text) {
              if (pendingGate) await pendingGate;
              if (shouldReject) throw new Error('CLIPBOARD_SECRET_ERR');
              written.push(text);
            },
          },
        },
      });
      const prefix = 'P2POFFRAMP:1:';
      const exactMaxText = `${prefix}${'a'.repeat(MAX_CANDIDATE_TEXT_CHARS - prefix.length)}`;
      assert.equal(exactMaxText.length, MAX_CANDIDATE_TEXT_CHARS, `${ctx} exact 4096-char text`);
      assert.deepEqual(await copyPublicQrText(exactMaxText), { ok: true }, `${ctx} exact 4096-char accepted`);
      assert.deepEqual(written, [exactMaxText], `${ctx} clipboard received exact 4096-char text`);

      // Exact 4097-char (+1 over limit) & non-P2POFFRAMP prefix -> INVALID_INPUT
      assert.deepEqual(await copyPublicQrText(`${exactMaxText}a`), { ok: false, code: 'INVALID_INPUT' }, `${ctx} exact 4097-char refused`);
      assert.deepEqual(await copyPublicQrText('https://evil.invalid/'), { ok: false, code: 'INVALID_INPUT' }, `${ctx} non-P2POFFRAMP prefix refused`);

      // Rejecting clipboard.writeText normalizes cleanly to UNAVAILABLE without leaking error message!
      shouldReject = true;
      assert.deepEqual(await copyPublicQrText(`${prefix}valid`), { ok: false, code: 'UNAVAILABLE' }, `${ctx} clipboard write rejection -> UNAVAILABLE`);
      shouldReject = false;

      // Concurrent copy -> BUSY!
      pendingGate = new Promise(r => { releaseWrite = r; });
      pendingCopy = copyPublicQrText(`${prefix}concurrent`);
      assert.deepEqual(await copyPublicQrText(`${prefix}second`), { ok: false, code: 'BUSY' }, `${ctx} concurrent copyPublicQrText -> BUSY`);
      releaseWrite();
      assert.deepEqual(await pendingCopy, { ok: true }, `${ctx} first copy completes`);
      pendingCopy = undefined;

      // Missing clipboard -> UNAVAILABLE!
      pendingGate = null;
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
      assert.deepEqual(await copyPublicQrText(`${prefix}missing`), { ok: false, code: 'UNAVAILABLE' }, `${ctx} missing clipboard -> UNAVAILABLE`);
    } finally {
      releaseWrite();
      await pendingCopy?.catch(() => {});
      if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
      else delete globalThis.navigator;
    }

    // trustedQrContext with deterministic stubbed Date.now(): non-shadowed WeakMap monotonic owner IDs, exact +60 vs +61 boundary, null trust ready, and null services!
    const prevDateNow = Date.now;
    try {
      const FIXED_SEC = 1_750_000_000;
      Date.now = () => FIXED_SEC * 1000;
      const svc1 = { selectionScope: () => 3 };
      const svc2 = { selectionScope: () => 3 }; // IDENTICAL selectionScope so WeakMap owner isolation is non-shadowed!
      const makeTrade = (expiresAt, ready = true) => ({
        getSnapshot: () => ({
          registry: ready
            ? { kind: 'ready', label: 'sepolia-testnet', trust: expiresAt === null ? null : { keyId: 'a'.repeat(64), sequence: 2, expiresAt } }
            : { kind: 'failed' },
          reviews: [
            { review: { network: { chainId: '11155111' } } },
            { review: { network: { chainId: '1' } } },
            { review: { network: { chainId: '11155111' } } },
          ],
        }),
      });

      const c1 = trustedQrContext(svc1, makeTrade(FIXED_SEC + 61));
      const c1Again = trustedQrContext(svc1, makeTrade(FIXED_SEC + 61));
      const c2 = trustedQrContext(svc2, makeTrade(FIXED_SEC + 61));
      const owner1 = Number(c1.scope.split(':')[0]);
      const owner2 = Number(c2.scope.split(':')[0]);
      assert.equal(c1.scope, c1Again.scope, `${ctx} same service gets stable WeakMap owner`);
      assert.notEqual(c1.scope, c2.scope, `${ctx} distinct services with identical selectionScope get distinct scopes`);
      assert.ok(owner2 > owner1 && owner1 >= 1, `${ctx} strictly monotonic WeakMap owner IDs (${owner1} < ${owner2})`);
      assert.deepEqual(c1.chains, ['evm:1', 'evm:11155111'], `${ctx} exact +61s trust yields sorted deduplicated chains`);
      assert.equal(c1.scope.includes('sepolia-testnet'), true, `${ctx} ready scope includes registry label`);
      assert.equal(c1.scope.includes('a'.repeat(64)), true, `${ctx} ready scope includes trust keyId`);
      assert.equal(Object.isFrozen(c1) && Object.isFrozen(c1.chains), true, `${ctx} trustedQrContext frozen`);

      // Exact +60s boundary (expiresAt === now + 60 -> NOT > now + 60) yields empty chains AND strips label/trust from scope!
      const cAt60 = trustedQrContext(svc1, makeTrade(FIXED_SEC + 60));
      assert.deepEqual(cAt60.chains, [], `${ctx} exact +60s boundary yields empty chains`);
      assert.equal(cAt60.scope, `${owner1}:3:ready::`, `${ctx} exact +60s strips label and trust from scope`);

      // ready with trust === null (e.g. non-pinned ready local registry) stays ready with label and empty trust suffix!
      const cNullTrust = trustedQrContext(svc1, makeTrade(null, true));
      assert.deepEqual(cNullTrust.chains, ['evm:1', 'evm:11155111'], `${ctx} ready with null trust preserves chains`);
      assert.equal(cNullTrust.scope, `${owner1}:3:ready:sepolia-testnet:`, `${ctx} ready null-trust scope format`);

      // null services -> leading 0:0: and failed registry -> empty chains!
      const cNullSvc = trustedQrContext(null, makeTrade(FIXED_SEC + 61));
      assert.equal(cNullSvc.scope.startsWith('0:0:ready:'), true, `${ctx} null services yields 0:0: prefix`);
      const cFailed = trustedQrContext(svc1, makeTrade(null, false));
      assert.deepEqual(cFailed.chains, [], `${ctx} failed registry yields empty chains`);
    } finally {
      Date.now = prevDateNow;
    }
  }
});

test('PBT: compatibility model/catalog/lookup, startup probe & admission gates, generic-app-link sanitization, and stateful screen-counts analytics', async () => {
  // 1) compatibility/model.ts: randomized capability permutations & connector/chain pairings, all 3 status lookups (supported/tested/unsupported), and enrollment security gates!
  {
    const rng = mulberry32(0x9a020001);
    const sourceCommit = randHex(rng, 40);
    const sourceSha256 = randHex(rng, 64);
    const expiresAt = 1_800_000_000;

    const makeEvidenceReport = ({
      browser = 'chrome',
      version = '130.0.1',
      os = 'linux',
      device = 'pixel-9',
      wallet = 'metamask',
      walletVersion = '12.1.0',
      connector = 'eip6963',
      chain = 'eip155:11155111',
      capabilities = [...REQUIRED_CAPABILITIES, 'evm-discovery'],
      testedAt = 1_750_000_000,
      result = 'pass',
      limitations = ['none-critical'],
      kind = 'physical-device',
      commit = sourceCommit,
      sha = sourceSha256,
    } = {}) => {
      const doc = {
        format: 'p2p-offramp/compatibility-evidence/v1',
        sourceCommit: commit,
        sourceSha256: sha,
        kind,
        record: { browser, version, os, device, wallet, walletVersion, connector, chain, capabilities, testedAt, result, limitations },
      };
      const bytes = utf8.encode(JSON.stringify(doc));
      return { doc, bytes, hash: sha256Hex(bytes) };
    };

    // Randomized 16-trial permutation & connector/chain pairing PBT for parseCompatibilityRecord & parseCompatibilityQuery!
    const validPairs = [
      { connector: 'none', wallet: 'none', walletVersion: 'none', chain: 'eip155:1', extraCap: null },
      { connector: 'eip1193', wallet: 'rabby', walletVersion: '0.92.1', chain: 'eip155:11155111', extraCap: 'evm-injected' },
      { connector: 'eip6963', wallet: 'metamask', walletVersion: '12.1.0', chain: 'eip155:31337', extraCap: 'evm-discovery' },
      { connector: 'solana-wallet', wallet: 'phantom', walletVersion: '24.8.0', chain: 'solana:localnet', extraCap: 'solana-wallet' },
    ];
    for (let i = 0; i < 16; i++) {
      const ctx = `seed=0x9a020001 tag=compat-parse iter=${i}`;
      const pair = validPairs[i % validPairs.length];
      const baseCaps = [...REQUIRED_CAPABILITIES, ...(pair.extraCap ? [pair.extraCap] : [])];
      const permCaps = shuffle(rng, baseCaps);
      const expectedSorted = [...baseCaps].sort(codeUnitCmp);
      const recIn = {
        browser: pick(rng, ['chrome', 'firefox', 'safari', 'edge']),
        version: `${randInt(rng, 100, 140)}.${randInt(rng, 0, 9)}.${randInt(rng, 0, 9)}`,
        os: 'linux',
        device: `dev-${i}`,
        wallet: pair.wallet,
        walletVersion: pair.walletVersion,
        connector: pair.connector,
        chain: pair.chain,
        capabilities: permCaps,
        testedAt: 1_750_000_000 + i,
        result: pick(rng, ['pass', 'fail', 'unsupported', 'not-run']),
        limitations: [],
      };
      const parsedRec = parseCompatibilityRecord(recIn);
      assert.deepEqual(parsedRec.capabilities, expectedSorted, `${ctx} record capabilities match canonical sort of input`);
      const qIn = {
        browser: recIn.browser,
        version: recIn.version,
        os: recIn.os,
        device: recIn.device,
        wallet: recIn.wallet,
        walletVersion: recIn.walletVersion,
        connector: recIn.connector,
        chain: recIn.chain,
        capabilities: shuffle(rng, baseCaps),
        sourceCommit,
        sourceSha256,
      };
      const parsedQ = parseCompatibilityQuery(qIn);
      assert.deepEqual(parsedQ.capabilities, expectedSorted, `${ctx} query capabilities match canonical sort of input`);
    }

    // Valid multi-status enrollment: supported, tested, AND unsupported — ALL THREE queried & verified!
    const rSup = makeEvidenceReport({ device: 'dev-a', capabilities: [...REQUIRED_CAPABILITIES, 'evm-discovery'].reverse() });
    const rTested = makeEvidenceReport({ device: 'dev-b', kind: 'automated', result: 'fail', connector: 'none', wallet: 'none', walletVersion: 'none', capabilities: [...REQUIRED_CAPABILITIES], limitations: ['automated-only'] });
    const rUnsup = makeEvidenceReport({ device: 'dev-c', kind: 'emulated-device', result: 'unsupported', connector: 'solana-wallet', chain: 'solana:localnet', capabilities: [...REQUIRED_CAPABILITIES, 'solana-wallet'], limitations: ['no-webcrypto'] });

    const pins = {
      sourceCommit,
      sourceSha256,
      expiresAt,
      entries: [
        { evidenceSha256: rSup.hash, status: 'supported' },
        { evidenceSha256: rTested.hash, status: 'tested' },
        { evidenceSha256: rUnsup.hash, status: 'unsupported' },
      ],
    };
    const catalog = await createCompatibilityCatalog(pins, [rSup.bytes, rTested.bytes, rUnsup.bytes]);
    assert.equal(Object.isFrozen(catalog), true, 'seed=0x9a020001 tag=compat-cat frozen');
    assert.equal(catalog.size, 3, 'seed=0x9a020001 tag=compat-cat size 3');

    const queryOf = (rep, overrideCaps) => {
      const q = { ...rep.doc.record, sourceCommit, sourceSha256 };
      if (overrideCaps) q.capabilities = overrideCaps;
      delete q.testedAt;
      delete q.result;
      delete q.limitations;
      return q;
    };

    const qSup = queryOf(rSup, [...REQUIRED_CAPABILITIES, 'evm-discovery']);
    assert.deepEqual(getCompatibility(qSup, catalog, 1_760_000_000), {
      status: 'supported',
      reason: 'matched-evidence',
      result: 'pass',
      testedAt: 1_750_000_000,
      evidenceKind: 'physical-device',
      evidenceSha256: rSup.hash,
      limitations: ['none-critical'],
      certified: false,
      economicActionsAllowed: false,
    }, 'seed=0x9a020001 tag=compat-hit supported exact view');

    assert.deepEqual(getCompatibility(queryOf(rTested), catalog, 1_760_000_000), {
      status: 'tested',
      reason: 'matched-evidence',
      result: 'fail',
      testedAt: 1_750_000_000,
      evidenceKind: 'automated',
      evidenceSha256: rTested.hash,
      limitations: ['automated-only'],
      certified: false,
      economicActionsAllowed: false,
    }, 'seed=0x9a020001 tag=compat-hit tested exact view');

    assert.deepEqual(getCompatibility(queryOf(rUnsup), catalog, 1_760_000_000), {
      status: 'unsupported',
      reason: 'matched-evidence',
      result: 'unsupported',
      testedAt: 1_750_000_000,
      evidenceKind: 'emulated-device',
      evidenceSha256: rUnsup.hash,
      limitations: ['no-webcrypto'],
      certified: false,
      economicActionsAllowed: false,
    }, 'seed=0x9a020001 tag=compat-hit unsupported exact view');

    // Exact time boundaries & exact-scope lookup guarantees:
    assert.equal(getCompatibility(qSup, catalog, 1_750_000_000 - 1).reason, 'evidence-not-current', 'seed=0x9a020001 tag=compat-time before testedAt');
    assert.equal(getCompatibility(qSup, catalog, expiresAt - 1).reason, 'matched-evidence', 'seed=0x9a020001 tag=compat-time expiresAt-1 valid');
    assert.equal(getCompatibility(qSup, catalog, expiresAt).reason, 'evidence-expired', 'seed=0x9a020001 tag=compat-time expiresAt expired');
    assert.equal(getCompatibility(qSup, { ...catalog }, 1_760_000_000).reason, 'untrusted-catalog', 'seed=0x9a020001 tag=compat-forged untrusted-catalog');
    assert.equal(getCompatibility(qSup, emptyCompatibilityCatalog, 1_760_000_000).reason, 'unmeasured-target', 'seed=0x9a020001 tag=compat-empty unmeasured-target');
    assert.equal(getCompatibility({ ...qSup, sourceCommit: '0'.repeat(40) }, catalog, 1_760_000_000).reason, 'source-mismatch', 'seed=0x9a020001 tag=compat-src source-mismatch');
    assert.equal(getCompatibility({ ...qSup, version: '130.0.2' }, catalog, 1_760_000_000).reason, 'unmeasured-target', 'seed=0x9a020001 tag=compat-exact no version wildcard');

    // Negative enrollment & parser checks:
    const ctxC = 'seed=0x9a020001 tag=compat-edges';
    const badAutoSup = makeEvidenceReport({ kind: 'automated' });
    await assertCompatRejects(() => createCompatibilityCatalog({ sourceCommit, sourceSha256, expiresAt, entries: [{ evidenceSha256: badAutoSup.hash, status: 'supported' }] }, [badAutoSup.bytes]), 'EVIDENCE_MISMATCH', `${ctxC} automated cannot enroll as supported`);
    const badMissingConnCap = makeEvidenceReport({ capabilities: [...REQUIRED_CAPABILITIES] });
    await assertCompatRejects(() => createCompatibilityCatalog({ sourceCommit, sourceSha256, expiresAt, entries: [{ evidenceSha256: badMissingConnCap.hash, status: 'supported' }] }, [badMissingConnCap.bytes]), 'EVIDENCE_MISMATCH', `${ctxC} supported missing connector cap refused`);
    const badExpiredTest = makeEvidenceReport({ testedAt: expiresAt });
    await assertCompatRejects(() => createCompatibilityCatalog({ sourceCommit, sourceSha256, expiresAt, entries: [{ evidenceSha256: badExpiredTest.hash, status: 'supported' }] }, [badExpiredTest.bytes]), 'EVIDENCE_MISMATCH', `${ctxC} testedAt >= expiresAt refused`);
    const badNotRun = makeEvidenceReport({ result: 'not-run' });
    await assertCompatRejects(() => createCompatibilityCatalog({ sourceCommit, sourceSha256, expiresAt, entries: [{ evidenceSha256: badNotRun.hash, status: 'tested' }] }, [badNotRun.bytes]), 'EVIDENCE_MISMATCH', `${ctxC} not-run cannot enroll`);
    const badUnsupPass = makeEvidenceReport({ result: 'pass' });
    await assertCompatRejects(() => createCompatibilityCatalog({ sourceCommit, sourceSha256, expiresAt, entries: [{ evidenceSha256: badUnsupPass.hash, status: 'unsupported' }] }, [badUnsupPass.bytes]), 'EVIDENCE_MISMATCH', `${ctxC} pass cannot enroll as unsupported`);
    assertCompatThrows(() => parseCompatibilityRecord({ ...rSup.doc.record, connector: 'solana-wallet', chain: 'eip155:1' }), 'INVALID_INPUT', `${ctxC} solana-wallet on eip155 refused`);
    assertCompatThrows(() => parseCompatibilityRecord({ ...rSup.doc.record, connector: 'eip6963', chain: 'solana:localnet' }), 'INVALID_INPUT', `${ctxC} eip6963 on solana refused`);
    assertCompatThrows(() => parseCompatibilityRecord({ ...rSup.doc.record, capabilities: ['webcrypto', 'webcrypto'] }), 'INVALID_INPUT', `${ctxC} duplicate capability refused`);
    assertCompatThrows(() => parseCompatibilityRecord({ ...rSup.doc.record, device: 'pixel\u202e9' }), 'INVALID_INPUT', `${ctxC} bidi override refused`);
    await assertCompatRejects(
      () => createCompatibilityCatalog({ sourceCommit, sourceSha256, expiresAt, entries: [{ evidenceSha256: 'a'.repeat(64), status: 'tested' }] }, [new Uint8Array(COMPATIBILITY_LIMITS.evidenceBytes + 1)]),
      'LIMIT_EXCEEDED',
      `${ctxC} > 64KiB evidence bytes refused`,
    );
  }

  // 2) compatibility/probe.ts & compatibility/startup.ts: exhaustive 192-case matrix with exact per-key required/optional/missing checks + defense-in-depth synthetic mismatch snapshots!
  {
    const ctx = 'seed=0x0 tag=compat-probe';
    const allKeys = [...REQUIRED_CAPABILITIES, ...OPTIONAL_CAPABILITIES];
    for (let mask = 0; mask < 64; mask++) {
      for (const storageAccess of ['unverified', 'available', 'unavailable']) {
        const ports = {};
        const expectedReq = {};
        for (let b = 0; b < REQUIRED_CAPABILITIES.length; b++) {
          const key = REQUIRED_CAPABILITIES[b];
          const present = ((mask >> b) & 1) === 1;
          if (present) {
            ports[key] = () => true;
            expectedReq[key] = 'present';
          } else if (mask % 3 === 0) {
            ports[key] = () => { throw new Error('boom'); };
            expectedReq[key] = 'unavailable';
          } else {
            ports[key] = () => false;
            expectedReq[key] = 'missing';
          }
        }
        if (storageAccess === 'unavailable') expectedReq.indexeddb = 'unavailable';
        const expectedOpt = {};
        for (let o = 0; o < OPTIONAL_CAPABILITIES.length; o++) {
          const key = OPTIONAL_CAPABILITIES[o];
          const mode = (mask + o) % 3;
          if (mode === 0) {
            ports[key] = () => true;
            expectedOpt[key] = 'present';
          } else if (mode === 1) {
            ports[key] = () => false;
            expectedOpt[key] = 'missing';
          } else {
            ports[key] = () => { throw new Error('opt-err'); };
            expectedOpt[key] = 'unavailable';
          }
        }

        const snap = probeStartupCapabilities(ports, storageAccess);
        assert.equal(snap.certified, false, `${ctx} mask=${mask} never certified`);
        assert.equal(snap.economicActionsAllowed, false, `${ctx} mask=${mask} never allows economic actions`);
        assert.equal(snap.compatibilityStatus, 'untested', `${ctx} mask=${mask} always untested`);
        for (const key of REQUIRED_CAPABILITIES) {
          assert.equal(snap.required[key], expectedReq[key], `${ctx} mask=${mask} storage=${storageAccess} req.${key}`);
        }
        for (const key of OPTIONAL_CAPABILITIES) {
          assert.equal(snap.optional[key], expectedOpt[key], `${ctx} mask=${mask} storage=${storageAccess} opt.${key}`);
        }
        const expectedMissing = REQUIRED_CAPABILITIES.filter(k => expectedReq[k] !== 'present');
        const expectCandidate = expectedMissing.length === 0;
        assert.equal(snap.mode, expectCandidate ? 'runtime-candidate' : 'read-only', `${ctx} mask=${mask} storage=${storageAccess} mode`);
        assert.equal(snap.limitations.includes('storage-access-not-tested'), storageAccess === 'unverified', `${ctx} storage-access limitation`);

        const status = requiredApiStatus(snap);
        assert.equal(status.eligible, expectCandidate, `${ctx} requiredApiStatus eligible parity`);
        assert.deepEqual(status.missing, expectedMissing, `${ctx} requiredApiStatus missing exact list`);
        let initCalls = 0;
        const res = await startWithRequiredApis(snap, async () => { initCalls++; return { ok: true, value: 'started' }; });
        if (expectCandidate) {
          assert.deepEqual(res, { ok: true, value: 'started' }, `${ctx} eligible invokes initialize`);
          assert.equal(initCalls, 1, `${ctx} initialize called once`);
        } else {
          assert.equal(res.ok, false, `${ctx} ineligible refused`);
          assert.equal(res.error.code, 'UNSUPPORTED_ENVIRONMENT', `${ctx} UNSUPPORTED_ENVIRONMENT`);
          assert.equal(initCalls, 0, `${ctx} initialize NEVER called when ineligible`);
        }
      }
    }

    // Independent defense-in-depth checks directly on startup.ts (bypassing probe.ts normalization!):
    const allPresentReq = Object.fromEntries(REQUIRED_CAPABILITIES.map(k => [k, 'present']));
    const synthBadStorage = { mode: 'runtime-candidate', storageAccess: 'unavailable', required: allPresentReq };
    assert.deepEqual(requiredApiStatus(synthBadStorage), { eligible: false, missing: ['indexeddb'] }, `${ctx} synthetic unavailable storage with present indexeddb refused`);
    let synthCalls = 0;
    const synthRes1 = await startWithRequiredApis(synthBadStorage, async () => { synthCalls++; return { ok: true, value: 1 }; });
    assert.equal(synthRes1.ok === false && synthRes1.error.code === 'UNSUPPORTED_ENVIRONMENT', true, `${ctx} synthetic bad storage start refused`);

    const synthReadOnlyMode = { mode: 'read-only', storageAccess: 'available', required: allPresentReq };
    assert.deepEqual(requiredApiStatus(synthReadOnlyMode), { eligible: false, missing: [] }, `${ctx} synthetic read-only mode with all present refused`);
    const synthRes2 = await startWithRequiredApis(synthReadOnlyMode, async () => { synthCalls++; return { ok: true, value: 1 }; });
    assert.equal(synthRes2.ok === false && synthRes2.error.code === 'UNSUPPORTED_ENVIRONMENT', true, `${ctx} synthetic read-only mode start refused`);

    const validSnap = probeStartupCapabilities(Object.fromEntries(allKeys.map(k => [k, () => true])), 'available');
    const inheritedSnap = Object.create(validSnap);
    assert.equal(requiredApiStatus(inheritedSnap).eligible, false, `${ctx} prototype-inherited snapshot refused`);
    const synthRes3 = await startWithRequiredApis(inheritedSnap, async () => { synthCalls++; return { ok: true, value: 1 }; });
    assert.equal(synthRes3.ok === false && synthRes3.error.code === 'UNSUPPORTED_ENVIRONMENT', true, `${ctx} inherited snapshot start refused`);
    assert.equal(synthCalls, 0, `${ctx} zero initialize calls across all synthetic mismatches`);

    // Hostile getter snapshot MUST fail closed in requiredApiStatus without executing getter!
    let snapGetterHits = 0;
    const hostileSnap = { mode: 'runtime-candidate', storageAccess: 'available' };
    Object.defineProperty(hostileSnap, 'required', { enumerable: true, get() { snapGetterHits++; return allPresentReq; } });
    assert.equal(requiredApiStatus(hostileSnap).eligible, false, `${ctx} hostile snapshot getter ineligible`);
    assert.equal(snapGetterHits, 0, `${ctx} hostile snapshot getter never invoked`);

    const validPorts = Object.fromEntries(allKeys.map(k => [k, () => true]));
    assertCompatThrows(() => probeStartupCapabilities(validPorts, 'invalid'), 'INVALID_INPUT', `${ctx} bad storageAccess`);
    assertCompatThrows(() => probeStartupCapabilities({ ...validPorts, extra: () => true }), 'INVALID_INPUT', `${ctx} extra port key`);
  }

  // 3) sharing/generic-app-link.ts: randomized canonical https + loopback http asset/main URLs & non-shadowed canonical refusals!
  {
    const rng = mulberry32(0x9a020003);
    for (let i = 0; i < 30; i++) {
      const ctx = `seed=0x9a020003 tag=sharing-link iter=${i}`;
      const isHttps = i % 3 !== 0;
      const host = isHttps ? `app-${i}.example.org` : pick(rng, ['localhost', '127.0.0.1', '[::1]']);
      const portPart = rng() < 0.5 ? `:${randInt(rng, 1024, 65535)}` : '';
      const prefix = rng() < 0.5 ? '/' : `/sub-${randHex(rng, 4)}/app/`;
      const suffix = i % 2 === 0 ? `assets/index-${randHex(rng, 8)}.js` : 'src/main.tsx';
      const origin = `${isHttps ? 'https' : 'http'}://${host}${portPart}`;
      const entry = `${origin}${prefix}${suffix}`;
      assert.equal(deriveGenericAppLink(entry), `${origin}${prefix}`, `${ctx} valid entry -> exact app root`);
    }

    // Prove canonical URLs pass `new URL(u).href === u` so IPv4-mapped IPv6 (L10), encoded bidi override (L18), and double-encoded %252e%252e (L18) are non-shadowed!
    const ctxL = 'seed=0x0 tag=sharing-link-edges';
    const canonicalRefused = [
      ['ipv4-mapped-ipv6', 'https://[::ffff:7f00:1]/src/main.tsx'],
      ['encoded-bidi-override', 'https://example.org/a%E2%80%AEb/src/main.tsx'],
      ['double-encoded-dotdot', 'https://example.org/%252e%252e/src/main.tsx'],
      ['encoded-slash', 'https://example.org/a%2fb/src/main.tsx'],
      ['non-loopback-http', 'http://example.org/src/main.tsx'],
      ['non-entry-asset', 'https://example.org/assets/other-1234.js'],
    ];
    for (const [label, u] of canonicalRefused) {
      assert.equal(new URL(u).href, u, `${ctxL} ${label} is canonical URL (non-shadowed past entry.href check)`);
      assert.equal(deriveGenericAppLink(u), null, `${ctxL} ${label} refused`);
    }
    for (const bad of [
      null,
      42,
      'https://user:pass@example.org/src/main.tsx',
      'https://example.org:0/src/main.tsx',
      'https://example.org:443/src/main.tsx',
      'https://example.org/src/main.tsx?q=1',
      'https://example.org/src/main.tsx#h',
      'https://example.org/a/../src/main.tsx',
      `https://example.org/${'a'.repeat(4090)}/src/main.tsx`,
    ]) {
      assert.equal(deriveGenericAppLink(bad), null, `${ctxL} refused=${String(bad).slice(0, 60)}`);
    }
  }

  // 4) analytics/screen-counts.ts: 60-step seeded stateful campaign + consecutive preview revocation + MAX_SUBSCRIBERS + non-vacuous Pass-2 reentrant catch-up & mutator exclusion!
  {
    const rng = mulberry32(0x9a020004);
    const ctx = 'seed=0x9a020004 tag=analytics-counts';
    const pair = createScreenCounts();
    const { controller, observer } = pair;
    assert.equal(Object.isFrozen(pair) && Object.isFrozen(controller) && Object.isFrozen(observer), true, `${ctx} frozen facade`);
    assert.equal('commit' in controller || 'retire' in controller, false, `${ctx} controller lacks observer authority`);

    const zero = () => ({ home: 0, offers: 0, trade: 0, recovery: 0, settings: 0 });
    const model = { enabled: false, foreground: false, category: null, counts: zero(), hasPreview: false };
    let lastPreview = null;
    let notifications = 0;
    const unsub = controller.subscribe(() => { notifications++; });
    let exportOk = 0;
    let supersededPreviewChecks = 0;
    let countInc = 0;

    for (let step = 0; step < 120; step++) {
      const sctx = `${ctx} step=${step}`;
      const op = randInt(rng, 0, 5);
      if (op === 0) {
        controller.optIn();
        if (!model.enabled) {
          model.enabled = true;
          if (model.foreground && model.category !== null) {
            model.counts[model.category]++;
            model.hasPreview = false;
            countInc++;
          }
        }
      } else if (op === 1) {
        controller.optOut();
        model.enabled = false;
        model.counts = zero();
        model.hasPreview = false;
      } else if (op === 2) {
        controller.clear();
        model.enabled = false;
        model.counts = zero();
        model.hasPreview = false;
      } else if (op === 3) {
        const nextCat = rng() < 0.15 ? null : pick(rng, SCREEN_CATEGORIES);
        const visible = rng() < 0.75;
        observer.commit(nextCat, visible);
        const entry = visible && (!model.foreground || nextCat !== model.category);
        model.category = nextCat;
        model.foreground = visible;
        if (model.enabled && entry && nextCat !== null) {
          model.counts[nextCat]++;
          model.hasPreview = false;
          countInc++;
        } else if (!visible && model.hasPreview) {
          model.hasPreview = false;
        }
      } else {
        const hadActivePreview = model.hasPreview;
        const priorPreview = lastPreview;
        const prev = controller.reviewExport();
        if (model.enabled && model.foreground) {
          assert.notEqual(prev, null, `${sctx} reviewExport issued`);
          assert.equal(Object.isFrozen(prev), true, `${sctx} preview frozen`);
          // Issuing a fresh preview while a previous preview was ACTIVE MUST immediately revoke the active prior preview!
          if (hadActivePreview && priorPreview !== null) {
            assert.notEqual(prev, priorPreview, `${sctx} fresh preview distinct from active prior`);
            assert.equal(controller.confirmExport(priorPreview), null, `${sctx} active prior preview revoked by consecutive reviewExport`);
            supersededPreviewChecks++;
          }
          model.hasPreview = true;
          lastPreview = prev;
          let getterHits = 0;
          const forged = {};
          Object.defineProperty(forged, 'text', { enumerable: true, get() { getterHits++; return prev.text; } });
          assert.equal(controller.confirmExport({ ...prev }), null, `${sctx} cloned preview refused`);
          assert.equal(controller.confirmExport(forged), null, `${sctx} forged preview refused`);
          assert.equal(getterHits, 0, `${sctx} confirmExport reads zero foreign getters`);
          assert.equal(controller.confirmExport(prev), prev.text, `${sctx} exact preview identity confirms`);
          assert.deepEqual(JSON.parse(prev.text), { format: 'p2p-offramp/local-screen-counts/v1', counts: model.counts }, `${sctx} exact export JSON`);
          exportOk++;
        } else {
          assert.equal(prev, null, `${sctx} reviewExport null when disabled/background`);
        }
      }
      const snap = controller.getSnapshot();
      assert.equal(snap.enabled, model.enabled, `${sctx} enabled parity`);
      assert.equal(snap.retired, false, `${sctx} not retired`);
      assert.deepEqual(snap.counts, model.counts, `${sctx} counts parity`);
      assert.equal(snap.preview !== null, model.hasPreview, `${sctx} preview presence parity`);
      if (!model.hasPreview && lastPreview !== null) {
        assert.equal(controller.confirmExport(lastPreview), null, `${sctx} revoked preview cannot confirm`);
      }
    }
    unsub();
    assert.ok(
      countInc >= 5 && exportOk >= 4 && notifications >= 10 && supersededPreviewChecks >= 2,
      `${ctx} coverage inc=${countInc} exp=${exportOk} notif=${notifications} activeSup=${supersededPreviewChecks}`,
    );

    // Deterministic back-to-back active preview supersession check:
    observer.commit('home', true);
    controller.optIn();
    const activeP1 = controller.reviewExport();
    assert.notEqual(activeP1, null, `${ctx} activeP1 issued`);
    assert.equal(controller.confirmExport(activeP1), activeP1.text, `${ctx} activeP1 valid before supersession`);
    const activeP2 = controller.reviewExport();
    assert.notEqual(activeP2, null, `${ctx} activeP2 issued`);
    assert.notEqual(activeP1, activeP2, `${ctx} activeP2 distinct object`);
    assert.equal(controller.confirmExport(activeP1), null, `${ctx} activeP1 revoked immediately by activeP2`);
    assert.equal(controller.confirmExport(activeP2), activeP2.text, `${ctx} activeP2 confirms cleanly`);

    // Subscriber ceiling (16 max)!
    const { controller: c2, observer: o2 } = createScreenCounts();
    let activeCount = 0;
    for (let k = 0; k < 20; k++) {
      c2.subscribe(() => { activeCount++; });
    }
    o2.commit('home', true);
    c2.optIn();
    assert.equal(activeCount, 16, `${ctx} exact MAX_SUBSCRIBERS=16 enforced`);

    // Non-vacuous Pass-2 catch-up & mutator exclusion: subscribe STABLE READER BEFORE MUTATOR!
    // Pass 1 delivers { enabled: true, retired: false } to stable reader, then mutator calls o3.retire();
    // Pass 2 MUST deliver { enabled: false, retired: true } to the earlier stable reader AND exclude the mutator (mutatorRuns === 1)!
    const { controller: c3, observer: o3 } = createScreenCounts();
    const stableObserved = [];
    let mutatorRuns = 0;
    c3.subscribe(() => {
      const s = c3.getSnapshot();
      stableObserved.push({ enabled: s.enabled, retired: s.retired });
    });
    c3.subscribe(() => {
      mutatorRuns++;
      if (c3.getSnapshot().enabled) o3.retire();
    });
    o3.commit('offers', true);
    c3.optIn();
    assert.deepEqual(
      stableObserved,
      [
        { enabled: true, retired: false },
        { enabled: false, retired: true },
      ],
      `${ctx} earlier stable listener receives both Pass-1 enabled AND Pass-2 retired catch-up`,
    );
    assert.equal(mutatorRuns, 1, `${ctx} reentrant mutator excluded from Pass 2`);
    assert.equal(c3.getSnapshot().retired, true, `${ctx} permanently retired`);

    // Post-retire operations emit ZERO further notifications and keep enabled=false!
    c3.optIn();
    o3.commit('trade', true);
    assert.equal(stableObserved.length, 2, `${ctx} zero notifications after retire cleared listeners`);
    assert.equal(c3.getSnapshot().enabled, false, `${ctx} optIn is permanent no-op after retire`);
  }
});
