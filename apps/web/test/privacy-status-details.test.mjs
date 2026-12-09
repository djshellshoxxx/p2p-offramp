import test from 'node:test';
import assert from 'node:assert/strict';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {createPrivacyViewReader} from '../../../packages/domain/index.ts';
import {PrivacyStatusDetails} from '../src/ui/PrivacyStatusDetails.tsx';
import {PrivacyStatusPanel} from '../src/ui/PrivacyStatusPanel.tsx';
import {englishGroup} from '../src/ui/locale/en.ts';
const p=englishGroup('privacy');
test('details consume actual normalized reader projection without exposing URL secrets or creating links',()=>{
 const reader=createPrivacyViewReader({monotonicNow:()=>100,endpoints:{generation:2,read:()=>({version:1,generation:2,observedAt:100,expiresAt:200,endpoints:[{channel:'rpc',id:'node-a',configuredUrl:'https://RPC.example:443/SECRET?key=SECRET',connectionUrl:'https://app.example/rpc?SECRET'}]})}});
 const result=reader.buildPrivacyView(null);assert.equal(result.ok,true);
 const html=renderToStaticMarkup(createElement(PrivacyStatusDetails,{details:result.value.endpointDetails}));
 for(const text of[p.detailsTitle,p.detailsIntro,p.rpc,p.configuredOrigin,p.connectionOrigin,p.walletUnknown,'https://rpc.example','https://app.example'])assert.ok(html.includes(text));
 assert.doesNotMatch(html,/SECRET|href=|<button|<input|<form/);assert.equal(result.value.economicPreparationAllowed,false);
});
test('unmounted endpoint services never get inspected or subscribed, including retained positive data',()=>{
 let calls=0;const endpoints={get generation(){calls++;throw Error('SECRET');},read(){calls++;throw Error('SECRET');},subscribeInvalidation(){calls++;throw Error('SECRET');}};
 for (const state of ['locked', 'unlocked']) {
   const services = { selectionScope: () => 7, getSnapshot: () => ({ state }) };
   const source = { services, scope: 7, port: endpoints };
   const html = renderToStaticMarkup(createElement(PrivacyStatusPanel, { services, scope: 7, endpoints: source }));
   assert.equal(calls, 0);
   assert.ok(html.includes(state === 'locked' ? p.detailsUnknown : p.endpointsHidden));
   assert.equal(html.includes(p.showEndpoints), state === 'unlocked');
   assert.doesNotMatch(html, /SECRET|https:/);
 }
});
test('missing and expired endpoint configuration stays explicit and grants no route coverage',()=>{
 const reader=createPrivacyViewReader({monotonicNow:()=>200,endpoints:{generation:0,read:()=>({version:1,generation:0,observedAt:100,expiresAt:200,endpoints:[{channel:'relay',id:'relay-a',configuredUrl:'wss://relay.example/',connectionUrl:null}]})}});
 const result=reader.buildPrivacyView(null);assert.equal(result.ok,true);assert.equal(result.value.endpointDetails.reason,'expired');
 const html=renderToStaticMarkup(createElement(PrivacyStatusDetails,{details:result.value.endpointDetails}));assert.ok(html.includes(p.detailsUnknown));assert.doesNotMatch(html,/relay.example|Verified private route/);
});

test('credential-bearing configuration rejects the entire snapshot before rendering', () => {
  const row = { channel: 'rpc', id: 'node-a', configuredUrl: 'https://valid.example/', connectionUrl: null };
  for (const field of ['configuredUrl', 'connectionUrl']) {
    const endpoints = [row, { ...row, id: 'node-b', [field]: 'https://user:SECRET@private.example/path' }];
    const reader = createPrivacyViewReader({ monotonicNow: () => 100, endpoints: {
      generation: 2, read: () => ({ version: 1, generation: 2, observedAt: 90, expiresAt: 105, endpoints }),
    } });
    const result = reader.buildPrivacyView(null);
    assert.equal(result.ok, true);
    assert.equal(result.value.endpointDetails.reason, 'invalid-observation');
    const html = renderToStaticMarkup(createElement(PrivacyStatusDetails, { details: result.value.endpointDetails }));
    assert.ok(html.includes(p.detailsUnknown));
    assert.doesNotMatch(html, /SECRET|valid\.example|private\.example|node-[ab]/);
  }
});

import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { build } from 'vite';

const localPath = path => fileURLToPath(new URL(path, import.meta.url));
const panelEntry = localPath('../src/ui/PrivacyStatusPanel.tsx');
const panelBundle = await build({
  configFile: false,
  logLevel: 'silent',
  plugins: [{
    name: 'privacy-status-details-harness',
    enforce: 'pre',
    resolveId(id) {
      if (id === 'react' || id === 'react/jsx-runtime') return '\0details-' + id;
    },
    load(id) {
      if (id === '\0details-react') return ['useEffect', 'useMemo', 'useRef', 'useState', 'useSyncExternalStore']
        .map(name => `export const ${name} = (...args) => globalThis.hooks.${name}(...args);`).join('\n');
      if (id === '\0details-react/jsx-runtime') return `
        export const Fragment = Symbol.for('details.fragment');
        export const jsx = (type, props, key) => ({ $$el: true, type, props: props ?? {}, key: key ?? null });
        export const jsxs = jsx;`;
    },
  }],
  build: { write: false, minify: false, lib: { entry: panelEntry, formats: ['iife'], name: 'privacyStatusPanelBundle' } },
});
const panelOutput = Array.isArray(panelBundle) ? panelBundle[0].output : panelBundle.output;
assert.equal(panelOutput.length, 1);
const compiledPanel = panelOutput[0].code;

