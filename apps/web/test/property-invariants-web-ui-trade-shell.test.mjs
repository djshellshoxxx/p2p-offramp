import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'vite';

import { deriveTradeStatus, effectiveRate, recommendedFundingDeadline } from '../../../packages/domain/index.ts';
import { MAX_BACKUP_BYTES, MAX_DRAFT_INSTRUCTIONS_BYTES, MAX_VAULT_PROFILES } from '../../../packages/schemas/index.ts';
import { TradeTermsReview, acceptanceExpired } from '../src/ui/trade/TradeTermsReview.tsx';
import { TradeSummary } from '../src/ui/trade/TradeSummary.tsx';
import { TradeStatusCard } from '../src/ui/trade/TradeStatusCard.tsx';
import { TradeDraftPanel } from '../src/ui/trade/TradeDraftPanel.tsx';
import { tradeMessages as t } from '../src/ui/trade/trade-messages.ts';
import { describeDeadline, formatFiatMinor, formatUnits } from '../src/ui/trade/trade-terms-display.ts';
import { evidenceCopy, nextActionCopy, paymentCopy, reasonCopy, requirementCopy, requirementStateCopy, statusCopy, stepCopy } from '../src/ui/trade/trade-status-copy.ts';
import { LocalnetTradeStatus, STATUS_TICK_MS } from '../src/localnet/LocalnetTradeStatus.tsx';
import { BackupVerificationForm } from '../src/ui/BackupVerificationForm.tsx';
import { UnlockForm, ExportForm, CreateForm, RestoreForm } from '../src/ui/VaultForms.tsx';
import { messages as m } from '../src/ui/messages.ts';
import { errorMessage } from '../src/ui/routes.ts';
import { englishGroup } from '../src/ui/locale/en.ts';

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
function countOccurrences(haystack, needle) {
  let count = 0;
  let pos = 0;
  while (needle.length > 0 && (pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}
function withTimeout(promise, label, ms = 5000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
function flushMacrotask() {
  const channel = new MessageChannel();
  return new Promise(resolve => {
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

// --- Reusable Vite + VM path-keyed child-reconciling hook harness (no jsdom, no string replacement hacks) ---
const localPath = rel => fileURLToPath(new URL(rel, import.meta.url));
const FRAGMENT = Symbol.for('pbt.trade.shell.fragment');

async function compileUiModule(relPath, bundleName) {
  const entry = localPath(relPath);
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [{
      name: `pbt-trade-shell-${bundleName}`,
      enforce: 'pre',
      resolveId(id) {
        if (id === 'react' || id === 'react/jsx-runtime') return `\0pbt-ts-${id}`;
      },
      load(id) {
        if (id === '\0pbt-ts-react') {
          return ['useEffect', 'useLayoutEffect', 'useMemo', 'useRef', 'useState', 'useSyncExternalStore', 'useId']
            .map(n => `export const ${n} = (...args) => globalThis.__hooks.${n}(...args);`).join('\n');
        }
        if (id === '\0pbt-ts-react/jsx-runtime') {
          return `export const Fragment = Symbol.for('pbt.trade.shell.fragment');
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
  localnetTradeStatusCode,
  backupVerificationCode,
  vaultFormsCode,
  tradeDraftPanelCode,
] = await Promise.all([
  compileUiModule('../src/localnet/LocalnetTradeStatus.tsx', 'LocalnetTradeStatusBundle'),
  compileUiModule('../src/ui/BackupVerificationForm.tsx', 'BackupVerificationBundle'),
  compileUiModule('../src/ui/VaultForms.tsx', 'VaultFormsBundle'),
  compileUiModule('../src/ui/trade/TradeDraftPanel.tsx', 'TradeDraftPanelBundle'),
]);

const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

function findNodes(node, pred) {
  if (!node) return [];
  if (Array.isArray(node)) return node.flatMap(child => findNodes(child, pred));
  if (typeof node !== 'object') return [];
  return [...(pred(node) ? [node] : []), ...findNodes(node.props?.children, pred)];
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return node.props ? textOf(node.props.children) : '';
}

function createHookHost(code, bundleName, extraEnv = {}) {
  const handles = [];
  const env = {
    AbortController, AbortSignal, EventTarget, Blob, URL, TextEncoder, TextDecoder, performance, crypto: webcrypto,
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {}, getElementById: () => null },
    window: { addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout, setInterval, clearInterval, location: { hash: '#/offers' } },
    navigator: {},
    ...extraEnv,
    __hooks: null,
  };
  runInNewContext(
    `globalThis.HTMLInputElement = class HTMLInputElement { constructor(v = '') { this.value = v; this.focused = 0; } focus() { this.focused++; } };\n${code}\n;globalThis.__vmJsonParse = JSON.parse;\nglobalThis.__vmArrayBuffer = arr => new Uint8Array(arr).buffer;\nglobalThis.__vmZeroBuffer = len => new ArrayBuffer(len);\nglobalThis.__vmUint8Array = arr => new Uint8Array(arr);\nglobalThis.__vmDeferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); promise.catch(() => {}); return { promise, resolve, reject }; };`,
    env,
  );
  const exportsObj = env[bundleName];
  const vmValue = value => env.__vmJsonParse(JSON.stringify(value));
  const vmArrayBuffer = arr => env.__vmArrayBuffer(arr);
  const vmZeroBuffer = len => env.__vmZeroBuffer(len);
  const vmUint8Array = arr => env.__vmUint8Array(arr);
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
    let unmountedSetStates = 0;
    let props = initialProps;
    let tree = null;
    const mountId = handles.length + 1;
    const formElement = options.formElement ?? null;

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
          if (!mounted || !inst.active) {
            unmountedSetStates++;
            return;
          }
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
      useId() {
        const inst = currentInst;
        const at = inst.idAt++;
        if (!(at in inst.ids)) inst.ids[at] = `pbt-ts-id-${mountId}-${inst.path}-${at}`;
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
      if (el.type === 'form' && el.props?.ref && formElement) {
        el.props.ref.current = formElement;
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
      get unmountedSetStates() { return unmountedSetStates; },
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
    vmUint8Array,
    vmDeferred,
    mount,
    disposeAll() { for (const h of handles) h.unmount(); },
  };
}

function makeReview(rng, overrides = {}) {
  const seller = `0x${randHex(rng, 40)}`;
  const buyer = `0x${randHex(rng, 40)}`;
  const contract = `0x${randHex(rng, 40)}`;
  return {
    network: { id: 'local-evm', chainId: '31337', environment: 'local' },
    deployment: { id: 'escrow-local-v1', address: contract, protocolVersion: 1 },
    asset: { id: 'native', kind: 'native', address: null, decimals: 18 },
    orderId: randHex(rng, 64),
    revision: '1',
    sellerNonce: randHex(rng, 64),
    seller,
    buyer,
    amountBaseUnits: '1000000000000000000',
    acceptBeforeSeconds: '1700000900',
    escrowExpirySeconds: '1700086400',
    agreement: {
      fiatCurrency: 'USD',
      fiatMinorUnits: '5000',
      fiatScale: 2,
      paymentInstructions: `Synthetic bank transfer ref ${randHex(rng, 8)}`,
      capabilities: [],
    },
    privateAgreementSha256: randHex(rng, 64),
    capabilitiesSha256: randHex(rng, 64),
    unsupportedCapabilities: [],
    ...overrides,
  };
}

test('PBT: TradeTermsReview & TradeSummary inert display, source classes, warning ordering, unshortened addresses, XSS/bidi screening, invalid fallbacks, and BigInt rate oracle', () => {
  const SEED = 0x10010001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-terms-review`;
  const summaryCopy = englishGroup('tradeSummary');

  // 1. Seeded combinations across all 4 sources, native + ERC-20, exact vs rounded BigInt rates, uint256 max, expired vs active, capabilities
  const sourceSpecs = [
    { source: 'file', cls: 'helper', copy: t.sourceFile },
    { source: 'synthetic-sample', cls: 'warning', copy: t.sourceSynthetic },
    { source: 'saved-review', cls: 'helper', copy: t.sourceSaved },
    { source: 'local-draft', cls: 'helper', copy: t.sourceDraft },
  ];
  const amountCases = [
    { decimals: 18, amountBaseUnits: '1000000000000000000', fiatMinorUnits: '5000', fiatScale: 2 },
    { decimals: 18, amountBaseUnits: '3000000000000000000', fiatMinorUnits: '10000', fiatScale: 2 },
    { decimals: 6, amountBaseUnits: '25000000', fiatMinorUnits: '2500', fiatScale: 2 },
    { decimals: 18, amountBaseUnits: ((1n << 256n) - 1n).toString(), fiatMinorUnits: '99999999', fiatScale: 2 },
  ];

  for (let i = 0; i < 16; i++) {
    const src = sourceSpecs[i % sourceSpecs.length];
    const ac = amountCases[i % amountCases.length];
    const isErc20 = i % 2 === 1;
    const isExpired = i % 3 === 0;
    const hasCap = i % 4 === 0;
    const tokenAddr = `0x${randHex(rng, 40)}`;
    const nowSeconds = isExpired ? '1700000900' : '1700000000';
    const rev = makeReview(rng, {
      revision: String(700 + i),
      asset: isErc20
        ? { id: 'test-usd', kind: 'erc20', address: tokenAddr, decimals: ac.decimals }
        : { id: 'native', kind: 'native', address: null, decimals: ac.decimals },
      amountBaseUnits: ac.amountBaseUnits,
      agreement: {
        fiatCurrency: 'USD',
        fiatMinorUnits: ac.fiatMinorUnits,
        fiatScale: ac.fiatScale,
        paymentInstructions: `Synthetic ref <script>${randHex(rng, 6)}</script>`,
        capabilities: hasCap ? [{ id: 'cap.test', version: '1.0' }] : [],
      },
      unsupportedCapabilities: hasCap ? ['cap.test'] : [],
    });

    const html = render(TradeTermsReview, { review: rev, nowSeconds, source: src.source });
    assert.doesNotMatch(html, /<button|<form|<input|<select|<textarea|href=/i, `${tag} iter=${i}: TradeTermsReview is strictly inert`);
    assert.equal(html.includes('<script>'), false, `${tag} iter=${i}: XSS payload escaped`);
    assert.doesNotMatch(html, /…|\.\.\./, `${tag} iter=${i}: addresses never truncated`);
    assert.ok(html.includes(`<p class="${src.cls}">${htmlText(src.copy)}</p>`), `${tag} iter=${i}: exact source class=${src.cls} and copy`);
    assert.equal(html.includes(`<dt>${htmlText(t.tokenAddress)}</dt>`), isErc20, `${tag} iter=${i}: tokenAddress row matches ERC-20`);
    assert.ok(html.includes(isErc20 ? htmlText(t.assetToken) : htmlText(t.assetNative)), `${tag} iter=${i}: asset kind label exact`);

    // Full unshortened addresses
    for (const addr of [rev.seller, rev.buyer, rev.deployment.address, ...(isErc20 ? [tokenAddr] : [])]) {
      assert.ok(html.includes(`<code class="exact"><bdi dir="ltr">${addr}</bdi></code>`), `${tag} iter=${i}: full address ${addr}`);
    }

    // Critical warnings MUST be present (index >= 0) AND strictly precede payment instructions
    const instrIdx = html.indexOf('&lt;script&gt;');
    const riskIdx = html.indexOf(htmlText(t.risk));
    const safetyIdx = html.indexOf(htmlText(t.paymentSafetyTitle));
    assert.ok(instrIdx > 0, `${tag} iter=${i}: escaped instructions present`);
    assert.ok(riskIdx >= 0 && riskIdx < instrIdx, `${tag} iter=${i}: settlement risk present and precedes instructions`);
    assert.ok(safetyIdx >= 0 && safetyIdx < instrIdx, `${tag} iter=${i}: payment safety present and precedes instructions`);

    // Technical disclosure details exact <dt>/<dd> fields (unshadowed revision!)
    assert.ok(html.includes(`<dt>${htmlText(t.deployment)}</dt><dd>${htmlText(rev.deployment.id)}</dd>`), `${tag} iter=${i}: exact deployment row`);
    assert.ok(html.includes(`<dt>${htmlText(t.revision)}</dt><dd>${rev.revision}</dd>`), `${tag} iter=${i}: exact unshadowed revision row`);
    for (const fieldVal of [rev.orderId, rev.sellerNonce, rev.privateAgreementSha256, rev.capabilitiesSha256]) {
      assert.ok(html.includes(`<code class="exact"><bdi dir="ltr">${fieldVal}</bdi></code>`), `${tag} iter=${i}: technical disclosure exact code ${fieldVal.slice(0, 12)}`);
    }
    assert.ok(html.includes(htmlText(t.termsDigestUnavailable)), `${tag} iter=${i}: termsDigestUnavailable shown`);

    // Blocked list invariants
    assert.ok(html.includes(`<li>${htmlText(t.blockedTrading)}</li>`), `${tag} iter=${i}: blockedTrading always present`);
    assert.equal(html.includes(`<li>${htmlText(t.blockedExpired)}</li>`), isExpired, `${tag} iter=${i}: blockedExpired matches expired=${isExpired}`);
    assert.equal(html.includes(`<li>${htmlText(t.blockedCapabilities)}</li>`), hasCap, `${tag} iter=${i}: blockedCapabilities matches hasCap=${hasCap}`);
    assert.equal(html.includes(htmlText(t.capabilityUnsupported)), hasCap, `${tag} iter=${i}: unsupported capability tag matches`);
    assert.equal(html.includes(htmlText(t.capabilitiesNone)), !hasCap, `${tag} iter=${i}: capabilitiesNone shown iff 0 capabilities`);

    // TradeSummary BigInt rate, crypto/fiat formatting, and recommendedFundingDeadline oracle
    const expectedRate = effectiveRate({
      amountBaseUnits: rev.amountBaseUnits,
      decimals: rev.asset.decimals,
      fiatMinorUnits: rev.agreement.fiatMinorUnits,
      fiatScale: rev.agreement.fiatScale,
    });
    const sumHtml = render(TradeSummary, { review: rev, nowSeconds });
    assert.equal(expectedRate.ok, true, `${tag} iter=${i}: valid positive amounts yield rate`);
    assert.ok(sumHtml.includes(`<span class="amount">${expectedRate.value.perWholeUnit} USD</span>`), `${tag} iter=${i}: exact perWholeUnit rendered`);
    assert.equal(sumHtml.includes(htmlText(summaryCopy.priceRounded)), !expectedRate.value.exact, `${tag} iter=${i}: priceRounded matches !exact`);
    const lockBy = recommendedFundingDeadline(rev.acceptBeforeSeconds, rev.escrowExpirySeconds);
    assert.ok(lockBy !== null, `${tag} iter=${i}: recommendedFundingDeadline present`);
    const expectedAccept = describeDeadline(lockBy, nowSeconds);
    assert.ok(expectedAccept.ok && sumHtml.includes(htmlText(expectedAccept.value.text)), `${tag} iter=${i}: TradeSummary acceptBy uses recommendedFundingDeadline`);
  }

  // 2. Instruction screening: empty, bidi control chars -> hidden alert, mixed-script -> alert + pre; capability version newline/bidi -> versionHidden
  const emptyRev = makeReview(rng, { agreement: { ...makeReview(rng).agreement, paymentInstructions: '' } });
  assert.ok(render(TradeTermsReview, { review: emptyRev, nowSeconds: '1700000000', source: 'file' }).includes(htmlText(t.instructionsEmpty)), `${tag}: empty instructions copy`);

  const bidiRev = makeReview(rng, {
    agreement: {
      ...makeReview(rng).agreement,
      paymentInstructions: 'Pay \u202eSECRET-BIDI-123',
      capabilities: [
        { id: 'cap.nl', version: 'v1\ninjected-nl' },
        { id: 'cap.bidi', version: 'v2\u202einjected-bidi' },
        { id: 'cap.ok', version: 'v3-clean' },
      ],
    },
    unsupportedCapabilities: [],
  });
  const bidiHtml = render(TradeTermsReview, { review: bidiRev, nowSeconds: '1700000000', source: 'file' });
  assert.ok(bidiHtml.includes(htmlText(t.instructionsHidden)), `${tag}: bidi instructions hidden`);
  assert.equal(bidiHtml.includes('SECRET-BIDI-123'), false, `${tag}: hidden bidi instructions never leaked`);
  assert.equal(countOccurrences(bidiHtml, htmlText(t.versionHidden)), 2, `${tag}: both newline and bidi capability versions hidden`);
  assert.equal(bidiHtml.includes('injected-nl'), false, `${tag}: newline capability version never leaked`);
  assert.equal(bidiHtml.includes('injected-bidi'), false, `${tag}: bidi capability version never leaked`);
  assert.ok(bidiHtml.includes('<bdi>v3-clean</bdi>'), `${tag}: clean capability version isolated in <bdi>`);
  assert.equal(bidiHtml.includes(htmlText(t.capabilityUnsupported)), false, `${tag}: supported listed capabilities omit capabilityUnsupported tag`);

  const mixedRev = makeReview(rng, {
    agreement: { ...makeReview(rng).agreement, paymentInstructions: 'Bank P\u0430yment' },
  });
  const mixedHtml = render(TradeTermsReview, { review: mixedRev, nowSeconds: '1700000000', source: 'file' });
  assert.ok(mixedHtml.includes(`role="alert">${htmlText(t.mixedScript)}`), `${tag}: mixed-script warning rendered as alert`);
  assert.ok(mixedHtml.includes('<pre class="instructions">Bank P\u0430yment</pre>'), `${tag}: mixed-script keeps preformatted instructions visible`);

  // 3. Invalid amount/fiat/address/deadline fallbacks & zero-amount priceUnavailable in TradeSummary + TradeTermsReview
  const badRev = makeReview(rng, {
    seller: 'not-an-address',
    amountBaseUnits: '0',
    acceptBeforeSeconds: 'bad-ts',
    escrowExpirySeconds: 'bad-exp',
    agreement: { ...makeReview(rng).agreement, fiatMinorUnits: 'bad-fiat' },
  });
  const badSumHtml = render(TradeSummary, { review: badRev, nowSeconds: '1700000000' });
  assert.ok(badSumHtml.includes(htmlText(summaryCopy.priceUnavailable)), `${tag}: zero amount renders priceUnavailable in TradeSummary`);
  assert.ok(badSumHtml.includes(`<span class="notice error">${htmlText(t.invalid)}</span>`), `${tag}: malformed fields render invalid notice in TradeSummary`);
  const badTermsHtml = render(TradeTermsReview, { review: badRev, nowSeconds: '1700000000', source: 'file' });
  assert.ok([...badTermsHtml.matchAll(/<span class="notice error">/g)].length >= 4, `${tag}: malformed seller/fiat/deadlines render invalid fallbacks in TradeTermsReview`);

  // 4. acceptanceExpired exact boundary
  const boundaryRev = makeReview(rng, { acceptBeforeSeconds: '1700000900' });
  assert.equal(acceptanceExpired(boundaryRev, '1700000899'), false, `${tag}: 1s before acceptBefore -> not expired`);
  assert.equal(acceptanceExpired(boundaryRev, '1700000900'), true, `${tag}: exact acceptBefore -> expired`);
  assert.equal(acceptanceExpired(boundaryRev, '1700000901'), true, `${tag}: 1s after acceptBefore -> expired`);
  assert.equal(acceptanceExpired(boundaryRev, 'not-a-number'), true, `${tag}: invalid clock -> fail-closed expired`);
});

test('PBT: TradeStatusCard exhaustive deriveTradeStatus matrix, PAYMENT_EVIDENCE_NON_AUTHORITY, heading/context/expiry/requirements/simulatedPayment invariants', () => {
  const SEED = 0x10020001;
  const tag = `seed=0x${SEED.toString(16)} tag=ui-trade-status-card`;
  const s = englishGroup('tradeStatus');

  const cases = [
    { role: 'buyer', negotiation: 'accepted', peerAcceptance: 'verified', chain: { state: 'absent', finality: 'finalized', freshness: 'fresh' }, pendingActions: [], chainTimeSeconds: '1700000000' },
    { role: 'buyer', negotiation: 'accepted', peerAcceptance: 'verified', chain: { state: 'funded', finality: 'finalized', freshness: 'fresh' }, pendingActions: [], chainTimeSeconds: '1700000000' },
    { role: 'seller', negotiation: 'accepted', peerAcceptance: 'verified', chain: { state: 'funded', finality: 'finalized', freshness: 'fresh' }, pendingActions: [], chainTimeSeconds: '1700000000' },
    { role: 'seller', negotiation: 'accepted', peerAcceptance: 'verified', chain: { state: 'funded', finality: 'finalized', freshness: 'fresh' }, pendingActions: [], chainTimeSeconds: '1700086400' },
    { role: 'buyer', negotiation: 'accepted', peerAcceptance: 'verified', chain: { state: 'released', finality: 'finalized', freshness: 'fresh' }, pendingActions: [], chainTimeSeconds: '1700000000' },
    { role: 'seller', negotiation: 'accepted', peerAcceptance: 'verified', chain: { state: 'refunded', finality: 'finalized', freshness: 'fresh' }, pendingActions: [], chainTimeSeconds: '1700086500' },
    { role: 'buyer', negotiation: 'accepted', peerAcceptance: 'verified', chain: { state: 'funded', finality: 'finalized', freshness: 'stale' }, pendingActions: [], chainTimeSeconds: '1700000000' },
    { role: 'buyer', negotiation: 'accepted', peerAcceptance: 'invalid', chain: { state: 'funded', finality: 'finalized', freshness: 'fresh' }, pendingActions: [], chainTimeSeconds: '1700000000' },
    { role: 'buyer', negotiation: 'accepted', peerAcceptance: 'verified', chain: { state: 'funded', finality: 'finalized', freshness: 'fresh' }, pendingActions: ['release'], chainTimeSeconds: '1700000000' },
    { role: 'buyer', negotiation: 'cancelled', peerAcceptance: 'absent', chain: null, pendingActions: [], chainTimeSeconds: '1700000000' },
  ];

  let sawFollowAgreed = false;
  let sawDoNotPay = false;
  let sawUncheckedPay = false;
  let sawExpiryShown = false;
  let sawRequirements = false;

  for (let i = 0; i < cases.length; i++) {
    const cfg = cases[i];
    const view = deriveTradeStatus({
      ...cfg,
      deviceTimeSeconds: cfg.chainTimeSeconds,
      acceptBeforeSeconds: '1700003600',
      escrowExpirySeconds: '1700086400',
    });
    const headingLevel = i % 2 === 0 ? 3 : 4;
    const expectedTitleTag = headingLevel === 4 ? 'h4' : 'h3';
    const expectedSubTag = headingLevel === 4 ? 'h5' : 'h4';
    const useContext = i % 2 === 1;
    const simMarker = `SIMULATED-PAYMENT-NODE-${i}`;
    const html = render(TradeStatusCard, {
      view,
      headingId: `status-${i}`,
      headingLevel,
      contextLabelId: useContext ? `trade-ctx-${i}` : undefined,
      contextLabel: useContext ? `ctx-${i}` : undefined,
      escrowExpirySeconds: '1700086400',
      chainTimeSeconds: cfg.chainTimeSeconds,
      simulatedPayment: createElement('p', null, simMarker),
    });

    assert.doesNotMatch(html, /<button|<form|<input|<select|<textarea|href=/i, `${tag} case=${i}: TradeStatusCard renders zero controls or links`);
    assert.ok(html.includes(`data-trade-status="${view.status}"`), `${tag} case=${i}: exact data-trade-status`);
    assert.ok(html.includes(`<${expectedTitleTag} id="status-${i}" class="status-card-title">`), `${tag} case=${i}: exact title heading level ${expectedTitleTag}`);
    assert.ok(html.includes(`<${expectedSubTag} class="status-card-subtitle">`), `${tag} case=${i}: exact sub-heading level ${expectedSubTag}`);
    assert.ok(
      html.includes(`aria-labelledby="${useContext ? `trade-ctx-${i} status-${i}` : `status-${i}`}"`),
      `${tag} case=${i}: exact aria-labelledby`,
    );
    assert.equal(html.includes(`<span class="visually-hidden"> ctx-${i}</span>`), useContext, `${tag} case=${i}: visually-hidden contextLabel matches`);
    assert.ok(html.includes(htmlText(statusCopy(view.status).text)), `${tag} case=${i}: status copy rendered`);
    assert.ok(html.includes(htmlText(evidenceCopy(view.evidence))), `${tag} case=${i}: evidence copy rendered`);
    assert.ok(html.includes(htmlText(s.notAuthority)), `${tag} case=${i}: notAuthority footer always rendered`);
    if (view.reason) assert.ok(html.includes(htmlText(reasonCopy(view.reason))), `${tag} case=${i}: reason copy rendered`);

    // Expiry shown ONLY when status is in-escrow or refund-available
    const expectExpiry = view.status === 'in-escrow' || view.status === 'refund-available';
    assert.equal(html.includes(`${htmlText(s.expiryLabel)}: `), expectExpiry, `${tag} case=${i}: expiry display matches active escrow status=${view.status}`);
    if (expectExpiry) sawExpiryShown = true;

    // simulatedPayment ONLY renders when paymentGuidance === 'follow-agreed-instructions'
    const allowSim = view.paymentGuidance === 'follow-agreed-instructions';
    assert.equal(html.includes(simMarker), allowSim, `${tag} case=${i}: simulatedPayment strictly gated on follow-agreed-instructions`);
    if (allowSim) {
      sawFollowAgreed = true;
    } else {
      assert.ok(html.includes(htmlText(nextActionCopy(view.nextAction))), `${tag} case=${i}: nextActionCopy shown when sim suppressed`);
      const pCopy = paymentCopy(view.paymentGuidance);
      if (view.paymentGuidance === 'do-not-pay') {
        sawDoNotPay = true;
        assert.ok(html.includes(`<p class="warning"><strong>${htmlText(pCopy)}</strong></p>`), `${tag} case=${i}: do-not-pay rendered with warning class`);
      }
    }

    // PAYMENT_EVIDENCE_NON_AUTHORITY: step 3 ("pay") NEVER data-state="done"; when passed -> "unchecked" + stepStateNotChecked; terminal "done" -> data-state="done" without aria-current
    const stepMatches = [...html.matchAll(/<li data-state="([^"]+)"( aria-current="step")?>/g)];
    if (view.progress) {
      assert.equal(stepMatches.length, 5, `${tag} case=${i}: 5 progress steps rendered`);
      assert.notEqual(stepMatches[2][1], 'done', `${tag} case=${i}: pay step NEVER marked done`);
      if (view.progress.current === 'done') {
        assert.equal(stepMatches[2][1], 'unchecked', `${tag} case=${i}: passed pay step marked unchecked`);
        assert.ok(html.includes(htmlText(s.stepStateNotChecked)), `${tag} case=${i}: stepStateNotChecked shown on passed pay step`);
        assert.equal(stepMatches[4][1], 'done', `${tag} case=${i}: terminal done step marked done`);
        assert.equal(stepMatches[4][2], undefined, `${tag} case=${i}: terminal done step omits aria-current`);
        sawUncheckedPay = true;
      }
      assert.ok(html.includes(htmlText(stepCopy('release', view.progress.path))), `${tag} case=${i}: path-specific 4th step (${view.progress.path}) copy rendered`);
      if (view.progress.path === 'refund') {
        assert.notEqual(stepCopy('release', 'refund'), stepCopy('release', 'release'), `${tag} case=${i}: refund step label differs from release step label`);
      }
    } else {
      assert.equal(stepMatches.length, 0, `${tag} case=${i}: null progress omits progress list`);
    }

    // Release requirements list
    if (view.releaseRequirements.length > 0) {
      sawRequirements = true;
      assert.ok(html.includes('<ul class="requirement-list">'), `${tag} case=${i}: requirement list rendered`);
      for (const req of view.releaseRequirements) {
        assert.ok(html.includes(htmlText(requirementCopy(req.id))), `${tag} case=${i}: requirement copy ${req.id}`);
        assert.ok(html.includes(htmlText(requirementStateCopy(req.state).text)), `${tag} case=${i}: requirement state ${req.state}`);
      }
    } else {
      assert.equal(html.includes('<ul class="requirement-list">'), false, `${tag} case=${i}: empty requirements omits list`);
    }
  }

  assert.ok(sawFollowAgreed && sawDoNotPay && sawUncheckedPay && sawExpiryShown && sawRequirements, `${tag}: exercised all critical TradeStatusCard branches`);
});

test('PBT: LocalnetTradeStatus exact clock cutoffs (29999/30000ms payment, 59999/60000ms freshness), mixedScript/consent guards, and mounted 5s interval tick & cleanup', () => {
  const SEED = 0x10020002;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-localnet-trade-status`;
  const tradeId = randHex(rng, 64);

  const makeRow = (patch = {}) => ({
    id: tradeId,
    sessionId: 's1',
    role: 'buyer',
    restored: false,
    seller: `0x${randHex(rng, 40)}`,
    buyer: `0x${randHex(rng, 40)}`,
    assetId: 'native',
    amountBaseUnits: '1000',
    fiatCurrency: 'USD',
    fiatMinorUnits: '1000',
    fiatScale: 2,
    canCheckPayment: true,
    payment: {
      termsHash: tradeId,
      instructions: 'Synthetic <img src=x onerror=alert(1)>',
      mixedScript: false,
      startedAtMs: 2_000_000,
      monotonicStartedAtMs: performance.timeOrigin + performance.now(),
      lifetimeMs: 30_000,
    },
    acceptBeforeSeconds: '1700003600',
    escrowExpirySeconds: '1700086400',
    peerAcceptance: 'both-verified',
    resumption: 'not-required',
    manualRiskAcknowledged: true,
    canResume: false,
    chainState: 'funded',
    chainObservedAtMs: 2_000_000,
    chainFresh: true,
    chainTimeSeconds: '1700000000',
    intents: [],
    chat: [],
    approval: null,
    tokenReadError: false,
    canApprove: false,
    canFund: false,
    canRelease: false,
    canRefund: false,
    ...patch,
  });
  const sessions = [{ id: 's1', role: 'buyer', state: 'accepted', selected: true, buyerAddress: '0x2', tradeId: null }];

  // 1. SSR exact boundary & gate matrix
  const payFresh = render(LocalnetTradeStatus, { trade: makeRow(), sessions, now: () => 2_029_999 });
  assert.ok(payFresh.includes('&lt;img src=x onerror=alert(1)&gt;'), `${tag}: +29999ms payment renders escaped instructions`);
  assert.equal(payFresh.includes('<img'), false, `${tag}: raw img tag escaped`);
  assert.ok(payFresh.includes(htmlText(t.simulatedPayment)) && payFresh.includes(htmlText(t.paymentChecked)), `${tag}: simulatedPayment & paymentChecked present`);
  assert.equal(payFresh.includes(htmlText(t.mixedScript)), false, `${tag}: mixedScript=false omits mixed-script alert`);

  const payMixed = render(LocalnetTradeStatus, {
    trade: makeRow({ payment: { ...makeRow().payment, mixedScript: true } }),
    sessions,
    now: () => 2_010_000,
  });
  assert.ok(payMixed.includes(`role="alert">${htmlText(t.mixedScript)}`), `${tag}: mixedScript=true renders alert`);

  // Payment gating vetoes: exact 30000ms expiry, unacknowledged manual risk, canCheckPayment=false, mismatched termsHash
  for (const [label, row, nowVal] of [
    ['expired-30000ms', makeRow(), 2_030_000],
    ['unacknowledged-risk', makeRow({ manualRiskAcknowledged: false }), 2_010_000],
    ['cannot-check-payment', makeRow({ canCheckPayment: false }), 2_010_000],
    ['mismatched-terms-hash', makeRow({ payment: { ...makeRow().payment, termsHash: randHex(rng, 64) } }), 2_010_000],
  ]) {
    const html = render(LocalnetTradeStatus, { trade: row, sessions, now: () => nowVal });
    assert.equal(html.includes('onerror=alert'), false, `${tag} veto=${label}: payment instructions suppressed`);
    assert.equal(html.includes(htmlText(t.simulatedPayment)), false, `${tag} veto=${label}: simulatedPayment suppressed`);
  }

  // Receipt gating: fresh released/refunded renders receipt; exact +60000ms stale becomes indeterminate & suppresses receipt; active funded suppresses receipt
  const receiptEl = () => createElement('div', { 'data-testid': 'receipt' }, 'RECEIPT-OK');
  assert.equal(render(LocalnetTradeStatus, { trade: makeRow({ chainState: 'funded' }), sessions, now: () => 2_010_000, renderReceipt: receiptEl }).includes('RECEIPT-OK'), false, `${tag}: in-escrow suppresses receipt`);
  for (const terminal of ['released', 'refunded']) {
    const edgeHtml = render(LocalnetTradeStatus, { trade: makeRow({ chainState: terminal }), sessions, now: () => 2_059_999, renderReceipt: receiptEl });
    assert.ok(edgeHtml.includes('RECEIPT-OK'), `${tag} ${terminal}: +59999ms renders receipt`);
    const staleHtml = render(LocalnetTradeStatus, { trade: makeRow({ chainState: terminal }), sessions, now: () => 2_060_000, renderReceipt: receiptEl });
    assert.equal(staleHtml.includes('RECEIPT-OK'), false, `${tag} ${terminal}: +60000ms suppresses receipt`);
    assert.match(staleHtml, /data-trade-status="indeterminate"/, `${tag} ${terminal}: +60000ms transitions to indeterminate`);
  }

  // 2. Mounted interval tick & cleanup on unmount: advancing clock across +30000ms and +60000ms re-evaluates dynamically on STATUS_TICK_MS!
  const intervals = new Map();
  let nextIntervalId = 1;
  let nowMs = 2_025_000;
  const host = createHookHost(localnetTradeStatusCode, 'LocalnetTradeStatusBundle', {
    setInterval(fn, ms) { const id = nextIntervalId++; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { intervals.delete(id); },
  });
  try {
    const trade = host.vmValue(makeRow());
    const vmSessions = host.vmValue(sessions);
    const inst = host.mount('LocalnetTradeStatus', { trade, sessions: vmSessions, now: () => nowMs });
    assert.equal(intervals.size, 1, `${tag}: mounted LocalnetTradeStatus registers 1 interval`);
    const registered = [...intervals.values()][0];
    assert.equal(registered.ms, STATUS_TICK_MS, `${tag}: interval uses exact STATUS_TICK_MS=${STATUS_TICK_MS}`);
    assert.ok(textOf(inst.tree).includes('Synthetic <img src=x onerror=alert(1)>'), `${tag}: initial fresh render shows instructions`);

    // Advance past 30000ms payment cutoff and fire interval tick -> instructions vanish!
    nowMs = 2_030_000;
    registered.fn();
    inst.flush();
    assert.equal(textOf(inst.tree).includes('Synthetic <img'), false, `${tag}: interval tick at +30000ms hides expired payment instructions`);
    assert.equal(findNodes(inst.tree, n => n.props?.['data-trade-status'])[0].props['data-trade-status'], 'in-escrow', `${tag}: still in-escrow at +30000ms`);

    // Advance past 60000ms chain freshness cutoff and fire interval tick -> indeterminate!
    nowMs = 2_060_000;
    registered.fn();
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.props?.['data-trade-status'])[0].props['data-trade-status'], 'indeterminate', `${tag}: interval tick at +60000ms marks trade indeterminate`);

    // Unmount clears interval cleanly!
    inst.unmount();
    assert.equal(intervals.size, 0, `${tag}: unmount clears STATUS_TICK_MS interval`);
  } finally {
    host.disposeAll();
  }
});

test('PBT: BackupVerificationForm SSR fail-closed + mounted passphrase wipe, size guard, bounded import zeroization, duplicate/cancel/scope-change/unmount races', async () => {
  const SEED = 0x10030001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-backup-verification-form`;
  const profileId = randHex(rng, 32);
  const receipt = {
    profileId,
    revision: 7,
    scope: 'complete-profile-v1',
    envelopeSha256: randHex(rng, 64),
    backupSha256: randHex(rng, 64),
  };

  // 1. SSR fail-closed: locked form disables controls and performs 0 service calls
  let ssrCalls = 0;
  const ssrServices = {
    subscribe: () => () => {},
    getSnapshot: () => ({ state: 'locked' }),
    selectionScope: () => 1,
    current: { state: 'locked' },
    profileId: null,
    verifyBackup: async () => { ssrCalls++; return { ok: false, error: { code: 'LOCKED' } }; },
    checkBackupVerification: async () => { ssrCalls++; return { ok: false, error: { code: 'LOCKED' } }; },
  };
  const bvfHtml = render(BackupVerificationForm, { services: ssrServices });
  assert.equal(ssrCalls, 0, `${tag}: SSR makes 0 service calls`);
  assert.match(bvfHtml, /autoComplete="off"|autocomplete="off"/i, `${tag}: form autocomplete=off`);
  assert.match(bvfHtml, /id="verification-file"[^>]*disabled=""/, `${tag}: locked file input disabled`);
  assert.match(bvfHtml, /id="verification-passphrase"[^>]*maxLength="1024"|id="verification-passphrase"[^>]*maxlength="1024"/i, `${tag}: passphrase maxLength=1024`);
  assert.match(bvfHtml, /id="verification-passphrase"[^>]*disabled=""/, `${tag}: locked passphrase input disabled`);
  assert.match(bvfHtml, /<button class="primary" type="submit" disabled="">/, `${tag}: locked verify submit disabled`);

  // 2. Mounted full lifecycle
  const host = createHookHost(backupVerificationCode, 'BackupVerificationBundle');
  try {
    let state = { state: 'locked' };
    let scope = 1;
    let activeProfileId = profileId;
    const subs = new Set();
    const emit = () => { for (const fn of [...subs]) fn(); };
    const calls = [];
    let pendingVerify = null;
    let enteredVerify = null;
    let pendingCheck = null;
    let verifyReply = host.vmValue({ ok: true, value: receipt });
    let checkReply = host.vmValue({ ok: true, value: { verification: null } });
    let verifyThrows = false;

    const services = {
      subscribe: fn => { subs.add(fn); return () => subs.delete(fn); },
      getSnapshot: () => state,
      get current() { return state; },
      get profileId() { return state.state === 'unlocked' ? activeProfileId : null; },
      selectionScope: () => scope,
      verifyBackup(bytes, passphrase, signal) {
        calls.push({ kind: 'verify', bytes, copy: Array.from(bytes), passphrase, signal });
        if (enteredVerify) { enteredVerify.resolve(); enteredVerify = null; }
        if (verifyThrows) return Promise.reject(new Error('STORAGE_BOOM'));
        return pendingVerify ? pendingVerify.promise : Promise.resolve(verifyReply);
      },
      checkBackupVerification(signal) {
        calls.push({ kind: 'check', signal });
        return pendingCheck ? pendingCheck.promise : Promise.resolve(checkReply);
      },
    };

    const passInput = { value: '' };
    const fileInput = { value: '', files: [] };
    let resets = 0;
    const formEl = {
      elements: {
        namedItem(name) {
          if (name === 'verification-passphrase') return passInput;
          if (name === 'verification-file') return fileInput;
          return null;
        },
      },
      reset() {
        resets++;
        passInput.value = '';
        fileInput.value = '';
        fileInput.files = [];
      },
    };

    const inst = host.mount('BackupVerificationForm', { services }, { formElement: formEl });
    const submitForm = () => findNodes(inst.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: formEl });
    const checkBtn = () => findNodes(inst.tree, n => n.type === 'button' && textOf(n) === m.backupVerifyCheck)[0];
    const cancelBtn = () => findNodes(inst.tree, n => n.type === 'button' && textOf(n) === m.backupVerifyCancel)[0];

    // 2a. Locked submit clears passphrase synchronously and displays backupVerifyLocked with 0 service calls
    passInput.value = 'SECRET_LOCKED_PASS';
    submitForm();
    assert.equal(passInput.value, '', `${tag}: locked submit wipes passphrase synchronously`);
    inst.flush();
    assert.equal(calls.length, 0, `${tag}: locked submit makes 0 service calls`);
    assert.ok(textOf(inst.tree).includes(m.backupVerifyLocked), `${tag}: locked submit displays backupVerifyLocked`);

    // Unlock profile
    state = { state: 'unlocked' };
    scope = 2;
    emit();
    inst.flush();

    // 2b. Missing file displays backupVerifyFileRequired and wipes passphrase synchronously
    passInput.value = 'SECRET_NO_FILE';
    fileInput.files = [];
    submitForm();
    assert.equal(passInput.value, '', `${tag}: missing file wipes passphrase synchronously`);
    inst.flush();
    assert.equal(calls.length, 0, `${tag}: missing file makes 0 service calls`);
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [m.backupVerifyFileRequired], `${tag}: missing file shows backupVerifyFileRequired alert`);

    // 2c. Oversized file (> MAX_BACKUP_BYTES) fails BEFORE calling arrayBuffer(); exact MAX_BACKUP_BYTES is admitted (M1)!
    let oversizedReads = 0;
    passInput.value = 'SECRET_OVERSIZE';
    fileInput.files = [{ size: MAX_BACKUP_BYTES + 1, async arrayBuffer() { oversizedReads++; return host.vmArrayBuffer([1, 2, 3]); } }];
    submitForm();
    assert.equal(passInput.value, '', `${tag}: oversized file wipes passphrase synchronously`);
    inst.flush();
    assert.equal(oversizedReads, 0, `${tag}: oversized file never invokes file.arrayBuffer()`);
    assert.equal(calls.length, 0, `${tag}: oversized file makes 0 service calls`);
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [errorMessage('LIMIT_EXCEEDED')], `${tag}: oversized file shows LIMIT_EXCEEDED alert`);

    // Exact boundary file.size === MAX_BACKUP_BYTES passes pre-check and calls arrayBuffer() & verifyBackup (M1)
    let exactReads = 0;
    passInput.value = 'SECRET_EXACT_BOUNDARY';
    fileInput.files = [{ size: MAX_BACKUP_BYTES, async arrayBuffer() { exactReads++; return host.vmArrayBuffer([9, 8, 7]); } }];
    submitForm();
    await inst.waitFor(tree => calls.length === 1 && textOf(tree).includes(receipt.envelopeSha256), 'exact MAX_BACKUP_BYTES boundary admitted');
    assert.equal(exactReads, 1, `${tag}: exact MAX_BACKUP_BYTES passes pre-check and reads buffer`);

    // 2d. Valid verify with deferred reply: wipes inputs synchronously, enforces busy/readOnly, rejects duplicate submit, tests LOCAL_LIMIT_REACHED collision on sibling form (M5), zeroizes buffer, renders receipt!
    const payloadBytes = [0xde, 0xad, 0xbe, 0xef, 0x42];
    passInput.value = 'SECRET_VALID_PASS';
    fileInput.value = 'backup.json';
    fileInput.files = [{ size: payloadBytes.length, async arrayBuffer() { return host.vmArrayBuffer(payloadBytes); } }];
    pendingVerify = Promise.withResolvers();
    pendingVerify.promise.catch(() => {});
    enteredVerify = Promise.withResolvers();
    const sibPass = { value: 'SIB_PASS' };
    const sibFile = { value: 'sib.json', files: [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([1, 2, 3]); } }] };
    const sibForm = { elements: { namedItem: k => (k === 'verification-file' ? sibFile : sibPass) }, reset() { sibPass.value = ''; sibFile.value = ''; sibFile.files = []; } };
    const instSib = host.mount('BackupVerificationForm', { services }, { formElement: sibForm });
    try {
      submitForm();
      assert.equal(passInput.value, '', `${tag}: valid verify wipes passphrase synchronously before await`);
      assert.equal(fileInput.value, '', `${tag}: valid verify clears fileInput value synchronously before await`);
      await withTimeout(enteredVerify.promise, 'enteredVerify');
      inst.flush();
      assert.ok(calls.length === 2 && Boolean(cancelBtn()), `${tag}: verify in-flight exposes cancel button`);
      assert.equal(findNodes(inst.tree, n => n.type === 'form')[0].props['aria-busy'], true, `${tag}: aria-busy=true during verify`);
      assert.equal(findNodes(inst.tree, n => n.props?.id === 'verification-passphrase')[0].props.readOnly, true, `${tag}: passphrase readOnly during verify`);
      assert.equal(findNodes(inst.tree, n => n.props?.id === 'verification-file')[0].props.disabled, true, `${tag}: file input disabled during verify`);
      assert.ok(textOf(inst.tree).includes(m.backupVerifying), `${tag}: displays backupVerifying status`);
      // Duplicate submit while pending is ignored!
      submitForm();
      assert.equal(calls.length, 2, `${tag}: duplicate submit during pending verify ignored`);
      assert.equal(calls[1].passphrase, 'SECRET_VALID_PASS', `${tag}: exact passphrase forwarded to verifyBackup`);
      assert.deepEqual(calls[1].copy, payloadBytes, `${tag}: exact file bytes forwarded to verifyBackup`);
      // Competing sibling form triggers runBoundedImport LOCAL_LIMIT_REACHED -> mapped to BUSY (M5)!
      sibPass.value = 'SIB_PASS';
      sibFile.files = [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([1, 2, 3]); } }];
      findNodes(instSib.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: sibForm });
      await instSib.waitFor(tree => textOf(tree).includes(errorMessage('BUSY')), 'sibling LOCAL_LIMIT_REACHED -> BUSY');
      assert.deepEqual(findNodes(instSib.tree, n => n.props?.role === 'alert').map(textOf), [errorMessage('BUSY')], `${tag}: LOCAL_LIMIT_REACHED from runBoundedImport maps to BUSY`);
      pendingVerify.resolve(verifyReply);
      await pendingVerify.promise;
    } finally {
      instSib.unmount();
      pendingVerify.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingVerify = null;
    }
    await inst.waitFor(tree => textOf(tree).includes(receipt.envelopeSha256), 'verified receipt displayed');
    assert.ok(calls[1].bytes.every(b => b === 0), `${tag}: runBoundedImport zeroizes imported backup byte buffer`);
    assert.ok(textOf(inst.tree).includes(m.backupVerified(receipt.profileId, receipt.revision)), `${tag}: receipt header rendered`);
    assert.ok(textOf(inst.tree).includes(receipt.backupSha256), `${tag}: receipt backupSha256 rendered`);

    // onChange clears displayed receipt
    findNodes(inst.tree, n => n.props?.id === 'verification-file')[0].props.onChange();
    inst.flush();
    assert.equal(textOf(inst.tree).includes(receipt.envelopeSha256), false, `${tag}: file onChange clears displayed receipt`);

    // 2d2. M5: runBoundedImport LocalPolicyError mapping (spoofed file.size <= MAX_BACKUP_BYTES returning oversized ArrayBuffer -> LIMIT_EXCEEDED; negative file.size -> INVALID_INPUT)!
    fileInput.files = [{ size: 10, async arrayBuffer() { return host.vmZeroBuffer(MAX_BACKUP_BYTES + 1); } }];
    submitForm();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').length === 1, 'spoofed oversized buffer LIMIT_EXCEEDED');
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [errorMessage('LIMIT_EXCEEDED')], `${tag}: spoofed file buffer > MAX_BACKUP_BYTES maps to LIMIT_EXCEEDED`);

    findNodes(inst.tree, n => n.props?.id === 'verification-file')[0].props.onChange();
    inst.flush();
    fileInput.files = [{ size: -1, async arrayBuffer() { return host.vmArrayBuffer([1]); } }];
    submitForm();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').length === 1, 'negative file size INVALID_INPUT');
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [errorMessage('INVALID_INPUT')], `${tag}: negative file.size in runBoundedImport maps to INVALID_INPUT`);

    // 2d3. H3: Cross-profile receipt visibility guard (BackupVerificationForm.tsx:65 & :49)!
    // (a) Returned receipt whose profileId !== services.profileId MUST NOT render!
    const foreignReceipt = { ...receipt, profileId: randHex(rng, 32), envelopeSha256: randHex(rng, 64), backupSha256: randHex(rng, 64) };
    assert.notEqual(foreignReceipt.profileId, activeProfileId, `${tag}: foreign receipt profileId differs from active`);
    verifyReply = host.vmValue({ ok: true, value: foreignReceipt });
    fileInput.files = [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([1, 2, 3]); } }];
    const callsBeforeForeign = calls.length;
    submitForm();
    await inst.waitFor(tree => calls.length === callsBeforeForeign + 1 && findNodes(tree, n => n.type === 'form')[0]?.props['aria-busy'] === false, 'foreign receipt settled');
    assert.equal(textOf(inst.tree).includes(foreignReceipt.envelopeSha256), false, `${tag}: cross-profile receipt hidden by profileId guard (BackupVerificationForm.tsx:65)`);
    assert.equal(textOf(inst.tree).includes(foreignReceipt.profileId), false, `${tag}: foreign profileId never rendered`);

    // (b) Switching services.profileId mid-flight without bumping scope invalidates current() (BackupVerificationForm.tsx:49) so late receipt is ignored!
    verifyReply = host.vmValue({ ok: true, value: receipt });
    pendingVerify = Promise.withResolvers();
    pendingVerify.promise.catch(() => {});
    enteredVerify = Promise.withResolvers();
    fileInput.files = [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([4, 5, 6]); } }];
    try {
      submitForm();
      await withTimeout(enteredVerify.promise, 'enteredVerify mid-flight profileId swap');
      activeProfileId = foreignReceipt.profileId;
      pendingVerify.resolve(host.vmValue({ ok: true, value: foreignReceipt }));
      await pendingVerify.promise;
    } finally {
      pendingVerify.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingVerify = null;
    }
    await inst.waitFor(tree => findNodes(tree, n => n.type === 'form')[0]?.props['aria-busy'] === false, 'mid-flight profileId swap settled');
    assert.equal(textOf(inst.tree).includes(foreignReceipt.envelopeSha256), false, `${tag}: mid-flight profileId change vetoes late receipt (BackupVerificationForm.tsx:49)`);
    activeProfileId = profileId;
    scope++;
    emit();
    inst.flush();

    // 2e. CONFLICT -> backupVerifyMismatch; generic error -> errorMessage(code); throwing -> STORAGE_UNAVAILABLE
    for (const [reply, throwing, expectedAlert] of [
      [host.vmValue({ ok: false, error: { code: 'CONFLICT' } }), false, m.backupVerifyMismatch],
      [host.vmValue({ ok: false, error: { code: 'INVALID_INPUT' } }), false, errorMessage('INVALID_INPUT')],
      [null, true, errorMessage('STORAGE_UNAVAILABLE')],
    ]) {
      verifyReply = reply;
      verifyThrows = throwing;
      fileInput.files = [{ size: 3, async arrayBuffer() { return host.vmArrayBuffer([1, 2, 3]); } }];
      const before = calls.length;
      submitForm();
      await inst.waitFor(tree => calls.length === before + 1 && findNodes(tree, n => n.props?.role === 'alert').length === 1, `verify error ${expectedAlert}`);
      assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [expectedAlert], `${tag}: exact error notice ${expectedAlert}`);
    }
    verifyThrows = false;

    // 2f. checkBackupVerification: null -> backupVerifyNone; populated -> receipt; error -> alert
    checkReply = host.vmValue({ ok: true, value: { verification: null } });
    checkBtn().props.onClick();
    await inst.waitFor(tree => textOf(tree).includes(m.backupVerifyNone), 'checkBackupVerification none');
    assert.ok(textOf(inst.tree).includes(m.backupVerifyNone), `${tag}: null verification shows backupVerifyNone`);

    checkReply = host.vmValue({ ok: true, value: { verification: receipt } });
    checkBtn().props.onClick();
    await inst.waitFor(tree => textOf(tree).includes(receipt.envelopeSha256), 'checkBackupVerification receipt');
    assert.ok(textOf(inst.tree).includes(receipt.envelopeSha256), `${tag}: checkBackupVerification displays receipt`);

    checkReply = host.vmValue({ ok: false, error: { code: 'TIMEOUT' } });
    checkBtn().props.onClick();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').length === 1, 'checkBackupVerification error');
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [errorMessage('TIMEOUT')], `${tag}: checkBackupVerification error renders exact errorMessage`);

    // 2g. Cancel while check is pending aborts signal, shows backupVerifyCancelled, and ignores late receipt!
    pendingCheck = host.vmDeferred();
    const beforeCancel = calls.length;
    try {
      checkBtn().props.onClick();
      await inst.waitFor(tree => calls.length === beforeCancel + 1 && Boolean(cancelBtn()), 'check pending');
      const abortedSignal = calls[beforeCancel].signal;
      assert.equal(abortedSignal.aborted, false, `${tag}: check signal active before cancel`);
      cancelBtn().props.onClick();
      inst.flush();
      assert.equal(abortedSignal.aborted, true, `${tag}: cancel aborts in-flight signal`);
      assert.ok(textOf(inst.tree).includes(m.backupVerifyCancelled), `${tag}: cancel renders backupVerifyCancelled`);
      pendingCheck.resolve(host.vmValue({ ok: true, value: { verification: receipt } }));
      await pendingCheck.promise;
      await flushMacrotask();
    } finally {
      pendingCheck.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingCheck = null;
    }
    inst.flush();
    assert.equal(textOf(inst.tree).includes(receipt.envelopeSha256), false, `${tag}: late reply after cancel is ignored`);

    // 2h. Scope bump while check is pending aborts signal and resets form; unmount aborts & cleans up!
    pendingCheck = host.vmDeferred();
    const beforeScope = calls.length;
    const resetsBefore = resets;
    try {
      checkBtn().props.onClick();
      await inst.waitFor(tree => calls.length === beforeScope + 1, 'check pending before scope change');
      const scopeSignal = calls[beforeScope].signal;
      scope = scope + 1;
      emit();
      inst.flush();
      assert.equal(scopeSignal.aborted, true, `${tag}: scope change aborts in-flight request`);
      assert.ok(resets > resetsBefore, `${tag}: scope change resets form`);
      pendingCheck.resolve(host.vmValue({ ok: true, value: { verification: receipt } }));
      await pendingCheck.promise;
      await flushMacrotask();
    } finally {
      pendingCheck.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingCheck = null;
    }
    inst.flush();
    assert.equal(textOf(inst.tree).includes(receipt.envelopeSha256), false, `${tag}: late reply after scope bump is ignored`);
    inst.unmount();
    assert.equal(subs.size, 0, `${tag}: unmount removes all services subscriptions`);
  } finally {
    host.disposeAll();
  }
});

