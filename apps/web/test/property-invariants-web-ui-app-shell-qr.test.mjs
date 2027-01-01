import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createHash, webcrypto } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'vite';

import { createQrEnvelope, encodeQrText, decodeQrText } from '../../../packages/qr/index.ts';
import { INPUTS, deps as qrDeps, context as qrContext, encodeDeps as qrEncodeDeps } from '../../../packages/qr/test/helpers.mjs';
import { MAX_BACKUP_BYTES } from '../../../packages/schemas/index.ts';
import { QrSymbol } from '../src/qr/display.tsx';
import { QrPanel, QrReviewDetails } from '../src/ui/QrPanel.tsx';
import { qrMessages as q } from '../src/ui/qr-messages.ts';
import { Home, Recovery, Settings, UnavailablePage, LocaleSelector, pageTitle } from '../src/ui/Pages.tsx';
import { OffersPage, TradePage } from '../src/ui/trade/TradePages.tsx';
import { tradePageMessages as tp, tradeMessages as tm } from '../src/ui/trade/trade-messages.ts';
import { LocalBackupVerification } from '../src/ui/LocalBackupVerification.tsx';
import { messages as m } from '../src/ui/messages.ts';
import { errorMessage } from '../src/ui/routes.ts';
import { englishGroup } from '../src/ui/locale/en.ts';

const vaultBackupFixture = JSON.parse(await readFile(new URL('../../../packages/storage/test/fixtures/vault-python-v1.json', import.meta.url), 'utf8'));
function makeValidBackupBytes(revision = 0) {
  const envelope = structuredClone(vaultBackupFixture.envelope);
  envelope.revision = revision;
  const payload = {
    format: 'p2p-offramp-backup',
    version: 1,
    envelope,
    checksum: createHash('sha256').update(JSON.stringify(envelope)).digest('hex'),
  };
  return Array.from(new TextEncoder().encode(JSON.stringify(payload)));
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = Math.imul(state ^ (state >>> 15), 1 | state);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function randHex(rng, len) {
  const chars = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < len; i++) out += chars[Math.floor(rng() * 16)];
  return out;
}

const render = (component, props) => renderToStaticMarkup(createElement(component, props));
const htmlText = s => renderToStaticMarkup(createElement('span', null, s)).slice(6, -7);

function withTimeout(promise, label, ms = 5000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// --- Reusable Vite + VM path-keyed child-reconciling hook harness ---
const localPath = rel => fileURLToPath(new URL(rel, import.meta.url));
const FRAGMENT = Symbol.for('pbt.app.shell.fragment');

async function compileUiModule(relPath, bundleName) {
  const entry = localPath(relPath);
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [{
      name: `pbt-app-shell-${bundleName}`,
      enforce: 'pre',
      resolveId(id) {
        if (id === 'react' || id === 'react/jsx-runtime') return `\0pbt-as-${id}`;
      },
      load(id) {
        if (id === '\0pbt-as-react') {
          return `export const Fragment = Symbol.for('pbt.app.shell.fragment');\n` + ['useCallback', 'useEffect', 'useLayoutEffect', 'useMemo', 'useRef', 'useState', 'useSyncExternalStore', 'useId']
            .map(n => `export const ${n} = (...args) => globalThis.__hooks.${n}(...args);`).join('\n');
        }
        if (id === '\0pbt-as-react/jsx-runtime') {
          return `export const Fragment = Symbol.for('pbt.app.shell.fragment');
export const jsx = (type, props, key) => ({ $$el: true, type, props: props ?? {}, key: key ?? null });
export const jsxs = jsx;`;
        }
      },
    }],
    build: { write: false, minify: false, lib: { entry, formats: ['iife'], name: bundleName } },
  });
  const output = Array.isArray(result) ? result[0].output : result.output;
  const entryChunk = output.find(item => item.type === 'chunk' && item.isEntry);
  assert.ok(entryChunk, `seed=0x0 tag=ui-harness ${bundleName}: entry bundle chunk present`);
  return entryChunk.code;
}

const [
  pagesCode,
  appCode,
  tradePagesCode,
  qrPanelCode,
  localBackupVerifyCode,
] = await Promise.all([
  compileUiModule('../src/ui/Pages.tsx', 'PagesBundle'),
  compileUiModule('../src/ui/App.tsx', 'AppBundle'),
  compileUiModule('../src/ui/trade/TradePages.tsx', 'TradePagesBundle'),
  compileUiModule('../src/ui/QrPanel.tsx', 'QrPanelBundle'),
  compileUiModule('../src/ui/LocalBackupVerification.tsx', 'LocalBackupVerifyBundle'),
]);

const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

function findNodes(node, pred) {
  if (!node) return [];
  if (Array.isArray(node)) return Array.from(node).flatMap(child => findNodes(child, pred));
  if (typeof node !== 'object') return [];
  return [...(pred(node) ? [node] : []), ...findNodes(node.props?.children, pred)];
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (Array.isArray(node)) return Array.from(node).map(textOf).join('');
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return node.props ? textOf(node.props.children) : '';
}

function createHookHost(code, bundleName, extraEnv = {}) {
  const handles = [];
  const env = {
    AbortController, AbortSignal, EventTarget, Blob, URL, TextEncoder, TextDecoder, atob, btoa, performance,
    crypto: {
      getRandomValues: arr => webcrypto.getRandomValues(arr),
      subtle: {
        async digest(alg, data) {
          const buf = await webcrypto.subtle.digest(alg, data);
          return env.__vmArrayBuffer(new Uint8Array(buf));
        },
      },
    },
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    document: {
      title: '',
      documentElement: { lang: '', dir: '' },
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
      getElementById: () => null,
      body: { append() {} },
      createElement: () => ({ href: '', download: '', rel: '', click() {}, remove() {} }),
    },
    window: {
      location: { hash: '#/home' },
      addEventListener() {},
      removeEventListener() {},
      setTimeout, clearTimeout, setInterval, clearInterval,
    },
    navigator: { onLine: true },
    ...extraEnv,
    __hooks: null,
  };
  runInNewContext(
    `globalThis.HTMLInputElement = class HTMLInputElement { constructor(v = '') { this.value = v; this.focused = 0; } focus() { this.focused++; } };\n` +
    `if (typeof globalThis.__nowFn === 'function') { Date.now = () => globalThis.__nowFn(); }\n` +
    `${code}\n;globalThis.__vmJsonParse = JSON.parse;\nglobalThis.__vmArrayBuffer = arr => new Uint8Array(arr).buffer;\nglobalThis.__vmZeroBuffer = len => new ArrayBuffer(len);\n` +
    `globalThis.__vmDeferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); promise.catch(() => {}); return { promise, resolve, reject }; };`,
    env,
  );
  const exportsObj = env[bundleName];
  const vmValue = value => env.__vmJsonParse(JSON.stringify(value));
  const vmArrayBuffer = arr => env.__vmArrayBuffer(arr);
  const vmZeroBuffer = len => env.__vmZeroBuffer(len);
  const vmDeferred = () => env.__vmDeferred();

  function mount(exportName, initialProps, options = {}) {
    const rootComp = exportsObj[exportName];
    const compInstances = new Map();
    const waiters = new Set();
    let currentInst = null;
    let dirty = true;
    let mounted = true;
    let rendering = false;
    let notifying = false;
    let props = initialProps;
    let tree = null;
    const mountId = handles.length + 1;
    const attachRef = options.attachRef ?? null;

    const notifyWaiters = () => {
      if (rendering || notifying) return;
      notifying = true;
      try {
        for (const w of [...waiters]) w();
      } finally {
        notifying = false;
      }
    };

    const runCleanupOnce = eff => {
      if (eff?.stop) {
        const stop = eff.stop;
        eff.stop = undefined;
        stop();
      }
    };

    const unmountComp = inst => {
      compInstances.delete(inst.path);
      inst.active = false;
      for (const eff of inst.effects) runCleanupOnce(eff);
    };

    const hooks = {
      useState(init) {
        const inst = currentInst;
        const at = inst.stateAt++;
        if (!(at in inst.states)) inst.states[at] = typeof init === 'function' ? init() : init;
        return [inst.states[at], val => {
          if (!mounted || !inst.active) return;
          const next = typeof val === 'function' ? val(inst.states[at]) : val;
          if (!Object.is(next, inst.states[at])) {
            inst.states[at] = next;
            dirty = true;
            notifyWaiters();
          }
        }];
      },
      useRef(init) {
        const inst = currentInst;
        const at = inst.refAt++;
        if (!(at in inst.refs)) inst.refs[at] = { current: init };
        return inst.refs[at];
      },
      useMemo(factory, deps) {
        const inst = currentInst;
        const at = inst.memoAt++;
        const prev = inst.memos[at];
        if (!prev || !sameDeps(prev.deps, deps)) {
          inst.memos[at] = { value: factory(), deps };
        }
        return inst.memos[at].value;
      },
      useCallback(fn, deps) {
        return hooks.useMemo(() => fn, deps);
      },
      useId() {
        const inst = currentInst;
        const at = inst.idAt++;
        if (!(at in inst.ids)) inst.ids[at] = `pbt-as-id-${mountId}-${inst.path}-${at}`;
        return inst.ids[at];
      },
      useLayoutEffect(cb, deps) {
        const inst = currentInst;
        const at = inst.effectAt++;
        const prev = inst.effects[at];
        if (!prev || !sameDeps(prev.deps, deps)) {
          inst.effects[at] = { cb, deps, pending: true, stop: prev?.stop };
        }
      },
      useEffect(cb, deps) {
        hooks.useLayoutEffect(cb, deps);
      },
      useSyncExternalStore(sub, get) {
        const inst = currentInst;
        hooks.useLayoutEffect(() => sub(() => {
          if (mounted && inst.active) {
            dirty = true;
            notifyWaiters();
          }
        }), [sub]);
        return get();
      },
    };

    function renderNode(el, path, visited) {
      if (el === null || el === undefined || typeof el === 'boolean') return null;
      if (Array.isArray(el)) return el.map((child, idx) => renderNode(child, `${path}[${idx}]`, visited));
      if (typeof el !== 'object') return String(el);
      if (el.type === FRAGMENT) return renderNode(el.props.children, `${path}/F`, visited);
      if (typeof el.type === 'function') {
        const key = `${path}:${el.type.name || 'fn'}${el.key !== null && el.key !== undefined ? `#${el.key}` : ''}`;
        let inst = compInstances.get(key);
        if (inst && inst.type !== el.type) {
          unmountComp(inst);
          inst = undefined;
        }
        if (!inst) {
          inst = {
            path: key,
            type: el.type,
            active: true,
            states: [],
            refs: [],
            memos: [],
            effects: [],
            ids: [],
            stateAt: 0,
            refAt: 0,
            memoAt: 0,
            effectAt: 0,
            idAt: 0,
          };
          compInstances.set(key, inst);
        }
        visited.add(key);
        inst.stateAt = inst.refAt = inst.memoAt = inst.effectAt = inst.idAt = 0;
        const prev = currentInst;
        currentInst = inst;
        let out;
        try {
          out = el.type(el.props);
        } finally {
          currentInst = prev;
        }
        return renderNode(out, key, visited);
      }
      if (el.props?.ref && attachRef) {
        const target = attachRef(el);
        if (target !== undefined) el.props.ref.current = target;
      }
      return {
        type: el.type,
        props: { ...el.props, children: renderNode(el.props?.children, `${path}/${el.type}`, visited) },
      };
    }

    const renderNow = () => {
      if (!mounted || rendering) return tree;
      rendering = true;
      try {
        for (let pass = 0; pass < 16 && dirty && mounted; pass++) {
          dirty = false;
          const visited = new Set();
          env.__hooks = hooks;
          tree = renderNode({ $$el: true, type: rootComp, props, key: null }, 'root', visited);
          for (const [key, inst] of [...compInstances.entries()]) {
            if (!visited.has(key)) unmountComp(inst);
          }
          for (const inst of [...compInstances.values()]) {
            for (const eff of inst.effects) {
              if (eff && eff.pending && inst.active) {
                eff.pending = false;
                runCleanupOnce(eff);
                eff.stop = eff.cb();
              }
            }
          }
        }
        if (mounted) {
          assert.equal(dirty, false, `seed=0x0 tag=ui-harness ${exportName}: render failed to settle after 16 passes`);
        }
      } finally {
        rendering = false;
      }
      notifyWaiters();
      return tree;
    };

    const handle = {
      get tree() { return tree; },
      flush() { return renderNow(); },
      markDirty() {
        dirty = true;
        return renderNow();
      },
      rerender(nextProps) {
        props = nextProps;
        dirty = true;
        return renderNow();
      },
      async waitFor(predicate, label = 'hook state') {
        if (dirty) renderNow();
        if (predicate(tree)) return tree;
        const gate = Promise.withResolvers();
        const check = () => {
          if (dirty) renderNow();
          if (predicate(tree)) gate.resolve(tree);
        };
        waiters.add(check);
        const timer = setTimeout(() => gate.reject(new Error(`Timed out waiting for ${label}`)), 5000);
        try {
          return await gate.promise;
        } finally {
          clearTimeout(timer);
          waiters.delete(check);
        }
      },
      unmount() {
        if (!mounted) return;
        mounted = false;
        for (const inst of [...compInstances.values()]) unmountComp(inst);
        notifyWaiters();
      },
    };
    handles.push(handle);
    renderNow();
    return handle;
  }

  return {
    env,
    vmValue,
    vmArrayBuffer,
    vmZeroBuffer,
    vmDeferred,
    mount,
    disposeAll() { for (const h of handles) h.unmount(); },
  };
}