const collectNodes = (node, predicate) => Array.isArray(node)
  ? node.flatMap(child => collectNodes(child, predicate))
  : !node || typeof node !== 'object' ? []
  : [...(predicate(node) ? [node] : []), ...collectNodes(node.props?.children, predicate)];
const collectText = node => Array.isArray(node)
  ? node.map(collectText).join('')
  : typeof node === 'string' || typeof node === 'number' ? String(node)
  : node?.props ? collectText(node.props.children) : '';

function mountPanel(t, initialProps) {
  const instances = new Map();
  const timers = new Map();
  let current = null, dirty = true, active = true, now = 100.1, timerId = 0, tree = null;
  let props = initialProps;
  const same = (a, b) => a && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const unmountInstance = inst => {
    for (const item of inst.effects) { item.stop?.(); item.stop = undefined; }
    instances.delete(inst.path);
  };
  const environment = {
    TextEncoder, TextDecoder, URL, crypto: webcrypto,
    performance: { now: () => now },
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    window: {
      addEventListener() {}, removeEventListener() {},
      setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { id, callback, delay }); return id; },
      clearTimeout(id) { timers.delete(id); },
    },
    hooks: {
      useState(initial) {
        const inst = current, at = inst.stateAt++;
        if (!(at in inst.states)) inst.states[at] = typeof initial === 'function' ? initial() : initial;
        return [inst.states[at], value => {
          if (!active) return;
          const next = typeof value === 'function' ? value(inst.states[at]) : value;
          if (!Object.is(next, inst.states[at])) { inst.states[at] = next; dirty = true; }
        }];
      },
      useRef(initial) { const inst = current, at = inst.refAt++; return inst.refs[at] ??= { current: initial }; },
      useMemo(callback, deps) {
        const inst = current, at = inst.memoAt++;
        if (!inst.memos[at] || !same(inst.memos[at].deps, deps)) inst.memos[at] = { deps, value: callback() };
        return inst.memos[at].value;
      },
      useEffect(callback, deps) {
        const inst = current, at = inst.effectAt++, prev = inst.effects[at];
        if (!prev || !same(prev.deps, deps)) inst.effects[at] = { callback, deps, pending: true, stop: prev?.stop };
      },
      useSyncExternalStore(subscribe, getSnapshot) {
        environment.hooks.useEffect(() => subscribe(() => { dirty = true; }), [subscribe]);
        return getSnapshot();
      },
    },
  };
  runInNewContext(compiledPanel, environment);
  const { PrivacyStatusPanel } = environment.privacyStatusPanelBundle;
  const Fragment = Symbol.for('details.fragment');
  function renderNode(el, path, visited) {
    if (el === null || el === undefined || typeof el === 'boolean') return null;
    if (Array.isArray(el)) return el.map((child, idx) => renderNode(child, `${path}[${idx}]`, visited));
    if (typeof el !== 'object') return String(el);
    if (el.type === Fragment) return renderNode(el.props.children, `${path}/F`, visited);
    if (typeof el.type === 'function') {
      const key = `${path}:${el.type.name || 'fn'}${el.key !== null ? '#' + el.key : ''}`;
      let inst = instances.get(key);
      if (inst && inst.type !== el.type) { unmountInstance(inst); inst = undefined; }
      if (!inst) {
        inst = { path: key, type: el.type, states: [], refs: [], memos: [], effects: [], stateAt: 0, refAt: 0, memoAt: 0, effectAt: 0 };
        instances.set(key, inst);
      }
      visited.add(key);
      inst.stateAt = inst.refAt = inst.memoAt = inst.effectAt = 0;
      const prev = current;
      current = inst;
      const out = el.type(el.props);
      current = prev;
      return renderNode(out, key, visited);
    }
    return { type: el.type, props: { ...el.props, children: renderNode(el.props.children, `${path}/${el.type}`, visited) } };
  }
  function flush() {
    for (let attempt = 0; dirty && attempt < 15; attempt++) {
      dirty = false;
      const visited = new Set();
      tree = renderNode({ $$el: true, type: PrivacyStatusPanel, props, key: null }, 'root', visited);
      for (const [key, inst] of [...instances.entries()]) if (!visited.has(key)) unmountInstance(inst);
      for (const inst of instances.values()) {
        for (const item of inst.effects) if (item.pending) { item.pending = false; item.stop?.(); item.stop = item.callback(); }
      }
    }
    assert.equal(dirty, false, 'panel settled');
    return tree;
  }
  function unmount() {
    if (!active) return;
    active = false;
    for (const inst of [...instances.values()]) unmountInstance(inst);
  }
  t.after(unmount);
  const realmParse = runInNewContext('JSON.parse', environment);
  const realmValue = value => realmParse(JSON.stringify(value));
  flush();
  return {
    timers,
    flush,
    realmValue,
    setNow(value) { now = value; },
    setProps(next) { props = next; dirty = true; return flush(); },
    text() { return collectText(tree); },
    codes() { return collectNodes(tree, n => n.type === 'code').map(collectText); },
    button(label) { return collectNodes(tree, n => n.type === 'button' && collectText(n) === label)[0]; },
    fireTimer(id) { const item = timers.get(id); assert.ok(item, 'timer exists'); timers.delete(id); item.callback(); return flush(); },
  };
}

