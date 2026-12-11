import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createScreenCounts } from '../src/analytics/screen-counts.ts';

const ui = await import('../src/ui/LocalScreenAnalytics.tsx').catch(() => null);
const messages = Object.freeze({ title: 'Local screen counts', help: 'Optional category counts stay in memory. Nothing is uploaded.',
  off: 'Screen counts are off.', on: 'Screen counts are on for this page session.', unavailable: 'Screen counts are unavailable.',
  optIn: 'Enable local screen counts', optOut: 'Turn off and erase screen counts', clear: 'Clear counts and turn off',
  reviewExport: 'Review screen-count export', previewTitle: 'Exact screen-count export', download: 'Download screen-count JSON',
  exportUnavailable: 'The export is unavailable. Review the current counts again.', screenColumn: 'Screen category', countColumn: 'Entries',
  categoryLabels: Object.freeze({ home: 'Home', offers: 'Offers', trade: 'Trade', recovery: 'Recovery', settings: 'Settings' }) });
function render(controller) {
  assert.equal(typeof ui?.LocalScreenAnalytics, 'function', 'Settings consumer component must exist');
  return renderToStaticMarkup(createElement(ui.LocalScreenAnalytics, { controller, messages }));
}

test('initial Settings controls describe off-by-default memory-only counts and require explicit opt-in', () => {
  const { controller } = createScreenCounts(), html = render(controller);
  assert.match(html, /<h2[^>]*>Local screen counts<\/h2>/);
  assert.match(html, /Screen counts are off\./);
  assert.match(html, />Enable local screen counts<\/button>/);
  assert.doesNotMatch(html, />Download screen-count JSON<\/button>|<textarea/);
  assert.equal(controller.getSnapshot().enabled, false, 'rendering cannot consent or count');
});

test('only fixed category rows and an explicit current export preview render', () => {
  const { controller, observer } = createScreenCounts();
  observer.commit('settings', true); controller.optIn(); controller.reviewExport();
  const html = render(controller);
  assert.equal((html.match(/scope="row"/g) ?? []).length, 5);
  assert.match(html, /<th scope="row">Settings<\/th><td>1<\/td>/);
  assert.match(html, /<label[^>]*>Exact screen-count export<\/label>/);
  assert.match(html, /<textarea[^>]*readOnly=""/);
  assert.match(html, />Download screen-count JSON<\/button>/);
  assert.doesNotMatch(html, /onclick=|<input|timestamp|duration|tradeId|profileId|http/);
});

test('retired or absent owners cannot render consent, review or download controls', () => {
  const { controller, observer } = createScreenCounts();
  observer.commit('settings', true); controller.optIn(); controller.reviewExport(); observer.retire();
  for (const html of [render(controller), render(null)]) {
    assert.match(html, /Screen counts are unavailable\./);
    assert.doesNotMatch(html, /<button|<textarea/);
  }
});

test('non-safe-integer or prototype counts sanitize to 0 and JSON export textarea stays LTR', () => {
  const polluted = Object.create({ home: 999 });
  polluted.offers = -1;
  polluted.trade = Number.NaN;
  polluted.recovery = 1.5;
  polluted.settings = '<script>alert(1)</script>';
  const snapshot = Object.freeze({
    enabled: true,
    retired: false,
    counts: polluted,
    preview: Object.freeze({ text: '{\n  "format": "p2p-offramp/local-screen-counts/v1"\n}\n' }),
  });
  const controller = Object.freeze({
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    optIn() {},
    optOut() {},
    clear() {},
    reviewExport: () => snapshot.preview,
    confirmExport: () => snapshot.preview.text,
  });
  const html = render(controller);
  assert.deepEqual([...html.matchAll(/<td>([^<]*)<\/td>/g)].map(match => match[1]), ['0', '0', '0', '0', '0']);
  assert.match(html, /<textarea[^>]*id="local-screen-counts-export"[^>]*dir="ltr"/);
  assert.doesNotMatch(html, /999|NaN|-1|1\.5|<script/);
});

import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'vite';