function makeReviewedEvmTerms(rng, overrides = {}) {
  return {
    network: { id: 'local-evm', chainId: '31337', environment: 'local' },
    deployment: { id: 'escrow-local-v1', address: `0x${randHex(rng, 40)}`, protocolVersion: 1 },
    asset: { id: 'native', kind: 'native', address: null, decimals: 18 },
    orderId: randHex(rng, 64),
    revision: '1',
    sellerNonce: randHex(rng, 64),
    seller: `0x${randHex(rng, 40)}`,
    buyer: `0x${randHex(rng, 40)}`,
    amountBaseUnits: '1000000000000000000',
    acceptBeforeSeconds: '1900000900',
    escrowExpirySeconds: '1900086400',
    agreement: {
      fiatCurrency: 'USD',
      fiatMinorUnits: '5000',
      fiatScale: 2,
      paymentInstructions: `Synthetic ref ${randHex(rng, 8)}`,
      capabilities: [],
    },
    privateAgreementSha256: randHex(rng, 64),
    capabilitiesSha256: randHex(rng, 64),
    unsupportedCapabilities: [],
    ...overrides,
  };
}

test('PBT: QrSymbol exact SVG run-length geometry & quiet zone + QrReviewDetails full type/signature/expiry/origin/warning invariants', async () => {
  const SEED = 0x10110001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-qr-symbol-details`;

  // 1. QrSymbol: empty, full, checkerboard, and seeded random bitmaps across sizes 21/25/29
  const matrixCases = [
    { name: 'all-zero-21', size: 21, rows: Array.from({ length: 21 }, () => '0'.repeat(21)) },
    { name: 'all-one-21', size: 21, rows: Array.from({ length: 21 }, () => '1'.repeat(21)) },
    {
      name: 'checker-25',
      size: 25,
      rows: Array.from({ length: 25 }, (_, y) => Array.from({ length: 25 }, (__, x) => ((x + y) % 2 === 0 ? '1' : '0')).join('')),
    },
    ...Array.from({ length: 6 }, (_, i) => {
      const size = [21, 25, 29][i % 3];
      return {
        name: `rand-${i}`,
        size,
        rows: Array.from({ length: size }, () => Array.from({ length: size }, () => (rng() > 0.5 ? '1' : '0')).join('')),
      };
    }),
  ];

  for (const mat of matrixCases) {
    const label = `QR <script>"&${mat.name}`;
    const html = render(QrSymbol, { matrix: { size: mat.size, rows: mat.rows }, label });
    const fullSize = mat.size + 8;
    assert.ok(html.includes(`viewBox="0 0 ${fullSize} ${fullSize}"`), `${tag} ${mat.name}: exact 4-module quiet zone viewBox`);
    assert.ok(html.includes(`<rect x="0" y="0" width="${fullSize}" height="${fullSize}" fill="#ffffff"></rect>`), `${tag} ${mat.name}: white background rect`);
    assert.ok(html.includes(`aria-label="${htmlText(label)}"`), `${tag} ${mat.name}: escaped aria-label`);
    assert.equal(html.includes('<script>'), false, `${tag} ${mat.name}: zero script tags`);

    // Independent oracle: reconstruct bitmap from emitted SVG path M{x} {y}h{w}v1h-{w}z segments!
    const pathMatch = /<path d="([^"]*)" fill="#000000"><\/path>/.exec(html);
    assert.ok(pathMatch, `${tag} ${mat.name}: black foreground path emitted`);
    const grid = Array.from({ length: mat.size }, () => Array(mat.size).fill('0'));
    const segs = [...pathMatch[1].matchAll(/M(\d+) (\d+)h(\d+)v1h-(\d+)z/g)];
    let parsedLen = 0;
    for (const seg of segs) {
      parsedLen += seg[0].length;
      const sx = Number(seg[1]) - 4;
      const sy = Number(seg[2]) - 4;
      const w = Number(seg[3]);
      assert.equal(w, Number(seg[4]), `${tag} ${mat.name}: symmetric horizontal close`);
      assert.ok(sx >= 0 && sy >= 0 && sx + w <= mat.size && sy < mat.size, `${tag} ${mat.name}: segment strictly inside quiet zone`);
      for (let x = sx; x < sx + w; x++) {
        assert.equal(grid[sy][x], '0', `${tag} ${mat.name}: no overlapping run segments`);
        grid[sy][x] = '1';
      }
    }
    assert.equal(parsedLen, pathMatch[1].length, `${tag} ${mat.name}: entire path string consists exclusively of canonical segments`);
    assert.deepEqual(grid.map(r => r.join('')), mat.rows, `${tag} ${mat.name}: reconstructed bitmap matches input matrix bit-for-bit`);
  }

  // 2. QrReviewDetails: all 5 real QR envelope types + custom edge matrix (signature absent/unverified, signatureProfile, null/numeric expiresAt, filtered display expires-at, originHint escaping, trade-invite warning)
  for (const type of Object.keys(INPUTS)) {
    const created = await createQrEnvelope(INPUTS[type], qrDeps(`pbt-${type}`));
    const encoded = await encodeQrText(created.envelope, qrEncodeDeps());
    const decoded = await decodeQrText(encoded.text, qrContext());
    const html = render(QrReviewDetails, { review: decoded.review });
    assert.doesNotMatch(html, /<a\b|<button|<form|<input|<script/i, `${tag} type=${type}: strictly inert markup`);
    assert.ok(html.includes(`<p class="warning">${htmlText(q.unauthenticated)}</p>`), `${tag} type=${type}: always shows unauthenticated warning`);
    assert.ok(html.includes(`<bdi dir="ltr">${decoded.review.payloadSha256}</bdi>`), `${tag} type=${type}: renders payloadSha256`);
    assert.equal(html.includes(`<p class="warning">${htmlText(q.inviteOpen)}</p>`), type === 'trade-invite', `${tag} type=${type}: inviteOpen warning iff trade-invite`);
  }

  const customReviews = [
    {
      type: 'trade-invite',
      signature: 'absent',
      signatureProfile: null,
      requestId: `req-${randHex(rng, 8)}`,
      createdAt: 1700000000,
      expiresAt: null,
      display: [{ field: 'expires-at', value: 'DUPLICATE_SHOULD_FILTER' }, { field: 'chain', value: 'evm:31337' }],
      payloadSha256: randHex(rng, 64),
      originHint: null,
      warnings: ['unauthenticated'],
    },
    {
      type: 'recovery-fingerprint',
      signature: 'unverified',
      signatureProfile: 'ed25519-test',
      requestId: `req-${randHex(rng, 8)}`,
      createdAt: 1700000100,
      expiresAt: 1700000700,
      display: [{ field: 'format', value: 'p2p-offramp-backup/v1' }],
      payloadSha256: randHex(rng, 64),
      originHint: 'origin-<script>x</script>.invalid',
      warnings: ['unauthenticated'],
    },
  ];
  const r0Html = render(QrReviewDetails, { review: customReviews[0] });
  assert.ok(r0Html.includes(`<bdi dir="ltr">${htmlText(q.signatureAbsent)}</bdi>`), `${tag}: absent signature copy`);
  assert.ok(r0Html.includes(`<bdi dir="ltr">${htmlText(q.noExpiry)}</bdi>`), `${tag}: null expiresAt shows noExpiry`);
  assert.equal(r0Html.includes('DUPLICATE_SHOULD_FILTER'), false, `${tag}: display filters out duplicate expires-at item`);
  assert.equal(r0Html.includes(htmlText(q.origin)), false, `${tag}: null originHint omits origin row`);
  assert.equal(r0Html.includes(htmlText(q.fields['signature-profile'])), false, `${tag}: null signatureProfile omits profile row`);
  assert.ok(r0Html.includes(htmlText(q.inviteOpen)), `${tag}: trade-invite renders inviteOpen warning`);

  const r1Html = render(QrReviewDetails, { review: customReviews[1] });
  assert.ok(r1Html.includes(`<bdi dir="ltr">${htmlText(q.signatureUnverified)}</bdi>`), `${tag}: unverified signature copy`);
  assert.ok(r1Html.includes(`<bdi dir="ltr">ed25519-test</bdi>`), `${tag}: non-null signatureProfile rendered`);
  assert.ok(r1Html.includes(`<bdi dir="ltr">1700000700</bdi>`), `${tag}: numeric expiresAt rendered`);
  assert.ok(r1Html.includes(`<bdi dir="ltr">origin-&lt;script&gt;x&lt;/script&gt;.invalid</bdi>`), `${tag}: originHint escaped inside <bdi>`);
  assert.equal(r1Html.includes('<script>'), false, `${tag}: originHint raw script tag escaped`);
  assert.equal(r1Html.includes(htmlText(q.inviteOpen)), false, `${tag}: non-invite omits inviteOpen warning`);
});

