/** Browser-test fixture only: serve the emitted localnet artifact and hold published wallet fixture keys in Node. */
import assert from 'node:assert/strict';
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { types } from 'node:util';
import { chromium } from 'playwright-core';
import { buildWeb } from '../../apps/web/scripts/build.mjs';
import { buildLocalnetContentPolicy } from '../../packages/security/src/content-policy.ts';
import { openEnvelope, disposeMaterial } from '../../packages/storage/src/vault-crypto.ts';
import { decodeIntentPayload } from '../../packages/schemas/index.ts';
import { resolveChromiumPath } from './chromium-path.mjs';
import { startLocalnetFixture } from './localnet-fixture.mjs';
import { assertLocalnetSendMarked } from './localnet-send-evidence.mjs';

const NativeAssertionError = assert.AssertionError;
const NativeError = Error;
const NativePromise = Promise;
const NativeMap = Map;
const NativeRegExp = RegExp;
const NativeURL = URL;
const promiseProto = Promise.prototype;
const fnCall = Function.prototype.call.bind(Function.prototype.call);
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectIs = Object.is;
const objectIsExtensible = Object.isExtensible;
const objectPrototype = Object.prototype;
const reflectOwnKeys = Reflect.ownKeys;
const arrayIsArray = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const dateNow = Date.now.bind(Date);
const nativeSetTimeout = globalThis.setTimeout;
const jsonStringify = JSON.stringify;
const mapGet = Function.prototype.call.bind(Map.prototype.get);
const mapSet = Function.prototype.call.bind(Map.prototype.set);
const stringStartsWith = Function.prototype.call.bind(String.prototype.startsWith);
const stringEndsWith = Function.prototype.call.bind(String.prototype.endsWith);
const stringIncludes = Function.prototype.call.bind(String.prototype.includes);
const stringIndexOf = Function.prototype.call.bind(String.prototype.indexOf);
const stringSlice = Function.prototype.call.bind(String.prototype.slice);
const regExpExec = Function.prototype.call.bind(RegExp.prototype.exec);
const bufferAlloc = Buffer.alloc.bind(Buffer);
const bufferSubarray = Function.prototype.call.bind(Buffer.prototype.subarray);
const urlOriginGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(NativeURL.prototype, 'origin').get);
const urlPathnameGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(NativeURL.prototype, 'pathname').get);
const urlHrefGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(NativeURL.prototype, 'href').get);
const FS_O_RDONLY = fsConstants.O_RDONLY;
const FS_O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const FS_O_NONBLOCK = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
const FS_S_IFMT = fsConstants.S_IFMT;
const FS_S_IFREG = fsConstants.S_IFREG;
const isProxy = types.isProxy;
const isPromise = types.isPromise;

const ONLY_SELLER_RELEASE_RE = /Only the seller can release crypto to the buyer before expiry/;
const BUYER_LOSE_FIAT_RE = /the buyer can lose the fiat payment/;
const CHARGEBACK_RE = /chargeback/i;
const HEX32_RE = /^[0-9a-f]{32}$/;

const START_OPT_KEYS = objectCreate(null);
START_OPT_KEYS.erc20 = true;

function assertOk(cond, message) {
  if (!cond) {
    const opts = objectCreate(null);
    opts.message = message ?? 'assertion failed';
    opts.actual = false;
    opts.expected = true;
    opts.operator = '==';
    throw new NativeAssertionError(opts);
  }
}

function assertEqual(actual, expected, message) {
  if (!objectIs(actual, expected)) {
    const opts = objectCreate(null);
    opts.message = message ?? 'assertion failed';
    opts.actual = actual;
    opts.expected = expected;
    opts.operator = 'strictEqual';
    throw new NativeAssertionError(opts);
  }
}

function def(target, key, value) {
  const desc = objectCreate(null);
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, key, desc);
}

function isDataDesc(desc) {
  return !!(desc && objectHasOwn(desc, 'value') && !objectHasOwn(desc, 'get') && !objectHasOwn(desc, 'set'));
}

function isPlainNonProxy(value) {
  if (typeof value !== 'object' || value === null || isProxy(value)) return false;
  const proto = objectGetPrototypeOf(value);
  return proto === objectPrototype || proto === null;
}

