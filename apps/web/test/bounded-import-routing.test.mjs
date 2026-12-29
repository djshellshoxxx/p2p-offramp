import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { transformWithOxc } from 'vite';
import { canonicalEnvelopeBytes, encodeBackup, MAX_BACKUP_BYTES, MAX_VAULT_PROFILES } from '../../../packages/schemas/index.ts';
import { MAX_TERMS_REVIEW_BYTES } from '../../../packages/domain/index.ts';
import { localPolicyCode, runBoundedImport } from '../src/content-policy/local-policy.ts';
import { startAppServices } from '../src/app-services.ts';
import { createTradeReviewController } from '../src/trade/review-controller.ts';
import { OffersPage } from '../src/ui/trade/TradePages.tsx';
import { tradePageMessages } from '../src/ui/trade/trade-messages.ts';
import { messages as m } from '../src/ui/messages.ts';
import { errorMessage, isProfileId } from '../src/ui/routes.ts';

const vaultFormsSource = await readFile(new URL('../src/ui/VaultForms.tsx', import.meta.url), 'utf8');
const vaultFormsBody = vaultFormsSource.slice(vaultFormsSource.indexOf('type Notice =')).replace(/^export /gm, '');
const vaultFormsEmitted = (await transformWithOxc(vaultFormsBody, 'VaultForms.tsx', {
  lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' },
})).code;
const fixture = JSON.parse(await readFile(new URL('../../../packages/storage/test/fixtures/vault-python-v1.json', import.meta.url)));
const BACKUP = encodeBackup({
  format: 'p2p-offramp-backup', version: 1, envelope: fixture.envelope,
  checksum: createHash('sha256').update(canonicalEnvelopeBytes(fixture.envelope)).digest('hex'),
});
const PROFILE = fixture.envelope.profileId, RESTORED = 'd'.repeat(32);
const SECRET = 'ordinary bounded restore passphrase', SOURCE = 'ordinary bounded source passphrase';
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const nodes = (node, predicate) => Array.isArray(node) ? node.flatMap(child => nodes(child, predicate)) :
  !node || typeof node !== 'object' ? [] : [...(predicate(node) ? [node] : []), ...nodes(node.props?.children, predicate)];
const words = node => Array.isArray(node) ? node.map(words).join('') : typeof node === 'string' || typeof node === 'number' ?
  String(node) : node?.props ? words(node.props.children) : '';

let priorSecure;
beforeEach(() => {
  priorSecure = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext');
  Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true });
});
afterEach(() => {
  if (priorSecure) Object.defineProperty(globalThis, 'isSecureContext', priorSecure);
  else delete globalThis.isSecureContext;
});

class RestorePort extends EventTarget {
  held = [];
  postMessage(command) {
    const { version, requestId, generation, operation } = command;
    const base = { version, requestId, generation, operation };
    if (operation === 'restore') { this.held.push(base); return; }
    const value = operation === 'listProfiles' ? { profileIds: [PROFILE], truncated: false } : { state: 'locked', handle: null };
    queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: { ...base, kind: 'response', result: { ok: true, value } } })));
  }
  release(index) {
    const base = this.held[index];
    assert.ok(base, 'expected held restore command');
    queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {
      data: { ...base, kind: 'response', result: { ok: true, value: { newProfileId: RESTORED, records: 1 } } },
    })));
  }
  terminate() {}
}

