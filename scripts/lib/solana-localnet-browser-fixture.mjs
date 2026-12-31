/** Real browser fixture: emitted module Worker + IndexedDB. External wallet test keys remain in Node. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { types } from 'node:util';
import { chromium } from 'playwright-core';
import { buildWeb } from '../../apps/web/scripts/build.mjs';
import { buildSolanaLocalnetContentPolicy } from '../../packages/security/src/content-policy.ts';
import { openEnvelope, disposeMaterial } from '../../packages/storage/src/vault-crypto.ts';
import { parseSolanaLocalnetConfig, solanaLocalnetConfigDocument } from '../../apps/web/src/solana-localnet/config.ts';
import { base58Encode } from '../../contracts/solana/vectors/derive.mjs';
import { resolveChromiumPath } from './chromium-path.mjs';
import { assertSolanaRiskRecord } from './solana-localnet-manual-risk.mjs';
import { startSolanaLocalnetFixture } from './solana-localnet-fixture.mjs';
import { assertSolanaSendMarked, assertSolanaFundingSendMarked, readSolanaBrowserVaultRecords } from './solana-localnet-send-evidence.mjs';

const NativeAssertionError = assert.AssertionError;
const NativeError = Error;
const NativePromise = Promise;
const NativeMap = Map;
const NativeSet = Set;
const NativeRegExp = RegExp;
const NativeURL = URL;
const NativeUint8Array = Uint8Array;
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
const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayByteLengthGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength').get);
const bufferFrom = Buffer.from.bind(Buffer);
const bufferAlloc = Buffer.alloc.bind(Buffer);
const bufferSubarray = Function.prototype.call.bind(Buffer.prototype.subarray);
const bufferToString = Function.prototype.call.bind(Buffer.prototype.toString);
const urlOriginGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(NativeURL.prototype, 'origin').get);
const urlPathnameGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(NativeURL.prototype, 'pathname').get);
const urlHrefGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(NativeURL.prototype, 'href').get);
const hashProto = objectGetPrototypeOf(createHash('sha256'));
const hashUpdate = Function.prototype.call.bind(hashProto.update);
const hashDigest = Function.prototype.call.bind(hashProto.digest);
const FS_O_RDONLY = fsConstants.O_RDONLY;
const FS_O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const FS_O_NONBLOCK = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
const FS_S_IFMT = fsConstants.S_IFMT;
const FS_S_IFREG = fsConstants.S_IFREG;
const isProxy = types.isProxy;
const isPromise = types.isPromise;

const HEX32_RE = /^[0-9a-f]{32}$/;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const SOLANA_WORKER_RE = /solana-localnet\.worker-/;
const MAX_SOLANA_WIRE_BYTES = 1232;
const MAX_SOLANA_WIRE_B64 = 1644;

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

function sha256Hex(bytes) {
  const h = createHash('sha256');
  hashUpdate(h, bytes);
  return hashDigest(h, 'hex');
}

function decodeCanonicalSolanaWire(rawBase64, requireUnsigned) {
  assertOk(
    typeof rawBase64 === 'string' && rawBase64.length > 0 && rawBase64.length <= MAX_SOLANA_WIRE_B64 &&
    regExpExec(STRICT_BASE64_RE, rawBase64) !== null,
    'Solana wire transaction must be canonical base64 within 1232-byte limit',
  );
  const wire = bufferFrom(rawBase64, 'base64');
  const byteLen = typedArrayByteLengthGet(wire);
  assertOk(byteLen > 65 && byteLen <= MAX_SOLANA_WIRE_BYTES, 'Solana wire transaction length out of bounds');
  assertEqual(bufferToString(wire, 'base64'), rawBase64, 'Solana wire base64 is non-canonical');
  assertEqual(wire[0], 1, 'Solana wire transaction must carry exactly 1 signature slot');
  if (requireUnsigned) {
    for (let i = 1; i < 65; i++) assertEqual(wire[i], 0, 'unsigned transaction signature slot must be zeroed');
  }
  const sigBytes = bufferSubarray(wire, 1, 65);
  const messageBytes = bufferSubarray(wire, 65);
  const parsed = objectCreate(null);
  parsed.wire = wire;
  parsed.sigBytes = sigBytes;
  parsed.messageBytes = messageBytes;
  parsed.messageBase64 = bufferToString(messageBytes, 'base64');
  return parsed;
}

export function waitSolanaBrowser(check, label, timeoutMs = 45000, intervalMs = 100) {
  return pinPromiseCtor((async () => {
    assertOk(typeof check === 'function' && !isProxy(check), 'check must be a non-Proxy function');
    assertOk(typeof label === 'string' && label.length > 0, 'label must be a non-empty string');
    assertOk(numberIsSafeInteger(timeoutMs) && timeoutMs > 0, 'timeoutMs must be a positive safe integer');
    assertOk(numberIsSafeInteger(intervalMs) && intervalMs > 0, 'intervalMs must be a positive safe integer');
    const start = dateNow();
    for (;;) {
      const raw = fnCall(check, undefined);
      const ok = isPromise(raw) ? await prepareSafeAwait(raw) : prepareSafeAwait(raw);
      assertNotProxyOrThenable(ok);
      if (ok) return;
      if (dateNow() - start >= timeoutMs) throw new NativeError(`Timed out: ${label}`);
      await sleepMs(intervalMs);
    }
  })());
}

const profileId = page => pinPromiseCtor(page.locator('main[data-profile-id]').getAttribute('data-profile-id'));
function encryptedRow(page, id) {
  return pinPromiseCtor(page.evaluate(profile => new Promise((resolve, reject) => {
    const request = indexedDB.open('p2p-offramp-vault', 1);
    request.onerror = () => reject(Error('Fixture encrypted profile inspection failed.'));
    request.onsuccess = () => {
      const db = request.result, tx = db.transaction('vaults', 'readonly'), get = tx.objectStore('vaults').get(profile);
      get.onsuccess = () => resolve(get.result); get.onerror = () => reject(Error('Fixture encrypted profile read failed.'));
      tx.oncomplete = () => db.close(); tx.onabort = () => db.close();
    };
  }), id));
}

export function startSolanaBrowserFixture() {
  return pinPromiseCtor((async () => {
    let chain, browser, server, temporary, page, context, passphrase;
    let closing = null;
    let heldSign = null;
    let holdNext = false;
    const unexpected = [];
    const errors = [];
    const prompts = [];
    const workers = [];
    let unexpectedIdx = 0;
    let errorsIdx = 0;
    let promptsIdx = 0;
    let workersIdx = 0;
    const seen = new NativeSet();
    let walletConnects = 0;

    const close = () => {
      if (closing === null) {
        closing = pinPromiseCtor((async () => {
          if (heldSign) heldSign.resolve();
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

    const vault = () => pinPromiseCtor((async () => {
      const id = await profileId(page);
      assertOk(typeof id === 'string' && regExpExec(HEX32_RE, id) !== null, 'invalid solana profileId');
      assertEqual(typeof passphrase, 'string');
      const row = await encryptedRow(page, id);
      const opened = await pinPromiseCtor(openEnvelope(row, passphrase, crypto));
      try {
        const records = await pinPromiseCtor(readSolanaBrowserVaultRecords(opened.snapshot));
        const out = {};
        def(out, 'id', id);
        def(out, 'row', row);
        def(out, 'snapshot', opened.snapshot);
        const recKeys = reflectOwnKeys(records);
        for (let i = 0; i < recKeys.length; i++) {
          const k = recKeys[i];
          if (typeof k === 'string') def(out, k, ownData(records, k));
        }
        return shieldNonThenable(out);
      } finally {
        disposeMaterial(opened.material);
      }
    })());

    try {
      chain = await pinPromiseCtor(startSolanaLocalnetFixture());
      temporary = await pinPromiseCtor(mkdtemp(join(tmpdir(), 'p2p-solana-browser-artifact-')));
      const config = await pinPromiseCtor(parseSolanaLocalnetConfig(solanaLocalnetConfigDocument(chain.buildOption)));
      const outDir = join(temporary, 'app');
      const buildOpts = objectCreate(null);
      buildOpts.delivery = 'solana-localnet';
      buildOpts.outDir = outDir;
      buildOpts.solanaLocalnet = chain.buildOption;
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

      const rpcOrigin = urlOriginGet(new NativeURL(chain.rpcUrl));
      const policyOpts = objectCreate(null);
      policyOpts.version = 1;
      policyOpts.releaseId = 'local-development';
      policyOpts.delivery = 'header';
      policyOpts.rpcOrigin = rpcOrigin;
      const policyHeaders = buildSolanaLocalnetContentPolicy(policyOpts).headers;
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
      assertOk(numberIsSafeInteger(port) && port > 0 && port <= 65535, 'invalid solana server port');
      const origin = `http://127.0.0.1:${port}`;
      const launchOpts = objectCreate(null);
      launchOpts.executablePath = resolveChromiumPath();
      const launchArgs = [];
      def(launchArgs, 0, '--no-sandbox');
      launchOpts.args = launchArgs;
      browser = await pinPromiseCtor(chromium.launch(launchOpts));

      const ctxOpts = objectCreate(null);
      ctxOpts.serviceWorkers = 'block';
      ctxOpts.acceptDownloads = true;
      context = await pinPromiseCtor(browser.newContext(ctxOpts));
      await pinPromiseCtor(context.route('**/*', route => {
        try {
          const url = new NativeURL(route.request().url());
          const reqOrigin = urlOriginGet(url);
          if (reqOrigin === origin || reqOrigin === rpcOrigin) return route.continue();
          def(unexpected, unexpectedIdx++, urlHrefGet(url));
        } catch {
          def(unexpected, unexpectedIdx++, route.request().url());
        }
        return route.abort();
      }));
      await pinPromiseCtor(context.routeWebSocket(() => true, socket => {
        def(unexpected, unexpectedIdx++, socket.url());
        socket.close();
      }));
      await pinPromiseCtor(context.exposeBinding('__solanaFixtureConnect', () => pinPromiseCtor((async () => { walletConnects++; })())));
      await pinPromiseCtor(context.exposeBinding('__solanaFixtureSign', (_source, request) => pinPromiseCtor((async () => {
        assertOk(isPlainNonProxy(request), 'sign request must be a plain object');
        const reqAccount = ownData(request, 'account');
        const reqChain = ownData(request, 'chain');
        const reqTx = ownData(request, 'transaction');
        assertEqual(reqAccount, chain.seller);
        assertEqual(reqChain, 'solana:localnet');
        const decoded = decodeCanonicalSolanaWire(reqTx, true);
        const review = page.locator('[data-review-id]');
        assertEqual(await pinPromiseCtor(review.count()), 1);
        const filterOpts = objectCreate(null);
        filterOpts.hasText = new NativeRegExp('^Message \\(base64\\)$');
        const displayedMessage = await pinPromiseCtor(review.locator('dt').filter(filterOpts).evaluate(node => node.nextElementSibling.textContent));
        assertEqual(decoded.messageBase64, displayedMessage, 'wallet receives exactly the message reviewed by the person');
        const stored = await vault();
        const matching = [];
        let matchIdx = 0;
        for (let i = 0; i < stored.intents.length; i++) {
          const record = stored.intents[i];
          if (record.state === 'prepared' && record.message === displayedMessage && record.originProfileId === stored.id) {
            def(matching, matchIdx++, record);
          }
        }
        assertEqual(matchIdx, 1, 'the reviewed intent is durable before the external wallet prompt');
        assertSolanaRiskRecord(stored.snapshot, stored.id, matching[0].binding.tradeId, matching[0].role);
        const promptRec = {};
        def(promptRec, 'intentId', matching[0].intentId);
        def(promptRec, 'profileId', stored.id);
        def(promptRec, 'action', matching[0].action);
        def(promptRec, 'messageSha256', sha256Hex(decoded.messageBytes));
        def(prompts, promptsIdx++, promptRec);
        if (holdNext) {
          holdNext = false;
          await pinPromiseCtor(new NativePromise(resolvePromise => {
            heldSign = objectCreate(null);
            heldSign.resolve = resolvePromise;
          }));
          heldSign = null;
        }
        return bufferToString(bufferFrom(chain.sign(reqTx)), 'base64');
      })())));

      const account = chain.account();
      const pubKeyLen = typedArrayByteLengthGet(account.publicKey);
      const pubKeyArr = [];
      for (let i = 0; i < pubKeyLen; i++) def(pubKeyArr, i, account.publicKey[i]);
      const initArg = objectCreate(null);
      initArg.address = account.address;
      initArg.publicKey = pubKeyArr;
      await pinPromiseCtor(context.addInitScript(({ address, publicKey }) => {
        const listeners = new Set(), account = { address, publicKey: new Uint8Array(publicKey), chains: ['solana:localnet'], features: ['solana:signTransaction'] };
        const wallet = { name: 'Local fixture sign-only wallet', version: '1.0.0', chains: ['solana:localnet'], accounts: [account], features: {
          'standard:connect': { version: '1.0.0', async connect() { await window.__solanaFixtureConnect(); return { accounts: wallet.accounts }; } },
          'standard:events': { version: '1.0.0', on(event, listener) { if (event !== 'change') throw Error('Wrong event'); listeners.add(listener); return () => listeners.delete(listener); } },
          'solana:signTransaction': { version: '1.0.0', supportedTransactionVersions: ['legacy'], async signTransaction(...inputs) {
            if (inputs.length !== 1) throw Error('Single transaction only'); const input = inputs[0];
            const transaction = btoa(String.fromCharCode(...input.transaction));
            const wire = await window.__solanaFixtureSign({ account: input.account.address, chain: input.chain, transaction });
            return [{ signedTransaction: Uint8Array.from(atob(wire), c => c.charCodeAt(0)) }];
          } },
          'solana:signAndSendTransaction': { version: '1.0.0', async signAndSendTransaction() { throw Error('Forbidden sign-and-send wallet method'); } },
        } };
        // This is the external fixture wallet's event control, not an application/testing backdoor.
        window.__solanaFixtureWalletChange = () => { for (const listener of listeners) listener({ accounts: wallet.accounts }); };
        window.addEventListener('wallet-standard:app-ready', event => event.detail.register(wallet));
        window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: api => api.register(wallet) }));
      }, initArg));

      chain.observeSends(wire => pinPromiseCtor((async () => {
        const decoded = decodeCanonicalSolanaWire(wire, false);
        const stored = await vault();
        const signature = base58Encode(decoded.sigBytes);
        const matching = [];
        let matchIdx = 0;
        for (let i = 0; i < stored.intents.length; i++) {
          const record = stored.intents[i];
          if (record.state === 'sendMarked' && record.signature === signature && record.message === decoded.messageBase64) {
            def(matching, matchIdx++, record);
          }
        }
        assertEqual(matchIdx, 1, 'one exact marker selects its fixed physical-send verifier');
        const proof = matching[0].action === 'fund'
          ? await pinPromiseCtor(assertSolanaFundingSendMarked(stored.intents, stored.proposals, wire, stored.id, chain.summary, config, seen))
          : assertSolanaSendMarked(stored.intents, wire, stored.id, chain.summary, seen);
        let matchedIntent = null;
        for (let i = 0; i < stored.intents.length; i++) {
          if (stored.intents[i].intentId === proof.intentId) { matchedIntent = stored.intents[i]; break; }
        }
        assertOk(matchedIntent !== null, 'proof intent must exist in stored intents');
        assertEqual(stringIncludes(stringifySafe(stored.row), matchedIntent.message), false, 'signed message is encrypted at rest');
        return proof;
      })()));

      page = await pinPromiseCtor(context.newPage());
      page.setDefaultTimeout(45000);
      page.on('worker', worker => def(workers, workersIdx++, worker.url()));
      page.on('pageerror', error => def(errors, errorsIdx++, error.message));
      await pinPromiseCtor(page.goto(origin));
      const chooseWalletOpts = objectCreate(null);
      chooseWalletOpts.name = 'Choose your wallet';
      await pinPromiseCtor(page.getByRole('heading', chooseWalletOpts).waitFor());
      const selectOpts = objectCreate(null);
      selectOpts.label = 'Local fixture sign-only wallet';
      await pinPromiseCtor(page.getByLabel('Wallet Standard wallet').selectOption(selectOpts));
      const useWalletOpts = objectCreate(null);
      useWalletOpts.name = 'Use selected wallet';
      useWalletOpts.exact = true;
      await pinPromiseCtor(page.getByRole('button', useWalletOpts).click());
      const recoveryHeadingOpts = objectCreate(null);
      recoveryHeadingOpts.name = 'Your encrypted recovery profile';
      await pinPromiseCtor(page.getByRole('heading', recoveryHeadingOpts).waitFor());
      await waitSolanaBrowser(() => {
        for (let i = 0; i < workersIdx; i++) {
          if (regExpExec(SOLANA_WORKER_RE, workers[i]) !== null) return true;
        }
        return false;
      }, 'actual native module Worker');

      const outObj = {};
      def(outObj, 'page', page);
      def(outObj, 'context', context);
      def(outObj, 'chain', chain);
      def(outObj, 'evidence', evidence);
      def(outObj, 'unexpected', unexpected);
      def(outObj, 'errors', errors);
      def(outObj, 'workers', workers);
      def(outObj, 'prompts', prompts);
      def(outObj, 'vault', vault);
      const connectsDesc = objectCreate(null);
      connectsDesc.get = () => walletConnects;
      connectsDesc.enumerable = true;
      connectsDesc.configurable = true;
      objectDefineProperty(outObj, 'walletConnects', connectsDesc);
      def(outObj, 'profileId', () => profileId(page));
      def(outObj, 'setPassphrase', value => {
        assertOk(typeof value === 'string' && value.length > 0, 'passphrase must be a non-empty string');
        passphrase = value;
      });
      def(outObj, 'holdNextSign', () => {
        assertEqual(holdNext, false);
        holdNext = true;
      });
      const pendingDesc = objectCreate(null);
      pendingDesc.get = () => heldSign !== null;
      pendingDesc.enumerable = true;
      pendingDesc.configurable = true;
      objectDefineProperty(outObj, 'signPending', pendingDesc);
      def(outObj, 'settleSign', () => {
        assertOk(heldSign !== null, 'no pending sign to settle');
        heldSign.resolve();
      });
      def(outObj, 'close', close);
      return shieldNonThenable(outObj);
    } catch (error) {
      await close();
      throw error;
    }
  })());
}
