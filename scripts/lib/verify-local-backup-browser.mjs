/** Compare a saved file with the last committed row in an unlocked local fixture. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { types } from 'node:util';

const NativeAssertionError = assert.AssertionError;
const NativePromise = Promise;
const NativeString = String;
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
const numberIsSafeInteger = Number.isSafeInteger;
const stringIncludes = Function.prototype.call.bind(String.prototype.includes);
const regExpExec = Function.prototype.call.bind(RegExp.prototype.exec);
const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayBufferGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer').get);
const typedArrayByteLengthGet = Function.prototype.call.bind(objectGetOwnPropertyDescriptor(typedArrayProto, 'byteLength').get);
const bufferFrom = Buffer.from.bind(Buffer);
const hashProto = objectGetPrototypeOf(createHash('sha256'));
const hashUpdate = Function.prototype.call.bind(hashProto.update);
const hashDigest = Function.prototype.call.bind(hashProto.digest);
const isProxy = types.isProxy;
const isPromise = types.isPromise;
const isUint8Array = types.isUint8Array;

const HEX32_RE = /^[0-9a-f]{32}$/;
const ZERO32 = '0'.repeat(32);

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

export function verifyLocalBackup(page, row, backup, passphrase) {
  return pinPromiseCtor((async () => {
    assertLocator(page, 'page');
    const pageGetByRole = getTrustedMethod(page, 'getByRole');
    const pageGetByTestId = getTrustedMethod(page, 'getByTestId');
    assertOk(typeof pageGetByRole === 'function' && typeof pageGetByTestId === 'function', 'page must provide getByRole and getByTestId');

    assertOk(isPlainNonProxy(row), 'row must be a non-Proxy plain object');
    const profileId = ownData(row, 'profileId');
    const revision = ownData(row, 'revision');
    assertOk(typeof profileId === 'string' && regExpExec(HEX32_RE, profileId) !== null && profileId !== ZERO32,
      'row.profileId must be 32 non-zero lowercase hex characters');
    assertOk(numberIsSafeInteger(revision) && revision >= 0, 'row.revision must be a non-negative safe integer');

    assertOk(isUint8Array(backup) && !isProxy(backup), 'backup must be a non-empty non-Proxy Uint8Array');
    const byteLen = typedArrayByteLengthGet(backup);
    assertOk(byteLen > 0, 'backup must be a non-empty non-Proxy Uint8Array');
    assertOk(typeof passphrase === 'string' && passphrase.length > 0, 'passphrase must be a non-empty string');

    // Snapshot backup bytes into a private Buffer before any async browser interaction to prevent mutation TOCTOU.
    const backupBytes = new NativeUint8Array(byteLen);
    for (let i = 0; i < byteLen; i++) backupBytes[i] = backup[i];
    const backupBuffer = bufferFrom(typedArrayBufferGet(backupBytes), 0, byteLen);
    const digest = createHash('sha256');
    hashUpdate(digest, backupBytes);
    const expectedSha256 = hashDigest(digest, 'hex');

    const formOpts = objectCreate(null);
    def(formOpts, 'name', 'Authenticate a backup file against this profile');
    def(formOpts, 'exact', true);
    const form = assertLocator(fnCall(pageGetByRole, page, 'form', formOpts), 'form locator');
    const formGetByLabel = getTrustedMethod(form, 'getByLabel');
    const formGetByRole = getTrustedMethod(form, 'getByRole');
    assertOk(typeof formGetByLabel === 'function' && typeof formGetByRole === 'function', 'form must provide getByLabel and getByRole');

    const exactOpts = objectCreate(null);
    def(exactOpts, 'exact', true);
    const file = assertLocator(fnCall(formGetByLabel, form, 'Backup file to authenticate', exactOpts), 'file locator');
    const fileSetInputFiles = getTrustedMethod(file, 'setInputFiles');
    const fileInputValue = getTrustedMethod(file, 'inputValue');
    assertOk(typeof fileSetInputFiles === 'function' && typeof fileInputValue === 'function', 'file locator must provide setInputFiles and inputValue');

    const password = assertLocator(fnCall(formGetByLabel, form, 'Passphrase for this backup file', exactOpts), 'password locator');
    const passwordFill = getTrustedMethod(password, 'fill');
    const passwordInputValue = getTrustedMethod(password, 'inputValue');
    assertOk(typeof passwordFill === 'function' && typeof passwordInputValue === 'function', 'password locator must provide fill and inputValue');

    const uploadPayload = objectCreate(null);
    def(uploadPayload, 'name', 'local-check.backup');
    def(uploadPayload, 'mimeType', 'application/octet-stream');
    def(uploadPayload, 'buffer', backupBuffer);
    const rawSetFiles = fnCall(fileSetInputFiles, file, uploadPayload);
    if (isPromise(rawSetFiles)) assertNotProxyOrThenable(await prepareSafeAwait(rawSetFiles)); else prepareSafeAwait(rawSetFiles);

    const rawFill = fnCall(passwordFill, password, passphrase);
    if (isPromise(rawFill)) assertNotProxyOrThenable(await prepareSafeAwait(rawFill)); else prepareSafeAwait(rawFill);

    const btnOpts = objectCreate(null);
    def(btnOpts, 'name', 'Verify this backup file');
    def(btnOpts, 'exact', true);
    const btn = assertLocator(fnCall(formGetByRole, form, 'button', btnOpts), 'verify button');
    const btnClick = getTrustedMethod(btn, 'click');
    assertOk(typeof btnClick === 'function', 'verify button must provide click');
    const rawClick = fnCall(btnClick, btn);
    if (isPromise(rawClick)) assertNotProxyOrThenable(await prepareSafeAwait(rawClick)); else prepareSafeAwait(rawClick);

    const receipt = assertLocator(fnCall(pageGetByTestId, page, 'local-backup-verification-result'), 'receipt locator');
    const receiptWaitFor = getTrustedMethod(receipt, 'waitFor');
    const receiptTextContent = getTrustedMethod(receipt, 'textContent');
    const receiptLocator = getTrustedMethod(receipt, 'locator');
    assertOk(typeof receiptWaitFor === 'function' && typeof receiptTextContent === 'function' && typeof receiptLocator === 'function',
      'receipt locator must provide waitFor, textContent, and locator');

    const rawWait = fnCall(receiptWaitFor, receipt);
    if (isPromise(rawWait)) assertNotProxyOrThenable(await prepareSafeAwait(rawWait)); else prepareSafeAwait(rawWait);

    const rawReceiptText = fnCall(receiptTextContent, receipt);
    const receiptText = isPromise(rawReceiptText) ? await prepareSafeAwait(rawReceiptText) : prepareSafeAwait(rawReceiptText);
    assertNotProxyOrThenable(receiptText);
    assertOk(typeof receiptText === 'string', 'receipt textContent must be a string');
    assertOk(stringIncludes(receiptText, `Backup file authenticated against profile ${profileId}, revision ${NativeString(revision)}.`),
      'receipt text must authenticate exact profile and revision');

    const code = assertLocator(fnCall(receiptLocator, receipt, 'code'), 'code locator');
    const codeTextContent = getTrustedMethod(code, 'textContent');
    assertOk(typeof codeTextContent === 'function', 'code locator must provide textContent');
    const rawCodeText = fnCall(codeTextContent, code);
    const codeText = isPromise(rawCodeText) ? await prepareSafeAwait(rawCodeText) : prepareSafeAwait(rawCodeText);
    assertNotProxyOrThenable(codeText);
    assertEqual(codeText, expectedSha256);

    const rawFileVal = fnCall(fileInputValue, file);
    const fileVal = isPromise(rawFileVal) ? await prepareSafeAwait(rawFileVal) : prepareSafeAwait(rawFileVal);
    assertNotProxyOrThenable(fileVal);
    assertEqual(fileVal, '');

    const rawPassVal = fnCall(passwordInputValue, password);
    const passVal = isPromise(rawPassVal) ? await prepareSafeAwait(rawPassVal) : prepareSafeAwait(rawPassVal);
    assertNotProxyOrThenable(passVal);
    assertEqual(passVal, '');
  })());
}