test('PBT: Pages.tsx live pageTitle getters, UnavailablePage, LocaleSelector, Home focus/handoff/unlock transitions, and Recovery inventoryVersion wiring', async () => {
  const SEED = 0x10120001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-pages`;
  const pidA = randHex(rng, 32);
  const pidB = randHex(rng, 32);

  // 1. pageTitle live getters & freeze invariant
  assert.equal(Object.isFrozen(pageTitle), true, `${tag}: pageTitle is frozen`);
  assert.deepEqual(
    Object.fromEntries(['home', 'offers', 'trade', 'recovery', 'settings', 'unknown'].map(k => [k, pageTitle[k]])),
    { home: m.homeTitle, offers: m.offersTitle, trade: m.tradeTitle, recovery: m.recoveryTitle, settings: m.settingsTitle, unknown: m.unknownTitle },
    `${tag}: pageTitle getters return exact live catalog titles`,
  );

  // 2. UnavailablePage across all 3 pages
  for (const [page, intro, hasHelp, helpText] of [
    ['offers', m.offersIntro, true, m.offersHelp],
    ['trade', m.tradeIntro, true, m.tradeHelp],
    ['unknown', m.unknownHelp, false, m.offersHelp],
  ]) {
    const html = render(UnavailablePage, { page });
    assert.ok(html.includes(htmlText(intro)), `${tag} page=${page}: exact intro`);
    assert.equal(html.includes(htmlText(helpText)), hasHelp, `${tag} page=${page}: help paragraph matches`);
    assert.ok(html.includes('href="#/home"') && html.includes('href="#/recovery"'), `${tag} page=${page}: navigation links present`);
  }

  // 3. Settings SSR composition (no crash, renders Privacy, Retention, Updates, Locale, Share, Diagnostics)
  const settingsHtml = render(Settings, { services: null, diagnostics: null, updates: null, appLink: null });
  assert.ok(settingsHtml.includes(htmlText(m.settingsIntro)) && settingsHtml.includes(htmlText(m.privacyTitle)) && settingsHtml.includes(htmlText(m.trustTitle)), `${tag}: Settings composes all sections`);

  // 4. Mounted LocaleSelector, Home, and Recovery
  const host = createHookHost(pagesCode, 'PagesBundle');
  try {
    // 4a. LocaleSelector: single option omits <select>; multiple options + fixture + fallback render & invoke store.select!
    const selectedLocales = [];
    let locSnap = host.vmValue({ id: 'en', locale: 'en', direction: 'ltr', display: 'source', fallback: false });
    let locOptions = host.vmValue([{ id: 'en', locale: 'en', direction: 'ltr', display: 'source' }]);
    const locSubs = new Set();
    const locStore = {
      subscribe: fn => { locSubs.add(fn); return () => locSubs.delete(fn); },
      getSnapshot: () => locSnap,
      available: () => locOptions,
      select(id) { selectedLocales.push(id); },
    };
    const instLoc = host.mount('LocaleSelector', { store: locStore });
    assert.deepEqual(findNodes(instLoc.tree, n => n.type === 'select'), [], `${tag}: single locale option omits <select>`);
    assert.equal(textOf(instLoc.tree).includes(m.localeFixture), false, `${tag}: source display omits fixture note`);
    assert.equal(textOf(instLoc.tree).includes(m.localeFallback), false, `${tag}: non-fallback omits fallback notice`);

    locOptions = host.vmValue([
      { id: 'en', locale: 'en', direction: 'ltr', display: 'source' },
      { id: 'fixture-rtl', locale: 'ar', direction: 'rtl', display: 'development-fixture' },
    ]);
    locSnap = host.vmValue({ id: 'fixture-rtl', locale: 'ar', direction: 'rtl', display: 'development-fixture', fallback: true });
    for (const fn of [...locSubs]) fn();
    instLoc.flush();
    const sel = findNodes(instLoc.tree, n => n.type === 'select' && n.props.id === 'locale-choose')[0];
    assert.ok(sel, `${tag}: >1 options renders locale-choose select`);
    assert.ok(textOf(sel).includes('ar (fixture-rtl)'), `${tag}: development-fixture option includes id label`);
    assert.ok(textOf(instLoc.tree).includes(m.localeFixture), `${tag}: development-fixture renders localeFixture note`);
    assert.ok(textOf(instLoc.tree).includes(m.localeFallback), `${tag}: fallback renders localeFallback status`);
    sel.props.onChange({ currentTarget: { value: 'en' } });
    findNodes(instLoc.tree, n => n.type === 'button' && textOf(n) === m.localeUseSource)[0].props.onClick();
    assert.deepEqual(selectedLocales, ['en', 'en'], `${tag}: select change and Use Source button both call store.select`);
    instLoc.unmount();

    // 4b. Home mounted lifecycle: services=null, restoredProfileId handoff, unlock/create open & focus return, unlock transition consumes selection, createdId notice!
    let listCalls = 0;
    const baseServices = {
      subscribe: () => () => {},
      getSnapshot: () => ({ state: 'locked' }),
      selectionScope: () => 1,
      current: { state: 'locked' },
      profileId: null,
      listProfiles: () => { listCalls++; return Promise.resolve(host.vmValue({ ok: true, value: { profileIds: [pidA], truncated: false } })); },
      unlock: () => Promise.resolve(host.vmValue({ ok: false, error: { code: 'AUTH_FAILED' } })),
      create: () => Promise.resolve(host.vmValue({ ok: true, value: { profileId: pidB } })),
      exportEncrypted: () => Promise.resolve(host.vmValue({ ok: false, error: { code: 'LOCKED' } })),
      restore: () => Promise.resolve(host.vmValue({ ok: true, value: { newProfileId: pidB, records: 3 } })),
      verifyBackup: () => Promise.resolve(host.vmValue({ ok: false, error: { code: 'LOCKED' } })),
      checkBackupVerification: () => Promise.resolve(host.vmValue({ ok: false, error: { code: 'LOCKED' } })),
    };

    const instHomeNull = host.mount('Home', { services: null, unlocked: false, restoredProfileId: '', onSelectionConsumed() {} });
    assert.ok(textOf(instHomeNull.tree).includes(m.unavailable), `${tag}: Home with null services shows unavailable`);
    assert.deepEqual(findNodes(instHomeNull.tree, n => n.type === 'button'), [], `${tag}: Home with null services renders 0 buttons`);
    instHomeNull.unmount();

    const focusLog = [];
    let consumed = 0;
    const createFields = { passphrase: { value: '' }, confirm: { value: '' }, consent: { checked: false } };
    const createFormEl = {
      elements: { namedItem: k => createFields[k] ?? null },
      reset() { createFields.passphrase.value = ''; createFields.confirm.value = ''; createFields.consent.checked = false; },
      querySelector() { return { focus() {} }; },
    };
    const instHome = host.mount('Home', {
      services: baseServices,
      unlocked: false,
      restoredProfileId: pidA,
      onSelectionConsumed: () => { consumed++; },
    }, {
      attachRef(el) {
        if (el.type === 'button' && textOf(el) === m.unlock) return { focus() { focusLog.push('unlock'); } };
        if (el.type === 'button' && textOf(el) === m.create) return { focus() { focusLog.push('create'); } };
        if (el.type === 'form') return createFormEl;
        return undefined;
      },
    });
    // Non-empty restoredProfileId starts with UnlockForm open and displays restoredSelection!
    assert.ok(textOf(instHome.tree).includes(m.restoredSelection(pidA)), `${tag}: restoredProfileId displays restoredSelection status`);
    assert.ok(findNodes(instHome.tree, n => n.type === 'form' && n.props['aria-label'] === m.unlock).length === 1, `${tag}: restoredProfileId auto-opens UnlockForm`);
    assert.equal(textOf(instHome.tree).includes(m.lockToOpenRestored), false, `${tag}: locked Home omits lockToOpenRestored`);

    // Cancel UnlockForm calls onSelectionConsumed and returns focus to unlockButton!
    findNodes(instHome.tree, n => n.type === 'button' && textOf(n) === m.cancel)[0].props.onClick();
    instHome.flush();
    assert.equal(consumed, 1, `${tag}: cancelling UnlockForm invokes onSelectionConsumed`);
    assert.deepEqual(focusLog, ['unlock'], `${tag}: closing UnlockForm returns focus to unlockButton`);

    // Open CreateForm -> submit create -> onDone(pidB) sets createdId, returns focus to createButton; unlock transition displays m.created(pidB) + consumes selection!
    findNodes(instHome.tree, n => n.type === 'button' && textOf(n) === m.create)[0].props.onClick();
    instHome.flush();
    assert.ok(findNodes(instHome.tree, n => n.type === 'form' && n.props['aria-label'] === m.create).length === 1, `${tag}: clicking Create opens CreateForm`);
    createFields.passphrase.value = 'valid-passphrase-1234';
    createFields.confirm.value = 'valid-passphrase-1234';
    createFields.consent.checked = true;
    findNodes(instHome.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: createFormEl });
    await instHome.waitFor(tree => findNodes(tree, n => n.type === 'button' && textOf(n) === m.create).length === 1, 'CreateForm closed after create');
    assert.deepEqual(focusLog, ['unlock', 'create'], `${tag}: closing CreateForm returns focus to createButton`);

    // Unlocked transition consumes selection and renders m.created(pidB) + m.unlockedHelp + m.lockToOpenRestored (when restoredProfileId still present)
    instHome.rerender({ services: baseServices, unlocked: true, restoredProfileId: pidA, onSelectionConsumed: () => { consumed++; } });
    assert.equal(consumed, 2, `${tag}: unlocked false->true transition calls onSelectionConsumed`);
    assert.ok(textOf(instHome.tree).includes(m.created(pidB)), `${tag}: unlocked Home displays newly created profile notice`);
    assert.ok(textOf(instHome.tree).includes(m.unlockedHelp), `${tag}: unlocked Home displays unlockedHelp`);
    assert.ok(textOf(instHome.tree).includes(m.lockToOpenRestored), `${tag}: unlocked Home with restoredProfileId displays lockToOpenRestored`);
    instHome.unmount();

    // 4c. Recovery mounted lifecycle: null services renders 3 unavailable paragraphs; supplied services increments ExportForm refresh on restore!
    const instRecNull = host.mount('Recovery', { services: null, onOpenRestored() {} });
    assert.deepEqual(findNodes(instRecNull.tree, n => n.type === 'form'), [], `${tag}: Recovery with null services renders 0 forms`);
    instRecNull.unmount();

    const listBefore = listCalls;
    const restoreFields = {
      file: { value: 'b.json', files: [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([1, 2, 3]); } }] },
      source: { value: 'SRC' }, passphrase: { value: 'PASS123456789' }, confirm: { value: 'PASS123456789' }, consent: { checked: true },
    };
    const restoreFormEl = { elements: { namedItem: k => restoreFields[k] ?? null }, reset() {} };
    const openedRestored = [];
    const instRec = host.mount('Recovery', { services: baseServices, onOpenRestored: id => openedRestored.push(id) }, {
      attachRef: el => (el.type === 'form' && el.props['aria-label'] === m.restoreTitle ? restoreFormEl : undefined),
    });
    assert.equal(listCalls, listBefore + 1, `${tag}: Recovery mounts ExportForm triggering initial listProfiles`);
    findNodes(instRec.tree, n => n.type === 'form' && n.props['aria-label'] === m.restoreTitle)[0].props.onSubmit({ preventDefault() {}, currentTarget: restoreFormEl });
    await instRec.waitFor(tree => listCalls === listBefore + 2 && textOf(tree).includes(m.openRestored), 'Recovery restore bumps ExportForm refresh');
    assert.equal(listCalls, listBefore + 2, `${tag}: RestoreForm onInventoryChanged bumps ExportForm refresh prop`);
    findNodes(instRec.tree, n => n.type === 'button' && textOf(n) === m.openRestored)[0].props.onClick();
    assert.deepEqual(openedRestored, [pidB], `${tag}: Recovery forwards onOpenRestored callback`);
    instRec.unmount();
  } finally {
    host.disposeAll();
  }
});

test('PBT: App.tsx routing, focus/title/lang/online/listener cleanup, command concurrency (lock preempts status), scope layout effects, restoredProfileId guard, and useScreenCounts', async () => {
  const SEED = 0x10130001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-app-shell`;
  const validPid = randHex(rng, 32);

  const winListeners = new Map();
  const docListeners = new Map();
  const mockLocation = { hash: '#/home' };
  const mockDoc = {
    title: '',
    documentElement: { lang: '', dir: '' },
    visibilityState: 'visible',
    addEventListener(name, fn) { if (!docListeners.has(name)) docListeners.set(name, new Set()); docListeners.get(name).add(fn); },
    removeEventListener(name, fn) { docListeners.get(name)?.delete(fn); },
    getElementById: () => null,
    body: { append() {} },
    createElement: () => ({ href: '', download: '', rel: '', click() {}, remove() {} }),
  };
  let isOnline = true;
  const host = createHookHost(appCode, 'AppBundle', {
    document: mockDoc,
    window: {
      location: mockLocation,
      addEventListener(name, fn) { if (!winListeners.has(name)) winListeners.set(name, new Set()); winListeners.get(name).add(fn); },
      removeEventListener(name, fn) { winListeners.get(name)?.delete(fn); },
      setTimeout, clearTimeout, setInterval, clearInterval,
    },
    navigator: { get onLine() { return isOnline; } },
  });
  try {
    // 1. starting=true vs starting=false + startupError + StartupCompatibilityNotice gating
    const compatSnap = host.vmValue({
      mode: 'runtime-candidate',
      storageAccess: 'available',
      required: {
        'secure-context': 'present',
        webcrypto: 'present',
        'bounded-worker': 'present',
        indexeddb: 'present',
        'file-import': 'present',
        'file-export': 'present',
      },
    });
    const instStarting = host.mount('App', { services: null, starting: true, startupCapabilities: compatSnap });
    assert.ok(textOf(instStarting.tree).includes(m.starting), `${tag}: starting=true shows starting notice`);
    assert.deepEqual(findNodes(instStarting.tree, n => n.props?.role === 'alert'), [], `${tag}: starting=true omits unavailable role=alert`);
    instStarting.rerender({ services: null, starting: false, startupError: 'TIMEOUT', startupCapabilities: compatSnap });
    assert.deepEqual(findNodes(instStarting.tree, n => n.props?.role === 'alert').map(textOf), [errorMessage('TIMEOUT')], `${tag}: startupError maps via errorMessage`);
    assert.ok(textOf(instStarting.tree).includes(englishGroup('compatibility').recoveryTitle), `${tag}: runtimeUnavailable renders StartupCompatibilityNotice`);
    instStarting.unmount();

    // 2. Full mounted App with services + trade controller + focus/title/online/command concurrency/scope effects/route handoff!
    let vaultState = host.vmValue({ state: 'unlocked' });
    let scopeVal = 1;
    const svcSubs = new Set();
    const emitSvc = () => { for (const fn of [...svcSubs]) fn(); };
    let pendingStatus = null;
    let pendingLock = null;
    let statusCalls = 0;
    let lockCalls = 0;
    const services = {
      subscribe: fn => { svcSubs.add(fn); return () => svcSubs.delete(fn); },
      getSnapshot: () => vaultState,
      get current() { return vaultState; },
      get profileId() { return vaultState.state === 'unlocked' ? validPid : null; },
      selectionScope: () => scopeVal,
      status() { statusCalls++; return pendingStatus.promise; },
      lock() { lockCalls++; return pendingLock.promise; },
      listProfiles: () => Promise.resolve(host.vmValue({ ok: true, value: { profileIds: [], truncated: false } })),
      restore: () => Promise.resolve(host.vmValue({ ok: true, value: { newProfileId: validPid, records: 1 } })),
      exportEncrypted: () => Promise.resolve(host.vmValue({ ok: false, error: { code: 'LOCKED' } })),
      verifyBackup: () => Promise.resolve(host.vmValue({ ok: false, error: { code: 'LOCKED' } })),
      checkBackupVerification: () => Promise.resolve(host.vmValue({ ok: false, error: { code: 'LOCKED' } })),
    };

    let forgetSavedCalls = 0;
    let tradeSnap = host.vmValue({
      registry: { kind: 'ready', label: 'synthetic-demo', trust: null, samples: [] },
      job: { kind: 'idle' },
      reviews: [],
      saved: { kind: 'idle' },
      unreviewable: [],
      persistence: { unlocked: true, kind: 'idle' },
      favorites: { kind: 'idle' },
    });
    const tradeSubs = new Set();
    const trade = {
      subscribe: fn => { tradeSubs.add(fn); return () => tradeSubs.delete(fn); },
      getSnapshot: () => tradeSnap,
      forgetSaved() { forgetSavedCalls++; },
      nowSeconds: () => '1700000000',
    };

    let mainFocusCount = 0;
    let titleFocusCount = 0;
    const restoreFields = {
      file: { value: 'b.json', files: [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([1, 2, 3]); } }] },
      source: { value: 'S' }, passphrase: { value: 'PASS123456789' }, confirm: { value: 'PASS123456789' }, consent: { checked: true },
    };
    const restoreFormEl = { elements: { namedItem: k => restoreFields[k] ?? null }, reset() {} };
    const inst = host.mount('App', { services, trade }, {
      attachRef(el) {
        if (el.type === 'main') return { focus() { mainFocusCount++; } };
        if (el.type === 'h1') return { focus() { titleFocusCount++; } };
        if (el.type === 'form' && el.props['aria-label'] === m.restoreTitle) return restoreFormEl;
        return undefined;
      },
    });

    // Initial mount sets document.title, lang/dir, syntheticDemo badge, online status, and does NOT focus h1!
    assert.equal(mockDoc.title, `${m.homeTitle} · ${m.appName}`, `${tag}: document.title matches home route`);
    assert.equal(mockDoc.documentElement.lang, 'en', `${tag}: html lang synced from localeStore`);
    assert.equal(mockDoc.documentElement.dir, 'ltr', `${tag}: html dir synced from localeStore`);
    assert.equal(titleFocusCount, 0, `${tag}: initial route mount does not steal focus to h1`);
    assert.ok(textOf(inst.tree).includes(m.syntheticDemo), `${tag}: synthetic-demo badge rendered`);
    assert.ok(textOf(inst.tree).includes(m.online), `${tag}: online indicator rendered`);

    // Skip link prevents default and focuses main
    let prevented = 0;
    findNodes(inst.tree, n => n.type === 'a' && n.props.className === 'skip-link')[0].props.onClick({ preventDefault() { prevented++; } });
    assert.equal(prevented, 1, `${tag}: skip-link calls preventDefault`);
    assert.equal(mainFocusCount, 1, `${tag}: skip-link focuses main element`);

    // Online/offline toggle live via window events
    isOnline = false;
    for (const fn of [...winListeners.get('offline')]) fn();
    inst.flush();
    assert.ok(textOf(inst.tree).includes(m.offline), `${tag}: offline event switches header indicator to offline`);
    isOnline = true;
    for (const fn of [...winListeners.get('online')]) fn();
    inst.flush();
    assert.ok(textOf(inst.tree).includes(m.online), `${tag}: online event restores header indicator to online`);

    // Testnet & testnet-local-proof badges
    for (const [label, expectedBadge] of [
      ['sepolia-testnet', m.testnet],
      ['sepolia-local-proof', m.testnetLocalProof],
    ]) {
      tradeSnap = host.vmValue({ ...tradeSnap, registry: { kind: 'ready', label, trust: { keyId: 'k1', sequence: 1, expiresAt: 1900000000 }, samples: [] } });
      for (const fn of [...tradeSubs]) fn();
      inst.flush();
      assert.ok(textOf(inst.tree).includes(expectedBadge), `${tag} label=${label}: renders exact environment badge`);
    }

    // Scope bump calls trade.forgetSaved() synchronously in useLayoutEffect!
    const forgetsBefore = forgetSavedCalls;
    scopeVal = 2;
    emitSvc();
    inst.flush();
    assert.equal(forgetSavedCalls, forgetsBefore + 1, `${tag}: scope change invokes trade.forgetSaved() in layout effect`);

    // Command concurrency (App.tsx:100-111): while status is pending, duplicate status ignored, BUT lock preempts status so late status error is IGNORED!
    pendingStatus = host.vmDeferred();
    pendingLock = host.vmDeferred();
    try {
      const refreshBtn = () => findNodes(inst.tree, n => n.type === 'button' && textOf(n) === m.refresh)[0];
      const lockBtn = () => findNodes(inst.tree, n => n.type === 'button' && textOf(n) === m.lock)[0];
      refreshBtn().props.onClick();
      inst.flush();
      assert.equal(statusCalls, 1, `${tag}: Refresh dispatches services.status()`);
      assert.equal(refreshBtn().props.disabled, true, `${tag}: Refresh disabled while status pending`);
      assert.equal(lockBtn().props.disabled, false, `${tag}: Lock stays enabled while status pending (App.tsx:128)`);
      assert.ok(textOf(inst.tree).includes(m.refreshing), `${tag}: displays refreshing status`);
      refreshBtn().props.onClick();
      assert.equal(statusCalls, 1, `${tag}: duplicate status ignored while pending`);

      // Preempt with Lock!
      lockBtn().props.onClick();
      inst.flush();
      assert.equal(lockCalls, 1, `${tag}: Lock preempts pending status`);
      assert.equal(lockBtn().props.disabled, true, `${tag}: Lock disabled while lock pending`);
      assert.ok(textOf(inst.tree).includes(m.locking), `${tag}: displays locking status`);
      lockBtn().props.onClick();
      assert.equal(lockCalls, 1, `${tag}: duplicate lock ignored via locking.current ref`);

      // Resolve superseded status with AUTH_FAILED -> MUST BE IGNORED because commandSequence bumped!
      pendingStatus.resolve(host.vmValue({ ok: false, error: { code: 'AUTH_FAILED' } }));
      await pendingStatus.promise;
      inst.flush();
      assert.equal(textOf(inst.tree).includes(errorMessage('AUTH_FAILED')), false, `${tag}: superseded status error ignored after lock preemption`);
      assert.ok(textOf(inst.tree).includes(m.locking), `${tag}: lock stays pending after superseded status settles`);

      // Reject lock -> maps to PROTOCOL_ERROR
      pendingLock.reject(new Error('LOCK_BOOM'));
      await pendingLock.promise.catch(() => {});
    } finally {
      pendingStatus.resolve(host.vmValue({ ok: true, value: { state: 'unlocked' } }));
      pendingLock.resolve(host.vmValue({ ok: true, value: { state: 'locked' } }));
      pendingStatus = null;
      pendingLock = null;
    }
    await inst.waitFor(tree => textOf(tree).includes(errorMessage('PROTOCOL_ERROR')), 'rejected lock PROTOCOL_ERROR');
    assert.ok(textOf(inst.tree).includes(errorMessage('PROTOCOL_ERROR')), `${tag}: rejected lock command displays PROTOCOL_ERROR`);

    // Hash navigation across recovery -> settings (with LocalScreenAnalytics) -> offers -> unknown, focusing h1 & updating document.title!
    const navTo = hash => {
      mockLocation.hash = hash;
      for (const fn of [...winListeners.get('hashchange')]) fn();
      inst.flush();
    };
    navTo('#/recovery');
    assert.equal(titleFocusCount, 1, `${tag}: hashchange focuses h1`);
    assert.equal(mockDoc.title, `${m.recoveryTitle} · ${m.appName}`, `${tag}: recovery updates document.title`);
    assert.equal(textOf(inst.tree).includes(errorMessage('PROTOCOL_ERROR')), false, `${tag}: route navigation clears prior command notice`);
    assert.ok(findNodes(inst.tree, n => n.props?.['aria-labelledby'] === 'qr-title').length === 1, `${tag}: recovery route mounts QrPanel`);

    // Restore on recovery -> click openRestored -> sets restoredProfileId and navigates to #/home!
    findNodes(inst.tree, n => n.type === 'form' && n.props['aria-label'] === m.restoreTitle)[0].props.onSubmit({ preventDefault() {}, currentTarget: restoreFormEl });
    await inst.waitFor(tree => textOf(tree).includes(m.openRestored), 'recovery restore succeeded');
    findNodes(inst.tree, n => n.type === 'button' && textOf(n) === m.openRestored)[0].props.onClick();
    assert.equal(mockLocation.hash, '#/home', `${tag}: valid restoredProfileId navigates hash to #/home`);
    navTo('#/home');
    assert.ok(textOf(inst.tree).includes(m.restoredSelection(validPid)), `${tag}: Home receives restoredProfileId handoff`);

    // Navigating away from home to settings clears restoredProfileId AND mounts LocalScreenAnalytics; pageshow(persisted:true) exercises useScreenCounts!
    navTo('#/settings');
    assert.ok(findNodes(inst.tree, n => n.props?.['aria-labelledby'] === 'local-screen-counts-title').length === 1, `${tag}: settings route mounts LocalScreenAnalytics`);
    for (const fn of [...winListeners.get('pageshow')]) fn({ persisted: true });
    inst.flush();
    navTo('#/home');
    assert.equal(textOf(inst.tree).includes(m.restoredSelection(validPid)), false, `${tag}: leaving home clears restoredProfileId`);

    navTo('#/offers');
    assert.equal(mockDoc.title, `${m.offersTitle} · ${m.appName}`, `${tag}: offers route active`);
    navTo('#/bogus-route');
    assert.equal(mockDoc.title, `${m.unknownTitle} · ${m.appName}`, `${tag}: unknown route renders UnavailablePage`);

    // Unmount cleans up ALL window & document listeners and services/trade subscriptions!
    inst.unmount();
    assert.equal(svcSubs.size, 0, `${tag}: unmount cleans up services subscriptions`);
    assert.equal(tradeSubs.size, 0, `${tag}: unmount cleans up trade subscriptions`);
    assert.equal(winListeners.get('hashchange')?.size ?? 0, 0, `${tag}: unmount removes hashchange listener`);
    assert.equal(winListeners.get('online')?.size ?? 0, 0, `${tag}: unmount removes online listener`);
    assert.equal(winListeners.get('offline')?.size ?? 0, 0, `${tag}: unmount removes offline listener`);
    assert.equal(winListeners.get('pagehide')?.size ?? 0, 0, `${tag}: unmount removes pagehide listener`);
    assert.equal(winListeners.get('pageshow')?.size ?? 0, 0, `${tag}: unmount removes pageshow listener`);
    assert.equal(docListeners.get('visibilitychange')?.size ?? 0, 0, `${tag}: unmount removes visibilitychange listener`);
  } finally {
    host.disposeAll();
  }
});