function ownData(obj, key) {
  const desc = objectGetOwnPropertyDescriptor(obj, key);
  return isDataDesc(desc) ? desc.value : undefined;
}

function hasThenableProperty(value) {
  let cur = value;
  while (cur !== null) {
    if (isProxy(cur)) return true;
    const desc = objectGetOwnPropertyDescriptor(cur, 'then');
    if (desc) {
      if (objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set')) return true;
      return typeof desc.value === 'function';
    }
    cur = objectGetPrototypeOf(cur);
  }
  return false;
}

function shieldNonThenable(obj) {
  const existing = objectGetOwnPropertyDescriptor(obj, 'then');
  if (existing && isDataDesc(existing) && typeof existing.value !== 'function') return obj;
  if (!objectIsExtensible(obj)) {
    if (!hasThenableProperty(obj)) return obj;
    const clone = {};
    const keys = reflectOwnKeys(obj);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const desc = objectGetOwnPropertyDescriptor(obj, k);
      if (desc && isDataDesc(desc) && desc.enumerable) def(clone, k, desc.value);
    }
    return shieldNonThenable(clone);
  }
  const desc = objectCreate(null);
  desc.value = undefined;
  desc.writable = true;
  desc.enumerable = false;
  desc.configurable = true;
  objectDefineProperty(obj, 'then', desc);
  return obj;
}

function getTrustedMethod(obj, key) {
  let cur = obj;
  while (cur !== null && cur !== objectPrototype) {
    if (isProxy(cur)) return undefined;
    const desc = objectGetOwnPropertyDescriptor(cur, key);
    if (desc) return isDataDesc(desc) && typeof desc.value === 'function' && !isProxy(desc.value) ? desc.value : undefined;
    cur = objectGetPrototypeOf(cur);
  }
  return undefined;
}

function assertLocator(loc, name) {
  assertOk(typeof loc === 'object' && loc !== null && !isProxy(loc), `${name} must be a non-Proxy object`);
  return loc;
}

function pinPromiseCtor(p) {
  if (isPromise(p) && !isProxy(p) && objectGetPrototypeOf(p) === promiseProto && !objectGetOwnPropertyDescriptor(p, 'then')) {
    const ownCtor = objectGetOwnPropertyDescriptor(p, 'constructor');
    if (!ownCtor && objectIsExtensible(p)) {
      const desc = objectCreate(null);
      desc.value = NativePromise;
      desc.writable = false;
      desc.enumerable = false;
      desc.configurable = false;
      objectDefineProperty(p, 'constructor', desc);
    }
  }
  return p;
}

function isSafeNativePromise(value) {
  if (!isPromise(value) || isProxy(value) || objectGetPrototypeOf(value) !== promiseProto) return false;
  if (objectGetOwnPropertyDescriptor(value, 'then')) return false;
  pinPromiseCtor(value);
  const ownCtor = objectGetOwnPropertyDescriptor(value, 'constructor');
  if (ownCtor) return isDataDesc(ownCtor) && ownCtor.value === NativePromise;
  const protoCtor = objectGetOwnPropertyDescriptor(promiseProto, 'constructor');
  return isDataDesc(protoCtor) && protoCtor.value === NativePromise;
}

function assertNotProxyOrThenable(value) {
  if ((typeof value === 'object' && value !== null) || typeof value === 'function') {
    assertOk(!isProxy(value), 'unexpected Proxy value');
    assertOk(!hasThenableProperty(value), 'unexpected non-Promise thenable');
  }
}

function prepareSafeAwait(value) {
  if (isPromise(value)) {
    assertOk(isSafeNativePromise(value), 'expected a safe native promise');
    return value;
  }
  assertNotProxyOrThenable(value);
  return value;
}