test('revealed endpoint origins re-arm auto-hide timer when timer wakes early before expiry deadline', t => {
  const services = { selectionScope: () => 5, getSnapshot: () => ({ state: 'unlocked' }) };
  let toRealm = v => v;
  const port = {
    generation: 2,
    subscribeInvalidation: () => () => {},
    read: () => toRealm({
      version: 1, generation: 2, observedAt: 100, expiresAt: 200,
      endpoints: [{ channel: 'rpc', id: 'node-a', configuredUrl: 'https://node-a.example/SECRET?k=SECRET', connectionUrl: null }],
    }),
  };
  const ui = mountPanel(t, { services, scope: 5, endpoints: { services, scope: 5, port } });
  toRealm = ui.realmValue;
  assert.deepEqual(ui.codes(), []);
  assert.doesNotMatch(ui.text(), /node-a\.example/);
  const showBtn = ui.button(p.showEndpoints);
  assert.ok(showBtn);
  showBtn.props.onClick();
  ui.flush();
  assert.deepEqual(ui.codes(), ['https://node-a.example', p.unknown]);
  assert.doesNotMatch(ui.text(), /SECRET/);
  // Find the short 100ms endpoint deadline timer (vault refresh timer is 30_000ms).
  const endpointTimer = [...ui.timers.values()].find(item => item.delay === 100);
  assert.ok(endpointTimer, 'endpoint expiry timer scheduled');
  // Simulate browser firing the timer 0.6ms early (clock() === 199 < 200).
  ui.setNow(199.4);
  ui.fireTimer(endpointTimer.id);
  const retryTimer = [...ui.timers.values()].find(item => item.delay <= 10);
  assert.ok(retryTimer, 'remaining deadline timer must be re-armed after early wake-up');
  // Advance past expiry and execute the re-armed timer.
  ui.setNow(200.2);
  ui.fireTimer(retryTimer.id);
  assert.deepEqual(ui.codes(), []);
  assert.ok(ui.text().includes(p.detailsUnknown));
  assert.ok(ui.text().includes(p.expired));
  assert.doesNotMatch(ui.text(), /node-a\.example/);
});

test('locking or switching scope revokes revealed endpoints, unsubscribes, and resets reveal state', t => {
  let state = 'unlocked', scope = 5, unsubscribed = 0, reads = 0;
  let toRealm = v => v;
  const listeners = new Set();
  const services = { selectionScope: () => scope, getSnapshot: () => ({ state }) };
  const port = {
    generation: 2,
    subscribeInvalidation(fn) { listeners.add(fn); return () => { unsubscribed++; listeners.delete(fn); }; },
    read() {
      reads++;
      return toRealm({
        version: 1, generation: 2, observedAt: 100, expiresAt: 2000,
        endpoints: [{ channel: 'rpc', id: 'node-a', configuredUrl: 'https://node-a.example/SECRET', connectionUrl: null }],
      });
    },
  };
  const source = { services, scope: 5, port };
  const ui = mountPanel(t, { services, scope: 5, endpoints: source });
  toRealm = ui.realmValue;
  ui.button(p.showEndpoints).props.onClick();
  ui.flush();
  assert.deepEqual(ui.codes(), ['https://node-a.example', p.unknown]);
  const readsWhenOpen = reads;
  // Locking the vault revokes disclosure and unsubscribes the port.
  state = 'locked';
  ui.setProps({ services, scope: 5, endpoints: source });
  assert.equal(unsubscribed, 1);
  assert.equal(ui.button(p.showEndpoints), undefined);
  assert.deepEqual(ui.codes(), []);
  assert.doesNotMatch(ui.text(), /node-a\.example/);
  // Re-unlocking under a new scope keeps disclosure hidden until user clicks again.
  state = 'unlocked';
  scope = 6;
  const nextSource = { services, scope: 6, port };
  ui.setProps({ services, scope: 6, endpoints: nextSource });
  assert.ok(ui.button(p.showEndpoints));
  assert.ok(ui.text().includes(p.endpointsHidden));
  assert.deepEqual(ui.codes(), []);
  assert.doesNotMatch(ui.text(), /node-a\.example/);
  assert.equal(reads, readsWhenOpen);
});