const componentEntry = fileURLToPath(new URL('../src/ui/LocalScreenAnalytics.tsx', import.meta.url));
const componentBundle = await build({
  configFile: false,
  logLevel: 'silent',
  plugins: [{
    name: 'local-screen-analytics-harness',
    enforce: 'pre',
    resolveId(id) {
      if (id === 'react' || id === 'react/jsx-runtime') return '\0analytics-' + id;
    },
    load(id) {
      if (id === '\0analytics-react') return ['useLayoutEffect', 'useState', 'useSyncExternalStore']
        .map(name => `export const ${name} = (...args) => globalThis.hooks.${name}(...args);`).join('\n');
      if (id === '\0analytics-react/jsx-runtime') return `
        export const Fragment = Symbol.for('analytics.fragment');
        export const jsx = (type, props) => ({ type, props: props ?? {} });
        export const jsxs = jsx;`;
    },
  }],
  build: { write: false, minify: false, lib: { entry: componentEntry, formats: ['iife'], name: 'localScreenAnalyticsBundle' } },
});
const bundleOutput = Array.isArray(componentBundle) ? componentBundle[0].output : componentBundle.output;
assert.equal(bundleOutput.length, 1);
const compiledComponent = bundleOutput[0].code;

const findNodes = (node, pred) => Array.isArray(node)
  ? node.flatMap(child => findNodes(child, pred))
  : !node || typeof node !== 'object' ? []
  : [...(pred(node) ? [node] : []), ...findNodes(node.props?.children, pred)];
const textOf = node => Array.isArray(node) ? node.map(textOf).join('') : typeof node === 'string' || typeof node === 'number' ? String(node) : node?.props ? textOf(node.props.children) : '';

test('download attaches rel=noopener noreferrer anchor to body, revokes URL, and alerts if confirmExport rejects', () => {
  const { controller, observer } = createScreenCounts();
  observer.commit('settings', true); controller.optIn();
  const preview = controller.reviewExport();
  assert.ok(preview);

  const states = [], effects = [], appended = [], removed = [], revoked = [], clicked = [];
  let stateAt = 0, effectAt = 0, dirty = true, tree = null;
  const same = (a, b) => a && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const env = {
    Blob,
    URL: {
      createObjectURL: () => 'blob:local-test-1',
      revokeObjectURL: url => { revoked.push(url); },
    },
    document: {
      body: { append(el) { el.inBody = true; appended.push(el); } },
      createElement(tag) {
        return {
          tag, href: '', download: '', rel: '', inBody: false,
          click() { clicked.push({ href: this.href, download: this.download, rel: this.rel, inBody: this.inBody }); },
          remove() { this.inBody = false; removed.push(this); },
        };
      },
    },
    hooks: {
      useState(init) {
        const at = stateAt++;
        if (!(at in states)) states[at] = typeof init === 'function' ? init() : init;
        return [states[at], val => {
          const next = typeof val === 'function' ? val(states[at]) : val;
          if (!Object.is(next, states[at])) { states[at] = next; dirty = true; }
        }];
      },
      useLayoutEffect(cb, deps) {
        const at = effectAt++, prev = effects[at];
        if (!prev || !same(prev.deps, deps)) effects[at] = { cb, deps, pending: true, stop: prev?.stop };
      },
      useSyncExternalStore(sub, get) {
        env.hooks.useLayoutEffect(() => sub(() => { dirty = true; }), [sub]);
        return get();
      },
    },
  };
  runInNewContext(compiledComponent, env);
  const { LocalScreenAnalytics } = env.localScreenAnalyticsBundle;
  const flush = (ctrl = controller) => {
    for (let i = 0; i < 10 && dirty; i++) {
      dirty = false; stateAt = effectAt = 0;
      tree = LocalScreenAnalytics({ controller: ctrl, messages });
      for (const eff of effects) if (eff.pending) { eff.pending = false; eff.stop?.(); eff.stop = eff.cb(); }
    }
    return tree;
  };
  flush();
  findNodes(tree, n => n.props?.id === 'local-screen-counts-download')[0].props.onClick();
  assert.deepEqual(clicked, [{ href: 'blob:local-test-1', download: 'p2p-offramp-screen-counts.json', rel: 'noopener noreferrer', inBody: true }]);
  assert.equal(appended.length, 1);
  assert.equal(removed.length, 1);
  assert.deepEqual(revoked, ['blob:local-test-1']);

  // If confirmExport rejects while preview is still mounted, alert must render.
  const staleRejectingController = { ...controller, confirmExport: () => null };
  dirty = true;
  flush(staleRejectingController);
  findNodes(tree, n => n.props?.id === 'local-screen-counts-download')[0].props.onClick();
  flush(staleRejectingController);
  const alerts = findNodes(tree, n => n.props?.role === 'alert').map(textOf);
  assert.deepEqual(alerts, [messages.exportUnavailable]);
});