function toNullProtoJsonTree(value, depth = 0) {
  assertOk(depth <= 64, 'JSON nesting depth exceeded');
  assertOk(typeof value !== 'bigint', 'JSON value must not be BigInt');
  if (value === null || typeof value !== 'object') return value;
  assertOk(!isProxy(value), 'JSON value must not be a Proxy');
  if (arrayIsArray(value)) {
    const arr = [];
    for (let i = 0; i < value.length; i++) {
      const desc = objectGetOwnPropertyDescriptor(value, i);
      assertOk(isDataDesc(desc), 'JSON array element must be own data');
      def(arr, i, toNullProtoJsonTree(desc.value, depth + 1));
    }
    const toJsonDesc = objectCreate(null);
    toJsonDesc.value = undefined;
    toJsonDesc.writable = true;
    toJsonDesc.enumerable = false;
    toJsonDesc.configurable = true;
    objectDefineProperty(arr, 'toJSON', toJsonDesc);
    return arr;
  }
  assertOk(isPlainNonProxy(value), 'JSON object must be a non-Proxy plain object');
  const out = objectCreate(null);
  const keys = reflectOwnKeys(value);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (typeof k !== 'string') continue;
    const desc = objectGetOwnPropertyDescriptor(value, k);
    if (!desc || !desc.enumerable) continue;
    assertOk(isDataDesc(desc), 'JSON object property must be data');
    assertOk(k !== 'toJSON' || typeof desc.value !== 'function', 'JSON object must not define callable toJSON');
    if (desc.value !== undefined) out[k] = toNullProtoJsonTree(desc.value, depth + 1);
  }
  return out;
}

function stringifySafe(value) {
  return jsonStringify(toNullProtoJsonTree(value));
}

function sleepMs(ms) {
  return pinPromiseCtor(new NativePromise(resolvePromise => {
    nativeSetTimeout(resolvePromise, ms);
  }));
}

function readRegularFileNoFollow(filePath) {
  const fd = openSync(filePath, FS_O_RDONLY | FS_O_NOFOLLOW | FS_O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    const mode = ownData(st, 'mode');
    const size = ownData(st, 'size');
    assertOk(numberIsSafeInteger(mode) && (mode & FS_S_IFMT) === FS_S_IFREG, 'asset must be a regular file');
    assertOk(numberIsSafeInteger(size) && size >= 0 && size <= 16_777_216, 'asset size out of bounds');
    const buf = bufferAlloc(size);
    let offset = 0;
    while (offset < size) {
      const n = readSync(fd, buf, offset, size - offset, null);
      assertOk(numberIsSafeInteger(n) && n >= 0 && n <= size - offset, 'invalid read count');
      if (n === 0) break;
      offset += n;
    }
    return offset === size ? buf : bufferSubarray(buf, 0, offset);
  } finally {
    closeSync(fd);
  }
}

const profileId = page => pinPromiseCtor(page.locator('[data-profile-id]').getAttribute('data-profile-id'));
function encryptedRow(page, id) {
  return pinPromiseCtor(page.evaluate(profile => new Promise((resolve, reject) => {
    const open = indexedDB.open('p2p-offramp-vault', 1);
    open.onerror = () => reject(new Error('Fixture could not inspect encrypted profile.'));
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction('vaults', 'readonly'), request = tx.objectStore('vaults').get(profile);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(new Error('Fixture encrypted profile read failed.'));
      tx.oncomplete = () => db.close(); tx.onabort = () => db.close();
    };
  }), id));
}

export function waitLocalnetBrowser(check, label, timeout = 30_000) {
  return pinPromiseCtor((async () => {
    assertOk(typeof check === 'function' && !isProxy(check), 'check must be a non-Proxy function');
    assertOk(typeof label === 'string' && label.length > 0, 'label must be a non-empty string');
    assertOk(numberIsSafeInteger(timeout) && timeout > 0, 'timeout must be a positive safe integer');
    const started = dateNow();
    for (;;) {
      const raw = fnCall(check, undefined);
      const ok = isPromise(raw) ? await prepareSafeAwait(raw) : prepareSafeAwait(raw);
      assertNotProxyOrThenable(ok);
      if (ok) return;
      if (dateNow() - started >= timeout) throw new NativeError(`Timed out: ${label}`);
      await sleepMs(50);
    }
  })());
}