test('PBT: UnlockForm & ExportForm SSR + mounted inventory choices, passphrase wipe, consent/auth guards, and ciphertext download lifecycle', async () => {
  const SEED = 0x10040001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-unlock-export-forms`;
  const pidA = randHex(rng, 32);
  const pidB = randHex(rng, 32);

  // 1. SSR zero-call & attribute invariants
  let ssrCalls = 0;
  const ssrSvc = { listProfiles: async () => { ssrCalls++; return { ok: true, value: { profileIds: [], truncated: false } }; } };
  const unlockHtml = render(UnlockForm, { services: ssrSvc, onCancel: () => {} });
  const exportHtml = render(ExportForm, { services: ssrSvc });
  assert.equal(ssrCalls, 0, `${tag}: UnlockForm & ExportForm SSR make 0 service calls`);
  assert.match(unlockHtml, /pattern="\[0-9a-f\]\{32\}"/, `${tag}: UnlockForm profile pattern`);
  assert.match(exportHtml, /pattern="\[0-9a-f\]\{32\}"/, `${tag}: ExportForm profile pattern`);
  assert.match(unlockHtml, /type="password"[^>]*maxLength="1024"|type="password"[^>]*maxlength="1024"/i, `${tag}: UnlockForm password maxLength=1024`);

  // 2. Mounted UnlockForm + ExportForm
  const createdBlobs = [];
  const downloads = [];
  const removals = [];
  const revokedUrls = [];
  const scheduledRevokes = [];
  const domById = new Map();
  const host = createHookHost(vaultFormsCode, 'VaultFormsBundle', {
    URL: {
      createObjectURL(blob) { createdBlobs.push(blob); return `blob:export-${createdBlobs.length}`; },
      revokeObjectURL(url) { revokedUrls.push(url); },
    },
    setTimeout(fn, delay) { scheduledRevokes.push({ fn, delay }); return scheduledRevokes.length; },
    document: {
      getElementById(id) { return domById.get(id) ?? null; },
      body: { append() {} },
      createElement(tagName) {
        assert.equal(tagName, 'a', `${tag}: download creates anchor element`);
        return {
          href: '', download: '', rel: '',
          click() { downloads.push({ href: this.href, download: this.download, rel: this.rel }); },
          remove() { removals.push(this.href); },
        };
      },
    },
  });
  try {
    // 2a. UnlockForm lifecycle: inventory populate/click, invalid profile, passphrase wipe, busy/duplicate guard, error, success onCancel, cancel button, useInventory abort/reject (M4)
    let listReply = host.vmValue({ ok: true, value: { profileIds: [pidA, pidB], truncated: true } });
    let pendingList = null;
    let listRejects = false;
    const listSignals = [];
    const unlockCalls = [];
    let pendingUnlock = null;
    let cancelCount = 0;
    const unlockServices = {
      listProfiles(signal) {
        listSignals.push(signal);
        if (listRejects) return Promise.reject(new Error('LIST_BOOM'));
        return pendingList ? pendingList.promise : Promise.resolve(listReply);
      },
      unlock(id, secret, signal) {
        unlockCalls.push({ id, secret, signal });
        return pendingUnlock.promise;
      },
    };
    const unlockProfileDom = new host.env.HTMLInputElement('');
    domById.set('unlock-profile', unlockProfileDom);
    const unlockFields = { profile: { value: '' }, passphrase: { value: '' } };
    let unlockResets = 0;
    const unlockFocusSelectors = [];
    const unlockFormEl = {
      elements: { namedItem: name => unlockFields[name] ?? null },
      reset() { unlockResets++; unlockFields.profile.value = ''; unlockFields.passphrase.value = ''; },
      querySelector(sel) { return { focus() { unlockFocusSelectors.push(sel); } }; },
    };

    // M4: useInventory unmount aborts listProfiles signal & ignores aborted reply!
    pendingList = host.vmDeferred();
    const instAbortList = host.mount('UnlockForm', { services: unlockServices, onCancel: () => { cancelCount++; } }, { formElement: unlockFormEl });
    try {
      const abortSig = listSignals[0];
      assert.equal(abortSig.aborted, false, `${tag}: useInventory signal active while mounted`);
      instAbortList.unmount();
      assert.equal(abortSig.aborted, true, `${tag}: useInventory unmount aborts pending listProfiles signal (VaultForms.tsx:25)`);
      pendingList.resolve(listReply);
      await pendingList.promise;
      await flushMacrotask();
    } finally {
      pendingList.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingList = null;
    }
    assert.equal(instAbortList.unmountedSetStates, 0, `${tag}: unmounted useInventory performs 0 post-unmount setState calls`);

    // M4: useInventory rejection fallback renders m.inventoryUnavailable (VaultForms.tsx:24)!
    listRejects = true;
    const instRejectList = host.mount('UnlockForm', { services: unlockServices, onCancel: () => { cancelCount++; } }, { formElement: unlockFormEl });
    await instRejectList.waitFor(tree => textOf(tree).includes(m.inventoryUnavailable), 'rejected listProfiles fallback');
    assert.ok(textOf(instRejectList.tree).includes(m.inventoryUnavailable), `${tag}: rejected listProfiles shows inventoryUnavailable`);
    instRejectList.unmount();
    listRejects = false;
    unlockFocusSelectors.length = 0;

    const instU = host.mount('UnlockForm', { services: unlockServices, onCancel: () => { cancelCount++; } }, { formElement: unlockFormEl });
    assert.deepEqual(unlockFocusSelectors, ['input'], `${tag}: UnlockForm without initialProfileId focuses first input`);
    await instU.waitFor(tree => textOf(tree).includes(pidA), 'UnlockForm inventory loaded');
    assert.ok(textOf(instU.tree).includes(m.inventoryTruncated), `${tag}: truncated inventory notice displayed`);

    // Clicking ProfileChoices sets input.value and focuses element via instanceof HTMLInputElement
    findNodes(instU.tree, n => n.type === 'button' && textOf(n) === pidB)[0].props.onClick();
    assert.equal(unlockProfileDom.value, pidB, `${tag}: ProfileChoices populates unlock-profile value`);
    assert.equal(unlockProfileDom.focused, 1, `${tag}: ProfileChoices focuses unlock-profile input`);

    // Invalid profileId wipes passphrase synchronously and renders profileInvalid
    unlockFields.profile.value = 'INVALID-ID';
    unlockFields.passphrase.value = 'SECRET_BAD_PROFILE';
    findNodes(instU.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: unlockFormEl });
    assert.equal(unlockFields.passphrase.value, '', `${tag}: invalid profileId wipes passphrase synchronously`);
    instU.flush();
    assert.equal(unlockCalls.length, 0, `${tag}: invalid profileId makes 0 unlock calls`);
    assert.deepEqual(findNodes(instU.tree, n => n.props?.role === 'alert').map(textOf), [m.profileInvalid], `${tag}: invalid profileId renders profileInvalid`);

    // Valid submit wipes passphrase before await, disables submit & fieldset, ignores duplicate submit, handles error then throw then cancel!
    unlockFields.profile.value = pidA;
    unlockFields.passphrase.value = 'SECRET_UNLOCK_1';
    pendingUnlock = Promise.withResolvers();
    pendingUnlock.promise.catch(() => {});
    try {
      findNodes(instU.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: unlockFormEl });
      assert.equal(unlockFields.passphrase.value, '', `${tag}: valid unlock wipes passphrase synchronously before await`);
      instU.flush();
      assert.equal(unlockCalls.length, 1, `${tag}: valid unlock dispatched`);
      assert.equal(unlockCalls[0].secret, 'SECRET_UNLOCK_1', `${tag}: exact secret forwarded to unlock`);
      assert.equal(findNodes(instU.tree, n => n.type === 'fieldset')[0].props.disabled, true, `${tag}: ProfileChoices fieldset disabled while unlocking`);
      assert.ok(textOf(instU.tree).includes(m.unlocking), `${tag}: displays unlocking status`);
      // Duplicate submit ignored
      findNodes(instU.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: unlockFormEl });
      assert.equal(unlockCalls.length, 1, `${tag}: duplicate unlock submit ignored`);
      pendingUnlock.resolve(host.vmValue({ ok: false, error: { code: 'AUTH_FAILED' } }));
      await pendingUnlock.promise;
    } finally {
      pendingUnlock.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingUnlock = null;
    }
    await instU.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').length === 1, 'unlock AUTH_FAILED alert');
    assert.deepEqual(findNodes(instU.tree, n => n.props?.role === 'alert').map(textOf), [errorMessage('AUTH_FAILED')], `${tag}: unlock failure renders exact errorMessage`);
    assert.equal(cancelCount, 0, `${tag}: failed unlock does not call onCancel`);

    // Rejected unlock promise maps to PROTOCOL_ERROR
    pendingUnlock = Promise.withResolvers();
    pendingUnlock.promise.catch(() => {});
    unlockFields.profile.value = pidA;
    unlockFields.passphrase.value = 'SECRET_THROW';
    try {
      findNodes(instU.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: unlockFormEl });
      pendingUnlock.reject(new Error('UNLOCK_BOOM'));
      await pendingUnlock.promise.catch(() => {});
    } finally {
      pendingUnlock = null;
    }
    await instU.waitFor(tree => textOf(tree).includes(errorMessage('PROTOCOL_ERROR')), 'unlock thrown PROTOCOL_ERROR');
    assert.deepEqual(findNodes(instU.tree, n => n.props?.role === 'alert').map(textOf), [errorMessage('PROTOCOL_ERROR')], `${tag}: rejected unlock renders PROTOCOL_ERROR`);

    // Cancel button aborts pending unlock, resets form, calls onCancel once, and suppresses late ok:true reply (L2)!
    pendingUnlock = host.vmDeferred();
    unlockFields.profile.value = pidA;
    unlockFields.passphrase.value = 'SECRET_CANCEL';
    try {
      findNodes(instU.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: unlockFormEl });
      instU.flush();
      const cancelSignal = unlockCalls[2].signal;
      findNodes(instU.tree, n => n.type === 'button' && textOf(n) === m.cancel)[0].props.onClick();
      assert.equal(cancelSignal.aborted, true, `${tag}: cancel button aborts in-flight unlock`);
      assert.equal(cancelCount, 1, `${tag}: cancel button calls onCancel`);
      assert.ok(unlockResets >= 1, `${tag}: cancel button resets form`);
      pendingUnlock.resolve(host.vmValue({ ok: true, value: { state: 'unlocked' } }));
      await pendingUnlock.promise;
      await flushMacrotask();
    } finally {
      pendingUnlock.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingUnlock = null;
    }
    instU.flush();
    assert.equal(cancelCount, 1, `${tag}: late ok:true reply after cancel never invokes onCancel again`);
    instU.unmount();

    // UnlockForm with initialProfileId focuses input[name="passphrase"], handles failed inventory, and success calls onCancel
    listReply = host.vmValue({ ok: false, error: { code: 'STORAGE_UNAVAILABLE' } });
    const instU2 = host.mount('UnlockForm', { services: unlockServices, initialProfileId: pidB, onCancel: () => { cancelCount++; } }, { formElement: unlockFormEl });
    assert.equal(unlockFocusSelectors.at(-1), 'input[name="passphrase"]', `${tag}: UnlockForm with initialProfileId focuses passphrase input`);
    await instU2.waitFor(tree => textOf(tree).includes(m.inventoryUnavailable), 'inventory unavailable');
    assert.ok(textOf(instU2.tree).includes(m.inventoryUnavailable), `${tag}: failed listProfiles shows inventoryUnavailable`);
    pendingUnlock = Promise.withResolvers();
    pendingUnlock.promise.catch(() => {});
    unlockFields.profile.value = pidB;
    unlockFields.passphrase.value = 'SECRET_OK';
    try {
      findNodes(instU2.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: unlockFormEl });
      pendingUnlock.resolve(host.vmValue({ ok: true, value: { state: 'unlocked' } }));
      await pendingUnlock.promise;
    } finally {
      pendingUnlock.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingUnlock = null;
    }
    await instU2.waitFor(tree => findNodes(tree, n => n.type === 'form')[0]?.props['aria-busy'] === false, 'unlock ok settled');
    assert.equal(cancelCount, 2, `${tag}: successful unlock invokes onCancel`);
    instU2.unmount();

    // 2b. ExportForm lifecycle: stale refresh abort guard (M4), empty inventory, profileInvalid, consentRequired, error/throw/auth guards, ciphertext download + revoke timer!
    let exportListCalls = 0;
    const exportListSignals = [];
    const exportListDeferred = [];
    const exportCalls = [];
    let exportReply = null;
    let exportThrows = false;
    const exportServices = {
      listProfiles(signal) {
        exportListCalls++;
        exportListSignals.push(signal);
        if (exportListDeferred.length > 0) return exportListDeferred.shift().promise;
        return Promise.resolve(host.vmValue({ ok: true, value: { profileIds: [], truncated: false } }));
      },
      exportEncrypted(id, signal) {
        exportCalls.push({ id, signal });
        if (exportThrows) return Promise.reject(new Error('EXPORT_BOOM'));
        return Promise.resolve(exportReply);
      },
    };
    const exportFields = { profile: { value: 'BAD' }, consent: { checked: false } };
    const exportFormEl = { elements: { namedItem: name => exportFields[name] ?? null } };
    const staleListGate = Promise.withResolvers();
    staleListGate.promise.catch(() => {});
    exportListDeferred.push(staleListGate);
    const instE = host.mount('ExportForm', { services: exportServices, refresh: 0 });
    assert.equal(exportListCalls, 1, `${tag}: ExportForm loads inventory on mount`);
    try {
      // Rerender refresh=1 while refresh=0 listProfiles is still pending -> aborts signal 0 and loads fresh empty inventory!
      instE.rerender({ services: exportServices, refresh: 1 });
      assert.equal(exportListSignals[0].aborted, true, `${tag}: refresh bump aborts prior in-flight listProfiles`);
      await instE.waitFor(tree => exportListCalls === 2 && textOf(tree).includes(m.inventoryEmpty), 'export refresh requery empty');
      // Now resolve aborted call 0 with stale [pidA] on the STILL-MOUNTED form -> MUST be ignored (VaultForms.tsx:23)!
      staleListGate.resolve(host.vmValue({ ok: true, value: { profileIds: [pidA], truncated: false } }));
      await staleListGate.promise;
    } finally {
      staleListGate.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
    }
    instE.flush();
    assert.equal(textOf(instE.tree).includes(pidA), false, `${tag}: aborted listProfiles reply ignored on mounted form (VaultForms.tsx:23)`);
    assert.ok(textOf(instE.tree).includes(m.inventoryEmpty), `${tag}: fresh inventory preserved over stale aborted reply`);

    const submitExport = () => findNodes(instE.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: exportFormEl });
    submitExport();
    instE.flush();
    assert.deepEqual(findNodes(instE.tree, n => n.props?.role === 'alert').map(textOf), [m.profileInvalid], `${tag}: ExportForm invalid profile shows profileInvalid`);

    exportFields.profile.value = pidA;
    exportFields.consent.checked = false;
    submitExport();
    instE.flush();
    assert.deepEqual(findNodes(instE.tree, n => n.props?.role === 'alert').map(textOf), [m.consentRequired], `${tag}: ExportForm unchecked consent shows consentRequired`);
    assert.equal(exportCalls.length, 0, `${tag}: unchecked consent makes 0 exportEncrypted calls`);

    // Error reply & thrown error -> exact alerts with 0 downloads!
    exportFields.consent.checked = true;
    exportReply = host.vmValue({ ok: false, error: { code: 'NOT_FOUND' } });
    submitExport();
    await instE.waitFor(tree => textOf(tree).includes(errorMessage('NOT_FOUND')), 'export NOT_FOUND alert');
    assert.deepEqual(findNodes(instE.tree, n => n.props?.role === 'alert').map(textOf), [errorMessage('NOT_FOUND')], `${tag}: ExportForm error reply renders exact errorMessage`);
    exportThrows = true;
    submitExport();
    await instE.waitFor(tree => textOf(tree).includes(errorMessage('PROTOCOL_ERROR')), 'export thrown PROTOCOL_ERROR');
    assert.equal(downloads.length, 0, `${tag}: failed/thrown export triggers 0 downloads`);
    exportThrows = false;

    // Wrong authentication tag -> PROTOCOL_ERROR with 0 downloads!
    exportReply = { ok: true, value: { bytes: host.vmUint8Array([1, 2, 3]), authentication: 'verified' } };
    submitExport();
    await instE.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').length === 1, 'export wrong auth alert');
    assert.deepEqual(findNodes(instE.tree, n => n.props?.role === 'alert').map(textOf), [errorMessage('PROTOCOL_ERROR')], `${tag}: wrong authentication tag rejected as PROTOCOL_ERROR`);
    assert.equal(downloads.length, 0, `${tag}: wrong authentication triggers 0 downloads`);

    // Clean export with authentication === 'not-checked': downloads ciphertext JSON, unchecks consent, schedules URL revocation!
    const rawCipher = [0x7b, 0x22, 0x76, 0x22, 0x3a, 0x31, 0x7d];
    exportReply = { ok: true, value: { bytes: host.vmUint8Array(rawCipher), authentication: 'not-checked' } };
    submitExport();
    await instE.waitFor(tree => textOf(tree).includes(m.exported), 'export succeeded');
    assert.equal(exportFields.consent.checked, false, `${tag}: successful export resets consent checkbox`);
    assert.deepEqual(downloads, [{ href: 'blob:export-1', download: 'p2p-offramp-unchecked-backup.json', rel: 'noopener noreferrer' }], `${tag}: exact download anchor attributes`);
    assert.deepEqual(removals, ['blob:export-1'], `${tag}: anchor removed after click`);
    assert.equal(createdBlobs.length, 1, `${tag}: 1 Blob created`);
    assert.equal(createdBlobs[0].type, 'application/json', `${tag}: Blob MIME is application/json`);
    assert.equal(await createdBlobs[0].text(), '{"v":1}', `${tag}: Blob contains exact ciphertext bytes`);
    assert.equal(scheduledRevokes.length, 1, `${tag}: delayed URL revoke scheduled`);
    assert.equal(scheduledRevokes[0].delay, 0, `${tag}: revoke timer delay is 0ms`);
    scheduledRevokes[0].fn();
    assert.deepEqual(revokedUrls, ['blob:export-1'], `${tag}: delayed timer revokes object URL`);
    instE.unmount();
  } finally {
    host.disposeAll();
  }
});

test('PBT: CreateForm capacity gate, secret wiping, consent validation, cancel reset, and durable post-unmount profile reporting', async () => {
  const SEED = 0x10040002;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-create-form`;
  const createdId = randHex(rng, 32);

  // SSR sanity
  const createHtml = render(CreateForm, { services: { listProfiles: async () => ({ ok: true, value: { profileIds: [], truncated: false } }) }, onDone: () => {} });
  assert.match(createHtml, /id="create-passphrase"[^>]*minLength="12"|id="create-passphrase"[^>]*minlength="12"/i, `${tag}: CreateForm minLength=12`);
  assert.match(createHtml, /autoComplete="new-password"|autocomplete="new-password"/i, `${tag}: CreateForm autocomplete=new-password`);

  const host = createHookHost(vaultFormsCode, 'VaultFormsBundle');
  try {
    let inventoryReply = host.vmValue({ ok: true, value: { profileIds: Array.from({ length: MAX_VAULT_PROFILES }, (_, i) => String(i).padStart(32, '0')), truncated: false } });
    const createCalls = [];
    const doneResults = [];
    let pendingCreate = null;
    let lastListPromise = null;
    const services = {
      listProfiles: () => {
        lastListPromise = Promise.resolve(inventoryReply);
        return lastListPromise;
      },
      create(secret, signal) {
        createCalls.push({ secret, signal });
        return pendingCreate.promise;
      },
    };
    const fields = { passphrase: { value: '' }, confirm: { value: '' }, consent: { checked: false } };
    let resets = 0;
    const formEl = {
      elements: { namedItem: name => fields[name] ?? null },
      reset() { resets++; fields.passphrase.value = ''; fields.confirm.value = ''; fields.consent.checked = false; },
      querySelector() { return { focus() {} }; },
    };

    // 1. Capacity full (MAX_VAULT_PROFILES = 16) shows capacityReached alert & disables submit!
    const instFull = host.mount('CreateForm', { services, onDone: id => doneResults.push(id) }, { formElement: formEl });
    await instFull.waitFor(tree => textOf(tree).includes(m.capacityReached(MAX_VAULT_PROFILES)), 'capacity full alert');
    assert.equal(findNodes(instFull.tree, n => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, true, `${tag}: full vault disables Create submit`);
    instFull.unmount();

    // 2. Truncated inventory ALSO disables submit (fail-closed capacity check)!
    inventoryReply = host.vmValue({ ok: true, value: { profileIds: [randHex(rng, 32)], truncated: true } });
    const instTrunc = host.mount('CreateForm', { services, onDone: id => doneResults.push(id) }, { formElement: formEl });
    await instTrunc.waitFor(tree => textOf(tree).includes(m.capacityReached(MAX_VAULT_PROFILES)), 'truncated capacity full alert');
    assert.equal(findNodes(instTrunc.tree, n => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, true, `${tag}: truncated inventory disables Create submit`);
    instTrunc.unmount();

    // 3. Exact MAX_VAULT_PROFILES - 1 (15 profiles) keeps Submit enabled and omits capacityReached (M1)!
    inventoryReply = host.vmValue({
      ok: true,
      value: { profileIds: Array.from({ length: MAX_VAULT_PROFILES - 1 }, (_, i) => String(i + 1).padStart(32, '0')), truncated: false },
    });
    const inst = host.mount('CreateForm', { services, onDone: id => doneResults.push(id) }, { formElement: formEl });
    await lastListPromise;
    inst.flush();
    assert.equal(findNodes(inst.tree, n => n.type === 'button' && n.props.type === 'submit')[0].props.disabled, false, `${tag}: MAX_VAULT_PROFILES - 1 keeps Create submit enabled`);
    assert.equal(textOf(inst.tree).includes(m.capacityReached(MAX_VAULT_PROFILES)), false, `${tag}: MAX_VAULT_PROFILES - 1 omits capacityReached alert`);

    const submitCreate = () => findNodes(inst.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: formEl });

    // Mismatch clears BOTH passphrase and confirm synchronously
    fields.passphrase.value = 'long-passphrase-alpha';
    fields.confirm.value = 'long-passphrase-beta';
    fields.consent.checked = true;
    submitCreate();
    assert.equal(fields.passphrase.value, '', `${tag}: mismatch clears passphrase synchronously`);
    assert.equal(fields.confirm.value, '', `${tag}: mismatch clears confirm synchronously`);
    inst.flush();
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [m.passphraseMismatch], `${tag}: mismatch renders passphraseMismatch alert`);
    assert.equal(createCalls.length, 0, `${tag}: mismatch makes 0 create calls`);

    // Unchecked consent clears BOTH secrets synchronously
    fields.passphrase.value = 'long-passphrase-same';
    fields.confirm.value = 'long-passphrase-same';
    fields.consent.checked = false;
    submitCreate();
    assert.equal(fields.passphrase.value, '', `${tag}: missing consent clears passphrase synchronously`);
    assert.equal(fields.confirm.value, '', `${tag}: missing consent clears confirm synchronously`);
    inst.flush();
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [m.createConsentRequired], `${tag}: missing consent renders createConsentRequired`);
    assert.equal(createCalls.length, 0, `${tag}: missing consent makes 0 create calls`);

    // Error reply settles cleanly
    fields.passphrase.value = 'long-passphrase-ok-1';
    fields.confirm.value = 'long-passphrase-ok-1';
    fields.consent.checked = true;
    pendingCreate = Promise.withResolvers();
    pendingCreate.promise.catch(() => {});
    try {
      submitCreate();
      assert.equal(fields.passphrase.value, '', `${tag}: valid create wipes passphrase before await`);
      assert.equal(fields.confirm.value, '', `${tag}: valid create wipes confirm before await`);
      inst.flush();
      assert.ok(textOf(inst.tree).includes(m.creating), `${tag}: displays creating status while busy`);
      // Duplicate submit ignored
      submitCreate();
      assert.equal(createCalls.length, 1, `${tag}: duplicate create submit ignored`);
      pendingCreate.resolve(host.vmValue({ ok: false, error: { code: 'LIMIT_EXCEEDED' } }));
      await pendingCreate.promise;
    } finally {
      pendingCreate.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingCreate = null;
    }
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').length === 1, 'create LIMIT_EXCEEDED');
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [errorMessage('LIMIT_EXCEEDED')], `${tag}: create error displays exact errorMessage`);

    // Rejected create promise maps to PROTOCOL_ERROR
    fields.passphrase.value = 'long-passphrase-throw';
    fields.confirm.value = 'long-passphrase-throw';
    fields.consent.checked = true;
    pendingCreate = Promise.withResolvers();
    pendingCreate.promise.catch(() => {});
    try {
      submitCreate();
      pendingCreate.reject(new Error('CREATE_BOOM'));
      await pendingCreate.promise.catch(() => {});
    } finally {
      pendingCreate = null;
    }
    await inst.waitFor(tree => textOf(tree).includes(errorMessage('PROTOCOL_ERROR')), 'create thrown PROTOCOL_ERROR');
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [errorMessage('PROTOCOL_ERROR')], `${tag}: rejected create renders PROTOCOL_ERROR`);

    // Cancel button calls onDone(null) and resets form
    const resetsBefore = resets;
    findNodes(inst.tree, n => n.type === 'button' && textOf(n) === m.cancel)[0].props.onClick();
    assert.deepEqual(doneResults, [null], `${tag}: cancel invokes onDone(null)`);
    assert.ok(resets > resetsBefore, `${tag}: cancel resets form`);

    // Durable profile reporting rule (VaultForms.tsx:201-203): unmount while create is pending -> if ok:true arrives, onDone(profileId) STILL runs!
    const doneGate = Promise.withResolvers();
    inst.rerender({ services, onDone: id => { doneResults.push(id); if (id === createdId) doneGate.resolve(); } });
    fields.passphrase.value = 'long-passphrase-durable';
    fields.confirm.value = 'long-passphrase-durable';
    fields.consent.checked = true;
    pendingCreate = Promise.withResolvers();
    pendingCreate.promise.catch(() => {});
    try {
      submitCreate();
      inst.flush();
      const pendingSignal = createCalls[2].signal;
      inst.unmount();
      assert.equal(pendingSignal.aborted, true, `${tag}: unmount aborts pending create signal`);
      pendingCreate.resolve(host.vmValue({ ok: true, value: { profileId: createdId } }));
      await pendingCreate.promise;
      await withTimeout(doneGate.promise, 'CreateForm durable onDone');
    } finally {
      pendingCreate.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingCreate = null;
    }
    assert.deepEqual(doneResults, [null, createdId], `${tag}: durable create ok:true reports profileId even after form unmount`);
  } finally {
    host.disposeAll();
  }
});