async function mountRestore(t, { fileOverride } = {}) {
  const port = new RestorePort();
  const opened = await startAppServices({ createWorker: () => port, lifecycle: false });
  assert.equal(opened.ok, true);
  const services = opened.value;
  const states = [], refs = [], effects = [], attempts = [], reads = [];
  let stateAt = 0, refAt = 0, effectAt = 0, dirty = false, active = true;
  const defaultFile = () => ({
    size: BACKUP.length,
    async arrayBuffer() {
      const buffer = new Uint8Array(BACKUP).buffer;
      reads.push(buffer);
      return buffer;
    },
  });
  let currentFile = fileOverride ?? defaultFile();
  const fields = {
    source: { value: SOURCE }, passphrase: { value: SECRET }, confirm: { value: SECRET },
    consent: { checked: true }, file: { value: 'backup.json', files: [currentFile] },
  };
  const refill = (nextFile = defaultFile()) => {
    currentFile = nextFile;
    fields.source.value = SOURCE; fields.passphrase.value = fields.confirm.value = SECRET;
    fields.consent.checked = true; fields.file.value = 'backup.json'; fields.file.files = [currentFile];
  };
  const form = {
    elements: { namedItem(key) { assert.ok(key in fields); return fields[key]; } },
    reset() {
      for (const input of Object.values(fields)) { if ('value' in input) input.value = ''; if ('checked' in input) input.checked = false; }
      fields.file.files = [];
    },
    querySelector() { return { focus() {} }; },
  };
  const formServices = {
    listProfiles: services.listProfiles,
    restore(...args) {
      const promise = services.restore(...args);
      attempts.push({ args, promise });
      return promise;
    },
  };
  const context = {
    m, errorMessage, isProfileId, MAX_BACKUP_BYTES, MAX_VAULT_PROFILES, AbortController, Blob, Uint8Array, setTimeout,
    localPolicyCode, runBoundedImport,
    ControlHelp: () => null,
    useState(initial) {
      const at = stateAt++; if (!(at in states)) states[at] = initial;
      return [states[at], next => { if (!active) return; if (!Object.is(states[at], next)) { states[at] = next; dirty = true; } }];
    },
    useRef(initial) { const at = refAt++; return refs[at] ??= { current: initial }; },
    useEffect(callback, dependencies) {
      const at = effectAt++, previous = effects[at];
      if (!previous || dependencies.some((item, index) => !Object.is(item, previous.dependencies[index])))
        effects[at] = { callback, dependencies, pending: true, stop: previous?.stop };
    },
    jsx(type, props, ...children) {
      if (type === 'form' && props.ref) props.ref.current = form;
      if (typeof type === 'function') return type({ ...props, children });
      return { type, props: { ...props, children } };
    },
  };
  runInNewContext(`${vaultFormsEmitted}\nglobalThis.RestoreForm = RestoreForm;`, context);
  const props = { services: formServices, onOpenRestored() {} };
  function render() {
    for (let count = 0; count < 10; count++) {
      dirty = false; stateAt = refAt = effectAt = 0;
      const root = context.RestoreForm(props);
      for (const effect of effects) if (effect.pending) { effect.pending = false; effect.stop?.(); effect.stop = effect.callback(); }
      if (!dirty) return root;
    }
    assert.fail('RestoreForm did not settle');
  }
  const unmount = () => { if (active) { for (const effect of effects) effect.stop?.(); active = false; } };
  t.after(async () => {
    for (let i = 0; i < port.held.length; i++) port.release(i);
    unmount();
    await services.dispose();
  });
  render(); await turn(); render();
  const button = label => nodes(render(), node => node.type === 'button' && words(node) === label)[0];
  return {
    port, fields, attempts, reads, refill, render, button,
    submit() { return render().props.onSubmit({ preventDefault() {}, currentTarget: form }); },
    notices() { return nodes(render(), node => node.type === 'p' && /\bnotice\b/.test(node.props.className ?? '')).map(words); },
    text() { return words(render()); },
  };
}

function makeTradeController() {
  let counter = 0;
  const registry = { network: () => null, deployment: () => null };
  return createTradeReviewController({
    source: async () => ({ kind: 'ready', label: 'synthetic-demo', registry, samples: [] }),
    randomBytes: () => { const bytes = new Uint8Array(16); bytes[15] = ++counter; return bytes; },
    review: async () => ({ ok: true, value: Object.freeze({ orderId: '0x' + 'a'.repeat(64), revision: '1' }) }),
  });
}

test('RestoreForm collides cleanly with an active verify-backup bounded import without reading or setting uncertain state', async t => {
  const ui = await mountRestore(t);
  const entered = deferred(), gate = deferred();
  t.after(() => gate.resolve());
  const verifying = runBoundedImport('verify-backup', { size: 1, arrayBuffer: async () => new Uint8Array([1]).buffer }, undefined, async () => {
    entered.resolve();
    await gate.promise;
    return 'done';
  });
  await entered.promise;

  const blockedSubmit = ui.submit();
  await turn();
  assert.equal(ui.reads.length, 0, 'blocked restore must not read file bytes');
  assert.equal(ui.attempts.length, 0, 'blocked restore must not call Worker');
  await blockedSubmit;
  assert.deepEqual(ui.notices(), [errorMessage('BUSY')], 'surfaces local-limit busy notice');
  assert.equal(ui.text().includes(m.restoreUncertain), false, 'LOCAL_LIMIT_REACHED must not trigger uncertain-restore state');
  assert.equal(ui.button(m.submitRestore).props.disabled, false, 'submit stays enabled once caller retries after other job');
  assert.equal(ui.fields.source.value, '');
  assert.equal(ui.fields.passphrase.value, '');

  gate.resolve();
  assert.equal(await verifying, 'done');

  ui.refill();
  const pending = ui.submit();
  await turn();
  assert.equal(ui.reads.length, 1);
  assert.equal(ui.attempts.length, 1);
  ui.port.release(0);
  await pending;
  assert.deepEqual(ui.notices(), [m.restored(RESTORED, 1)]);
  assert.ok(new Uint8Array(ui.reads[0]).every(byte => byte === 0), 'runBoundedImport zeroizes restore buffer');
});