test('PBT: OffersPage & TradePage registry banners, ReviewForm/FavoritesPanel navigation race vetoes, SavedActions local-draft guard, and 15s device-clock cleanup', async () => {
  const SEED = 0x10140001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-trade-pages`;

  const rev1 = makeReviewedEvmTerms(rng);
  const rev2 = makeReviewedEvmTerms(rng);
  const revDraft = makeReviewedEvmTerms(rng);
  const localId1 = 'review_local_id_1111';
  const localId2 = 'review_local_id_2222';
  const localIdDraft = 'review_local_id_3333';
  const savedRecId = randHex(rng, 32);
  const unrevRecId = randHex(rng, 32);

  // 1. SSR registry states: null trade, loading, failed, ready banners (synthetic-demo, sepolia-local-proof, sepolia-testnet)
  assert.ok(render(OffersPage, { trade: null }).includes(htmlText(tp.registryUnavailable)), `${tag}: null trade shows registryUnavailable`);
  for (const [registry, expected] of [
    [{ kind: 'loading' }, tp.registryLoading],
    [{ kind: 'failed' }, tp.registryFailed],
    [{ kind: 'ready', label: 'synthetic-demo', trust: null, samples: [] }, tp.demoBanner],
    [{ kind: 'ready', label: 'sepolia-local-proof', trust: { keyId: 'k-proof', sequence: 3, expiresAt: 1900000000 }, samples: [] }, tp.testnetLocalProofBanner('k-proof', 3, 1900000000)],
    [{ kind: 'ready', label: 'sepolia-testnet', trust: { keyId: 'k-sep', sequence: 7, expiresAt: 1900000000 }, samples: [] }, tp.testnetBanner('k-sep', 7, 1900000000)],
  ]) {
    const snap = { registry, job: { kind: 'idle' }, reviews: [], saved: { kind: 'idle' }, unreviewable: [], persistence: { unlocked: false, kind: 'idle' }, favorites: { kind: 'idle' } };
    const html = render(OffersPage, { trade: { subscribe: () => () => {}, getSnapshot: () => snap } });
    assert.ok(html.includes(htmlText(expected)), `${tag} reg=${registry.kind}/${registry.label ?? ''}: renders exact banner/status`);
  }

  // 2. Mounted OffersPage & TradePage full interactive lifecycle
  const intervals = new Map();
  let nextIntervalId = 1;
  const mockLocation = { hash: '#/offers' };
  const host = createHookHost(tradePagesCode, 'TradePagesBundle', {
    setInterval(fn, ms) { const id = nextIntervalId++; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { intervals.delete(id); },
    window: { location: mockLocation, addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout },
  });
  try {
    const subs = new Set();
    const emit = () => { for (const fn of [...subs]) fn(); };
    const calls = [];
    let pendingImportFile = null;
    let pendingImportSample = null;
    let pendingOpenFav = null;
    let postOpenFavGate = null;
    let clockSec = '1900000000';
    let snap = host.vmValue({
      registry: { kind: 'ready', label: 'synthetic-demo', trust: null, samples: [{ id: 'sample-a', label: 'Sample Alpha' }] },
      job: { kind: 'idle' },
      reviews: [
        { localId: localId1, savedId: savedRecId, loaded: true, source: 'synthetic-sample', review: rev1 },
        { localId: localId2, savedId: null, loaded: false, source: 'file', review: rev2 },
        { localId: localIdDraft, savedId: null, loaded: false, source: 'local-draft', review: revDraft },
      ],
      saved: { kind: 'done', action: 'load', skipped: 2 },
      unreviewable: [{ recordId: unrevRecId, code: 'INVALID_TERMS' }],
      persistence: { unlocked: true, kind: 'idle' },
      favorites: { kind: 'ready', recordIds: [savedRecId] },
    });

    const store = { id: 'store-token' };
    const trade = {
      subscribe: fn => { subs.add(fn); return () => subs.delete(fn); },
      getSnapshot: () => snap,
      nowSeconds: () => clockSec,
      find(id) {
        if (postOpenFavGate) { postOpenFavGate.resolve(); postOpenFavGate = null; }
        return snap.reviews.find(r => r.localId === id) ?? null;
      },
      importFile(file) { calls.push({ kind: 'importFile', size: file.size }); return pendingImportFile.promise; },
      importSample(id) { calls.push({ kind: 'importSample', id }); return pendingImportSample.promise; },
      cancel() { calls.push({ kind: 'cancel' }); },
      remove(id) { calls.push({ kind: 'remove', id }); },
      loadSaved(s) { calls.push({ kind: 'loadSaved', s }); return Promise.resolve(); },
      saveToProfile(id, s) { calls.push({ kind: 'saveToProfile', id, s }); return Promise.resolve(); },
      deleteSaved(id, s) { calls.push({ kind: 'deleteSaved', id, s }); return Promise.resolve(); },
      loadFavorites(s) { calls.push({ kind: 'loadFavorites', s }); return Promise.resolve(); },
      openFavorite(recId, s) { calls.push({ kind: 'openFavorite', recId, s }); return pendingOpenFav.promise; },
      setReviewFavorite(recId, val, s) { calls.push({ kind: 'setReviewFavorite', recId, val, s }); return Promise.resolve(); },
    };

    const inst = host.mount('OffersPage', { trade, store });
    const btnByText = label => findNodes(inst.tree, n => n.type === 'button' && textOf(n) === label)[0];

    // 2a. SavedActions local-draft guard (TradePages.tsx:44): ONLY unsaved non-draft review2 shows saveToProfile; local-draft omits saveToProfile!
    assert.equal(findNodes(inst.tree, n => n.type === 'button' && textOf(n) === tp.saveToProfile).length, 1, `${tag}: saveToProfile omitted for local-draft and saved items`);
    assert.ok(textOf(inst.tree).includes(tp.savedSkipped(2)), `${tag}: savedDone renders skipped count`);
    assert.ok(textOf(inst.tree).includes(tp.unreviewableItem(unrevRecId)), `${tag}: unreviewable record displayed`);

    // Dispatch saveToProfile, loadSaved, loadFavorites, deleteSaved (unreviewable), setReviewFavorite (toggle false), remove!
    btnByText(tp.saveToProfile).props.onClick();
    btnByText(tp.loadSaved).props.onClick();
    btnByText(tp.loadFavorites).props.onClick();
    findNodes(inst.tree, n => n.type === 'button' && n.props['aria-pressed'] === true)[0].props.onClick();
    findNodes(inst.tree, n => n.type === 'button' && textOf(n) === tp.remove)[0].props.onClick();
    assert.deepEqual(calls.map(c => c.kind), ['saveToProfile', 'loadSaved', 'loadFavorites', 'setReviewFavorite', 'remove'], `${tag}: SavedPanel & SessionList actions dispatch`);
    assert.equal(calls[0].id, localId2, `${tag}: saveToProfile targeted file review localId2 (not local-draft)`);
    assert.equal(calls[3].val, false, `${tag}: aria-pressed=true favorite toggle dispatches false`);

    // 2b. ReviewForm missing file -> fileRequired alert; sample click -> follow() navigates cleanly; hash-change veto blocks late navigation!
    const formEl = { elements: { namedItem: () => ({ files: [] }) } };
    findNodes(inst.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: formEl });
    inst.flush();
    assert.ok(textOf(inst.tree).includes(tp.fileRequired), `${tag}: empty file submit shows fileRequired alert`);

    // Sample import clean navigation
    mockLocation.hash = '#/offers';
    pendingImportSample = host.vmDeferred();
    try {
      btnByText('Sample Alpha').props.onClick();
      pendingImportSample.resolve(host.vmValue({ kind: 'accepted', localId: localId1 }));
      await pendingImportSample.promise;
    } finally {
      pendingImportSample.resolve(host.vmValue({ kind: 'cancelled' }));
      pendingImportSample = null;
    }
    assert.equal(mockLocation.hash, `#/trade/${localId1}`, `${tag}: accepted sample import navigates to #/trade/<localId>`);

    // File import hash-change veto: changing hash while importFile pending suppresses navigation!
    mockLocation.hash = '#/offers';
    pendingImportFile = host.vmDeferred();
    const validFileForm = { elements: { namedItem: () => ({ files: [{ size: 42 }] }) } };
    try {
      findNodes(inst.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: validFileForm });
      mockLocation.hash = '#/settings';
      pendingImportFile.resolve(host.vmValue({ kind: 'accepted', localId: localId2 }));
      await pendingImportFile.promise;
    } finally {
      pendingImportFile.resolve(host.vmValue({ kind: 'cancelled' }));
      pendingImportFile = null;
    }
    assert.equal(mockLocation.hash, '#/settings', `${tag}: late file import after hash change never hijacks route`);

    // 2c. FavoritesPanel openFavorite navigation guard (TradePages.tsx:56):
    // Veto 1: trade.find(localId)?.savedId !== recordId -> MUST NOT navigate!
    mockLocation.hash = '#/offers';
    pendingOpenFav = host.vmDeferred();
    try {
      btnByText(tp.openFavorite).props.onClick();
      const gate = Promise.withResolvers();
      postOpenFavGate = gate;
      pendingOpenFav.resolve(localId2); // localId2 has savedId === null !== savedRecId!
      await pendingOpenFav.promise;
      await withTimeout(gate.promise, 'openFavorite savedId mismatch check');
    } finally {
      pendingOpenFav.resolve(null);
      pendingOpenFav = null;
      postOpenFavGate = null;
    }
    assert.equal(mockLocation.hash, '#/offers', `${tag}: openFavorite with mismatched savedId never navigates (TradePages.tsx:56)`);

    // Clean openFavorite matching savedId === savedRecId navigates to #/trade/${localId1}!
    pendingOpenFav = host.vmDeferred();
    try {
      btnByText(tp.openFavorite).props.onClick();
      const gate = Promise.withResolvers();
      postOpenFavGate = gate;
      pendingOpenFav.resolve(localId1);
      await pendingOpenFav.promise;
      await withTimeout(gate.promise, 'openFavorite matching savedId');
    } finally {
      pendingOpenFav.resolve(null);
      pendingOpenFav = null;
      postOpenFavGate = null;
    }
    assert.equal(mockLocation.hash, `#/trade/${localId1}`, `${tag}: matching openFavorite navigates cleanly`);

    // Busy job & saved/favorites states + Cancel buttons
    snap = host.vmValue({
      ...snap,
      job: { kind: 'busy', step: 'reading' },
      saved: { kind: 'busy', action: 'save' },
      favorites: { kind: 'busy' },
    });
    emit();
    inst.flush();
    assert.ok(textOf(inst.tree).includes(tp.reading), `${tag}: job busy reading status rendered`);
    assert.ok(textOf(inst.tree).includes(tp.favoritesBusy), `${tag}: favoritesBusy status rendered`);
    const cancelsBefore = calls.filter(c => c.kind === 'cancel').length;
    btnByText(tp.cancel).props.onClick();
    btnByText(tp.cancelPersistence).props.onClick();
    btnByText(tp.cancelFavorites).props.onClick();
    assert.equal(calls.filter(c => c.kind === 'cancel').length, cancelsBefore + 3, `${tag}: all 3 cancel buttons dispatch trade.cancel()`);

    // Locked store hides FavoritesPanel & shows savedLocked
    inst.rerender({ trade, store: null });
    assert.ok(textOf(inst.tree).includes(tp.savedLocked), `${tag}: null store displays savedLocked`);
    assert.equal(textOf(inst.tree).includes(tp.favoritesTitle), false, `${tag}: null store omits FavoritesPanel`);
    inst.unmount();

    // 2d. TradePage: missing fallback, loaded synthetic-sample warning, 15s device-clock interval updating expired blocker & cleanup, remove -> #/offers!
    const instMissing = host.mount('TradePage', { trade, localId: 'does_not_exist_1234', store });
    assert.ok(textOf(instMissing.tree).includes(tp.tradeMissingTitle), `${tag}: unknown localId renders tradeMissingTitle`);
    instMissing.unmount();

    snap = host.vmValue({ ...snap, job: { kind: 'idle' }, saved: { kind: 'idle' }, favorites: { kind: 'ready', recordIds: [] } });
    const instTrade = host.mount('TradePage', { trade, localId: localId1, store });
    assert.equal(intervals.size, 1, `${tag}: TradePage registers 15s device clock interval`);
    assert.equal([...intervals.values()][0].ms, 15_000, `${tag}: TradePage interval is exact 15000ms`);
    assert.ok(textOf(instTrade.tree).includes(tm.sourceSynthetic), `${tag}: loaded synthetic-sample review displays synthetic warning`);
    assert.ok(textOf(instTrade.tree).includes(tm.sourceSaved), `${tag}: loaded review passes source='saved-review' to TradeTermsReview`);
    assert.equal(textOf(instTrade.tree).includes(tm.blockedExpired), false, `${tag}: active clock before acceptBefore omits blockedExpired`);

    // Advance device clock past acceptBeforeSeconds and fire 15s interval -> blockedExpired appears!
    clockSec = '1900000900';
    [...intervals.values()][0].fn();
    instTrade.flush();
    assert.ok(textOf(instTrade.tree).includes(tm.blockedExpired), `${tag}: 15s clock tick updates TradeTermsReview to show blockedExpired`);

    // Clicking Remove removes localId and navigates to #/offers!
    mockLocation.hash = `#/trade/${localId1}`;
    findNodes(instTrade.tree, n => n.type === 'button' && textOf(n) === tp.remove)[0].props.onClick();
    assert.equal(mockLocation.hash, '#/offers', `${tag}: TradePage remove navigates back to #/offers`);
    assert.equal(calls.at(-1).kind, 'remove', `${tag}: TradePage remove calls trade.remove`);
    instTrade.unmount();
    assert.equal(intervals.size, 0, `${tag}: TradePage unmount clears 15s interval`);
    assert.equal(subs.size, 0, `${tag}: all TradePages subscriptions cleaned up on unmount`);
  } finally {
    host.disposeAll();
  }
});