test('PBT: RestoreForm pre-read size guard, secret/buffer zeroization, ALL 5 UNCERTAIN_RESTORE codes, cancel-to-uncertain, and truncated-vs-complete reconciliation', async () => {
  const SEED = 0x10040003;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-restore-form`;
  const restoredId = randHex(rng, 32);
  const listedId = randHex(rng, 32);

  // SSR sanity
  const restoreHtml = render(RestoreForm, { services: {}, onOpenRestored: () => {} });
  assert.match(restoreHtml, /id="restore-file"[^>]*type="file"/, `${tag}: RestoreForm file input`);
  assert.match(restoreHtml, /id="restore-source"[^>]*type="password"/, `${tag}: RestoreForm source passphrase input`);

  const host = createHookHost(vaultFormsCode, 'VaultFormsBundle');
  try {
    const restoreCalls = [];
    const openedIds = [];
    let inventoryChanges = 0;
    let pendingRestore = null;
    let enteredRestore = null;
    let restoreReply = null;
    let restoreThrows = false;
    let listReply = host.vmValue({ ok: true, value: { profileIds: [listedId], truncated: false } });
    let pendingList = null;
    let listCalls = 0;
    const services = {
      listProfiles() {
        listCalls++;
        return pendingList ? pendingList.promise : Promise.resolve(listReply);
      },
      restore(bytes, source, secret, signal) {
        restoreCalls.push({ bytes, copy: Array.from(bytes), source, secret, signal });
        if (enteredRestore) { enteredRestore.resolve(); enteredRestore = null; }
        if (restoreThrows) return Promise.reject(new Error('RESTORE_BOOM'));
        return pendingRestore ? pendingRestore.promise : Promise.resolve(restoreReply);
      },
    };
    const fields = {
      file: { value: '', files: [] },
      source: { value: '' },
      passphrase: { value: '' },
      confirm: { value: '' },
      consent: { checked: false },
    };
    let resets = 0;
    const formEl = {
      elements: { namedItem: name => fields[name] ?? null },
      reset() {
        resets++;
        fields.file.value = ''; fields.file.files = [];
        fields.source.value = ''; fields.passphrase.value = ''; fields.confirm.value = '';
        fields.consent.checked = false;
      },
    };

    const inst = host.mount('RestoreForm', {
      services,
      onInventoryChanged: () => { inventoryChanges++; },
      onOpenRestored: id => openedIds.push(id),
    }, { formElement: formEl });
    const submitRestore = () => findNodes(inst.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {}, currentTarget: formEl });
    const submitBtn = () => findNodes(inst.tree, n => n.type === 'button' && n.props.type === 'submit')[0];
    const reconcileBtn = () => findNodes(inst.tree, n => n.type === 'button' && textOf(n) === m.reconcile)[0];
    const cancelBtn = () => findNodes(inst.tree, n => n.type === 'button' && textOf(n) === m.cancel)[0];

    const fillValid = (bytes = [10, 20, 30, 40], sizeOverride = bytes.length) => {
      fields.source.value = 'SRC_PASS';
      fields.passphrase.value = 'NEW_PASS_1234';
      fields.confirm.value = 'NEW_PASS_1234';
      fields.consent.checked = true;
      fields.file.files = [{ size: sizeOverride, async arrayBuffer() { return host.vmArrayBuffer(bytes); } }];
    };

    // 1. Pre-flight validation guards (missing file, oversized file BEFORE arrayBuffer(), mismatch, missing consent) all wipe ALL 3 secrets synchronously!
    fields.source.value = 'S1'; fields.passphrase.value = 'P1'; fields.confirm.value = 'P1'; fields.consent.checked = true; fields.file.files = [];
    submitRestore();
    assert.deepEqual([fields.source.value, fields.passphrase.value, fields.confirm.value], ['', '', ''], `${tag}: missing file clears all 3 secrets`);
    inst.flush();
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [m.restoreFileRequired], `${tag}: missing file alert`);

    let oversizeReads = 0;
    fields.source.value = 'S2'; fields.passphrase.value = 'P2'; fields.confirm.value = 'P2'; fields.consent.checked = true;
    fields.file.files = [{ size: MAX_BACKUP_BYTES + 1, async arrayBuffer() { oversizeReads++; return host.vmArrayBuffer([1]); } }];
    submitRestore();
    assert.deepEqual([fields.source.value, fields.passphrase.value, fields.confirm.value], ['', '', ''], `${tag}: oversized file clears all 3 secrets`);
    inst.flush();
    assert.equal(oversizeReads, 0, `${tag}: oversized file never calls arrayBuffer()`);
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [errorMessage('LIMIT_EXCEEDED')], `${tag}: oversized file LIMIT_EXCEEDED`);

    fillValid();
    fields.confirm.value = 'DIFFERENT_PASS';
    submitRestore();
    assert.deepEqual([fields.source.value, fields.passphrase.value, fields.confirm.value], ['', '', ''], `${tag}: mismatch clears all 3 secrets`);
    inst.flush();
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [m.passphraseMismatch], `${tag}: mismatch alert`);

    fillValid();
    fields.consent.checked = false;
    submitRestore();
    assert.deepEqual([fields.source.value, fields.passphrase.value, fields.confirm.value], ['', '', ''], `${tag}: missing consent clears all 3 secrets`);
    inst.flush();
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [m.restoreConsentRequired], `${tag}: missing consent alert`);
    assert.equal(restoreCalls.length, 0, `${tag}: failed validations make 0 restore calls`);

    // 2. Clean restore at exact MAX_BACKUP_BYTES boundary (M1): zeroizes bytes, resets form, calls onInventoryChanged, renders restored notice & openRestored button!
    fillValid([0xaa, 0xbb, 0xcc], MAX_BACKUP_BYTES);
    restoreReply = host.vmValue({ ok: true, value: { newProfileId: restoredId, records: 4 } });
    const resetsBefore = resets;
    submitRestore();
    await inst.waitFor(tree => textOf(tree).includes(m.openRestored), 'restore succeeded at MAX_BACKUP_BYTES');
    assert.equal(restoreCalls.length, 1, `${tag}: exact MAX_BACKUP_BYTES admitted and 1 restore call made`);
    assert.deepEqual(restoreCalls[0].copy, [0xaa, 0xbb, 0xcc], `${tag}: exact bytes passed to restore`);
    assert.ok(restoreCalls[0].bytes.every(b => b === 0), `${tag}: RestoreForm zeroizes backup byte array after restore`);
    assert.ok(resets > resetsBefore, `${tag}: successful restore resets form`);
    assert.equal(inventoryChanges, 1, `${tag}: successful restore invokes onInventoryChanged`);
    assert.ok(textOf(inst.tree).includes(m.restored(restoredId, 4)), `${tag}: displays exact restored notice`);
    findNodes(inst.tree, n => n.type === 'button' && textOf(n) === m.openRestored)[0].props.onClick();
    assert.deepEqual(openedIds, [restoredId], `${tag}: openRestored button calls onOpenRestored(newProfileId)`);

    // 3. Definite (non-uncertain) error IMMEDIATELY clears stale confirmedProfileId (H4), keeps uncertain=false and submit enabled!
    fillValid();
    restoreReply = host.vmValue({ ok: false, error: { code: 'INVALID_INPUT' } });
    submitRestore();
    await inst.waitFor(tree => findNodes(tree, n => n.props?.role === 'alert').length === 1, 'definite restore error');
    assert.equal(textOf(inst.tree).includes(m.openRestored), false, `${tag}: new submit clears stale openRestored button (VaultForms.tsx:277)`);
    assert.deepEqual(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf), [errorMessage('INVALID_INPUT')], `${tag}: definite error shows errorMessage`);
    assert.equal(submitBtn().props.disabled, false, `${tag}: definite error keeps Submit enabled`);
    assert.equal(reconcileBtn(), undefined, `${tag}: definite error shows no reconcile prompt`);

    // 4. ALL 5 UNCERTAIN_RESTORE codes + thrown exception disarm submit (uncertain=true) and require reconciliation!
    for (const outcome of ['CANCELLED', 'TIMEOUT', 'STORAGE_UNAVAILABLE', 'LOCKED', 'PROTOCOL_ERROR', 'THROW']) {
      fillValid();
      restoreThrows = outcome === 'THROW';
      restoreReply = outcome === 'THROW' ? null : host.vmValue({ ok: false, error: { code: outcome } });
      submitRestore();
      await inst.waitFor(tree => Boolean(reconcileBtn()), `uncertain restore ${outcome}`);
      // L1: starting a new restore clears prior reconciled inventory list (VaultForms.tsx:289)!
      assert.equal(textOf(inst.tree).includes(m.reconciledTitle(1)), false, `${tag} outcome=${outcome}: new restore clears stale reconciled inventory (VaultForms.tsx:289)`);
      assert.equal(submitBtn().props.disabled, true, `${tag} outcome=${outcome}: uncertain restore disables Submit`);
      assert.ok(textOf(inst.tree).includes(m.restoreUncertain), `${tag} outcome=${outcome}: displays restoreUncertain warning`);

      if (outcome === 'CANCELLED') {
        // M3: Pending reconcile disables reconcile button (checking=true), ignores duplicate clicks, and handles rejected listProfiles -> PROTOCOL_ERROR!
        pendingList = Promise.withResolvers();
        pendingList.promise.catch(() => {});
        const listBeforePending = listCalls;
        try {
          reconcileBtn().props.onClick();
          inst.flush();
          assert.equal(listCalls, listBeforePending + 1, `${tag}: reconcile dispatches listProfiles`);
          assert.equal(reconcileBtn().props.disabled, true, `${tag}: pending reconcile disables reconcile button (VaultForms.tsx:336)`);
          reconcileBtn().props.onClick();
          assert.equal(listCalls, listBeforePending + 1, `${tag}: duplicate reconcile click ignored while checking (VaultForms.tsx:255)`);
          pendingList.reject(new Error('RECONCILE_BOOM'));
          await pendingList.promise.catch(() => {});
        } finally {
          pendingList = null;
        }
        await inst.waitFor(tree => textOf(tree).includes(errorMessage('PROTOCOL_ERROR')), 'reconcile rejection PROTOCOL_ERROR');
        assert.equal(submitBtn().props.disabled, true, `${tag}: rejected reconcile keeps Submit disarmed`);
        assert.equal(reconcileBtn().props.disabled, false, `${tag}: rejected reconcile re-enables reconcile button`);

        // Reconcile with TRUNCATED inventory -> keeps uncertain=true & Submit DISABLED!
        listReply = host.vmValue({ ok: true, value: { profileIds: [listedId], truncated: true } });
        const listBefore = listCalls;
        reconcileBtn().props.onClick();
        await inst.waitFor(tree => listCalls === listBefore + 1 && textOf(tree).includes(m.inventoryTruncated), 'truncated reconcile');
        assert.equal(submitBtn().props.disabled, true, `${tag}: truncated reconcile keeps Submit disarmed`);
        assert.ok(Boolean(reconcileBtn()), `${tag}: truncated reconcile keeps reconcile button visible`);

        // Reconcile error -> keeps uncertain=true and renders errorMessage
        listReply = host.vmValue({ ok: false, error: { code: 'TIMEOUT' } });
        reconcileBtn().props.onClick();
        await inst.waitFor(tree => textOf(tree).includes(errorMessage('TIMEOUT')), 'reconcile error');
        assert.equal(submitBtn().props.disabled, true, `${tag}: failed reconcile keeps Submit disarmed`);
      }

      // Complete (non-truncated) reconcile clears uncertain & re-enables Submit!
      listReply = host.vmValue({ ok: true, value: { profileIds: [listedId], truncated: false } });
      const changesBefore = inventoryChanges;
      reconcileBtn().props.onClick();
      await inst.waitFor(tree => !reconcileBtn() && submitBtn().props.disabled === false, `complete reconcile after ${outcome}`);
      assert.equal(inventoryChanges, changesBefore + 1, `${tag} outcome=${outcome}: complete reconcile invokes onInventoryChanged`);
      assert.ok(textOf(inst.tree).includes(m.reconciledTitle(1)) && textOf(inst.tree).includes(listedId), `${tag} outcome=${outcome}: reconciled profile list rendered`);
    }
    restoreThrows = false;

    // 5. Clicking Cancel while restore is in-flight aborts signal, transitions straight to uncertain=true, and suppresses late ok:true reply before unmount (L2)!
    fillValid();
    pendingRestore = host.vmDeferred();
    enteredRestore = Promise.withResolvers();
    const beforeCancel = restoreCalls.length;
    const changesBeforeCancel = inventoryChanges;
    try {
      submitRestore();
      await withTimeout(enteredRestore.promise, 'enteredRestore');
      inst.flush();
      assert.ok(restoreCalls.length === beforeCancel + 1 && Boolean(cancelBtn()), `${tag}: restore in-flight exposes cancel button`);
      const sig = restoreCalls[beforeCancel].signal;
      cancelBtn().props.onClick();
      inst.flush();
      assert.equal(sig.aborted, true, `${tag}: cancel button aborts in-flight restore`);
      assert.equal(submitBtn().props.disabled, true, `${tag}: cancel button sets uncertain=true disabling Submit`);
      assert.ok(Boolean(reconcileBtn()), `${tag}: cancel button reveals reconcile control`);
      pendingRestore.resolve(host.vmValue({ ok: true, value: { newProfileId: restoredId, records: 1 } }));
      await pendingRestore.promise;
      await flushMacrotask();
    } finally {
      pendingRestore.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingRestore = null;
    }
    inst.flush();
    assert.equal(textOf(inst.tree).includes(m.openRestored), false, `${tag}: late ok:true after cancel never reveals openRestored (L2)`);
    assert.equal(inventoryChanges, changesBeforeCancel, `${tag}: late ok:true after cancel never calls onInventoryChanged (L2)`);

    // 6. M3 / Codex P2: Unmounting while reconcile() is pending suppresses post-unmount onInventoryChanged & setState (VaultForms.tsx:259)!
    pendingList = host.vmDeferred();
    const changesBeforeUnmountReconcile = inventoryChanges;
    try {
      reconcileBtn().props.onClick();
      inst.unmount();
      pendingList.resolve(host.vmValue({ ok: true, value: { profileIds: [listedId], truncated: false } }));
      await pendingList.promise;
      await flushMacrotask();
    } finally {
      pendingList.resolve(host.vmValue({ ok: false, error: { code: 'CANCELLED' } }));
      pendingList = null;
    }
    assert.equal(inst.unmountedSetStates, 0, `${tag}: unmounted reconcile performs 0 post-unmount setState calls (VaultForms.tsx:259)`);
    assert.equal(inventoryChanges, changesBeforeUnmountReconcile, `${tag}: unmounted reconcile never invokes onInventoryChanged (VaultForms.tsx:259)`);
  } finally {
    host.disposeAll();
  }
});

test('PBT: TradeDraftPanel SSR + mounted field/UTF-8/deadline validation, 1s timer cleanup, consent/generation resets, review hash-race vetoes, and ChangePreview/template actions', async () => {
  const SEED = 0x10050001;
  const rng = mulberry32(SEED);
  const tag = `seed=0x${SEED.toString(16)} tag=ui-trade-draft-panel`;
  const textCopy = englishGroup('drafts');
  const tradeCopy = t;

  const sellerAddr = `0x${randHex(rng, 40)}`;
  const buyerAddr = `0x${randHex(rng, 40)}`;
  const contractAddr = `0x${randHex(rng, 40)}`;
  const blankFields = {
    networkId: '', deploymentId: '', assetId: '', amountBaseUnits: '', fiatCurrency: '',
    fiatMinorUnits: '', fiatScale: '', seller: '', buyer: '', paymentInstructions: '',
    acceptBeforeSeconds: '', escrowExpirySeconds: '',
  };
  const validFields = {
    networkId: 'local-evm',
    deploymentId: 'escrow-local-v1',
    assetId: 'native',
    amountBaseUnits: '1000000000000000000',
    fiatCurrency: 'USD',
    fiatMinorUnits: '5000',
    fiatScale: '2',
    seller: sellerAddr,
    buyer: buyerAddr,
    paymentInstructions: 'Bank ref 123',
    acceptBeforeSeconds: '1900003600',
    escrowExpirySeconds: '1900086400',
  };
  const identityObj = {
    chainId: '31337',
    deploymentAddress: contractAddr,
    assetAddress: null,
    assetDecimals: 18,
    defaults: { networkId: 'local-evm', deploymentId: 'escrow-local-v1', assetId: 'native', fiatCurrency: 'USD', fiatScale: 2, seller: sellerAddr },
  };

  // 1. SSR locked vs unlocked invalid fields
  const makeSsrDrafts = snap => ({
    subscribe: () => () => {},
    getSnapshot: () => snap,
    currentIdentity: () => identityObj,
    edit() {}, load: async () => {}, startBlank() {}, apply() {}, applyRepeatDefault() {},
    preview: async () => {}, previewPut: async () => {}, commit: async () => {}, cancel: async () => {}, review: async () => null,
  });
  const lockedHtml = render(TradeDraftPanel, { drafts: makeSsrDrafts({ unlocked: false, generation: 1, fields: blankFields, busy: null, preview: null, library: null, status: 'idle' }) });
  assert.ok(lockedHtml.includes(htmlText(textCopy.locked)), `${tag}: locked SSR renders locked copy`);
  assert.doesNotMatch(lockedHtml, /<form|<textarea|<input|<button/, `${tag}: locked SSR renders zero controls`);

  // Multi-byte UTF-8 instructions exceeding MAX_DRAFT_INSTRUCTIONS_BYTES (even with fewer UTF-16 code units!)
  const multibyteOver = '\u00e9'.repeat(Math.floor(MAX_DRAFT_INSTRUCTIONS_BYTES / 2) + 1);
  assert.ok(multibyteOver.length <= MAX_DRAFT_INSTRUCTIONS_BYTES && new TextEncoder().encode(multibyteOver).length > MAX_DRAFT_INSTRUCTIONS_BYTES, `${tag}: multi-byte UTF-8 exceeds byte limit while <= char length`);
  const invalidSsrHtml = render(TradeDraftPanel, {
    drafts: makeSsrDrafts({
      unlocked: true,
      generation: 2,
      fields: { ...validFields, paymentInstructions: multibyteOver, acceptBeforeSeconds: 'invalid-ts', escrowExpirySeconds: 'bad-exp' },
      busy: null,
      preview: null,
      library: { library: { repeatDefaultSlot: null, templates: [] } },
      status: 'failed',
    }),
  });
  assert.match(invalidSsrHtml, /id="draft-paymentInstructions"[^>]*aria-invalid="true"/, `${tag}: multi-byte UTF-8 over-limit sets aria-invalid=true`);
  assert.match(invalidSsrHtml, /id="draft-acceptBeforeSeconds"[^>]*aria-invalid="true"/, `${tag}: invalid acceptBeforeSeconds sets aria-invalid=true`);
  assert.match(invalidSsrHtml, /id="draft-escrowExpirySeconds"[^>]*aria-invalid="true"/, `${tag}: invalid escrowExpirySeconds sets aria-invalid=true`);
  assert.ok(invalidSsrHtml.includes(htmlText(textCopy.operationFailed)), `${tag}: failed status renders operationFailed alert`);
  assert.ok(invalidSsrHtml.includes(htmlText(textCopy.templatesEmpty)), `${tag}: empty templates renders templatesEmpty`);

  // 2. Mounted full interactive lifecycle
  const intervals = new Map();
  let nextIntervalId = 1;
  const mockLocation = { hash: '#/offers' };
  const host = createHookHost(tradeDraftPanelCode, 'TradeDraftPanelBundle', {
    setInterval(fn, ms) { const id = nextIntervalId++; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { intervals.delete(id); },
    window: { location: mockLocation, addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout },
  });
  try {
    const subs = new Set();
    const emit = () => { for (const fn of [...subs]) fn(); };
    const actions = [];
    let pendingReview = null;
    let postReviewGate = null;
    let currentIdentity = host.vmValue(identityObj);
    let snap = host.vmValue({
      unlocked: true,
      generation: 1,
      fields: { ...validFields, paymentInstructions: '' },
      busy: null,
      preview: null,
      library: {
        library: {
          repeatDefaultSlot: 0,
          templates: [
            { slot: 0, defaults: identityObj.defaults },
            { slot: 1, defaults: { ...identityObj.defaults, fiatCurrency: 'EUR' } },
          ],
        },
      },
      status: 'saved',
    });

    const drafts = {
      subscribe: fn => { subs.add(fn); return () => subs.delete(fn); },
      getSnapshot() {
        if (postReviewGate) { postReviewGate.resolve(); postReviewGate = null; }
        return snap;
      },
      currentIdentity: () => currentIdentity,
      edit(field, value) { actions.push({ kind: 'edit', field, value }); },
      load() { actions.push({ kind: 'load' }); return Promise.resolve(); },
      startBlank() { actions.push({ kind: 'startBlank' }); },
      apply(slot) { actions.push({ kind: 'apply', slot }); },
      applyRepeatDefault() { actions.push({ kind: 'applyRepeatDefault' }); },
      preview(change) { actions.push({ kind: 'preview', change: JSON.parse(JSON.stringify(change)) }); return Promise.resolve(); },
      previewPut(slot) { actions.push({ kind: 'previewPut', slot }); return Promise.resolve(); },
      commit(consent) { actions.push({ kind: 'commit', consent }); return Promise.resolve(); },
      cancel() { actions.push({ kind: 'cancel' }); return Promise.resolve(); },
      review(input) {
        actions.push({ kind: 'review', input: JSON.parse(JSON.stringify(input)) });
        return pendingReview.promise;
      },
    };

    const inst = host.mount('TradeDraftPanel', { drafts });
    const btnByText = label => findNodes(inst.tree, n => n.type === 'button' && textOf(n) === label)[0];
    const btnsByText = label => findNodes(inst.tree, n => n.type === 'button' && textOf(n) === label);
    const checkboxes = () => findNodes(inst.tree, n => n.type === 'input' && n.props.type === 'checkbox');
    const reviewSubmit = () => findNodes(inst.tree, n => n.type === 'button' && n.props.type === 'submit')[0];

    // 2a. Saved status, clockNote, 1s display interval active when deadlines populated
    assert.ok(textOf(inst.tree).includes(textCopy.saved), `${tag}: saved status rendered`);
    assert.ok(textOf(inst.tree).includes(tradeCopy.clockNote), `${tag}: clockNote shown when deadlines present`);
    assert.equal(intervals.size, 1, `${tag}: 1s display clock interval registered for deadlines`);
    assert.equal([...intervals.values()][0].ms, 1000, `${tag}: display clock interval is 1000ms`);

    // 2b. Template action buttons: slot 0 setRepeatDefault disabled, slot 1 setRepeatDefault enabled & clickable (L1)!
    const repeatBtns = btnsByText(textCopy.setRepeatDefault);
    assert.equal(repeatBtns.length, 2, `${tag}: 2 template rows render 2 setRepeatDefault buttons`);
    assert.equal(repeatBtns[0].props.disabled, true, `${tag}: setRepeatDefault disabled for current repeatDefaultSlot=0`);
    assert.equal(repeatBtns[1].props.disabled, false, `${tag}: setRepeatDefault enabled for non-default slot=1`);
    btnByText(textCopy.loadTemplates).props.onClick();
    btnByText(textCopy.newBlank).props.onClick();
    btnByText(textCopy.useRepeatDefault).props.onClick();
    btnByText(textCopy.clearRepeatDefault).props.onClick();
    btnByText(textCopy.useTemplate).props.onClick();
    btnByText(textCopy.removeTemplate).props.onClick();
    repeatBtns[1].props.onClick();
    // Change template slot select to 3 and click Save template
    findNodes(inst.tree, n => n.props?.id === 'template-slot')[0].props.onChange({ currentTarget: { value: '3' } });
    inst.flush();
    btnByText(textCopy.saveTemplate).props.onClick();
    // Edit a field
    findNodes(inst.tree, n => n.props?.id === 'draft-fiatCurrency')[0].props.onChange({ currentTarget: { value: 'EUR' } });
    assert.deepEqual(actions, [
      { kind: 'load' },
      { kind: 'startBlank' },
      { kind: 'applyRepeatDefault' },
      { kind: 'preview', change: { kind: 'set-repeat-default', slot: null } },
      { kind: 'apply', slot: 0 },
      { kind: 'preview', change: { kind: 'remove-template', slot: 0 } },
      { kind: 'preview', change: { kind: 'set-repeat-default', slot: 1 } },
      { kind: 'previewPut', slot: 3 },
      { kind: 'edit', field: 'fiatCurrency', value: 'EUR' },
    ], `${tag}: all template & edit buttons dispatch exact controller actions`);

    // 2c. H2a + H2b: Unconsented form.onSubmit (Enter key) makes 0 review calls; empty paymentInstructions requires ALL 3 checkboxes and forwards emptyInstructions=true!
    assert.equal(checkboxes().length, 3, `${tag}: empty instructions renders 3 consent checkboxes`);
    assert.equal(reviewSubmit().props.disabled, true, `${tag}: review disabled before consents`);
    const actionsBeforeUnconsented = actions.length;
    findNodes(inst.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    assert.equal(actions.length, actionsBeforeUnconsented, `${tag}: unconsented form.onSubmit makes 0 drafts.review calls (TradeDraftPanel.tsx:113)`);
    checkboxes()[0].props.onChange({ currentTarget: { checked: true } });
    checkboxes()[1].props.onChange({ currentTarget: { checked: true } });
    inst.flush();
    assert.equal(reviewSubmit().props.disabled, true, `${tag}: review still disabled until empty-instructions consent checked`);
    findNodes(inst.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
    assert.equal(actions.length, actionsBeforeUnconsented, `${tag}: partially consented form.onSubmit makes 0 drafts.review calls`);
    checkboxes()[2].props.onChange({ currentTarget: { checked: true } });
    inst.flush();
    assert.equal(reviewSubmit().props.disabled, false, `${tag}: review enabled once all 3 consents checked`);

    // Submit empty-instructions review & assert exact { amounts: true, identities: true, emptyInstructions: true } payload + null-return veto (M2: id &&)!
    mockLocation.hash = '#/offers';
    pendingReview = Promise.withResolvers();
    pendingReview.promise.catch(() => {});
    try {
      findNodes(inst.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
      assert.deepEqual(actions.at(-1), { kind: 'review', input: { amounts: true, identities: true, emptyInstructions: true } }, `${tag}: empty-instructions review passes exact consent flags (TradeDraftPanel.tsx:115)`);
      postReviewGate = Promise.withResolvers();
      pendingReview.resolve(null);
      await pendingReview.promise;
      await withTimeout(postReviewGate.promise, 'post-review null result');
    } finally {
      pendingReview.resolve(null);
      pendingReview = null;
      postReviewGate = null;
    }
    assert.equal(mockLocation.hash, '#/offers', `${tag}: null review result never mutates hash (TradeDraftPanel.tsx:118)`);

    // 2d. H1: Generation bump resets consent AND ticking ONLY ONE checkbox (amounts) MUST NOT resurrect stale identities/empty consents (TradeDraftPanel.tsx:62)!
    snap = host.vmValue({ ...snap, generation: 2 });
    emit();
    inst.flush();
    assert.equal(reviewSubmit().props.disabled, true, `${tag}: generation bump resets consent and disables review`);
    assert.deepEqual(checkboxes().map(c => c.props.checked), [false, false, false], `${tag}: all 3 checkboxes unchecked after generation bump`);
    checkboxes()[0].props.onChange({ currentTarget: { checked: true } });
    inst.flush();
    assert.deepEqual(checkboxes().map(c => c.props.checked), [true, false, false], `${tag}: ticking only amounts after generation bump does not resurrect stale identities/empty consents (TradeDraftPanel.tsx:62)`);
    assert.equal(reviewSubmit().props.disabled, true, `${tag}: single checkbox after generation bump keeps review disabled`);

    // 2e. Invalid canonical fields with amounts+identities checked displays text.invalid alert and keeps submit disabled
    snap = host.vmValue({ ...snap, generation: 3, fields: { ...validFields, fiatScale: '9' } });
    emit();
    inst.flush();
    assert.equal(checkboxes().length, 2, `${tag}: non-empty instructions renders 2 consent checkboxes`);
    checkboxes()[0].props.onChange({ currentTarget: { checked: true } });
    checkboxes()[1].props.onChange({ currentTarget: { checked: true } });
    inst.flush();
    assert.equal(reviewSubmit().props.disabled, true, `${tag}: invalid fiatScale keeps review disabled`);
    assert.ok(findNodes(inst.tree, n => n.props?.role === 'alert').map(textOf).includes(textCopy.invalid), `${tag}: checked consents on invalid fields render text.invalid alert`);

    // 2f. Review submit navigation & ALL race vetoes (hash change, generation change, unlocked:false same generation, unmount) — ZERO setTimeout drains (L3)!
    snap = host.vmValue({ ...snap, generation: 4, fields: validFields });
    emit();
    inst.flush();
    checkboxes()[0].props.onChange({ currentTarget: { checked: true } });
    checkboxes()[1].props.onChange({ currentTarget: { checked: true } });
    inst.flush();
    assert.equal(reviewSubmit().props.disabled, false, `${tag}: valid fields + 2 consents enable review`);

    // Race veto 1: route hash changes during await -> MUST NOT overwrite user's new hash!
    mockLocation.hash = '#/offers';
    pendingReview = Promise.withResolvers();
    pendingReview.promise.catch(() => {});
    try {
      findNodes(inst.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
      assert.deepEqual(actions.at(-1), { kind: 'review', input: { amounts: true, identities: true, emptyInstructions: false } }, `${tag}: non-empty review passes emptyInstructions=false`);
      mockLocation.hash = '#/settings';
      postReviewGate = Promise.withResolvers();
      pendingReview.resolve('trade_id_after_nav_12345');
      await pendingReview.promise;
      await withTimeout(postReviewGate.promise, 'post-review hash-change veto');
    } finally {
      pendingReview.resolve(null);
      pendingReview = null;
      postReviewGate = null;
    }
    assert.equal(mockLocation.hash, '#/settings', `${tag}: late review never overwrites route changed after submit`);

    // Race veto 2: generation changes during await -> MUST NOT navigate!
    mockLocation.hash = '#/offers';
    pendingReview = Promise.withResolvers();
    pendingReview.promise.catch(() => {});
    try {
      findNodes(inst.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
      snap = host.vmValue({ ...snap, generation: 5 });
      emit();
      inst.flush();
      postReviewGate = Promise.withResolvers();
      pendingReview.resolve('trade_id_stale_gen_12345');
      await pendingReview.promise;
      await withTimeout(postReviewGate.promise, 'post-review generation veto');
    } finally {
      pendingReview.resolve(null);
      pendingReview = null;
      postReviewGate = null;
    }
    assert.equal(mockLocation.hash, '#/offers', `${tag}: late review after generation bump never navigates`);

    // Race veto 3 (M2): unlocked flips false WITH SAME GENERATION during await -> MUST NOT navigate (TradeDraftPanel.tsx:118 current.unlocked &&)!
    checkboxes()[0].props.onChange({ currentTarget: { checked: true } });
    checkboxes()[1].props.onChange({ currentTarget: { checked: true } });
    inst.flush();
    mockLocation.hash = '#/offers';
    pendingReview = Promise.withResolvers();
    pendingReview.promise.catch(() => {});
    try {
      findNodes(inst.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
      // Mutate unlocked=false on same generation=5 WITHOUT unmounting FreshDraftForm via emit yet (tests direct current.unlocked check!)
      snap = host.vmValue({ ...snap, unlocked: false });
      postReviewGate = Promise.withResolvers();
      pendingReview.resolve('trade_id_locked_same_gen');
      await pendingReview.promise;
      await withTimeout(postReviewGate.promise, 'post-review unlocked:false veto');
    } finally {
      pendingReview.resolve(null);
      pendingReview = null;
      postReviewGate = null;
    }
    assert.equal(mockLocation.hash, '#/offers', `${tag}: late review after unlocked=false (same generation) never navigates (TradeDraftPanel.tsx:118)`);

    // Restore unlocked=true & test clean review navigation -> navigates to #/trade/<id>!
    snap = host.vmValue({ ...snap, unlocked: true });
    emit();
    inst.flush();
    pendingReview = Promise.withResolvers();
    pendingReview.promise.catch(() => {});
    try {
      findNodes(inst.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
      postReviewGate = Promise.withResolvers();
      pendingReview.resolve('trade_id_clean_12345');
      await pendingReview.promise;
      await withTimeout(postReviewGate.promise, 'post-review clean navigation');
    } finally {
      pendingReview.resolve(null);
      pendingReview = null;
      postReviewGate = null;
    }
    assert.equal(mockLocation.hash, '#/trade/trade_id_clean_12345', `${tag}: clean review navigates to exact #/trade/<id>`);

    // 2g. ChangePreview across all 3 kinds + disabled gating (M2: preview !== null disables template buttons, form inputs, checkboxes, fieldset!)
    for (const [pid, change, clearsRepeat] of [
      ['prev-put', { kind: 'put-template', slot: 0, defaults: identityObj.defaults }, false],
      ['prev-rem', { kind: 'remove-template', slot: 0 }, true],
      ['prev-def', { kind: 'set-repeat-default', slot: null }, true],
    ]) {
      snap = host.vmValue({
        ...snap,
        preview: { previewId: pid, change, affectedTemplateCount: 1, clearsRepeatDefault: clearsRepeat },
      });
      emit();
      inst.flush();
      // M2: while preview !== null, template action buttons & draft form inputs & saveTemplate fieldset MUST be disabled!
      assert.equal(btnByText(textCopy.loadTemplates).props.disabled, true, `${tag} ${pid}: preview disables loadTemplates (TradeDraftPanel.tsx:142)`);
      assert.equal(btnByText(textCopy.newBlank).props.disabled, true, `${tag} ${pid}: preview disables newBlank`);
      assert.equal(findNodes(inst.tree, n => n.props?.id === 'draft-fiatCurrency')[0].props.disabled, true, `${tag} ${pid}: preview disables draft form inputs (TradeDraftPanel.tsx:66)`);
      assert.equal(findNodes(inst.tree, n => n.type === 'fieldset')[0].props.disabled, true, `${tag} ${pid}: preview disables saveTemplate fieldset`);

      const previewSec = findNodes(inst.tree, n => n.type === 'section' && n.props['aria-label'] === textCopy.previewTitle)[0];
      assert.ok(previewSec, `${tag} ${pid}: ChangePreview rendered`);
      assert.equal(textOf(previewSec).includes(textCopy.repeatDefaultRemoved), clearsRepeat, `${tag} ${pid}: repeatDefaultRemoved matches`);
      const confirmBtn = findNodes(previewSec, n => n.type === 'button' && textOf(n) === textCopy.confirmChange)[0];
      const cancelPreviewBtn = findNodes(previewSec, n => n.type === 'button' && textOf(n) === textCopy.cancel)[0];
      const prevCheckbox = findNodes(previewSec, n => n.type === 'input' && n.props.type === 'checkbox')[0];
      assert.equal(confirmBtn.props.disabled, true, `${tag} ${pid}: confirmChange disabled before consent`);
      prevCheckbox.props.onChange({ currentTarget: { checked: true } });
      inst.flush();
      const enabledConfirm = findNodes(inst.tree, n => n.type === 'button' && textOf(n) === textCopy.confirmChange)[0];
      assert.equal(enabledConfirm.props.disabled, false, `${tag} ${pid}: confirmChange enabled after consent`);
      const lenBefore = actions.length;
      enabledConfirm.props.onClick();
      cancelPreviewBtn.props.onClick();
      assert.deepEqual(actions.slice(lenBefore), [{ kind: 'commit', consent: true }, { kind: 'cancel' }], `${tag} ${pid}: commit(true) and cancel() dispatch cleanly`);
    }

    // M2: Busy bar disables template & form controls, AND clearing deadlines removes 1s interval; null library disables saveTemplate fieldset (TradeDraftPanel.tsx:133)!
    snap = host.vmValue({
      ...snap,
      preview: null,
      busy: 'loading',
      fields: { ...validFields, acceptBeforeSeconds: '', escrowExpirySeconds: '' },
    });
    emit();
    inst.flush();
    assert.equal(intervals.size, 0, `${tag}: clearing deadlines stops 1s display clock interval`);
    assert.equal(btnByText(textCopy.loadTemplates).props.disabled, true, `${tag}: busy disables loadTemplates (TradeDraftPanel.tsx:142)`);
    assert.equal(findNodes(inst.tree, n => n.props?.id === 'draft-fiatCurrency')[0].props.disabled, true, `${tag}: busy disables draft form inputs (TradeDraftPanel.tsx:66)`);
    assert.ok(textOf(inst.tree).includes(textCopy.busy), `${tag}: busy notice rendered`);
    const lenBusy = actions.length;
    btnByText(textCopy.cancel).props.onClick();
    assert.deepEqual(actions.slice(lenBusy), [{ kind: 'cancel' }], `${tag}: busy cancel button dispatches drafts.cancel()`);

    // M2: library === null disables saveTemplate fieldset even when busy===null && preview===null (TradeDraftPanel.tsx:133)!
    snap = host.vmValue({ ...snap, busy: null, preview: null, library: null, fields: validFields });
    emit();
    inst.flush();
    assert.equal(btnByText(textCopy.loadTemplates).props.disabled, false, `${tag}: idle null-library keeps loadTemplates enabled`);
    assert.equal(findNodes(inst.tree, n => n.props?.id === 'draft-fiatCurrency')[0].props.disabled, false, `${tag}: idle null-library keeps draft inputs enabled`);
    assert.equal(findNodes(inst.tree, n => n.type === 'fieldset')[0].props.disabled, true, `${tag}: null library disables saveTemplate fieldset (TradeDraftPanel.tsx:133)`);

    // Null currentIdentity() displays textCopy.unavailable and disables review even with valid fields & all consents checked!
    currentIdentity = null;
    snap = host.vmValue({ ...snap, busy: null, generation: 6, fields: validFields });
    emit();
    inst.flush();
    assert.ok(textOf(inst.tree).includes(textCopy.unavailable), `${tag}: null identity displays unavailable notice`);
    checkboxes()[0].props.onChange({ currentTarget: { checked: true } });
    checkboxes()[1].props.onChange({ currentTarget: { checked: true } });
    inst.flush();
    assert.equal(reviewSubmit().props.disabled, true, `${tag}: null identity disables review submit even with consents checked`);

    // Race veto 4: unmounting during pending drafts.review() MUST NOT mutate window.location.hash (event-driven postReviewGate)!
    currentIdentity = host.vmValue(identityObj);
    snap = host.vmValue({ ...snap, generation: 7, fields: validFields });
    emit();
    inst.flush();
    checkboxes()[0].props.onChange({ currentTarget: { checked: true } });
    checkboxes()[1].props.onChange({ currentTarget: { checked: true } });
    inst.flush();
    assert.equal(reviewSubmit().props.disabled, false, `${tag}: restored identity re-enables review submit`);
    mockLocation.hash = '#/offers';
    pendingReview = Promise.withResolvers();
    pendingReview.promise.catch(() => {});
    try {
      findNodes(inst.tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} });
      inst.unmount();
      assert.equal(subs.size, 0, `${tag}: unmount removes drafts subscription`);
      assert.equal(intervals.size, 0, `${tag}: unmount leaves 0 active intervals`);
      postReviewGate = Promise.withResolvers();
      pendingReview.resolve('trade_id_after_unmount_12345');
      await pendingReview.promise;
      await withTimeout(postReviewGate.promise, 'post-review unmount veto');
    } finally {
      pendingReview.resolve(null);
      pendingReview = null;
      postReviewGate = null;
    }
    assert.equal(mockLocation.hash, '#/offers', `${tag}: late review after unmount never mutates window.location.hash`);
  } finally {
    host.disposeAll();
  }
});