export function idleLocalnetBrowser(party) {
  return pinPromiseCtor((async () => {
    assertOk(typeof party === 'object' && party !== null && !isProxy(party), 'party must be a non-Proxy object');
    const page = assertLocator(ownData(party, 'page'), 'party.page');
    const pageGetByRole = getTrustedMethod(page, 'getByRole');
    assertOk(typeof pageGetByRole === 'function', 'party.page must provide getByRole');
    const btnOpts = objectCreate(null);
    btnOpts.name = 'Connect wallet';
    btnOpts.exact = true;
    await waitLocalnetBrowser(async () => {
      const btn = assertLocator(fnCall(pageGetByRole, page, 'button', btnOpts), 'connect button');
      const isEnabled = getTrustedMethod(btn, 'isEnabled');
      assertOk(typeof isEnabled === 'function', 'connect button must provide isEnabled');
      const raw = fnCall(isEnabled, btn);
      const enabled = isPromise(raw) ? await prepareSafeAwait(raw) : prepareSafeAwait(raw);
      assertNotProxyOrThenable(enabled);
      assertOk(typeof enabled === 'boolean', 'isEnabled must return a boolean');
      return enabled;
    }, 'localnet command completion');
  })());
}

export function acknowledgeManualRisk(owner, role) {
  return pinPromiseCtor((async () => {
    assertOk(role === 'seller' || role === 'buyer', 'role must be "seller" or "buyer"');
    assertOk(typeof owner === 'object' && owner !== null && !isProxy(owner), 'owner must be a non-Proxy object');
    const page = assertLocator(ownData(owner, 'page'), 'owner.page');
    const pageGetByRole = getTrustedMethod(page, 'getByRole');
    assertOk(typeof pageGetByRole === 'function', 'owner.page must provide getByRole');

    const regionOpts = objectCreate(null);
    regionOpts.name = 'Wallet action review';
    const review = assertLocator(fnCall(pageGetByRole, page, 'region', regionOpts), 'review region');
    const reviewWaitFor = getTrustedMethod(review, 'waitFor');
    const reviewGetByTestId = getTrustedMethod(review, 'getByTestId');
    const reviewGetByRole = getTrustedMethod(review, 'getByRole');
    const reviewInnerText = getTrustedMethod(review, 'innerText');
    assertOk(
      typeof reviewWaitFor === 'function' &&
      typeof reviewGetByTestId === 'function' &&
      typeof reviewGetByRole === 'function' &&
      typeof reviewInnerText === 'function',
      'review region must provide waitFor, getByTestId, getByRole, and innerText',
    );

    const rawWait = fnCall(reviewWaitFor, review);
    if (isPromise(rawWait)) assertNotProxyOrThenable(await prepareSafeAwait(rawWait)); else prepareSafeAwait(rawWait);

    const confirm = assertLocator(fnCall(reviewGetByTestId, review, 'review-confirm'), 'confirm button');
    const confirmIsEnabled = getTrustedMethod(confirm, 'isEnabled');
    assertOk(typeof confirmIsEnabled === 'function', 'confirm button must provide isEnabled');
    const rawConfirmBefore = fnCall(confirmIsEnabled, confirm);
    const confirmBefore = isPromise(rawConfirmBefore) ? await prepareSafeAwait(rawConfirmBefore) : prepareSafeAwait(rawConfirmBefore);
    assertNotProxyOrThenable(confirmBefore);
    assertEqual(confirmBefore, false, 'offer and acceptance require explicit consent');

    const checkboxOpts = objectCreate(null);
    checkboxOpts.name = new NativeRegExp(role === 'seller' ? '^As the seller,' : '^As the buyer,');
    const consent = assertLocator(fnCall(reviewGetByRole, review, 'checkbox', checkboxOpts), 'consent checkbox');
    const consentIsChecked = getTrustedMethod(consent, 'isChecked');
    const consentCheck = getTrustedMethod(consent, 'check');
    assertOk(typeof consentIsChecked === 'function' && typeof consentCheck === 'function', 'consent checkbox must provide isChecked and check');

    const rawChecked = fnCall(consentIsChecked, consent);
    const checked = isPromise(rawChecked) ? await prepareSafeAwait(rawChecked) : prepareSafeAwait(rawChecked);
    assertNotProxyOrThenable(checked);
    assertEqual(checked, false, 'fresh review starts unchecked');

    const rawWarning = fnCall(reviewInnerText, review);
    const warning = isPromise(rawWarning) ? await prepareSafeAwait(rawWarning) : prepareSafeAwait(rawWarning);
    assertNotProxyOrThenable(warning);
    assertOk(typeof warning === 'string', 'warning text must be a string');
    assertOk(regExpExec(ONLY_SELLER_RELEASE_RE, warning) !== null, 'missing seller release warning');
    assertOk(regExpExec(BUYER_LOSE_FIAT_RE, warning) !== null, 'missing buyer fiat loss warning');
    assertOk(regExpExec(CHARGEBACK_RE, warning) !== null, 'missing chargeback warning');

    const rawCheck = fnCall(consentCheck, consent);
    if (isPromise(rawCheck)) assertNotProxyOrThenable(await prepareSafeAwait(rawCheck)); else prepareSafeAwait(rawCheck);

    const rawConfirmAfter = fnCall(confirmIsEnabled, confirm);
    const confirmAfter = isPromise(rawConfirmAfter) ? await prepareSafeAwait(rawConfirmAfter) : prepareSafeAwait(rawConfirmAfter);
    assertNotProxyOrThenable(confirmAfter);
    assertEqual(confirmAfter, true);
  })());
}