test('RestoreForm rejects actual oversized bytes via runBoundedImport without dispatching or marking uncertain, and zeroizes buffer', async t => {
  const oversized = new Uint8Array(MAX_BACKUP_BYTES + 1).fill(7);
  const ui = await mountRestore(t, {
    fileOverride: { size: 16, async arrayBuffer() { return oversized.buffer; } },
  });
  const pending = ui.submit();
  await turn();
  assert.equal(ui.attempts.length, 0, 'oversized actual bytes must never reach Worker');
  await pending;
  assert.deepEqual(ui.notices(), [errorMessage('LIMIT_EXCEEDED')]);
  assert.equal(ui.text().includes(m.restoreUncertain), false);
  assert.ok(oversized.every(byte => byte === 0), 'oversized buffer is zeroized');
});

test('trade.importFile collides cleanly with an active RestoreForm import and surfaces LOCAL_LIMIT_REACHED in OffersPage', async t => {
  const ui = await mountRestore(t);
  const trade = makeTradeController();
  t.after(() => trade.dispose());
  await trade.loadRegistry();

  const restoring = ui.submit();
  await turn();
  assert.equal(ui.attempts.length, 1);

  let termsReads = 0;
  const termsOutcome = await trade.importFile({
    size: 2,
    async arrayBuffer() { termsReads++; return new TextEncoder().encode('{}').buffer; },
  });
  assert.deepEqual(termsOutcome, { kind: 'rejected', code: 'LOCAL_LIMIT_REACHED' });
  assert.equal(termsReads, 0, 'colliding trade import must not read file');
  const html = renderToStaticMarkup(createElement(OffersPage, { trade }));
  assert.ok(html.includes(tradePageMessages.rejected.LOCAL_LIMIT_REACHED));

  ui.port.release(0);
  await restoring;

  const buffer = new TextEncoder().encode('{}');
  const retry = await trade.importFile({ size: buffer.byteLength, async arrayBuffer() { return buffer.buffer; } });
  assert.equal(retry.kind, 'accepted');
  assert.ok(buffer.every(byte => byte === 0), 'accepted trade import zeroizes its source ArrayBuffer');
});

test('in-flight trade.importFile blocks concurrent RestoreForm and verify-backup imports, retains admission until settled on cancel, and zeroizes on abort', async t => {
  const ui = await mountRestore(t);
  const trade = makeTradeController();
  t.after(() => trade.dispose());
  await trade.loadRegistry();

  const readGate = deferred();
  const rawBytes = new TextEncoder().encode('PRIVATE-TERMS-SECRET');
  t.after(() => readGate.resolve(rawBytes.buffer));
  const pendingImport = trade.importFile({ size: rawBytes.byteLength, arrayBuffer: () => readGate.promise });

  // Concurrent RestoreForm is blocked before reading.
  const blockedRestore = ui.submit();
  await turn();
  assert.equal(ui.reads.length, 0);
  assert.equal(ui.attempts.length, 0);
  await blockedRestore;
  assert.deepEqual(ui.notices(), [errorMessage('BUSY')]);
  assert.equal(ui.text().includes(m.restoreUncertain), false);

  // Concurrent verify-backup is also blocked.
  await assert.rejects(
    runBoundedImport('verify-backup', { size: 1, arrayBuffer: async () => new Uint8Array([1]).buffer }, undefined, async () => null),
    error => error.code === 'LOCAL_LIMIT_REACHED',
  );

  // Cancel trade import while arrayBuffer() is still pending: physical admission stays held until it settles.
  trade.cancel();
  assert.equal(trade.getSnapshot().job.kind, 'cancelled');
  let blockedReads = 0;
  const blocked = await trade.importFile({
    size: 2,
    async arrayBuffer() { blockedReads++; return new TextEncoder().encode('{}').buffer; },
  });
  assert.deepEqual(blocked, { kind: 'rejected', code: 'LOCAL_LIMIT_REACHED' });
  assert.equal(blockedReads, 0);

  // Settle original read: buffer is zeroized and admission is released.
  readGate.resolve(rawBytes.buffer);
  assert.deepEqual(await pendingImport, { kind: 'stale' });
  assert.ok(rawBytes.every(byte => byte === 0), 'cancelled trade import zeroizes buffer when read settles');

  // Subsequent trade import succeeds and actual oversized bytes are refused and zeroized.
  const huge = new Uint8Array(MAX_TERMS_REVIEW_BYTES + 1).fill(9);
  assert.deepEqual(
    await trade.importFile({ size: 2, async arrayBuffer() { return huge.buffer; } }),
    { kind: 'rejected', code: 'TOO_LARGE' },
  );
  assert.ok(huge.every(byte => byte === 0), 'oversized trade import buffer is zeroized');
});