test('PBT: QrPanel mounted review -> confirm -> display/copy/download, fingerprint create & compare, 1s expiry auto-discard, camera error/stop, and visibility/pagehide/scope cleanup', async () => {
  const SEED = 0x10150001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-qr-panel`;

  let fakeNowMs = 1_900_000_000_000;
  const intervals = new Map();
  let nextIntervalId = 1;
  const timeouts = new Map();
  let nextTimeoutId = 1;
  const docListeners = new Map();
  const winListeners = new Map();
  const createdBlobs = [];
  const downloads = [];
  const revokedUrls = [];
  const copiedTexts = [];
  let clipboardRejects = false;
  let cameraMode = 'unavailable';
  const stoppedTracks = [];

  const mockDoc = {
    visibilityState: 'visible',
    addEventListener(name, fn) { if (!docListeners.has(name)) docListeners.set(name, new Set()); docListeners.get(name).add(fn); },
    removeEventListener(name, fn) { docListeners.get(name)?.delete(fn); },
    body: { append() {} },
    createElement(tagName) {
      return {
        href: '', download: '', rel: '',
        click() { downloads.push({ tagName, href: this.href, download: this.download, rel: this.rel }); },
        remove() {},
      };
    },
  };
  const host = createHookHost(qrPanelCode, 'QrPanelBundle', {
    __nowFn: () => fakeNowMs,
    setTimeout(fn, ms) { const id = nextTimeoutId++; timeouts.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval(fn, ms) { const id = nextIntervalId++; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { intervals.delete(id); },
    document: mockDoc,
    window: {
      location: { hash: '#/recovery' },
      addEventListener(name, fn) { if (!winListeners.has(name)) winListeners.set(name, new Set()); winListeners.get(name).add(fn); },
      removeEventListener(name, fn) { winListeners.get(name)?.delete(fn); },
      setTimeout(fn, ms) { const id = nextTimeoutId++; timeouts.set(id, { fn, ms }); return id; },
      clearTimeout(id) { timeouts.delete(id); },
      setInterval(fn, ms) { const id = nextIntervalId++; intervals.set(id, { fn, ms }); return id; },
      clearInterval(id) { intervals.delete(id); },
    },
    URL: {
      createObjectURL(blob) { createdBlobs.push(blob); return `blob:qr-${createdBlobs.length}`; },
      revokeObjectURL(url) { revokedUrls.push(url); },
    },
    navigator: {
      clipboard: {
        writeText(txt) {
          copiedTexts.push(txt);
          return clipboardRejects ? Promise.reject(new Error('CLIP_SECRET')) : Promise.resolve();
        },
      },
      get mediaDevices() {
        if (cameraMode === 'unavailable') return undefined;
        return {
          getUserMedia: () => Promise.resolve({
            getTracks: () => [{ stop() { stoppedTracks.push('track-1'); } }],
          }),
        };
      },
    },
  });
  try {
    const rev = makeReviewedEvmTerms(rng);
    const trade = {
      subscribe: () => () => {},
      getSnapshot: () => host.vmValue({
        registry: { kind: 'ready', label: 'synthetic-demo', trust: null, samples: [] },
        job: { kind: 'idle' },
        reviews: [{ localId: 'loc-1', savedId: null, loaded: false, source: 'file', review: rev }],
        saved: { kind: 'idle' }, unreviewable: [], persistence: { unlocked: false, kind: 'idle' }, favorites: { kind: 'idle' },
      }),
    };
    const services = { selectionScope: () => 1 };
    let videoPaused = 0;
    let reviewHeadingFocused = 0;
    const videoEl = { srcObject: null, play: () => Promise.resolve(), pause() { videoPaused++; } };

    const inst = host.mount('QrPanel', { services, trade, scope: 1 }, {
      attachRef(el) {
        if (el.type === 'video') return videoEl;
        if (el.type === 'h3' && el.props.id === 'qr-review-title') return { focus() { reviewHeadingFocused++; } };
        return undefined;
      },
    });
    const btnByText = label => findNodes(inst.tree, n => n.type === 'button' && textOf(n) === label)[0];

    // 1. Initial idle controls: read buttons disabled while inputs empty; camera unavailable sets alert
    assert.equal(findNodes(inst.tree, n => n.props?.['data-qr-phase'])[0].props['data-qr-phase'], 'idle', `${tag}: initial phase is idle`);
    assert.equal(btnByText(q.textRead).props.disabled, true, `${tag}: empty text disables textRead`);
    assert.equal(btnByText(q.fingerprintCreate).props.disabled, true, `${tag}: empty file disables fingerprintCreate`);
    btnByText(q.cameraStart).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').length === 1, 'camera unavailable alert');

    // Camera live -> Stop detaches video and stops tracks!
    cameraMode = 'live';
    btnByText(q.cameraStart).props.onClick();
    await inst.waitFor(tree => btnByText(q.cameraStop)?.props.disabled === false && btnByText(q.cameraCapture)?.props.disabled === false, 'camera live');
    assert.ok(videoEl.srcObject !== null, `${tag}: live camera attaches MediaStream to video`);
    btnByText(q.cameraStop).props.onClick();
    inst.flush();
    assert.equal(videoEl.srcObject, null, `${tag}: stopping camera clears video.srcObject`);
    assert.ok(videoPaused >= 1 && stoppedTracks.length === 1, `${tag}: stopping camera pauses video and stops tracks`);

    // 2. Invalid backup structure refused with FILE_FORMAT; valid backup creates fingerprint -> reviewHeading focused -> Confirm -> Display (<QrSymbol>) -> Copy (ok & unavailable) -> Download -> Compare (match & different)!
    const invalidBytes = [0x7b, 0x22, 0x61, 0x22, 0x3a, 0x31, 0x7d];
    findNodes(inst.tree, n => n.props?.id === 'qr-fingerprint-file')[0].props.onChange({
      currentTarget: { files: [{ size: invalidBytes.length, async arrayBuffer() { return host.vmArrayBuffer(invalidBytes); } }] },
    });
    inst.flush();
    btnByText(q.fingerprintCreate).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').map(textOf).includes(q.errors.FILE_FORMAT), 'malformed backup FILE_FORMAT alert');
    assert.equal(findNodes(inst.tree, n => n.props?.['data-qr-phase'])[0].props['data-qr-phase'], 'error', `${tag}: malformed backup sets error phase`);

    const sampleBytes = makeValidBackupBytes(0);
    const diffBytes = makeValidBackupBytes(1);
    findNodes(inst.tree, n => n.props?.id === 'qr-fingerprint-file')[0].props.onChange({
      currentTarget: { files: [{ size: sampleBytes.length, async arrayBuffer() { return host.vmArrayBuffer(sampleBytes); } }] },
    });
    inst.flush();
    assert.equal(btnByText(q.fingerprintCreate).props.disabled, false, `${tag}: selected file enables fingerprintCreate`);
    btnByText(q.fingerprintCreate).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.['data-qr-phase'])[0]?.props['data-qr-phase'] === 'review', 'fingerprint review ready');
    assert.ok(reviewHeadingFocused >= 1, `${tag}: entering review focuses reviewHeading (QrPanel.tsx:86)`);
    assert.equal(findNodes(inst.tree, n => n.props?.['data-qr-confirmed'])[0].props['data-qr-confirmed'], 'false', `${tag}: review starts unconfirmed`);

    // Confirm -> Display -> Copy -> Copy failure -> Download
    btnByText(q.confirm).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.['data-qr-confirmed'])[0]?.props['data-qr-confirmed'] === 'true', 'fingerprint confirmed');
    btnByText(q.display).props.onClick();
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.type === 'svg' && n.props.className === 'qr-symbol').length, 1, `${tag}: Display renders <QrSymbol> SVG`);

    btnByText(q.copy).props.onClick();
    await inst.waitFor(tree => textOf(tree).includes(q.copied), 'QR text copied');
    assert.equal(copiedTexts.length, 1, `${tag}: Copy invokes navigator.clipboard.writeText`);
    clipboardRejects = true;
    btnByText(q.copy).props.onClick();
    await inst.waitFor(tree => textOf(tree).includes(q.copyUnavailable), 'QR copy unavailable fallback');
    assert.equal(textOf(inst.tree).includes('CLIP_SECRET'), false, `${tag}: clipboard error never leaked`);
    clipboardRejects = false;

    btnByText(q.download).props.onClick();
    assert.equal(downloads.length, 1, `${tag}: Download triggers anchor download`);
    assert.equal(downloads[0].download, 'p2p-offramp-public-qr.txt', `${tag}: Download anchor sets exact filename`);
    assert.equal(downloads[0].href, 'blob:qr-1', `${tag}: Download anchor points to created object URL`);
    assert.equal(createdBlobs[0].type, 'text/plain;charset=utf-8', `${tag}: Download creates text/plain utf-8 Blob`);
    assert.equal(timeouts.size, 1, `${tag}: Download schedules 1000ms object URL revocation timer`);
    const [[revokeId, revokeEntry]] = [...timeouts.entries()];
    assert.equal(revokeEntry.ms, 1000, `${tag}: object URL revocation delay is 1000ms`);
    timeouts.delete(revokeId);
    revokeEntry.fn();
    assert.deepEqual(revokedUrls, ['blob:qr-1'], `${tag}: firing revocation timer revokes created object URL`);

    // Compare identical bytes -> match; different bytes -> different!
    findNodes(inst.tree, n => n.props?.id === 'qr-compare-file')[0].props.onChange({
      currentTarget: { files: [{ size: sampleBytes.length, async arrayBuffer() { return host.vmArrayBuffer(sampleBytes); } }] },
    });
    inst.flush();
    btnByText(q.compare).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.['data-qr-comparison'] === 'match').length === 1, 'fingerprint compare match');
    assert.ok(textOf(inst.tree).includes(q.match), `${tag}: identical file comparison shows match`);

    findNodes(inst.tree, n => n.props?.id === 'qr-compare-file')[0].props.onChange({
      currentTarget: { files: [{ size: diffBytes.length, async arrayBuffer() { return host.vmArrayBuffer(diffBytes); } }] },
    });
    inst.flush();
    btnByText(q.compare).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.['data-qr-comparison'] === 'different').length === 1, 'fingerprint compare different');
    assert.ok(textOf(inst.tree).includes(q.different), `${tag}: different file comparison shows different`);

    // Scope change discards active review!
    inst.rerender({ services, trade, scope: 2 });
    assert.equal(findNodes(inst.tree, n => n.props?.['data-qr-phase'])[0].props['data-qr-phase'], 'idle', `${tag}: scope change discards active QR review`);

    // 3. Review text with expiresAt -> 1s expiry timer auto-discards within 60s of expiry -> EXPIRED alert!
    const nowSec = Math.floor(fakeNowMs / 1000);
    const createdInv = await createQrEnvelope(
      { ...INPUTS['trade-invite'], chain: 'evm:31337', lifetimeSeconds: 300 },
      qrDeps('pbt-panel-exp', nowSec),
    );
    assert.equal(createdInv.ok, true, `${tag}: trade-invite envelope created`);
    const encodedInv = await encodeQrText(createdInv.envelope, { ...qrEncodeDeps(), nowSeconds: () => nowSec });
    assert.equal(encodedInv.ok, true, `${tag}: trade-invite QR text encoded`);
    findNodes(inst.tree, n => n.props?.id === 'qr-public-text')[0].props.onChange({ currentTarget: { value: encodedInv.text } });
    inst.flush();
    findNodes(inst.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    await inst.waitFor(tree => findNodes(tree, n => n.props?.['data-qr-phase'])[0]?.props['data-qr-phase'] === 'review', 'trade-invite review loaded');
    assert.equal(intervals.size, 1, `${tag}: review with expiresAt registers 1s expiry timer`);
    const expTimer = [...intervals.values()][0];
    assert.equal(expTimer.ms, 1000, `${tag}: expiry interval is 1000ms`);

    // Advance clock to exact expiry - 60s -> timer fires -> auto-discard + EXPIRED alert!
    fakeNowMs = (nowSec + 240) * 1000;
    expTimer.fn();
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.props?.['data-qr-phase'])[0].props['data-qr-phase'], 'idle', `${tag}: expiry timer discards review at expiry - 60s`);
    assert.ok(textOf(inst.tree).includes(q.errors.EXPIRED), `${tag}: expiry timer displays EXPIRED alert`);
    assert.equal(intervals.size, 0, `${tag}: discarding review clears expiry interval`);

    // 4. visibilitychange hidden & pagehide discard active review; unmount removes all listeners!
    findNodes(inst.tree, n => n.props?.id === 'qr-fingerprint-file')[0].props.onChange({
      currentTarget: { files: [{ size: sampleBytes.length, async arrayBuffer() { return host.vmArrayBuffer(sampleBytes); } }] },
    });
    inst.flush();
    btnByText(q.fingerprintCreate).props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.['data-qr-phase'])[0]?.props['data-qr-phase'] === 'review', 'review before visibility hide');
    mockDoc.visibilityState = 'hidden';
    for (const fn of [...docListeners.get('visibilitychange')]) fn();
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.props?.['data-qr-phase'])[0].props['data-qr-phase'], 'idle', `${tag}: visibilitychange hidden discards active review`);

    inst.unmount();
    assert.equal(docListeners.get('visibilitychange')?.size ?? 0, 0, `${tag}: unmount removes visibilitychange listener`);
    assert.equal(winListeners.get('pagehide')?.size ?? 0, 0, `${tag}: unmount removes pagehide listener`);
    assert.equal(intervals.size, 0, `${tag}: unmount leaves 0 intervals`);
  } finally {
    host.disposeAll();
  }
});

test('PBT: LocalBackupVerification profileId/passphrase/empty-file guards, busy dispatch vs pre-dispatch invalidation, all error mappings, cross-profile rejection, and zeroization', async () => {
  const SEED = 0x10160001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-local-backup-verification`;
  const pid = randHex(rng, 32);
  const otherPid = randHex(rng, 32);
  const validReceipt = {
    profileId: pid,
    revision: 5,
    scope: 'complete-profile-v1',
    envelopeSha256: randHex(rng, 64),
    backupSha256: randHex(rng, 64),
  };

  // 1. SSR invalid profileId disables controls
  const invalidHtml = render(LocalBackupVerification, { profileId: 'NOT-VALID', busy: false, verify: async () => null });
  assert.match(invalidHtml, /type="file"[^>]*disabled=""/, `${tag}: invalid profileId disables file input`);
  assert.match(invalidHtml, /type="submit"[^>]*disabled=""/, `${tag}: invalid profileId disables submit`);

  // 2. Mounted full lifecycle
  const host = createHookHost(localBackupVerifyCode, 'LocalBackupVerifyBundle');
  try {
    const verifyCalls = [];
    let verifyReply = host.vmValue(validReceipt);
    let pendingVerify = null;
    let enteredVerify = null;
    let verifyThrows = false;
    const verify = cmd => {
      verifyCalls.push({ ...cmd, copy: Array.from(cmd.bytes) });
      if (enteredVerify) { enteredVerify.resolve(); enteredVerify = null; }
      if (verifyThrows) return Promise.reject(new Error('VERIFY_BOOM'));
      return pendingVerify ? pendingVerify.promise : Promise.resolve(verifyReply);
    };

    const fileInput = { value: '', files: [] };
    const passInput = { value: '' };
    let resets = 0;
    const formEl = {
      elements: {
        namedItem(name) {
          if (name === 'verification-file') return fileInput;
          if (name === 'verification-passphrase') return passInput;
          return null;
        },
      },
      reset() { resets++; fileInput.value = ''; fileInput.files = []; passInput.value = ''; },
    };

    const inst = host.mount('LocalBackupVerification', { profileId: pid, busy: false, verify }, {
      attachRef: el => (el.type === 'form' ? formEl : undefined),
    });
    const submit = () => findNodes(inst.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: formEl });

    // 2a. Missing file, empty passphrase, and passphrase.length === 1025 rejected before verify() with form reset!
    passInput.value = 'valid-pass'; fileInput.files = [];
    submit();
    assert.equal(passInput.value, '', `${tag}: missing file resets form clearing passphrase`);
    inst.flush();
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [m.backupVerifyFileRequired], `${tag}: missing file shows backupVerifyFileRequired`);

    passInput.value = ''; fileInput.files = [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([1, 2, 3]); } }];
    submit();
    inst.flush();
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [m.errors.INVALID_INPUT], `${tag}: empty passphrase shows INVALID_INPUT`);

    passInput.value = 'x'.repeat(1025); fileInput.files = [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([1, 2, 3]); } }];
    submit();
    inst.flush();
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [m.errors.INVALID_INPUT], `${tag}: >1024-char passphrase shows INVALID_INPUT`);
    assert.equal(verifyCalls.length, 0, `${tag}: preflight rejections make 0 verify calls`);

    // Empty 0-byte buffer triggers INVALID_INPUT (LocalBackupVerification.tsx:58), oversized triggers restoreFileHelp (LIMIT_EXCEEDED)!
    passInput.value = 'x'.repeat(1024); // exact 1024 admitted!
    fileInput.files = [{ size: 0, async arrayBuffer() { return host.vmArrayBuffer([]); } }];
    submit();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').length === 1, 'empty 0-byte file INVALID_INPUT');
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [m.errors.INVALID_INPUT], `${tag}: 0-byte buffer triggers INVALID_INPUT`);
    assert.equal(verifyCalls.length, 0, `${tag}: 0-byte buffer never calls verify`);

    passInput.value = 'valid-pass';
    fileInput.files = [{ size: MAX_BACKUP_BYTES + 1, async arrayBuffer() { return host.vmArrayBuffer([1]); } }];
    submit();
    await inst.waitFor(tree => textOf(tree).includes(m.restoreFileHelp) && findNodes(tree, n => n.props?.role === 'alert').length === 1, 'oversized file restoreFileHelp');
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [m.restoreFileHelp], `${tag}: LIMIT_EXCEEDED maps to restoreFileHelp`);

    // 2b. Clean verify at exact passphrase=1024: zeroizes bytes, renders verified receipt + backupSha256!
    passInput.value = 'a'.repeat(1024);
    fileInput.files = [{ size: 4, async arrayBuffer() { return host.vmArrayBuffer([11, 22, 33, 44]); } }];
    submit();
    await inst.waitFor(tree => textOf(tree).includes(validReceipt.backupSha256), 'verified receipt rendered');
    assert.equal(verifyCalls.length, 1, `${tag}: exact 1024-char passphrase admitted`);
    assert.deepEqual(verifyCalls[0].copy, [11, 22, 33, 44], `${tag}: exact bytes delivered to verify`);
    assert.ok(verifyCalls[0].bytes.every(b => b === 0), `${tag}: runBoundedImport zeroizes backup bytes`);
    assert.ok(textOf(inst.tree).includes(m.backupVerified(pid, validReceipt.revision)), `${tag}: verified header rendered`);

    // 2c. All 5 string/null error responses + foreign profileId receipt -> backupVerifyMismatch + thrown -> PROTOCOL_ERROR!
    for (const [reply, throwing, expected] of [
      ['BACKUP_MISMATCH', false, m.backupVerifyMismatch],
      ['AUTHENTICATION_FAILED', false, m.errors.AUTHENTICATION_FAILED],
      ['INVALID_INPUT', false, m.errors.INVALID_INPUT],
      ['BUSY', false, m.errors.BUSY],
      ['UNKNOWN_CODE', false, m.errors.PROTOCOL_ERROR],
      [null, false, m.errors.PROTOCOL_ERROR],
      [host.vmValue({ ...validReceipt, profileId: otherPid }), false, m.backupVerifyMismatch],
      [null, true, m.errors.PROTOCOL_ERROR],
    ]) {
      verifyReply = reply;
      verifyThrows = throwing;
      passInput.value = 'valid-pass';
      fileInput.files = [{ size: 2, async arrayBuffer() { return host.vmArrayBuffer([5, 6]); } }];
      const callsBefore = verifyCalls.length;
      submit();
      await inst.waitFor(tree => verifyCalls.length === callsBefore + 1 && findNodes(tree, n => n.props?.role === 'alert').length === 1, `reply=${String(reply)}`);
      assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [expected], `${tag} reply=${String(reply)}: exact alert copy`);
    }
    verifyThrows = false;
    verifyReply = host.vmValue(validReceipt);

    // 2d. Competing busy=true BEFORE dispatch aborts file read (0 verify calls); busy=true AFTER dispatch keeps working & settles once parent releases busy=false!
    const heldRead = host.vmDeferred();
    passInput.value = 'valid-pass';
    fileInput.files = [{ size: 3, arrayBuffer: () => heldRead.promise }];
    const callsBeforePreBusy = verifyCalls.length;
    try {
      submit();
      inst.flush();
      assert.equal(findNodes(inst.tree, n => n.type === 'form')[0].props['aria-busy'], true, `${tag}: working=true during file read`);
      // Competing parent busy=true BEFORE verify dispatch revokes attempt!
      inst.rerender({ profileId: pid, busy: true, verify });
      assert.equal(findNodes(inst.tree, n => n.type === 'form')[0].props['aria-busy'], false, `${tag}: pre-dispatch parent busy=true revokes reading attempt`);
      heldRead.resolve(host.vmArrayBuffer([1, 2, 3]));
      await heldRead.promise;
    } finally {
      heldRead.resolve(host.vmArrayBuffer([1]));
    }
    inst.rerender({ profileId: pid, busy: false, verify });
    assert.equal(verifyCalls.length, callsBeforePreBusy, `${tag}: pre-dispatch parent busy=true prevented verify() dispatch`);

    // Post-dispatch parent busy=true preserves active dispatched verification and settles when busy clears!
    pendingVerify = host.vmDeferred();
    enteredVerify = Promise.withResolvers();
    passInput.value = 'valid-pass';
    fileInput.files = [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([7, 8, 9]); } }];
    try {
      submit();
      await withTimeout(enteredVerify.promise, 'LocalBackupVerification enteredVerify');
      inst.flush();
      inst.rerender({ profileId: pid, busy: true, verify });
      assert.equal(findNodes(inst.tree, n => n.type === 'form')[0].props['aria-busy'], true, `${tag}: post-dispatch parent busy=true preserves dispatched working state`);
      pendingVerify.resolve(host.vmValue(validReceipt));
      await pendingVerify.promise;
    } finally {
      pendingVerify.resolve('BUSY');
      pendingVerify = null;
    }
    inst.rerender({ profileId: pid, busy: false, verify });
    assert.ok(textOf(inst.tree).includes(validReceipt.backupSha256), `${tag}: dispatched verification renders receipt once parent busy clears`);

    // 2e. Cancel button while pending sets m.backupVerifyCancelled (role=status) and ignores late receipt!
    pendingVerify = host.vmDeferred();
    enteredVerify = Promise.withResolvers();
    passInput.value = 'valid-pass';
    fileInput.files = [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([1, 2, 3]); } }];
    try {
      submit();
      await withTimeout(enteredVerify.promise, 'enteredVerify before cancel');
      inst.flush();
      findNodes(inst.tree, n => n.type === 'button' && textOf(n) === m.backupVerifyCancel)[0].props.onClick();
      inst.flush();
      assert.ok(findNodes(inst.tree, n => n.props?.role === 'status').map(textOf).includes(m.backupVerifyCancelled), `${tag}: cancel renders backupVerifyCancelled status`);
      pendingVerify.resolve(host.vmValue(validReceipt));
      await pendingVerify.promise;
    } finally {
      pendingVerify.resolve('BUSY');
      pendingVerify = null;
    }
    inst.flush();
    assert.equal(textOf(inst.tree).includes(validReceipt.backupSha256), false, `${tag}: late receipt after cancel ignored`);

    const resetsBeforeUnmount = resets;
    inst.unmount();
    assert.ok(resets > resetsBeforeUnmount, `${tag}: unmount resets form`);
  } finally {
    host.disposeAll();
  }
});