export function startLocalnetBrowserFixture(options = undefined) {
  return pinPromiseCtor((async () => {
    let erc20 = false;
    if (options !== undefined) {
      assertOk(isPlainNonProxy(options), 'startLocalnetBrowserFixture options must be a non-Proxy plain object');
      const keys = reflectOwnKeys(options);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        assertOk(typeof key === 'string' && START_OPT_KEYS[key] === true, 'unexpected startLocalnetBrowserFixture option');
        const desc = objectGetOwnPropertyDescriptor(options, key);
        assertOk(isDataDesc(desc) && desc.enumerable, 'startLocalnetBrowserFixture option must be own enumerable data');
      }
      if (objectHasOwn(options, 'erc20')) {
        const v = ownData(options, 'erc20');
        if (v !== undefined) {
          assertOk(typeof v === 'boolean', 'erc20 option must be a boolean');
          erc20 = v;
        }
      }
    }

    let chain, browser, server, temporary;
    let closing = null;
    let markers = 0;
    const unexpected = [];
    let unexpectedIdx = 0;
    const close = () => {
      if (closing === null) {
        closing = pinPromiseCtor((async () => {
          if (browser) await pinPromiseCtor(browser.close());
          if (server) {
            server.closeAllConnections();
            await pinPromiseCtor(new NativePromise(resolvePromise => server.close(resolvePromise)));
          }
          if (chain) await pinPromiseCtor(chain.close());
          if (temporary) {
            const rmOpts = objectCreate(null);
            rmOpts.recursive = true;
            rmOpts.force = true;
            await pinPromiseCtor(rm(temporary, rmOpts));
          }
        })());
      }
      return closing;
    };

    try {
      const fixtureOpts = objectCreate(null);
      fixtureOpts.erc20 = erc20;
      chain = await pinPromiseCtor(startLocalnetFixture(fixtureOpts));
      temporary = await pinPromiseCtor(mkdtemp(join(tmpdir(), 'p2p-localnet-browser-')));
      const outDir = join(temporary, 'app');
      const buildOpts = objectCreate(null);
      buildOpts.delivery = 'localnet';
      buildOpts.outDir = outDir;
      buildOpts.localnet = chain.buildOption;
      const evidence = await pinPromiseCtor(buildWeb(buildOpts));
      assertOk(isPlainNonProxy(evidence), 'buildWeb must return plain object evidence');
      assertEqual(ownData(evidence, 'ReleaseEnabled'), 0);

      const realOutDir = realpathSync(outDir);
      const realOutPrefix = stringEndsWith(realOutDir, sep) ? realOutDir : realOutDir + sep;
      const assets = ownData(evidence, 'assets');
      assertOk(arrayIsArray(assets) && !isProxy(assets), 'evidence.assets must be an array');
      const files = new NativeMap();
      for (let i = 0; i < assets.length; i++) {
        const asset = ownData(assets, i);
        assertOk(isPlainNonProxy(asset), 'asset record must be plain object');
        const assetPath = ownData(asset, 'path');
        assertOk(typeof assetPath === 'string' && assetPath.length > 0 && stringIndexOf(assetPath, '\0') === -1, 'invalid asset path');
        const fullTarget = resolve(realOutDir, assetPath);
        assertOk(stringStartsWith(fullTarget, realOutPrefix), 'asset path escaped outDir');
        const canonicalTarget = realpathSync(fullTarget);
        assertOk(stringStartsWith(canonicalTarget, realOutPrefix), 'canonical asset path escaped outDir');
        mapSet(files, assetPath, readRegularFileNoFollow(canonicalTarget));
      }

      const policyOpts = objectCreate(null);
      policyOpts.version = 1;
      policyOpts.releaseId = 'local-development';
      policyOpts.delivery = 'header';
      policyOpts.relayOrigin = chain.config.relayOrigin;
      const policyHeaders = buildLocalnetContentPolicy(policyOpts).headers;
      const policyHeaderKeys = reflectOwnKeys(policyHeaders);

      server = createServer((request, response) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          response.writeHead(405).end();
          return;
        }
        let pathname;
        try {
          pathname = urlPathnameGet(new NativeURL(request.url ?? '/', 'http://127.0.0.1'));
        } catch {
          response.writeHead(400).end();
          return;
        }
        const path = pathname === '/' ? 'index.html' : stringSlice(pathname, 1);
        const bytes = mapGet(files, path);
        if (!bytes) {
          response.writeHead(404).end();
          return;
        }
        const type = stringEndsWith(path, '.html') ? 'text/html'
          : stringEndsWith(path, '.js') ? 'text/javascript'
            : stringEndsWith(path, '.css') ? 'text/css' : 'application/json';
        const respHeaders = objectCreate(null);
        for (let i = 0; i < policyHeaderKeys.length; i++) {
          const k = policyHeaderKeys[i];
          if (typeof k === 'string') respHeaders[k] = ownData(policyHeaders, k);
        }
        respHeaders['Content-Type'] = type;
        respHeaders['Cache-Control'] = 'no-store';
        response.writeHead(200, respHeaders).end(request.method === 'HEAD' ? undefined : bytes);
      });
      await pinPromiseCtor(new NativePromise((resolvePromise, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolvePromise);
      }));
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? ownData(addr, 'port') : null;
      assertOk(numberIsSafeInteger(port) && port > 0 && port <= 65535, 'invalid localnet server port');
      const origin = `http://127.0.0.1:${port}`;
      const launchOpts = objectCreate(null);
      launchOpts.executablePath = resolveChromiumPath();
      const launchArgs = [];
      def(launchArgs, 0, '--no-sandbox');
      launchOpts.args = launchArgs;
      browser = await pinPromiseCtor(chromium.launch(launchOpts));

      const party = (index, passphrase) => pinPromiseCtor((async () => {
        assertOk(numberIsSafeInteger(index) && index >= 0, 'party index must be a non-negative safe integer');
        assertOk(typeof passphrase === 'string' && passphrase.length > 0, 'party passphrase must be a non-empty string');
        const ctxOpts = objectCreate(null);
        ctxOpts.serviceWorkers = 'block';
        ctxOpts.acceptDownloads = true;
        const context = await pinPromiseCtor(browser.newContext(ctxOpts));
        await pinPromiseCtor(context.route('**/*', route => {
          try {
            if (urlOriginGet(new NativeURL(route.request().url())) === origin) return route.continue();
          } catch { /* fall through to abort */ }
          def(unexpected, unexpectedIdx++, route.request().url());
          return route.abort();
        }));
        await pinPromiseCtor(context.routeWebSocket(url => {
          try {
            return urlHrefGet(url) !== chain.config.relayUrl;
          } catch {
            return true;
          }
        }, socket => {
          def(unexpected, unexpectedIdx++, socket.url());
          socket.close();
        }));
        let page;
        const providerOpts = objectCreate(null);
        providerOpts.beforeSend = transaction => pinPromiseCtor((async () => {
          const id = await profileId(page);
          assertOk(typeof id === 'string' && regExpExec(HEX32_RE, id) !== null, 'invalid localnet profileId');
          const row = await encryptedRow(page, id);
          const opened = await pinPromiseCtor(openEnvelope(row, passphrase, crypto));
          try {
            const intents = [];
            let intentIdx = 0;
            const records = opened.snapshot.records;
            for (let i = 0; i < records.length; i++) {
              const record = records[i];
              if (record.kind === 'journal') def(intents, intentIdx++, decodeIntentPayload(record.payload));
            }
            const marked = assertLocalnetSendMarked(intents, transaction, id);
            markers++;
            assertEqual(stringIncludes(stringifySafe(row), marked.preparedRequest), false, 'the exact prepared request is encrypted at rest');
          } finally {
            disposeMaterial(opened.material);
          }
        })());
        const provider = chain.provider(index, providerOpts);
        await pinPromiseCtor(context.exposeBinding('__localnetFixtureRequest', (_source, request) => pinPromiseCtor((async () => {
          try {
            const value = await pinPromiseCtor(provider.request(request));
            const okRes = {};
            def(okRes, 'ok', true);
            def(okRes, 'value', value);
            return shieldNonThenable(okRes);
          } catch (error) {
            const rawCode = typeof error === 'object' && error !== null && !isProxy(error) ? ownData(error, 'code') : undefined;
            const errRes = {};
            def(errRes, 'ok', false);
            def(errRes, 'code', typeof rawCode === 'number' ? rawCode : 5000);
            return shieldNonThenable(errRes);
          }
        })())));
        await pinPromiseCtor(context.addInitScript(() => {
          const listeners = new Map();
          // Test-only event delivery uses the same listeners an external EIP-1193 wallet would notify.
          Object.defineProperty(window, '__localnetFixtureEmit', { value(event, value) {
            for (const listener of listeners.get(event) ?? []) listener(value);
          } });
          Object.defineProperty(window, 'ethereum', { value: Object.freeze({
            async request(request) {
              const reply = await window.__localnetFixtureRequest(request);
              if (!reply.ok) throw Object.assign(new Error('External fixture wallet refused.'), { code: reply.code });
              return reply.value;
            },
            on(event, listener) { const set = listeners.get(event) ?? new Set(); set.add(listener); listeners.set(event, set); },
            removeListener(event, listener) { listeners.get(event)?.delete(listener); },
          }), configurable: false });
        }));
        page = await pinPromiseCtor(context.newPage());
        page.setDefaultTimeout(30_000);
        await pinPromiseCtor(page.goto(origin));
        const headingOpts = objectCreate(null);
        headingOpts.name = 'Your encrypted profile';
        await pinPromiseCtor(page.getByRole('heading', headingOpts).waitFor());

        const partyObj = {};
        def(partyObj, 'page', page);
        def(partyObj, 'provider', provider);
        def(partyObj, 'passphrase', passphrase);
        def(partyObj, 'profileId', () => profileId(page));
        def(partyObj, 'emit', (event, value) => pinPromiseCtor(page.evaluate(([name, payload]) => window.__localnetFixtureEmit(name, payload), [event, value])));
        def(partyObj, 'close', () => pinPromiseCtor((async () => { await pinPromiseCtor(context.close()); })()));
        return shieldNonThenable(partyObj);
      })());

      const outObj = {};
      def(outObj, 'chain', chain);
      def(outObj, 'evidence', evidence);
      def(outObj, 'browser', browser);
      def(outObj, 'party', party);
      def(outObj, 'unexpected', unexpected);
      const markersDesc = objectCreate(null);
      markersDesc.get = () => markers;
      markersDesc.enumerable = true;
      markersDesc.configurable = true;
      objectDefineProperty(outObj, 'markers', markersDesc);
      def(outObj, 'close', close);
      return shieldNonThenable(outObj);
    } catch (error) {
      await close();
      throw error;
    }
  })());
}
