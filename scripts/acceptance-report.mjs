#!/usr/bin/env node
/** Offline, scope-only report. Usage: acceptance-report.mjs candidate.json records.json.
 * Files configure evidence, never review authority. No CLI/env hook loads a reviewer or executable policy;
 * an otherwise complete candidate remains pending until a trusted library caller verifies its reviews.
 */
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isMain } from './lib/is-main.mjs';
import { evaluateGate } from '../packages/security/src/acceptance-gates.ts';

const NativeErrorProto = Error.prototype;
const NativeUint8Array = Uint8Array;
const NativeWeakSet = WeakSet;
const jsonParse = JSON.parse;
const jsonStringify = JSON.stringify;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectProto = Object.prototype;
const reflectApply = Reflect.apply;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;
const typedArrayProto = objectGetPrototypeOf(NativeUint8Array.prototype);
const typedArrayBufferGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'buffer').get;
const typedArrayByteOffsetGet = objectGetOwnPropertyDescriptor(typedArrayProto, 'byteOffset').get;
const typedArrayFill = objectGetOwnPropertyDescriptor(typedArrayProto, 'fill').value;
const weakSetAdd = WeakSet.prototype.add;
const weakSetHas = WeakSet.prototype.has;
const decoder = new TextDecoder('utf-8', { fatal: true });
const decodeUtf8 = TextDecoder.prototype.decode;

const MAX_INPUT_BYTES = 4 * 1024 * 1024;
const limits = new NativeWeakSet();

function def(target, key, value) {
  const desc = objectCreate(null);
  desc.value = value;
  desc.enumerable = true;
  desc.writable = false;
  desc.configurable = false;
  objectDefineProperty(target, key, desc);
}

function makeInvalid() {
  const err = objectCreate(NativeErrorProto);
  def(err, 'name', 'Error');
  def(err, 'message', 'INVALID_INPUT');
  return err;
}

function limit() {
  const error = objectCreate(NativeErrorProto);
  def(error, 'name', 'Error');
  def(error, 'message', 'Report input exceeds its bounds.');
  reflectApply(weakSetAdd, limits, [error]);
  throw error;
}

function refused(code) {
  const errObj = objectCreate(objectProto);
  def(errObj, 'code', code);
  const reportObj = objectCreate(objectProto);
  def(reportObj, 'ok', false);
  def(reportObj, 'error', errObj);
  const out = objectCreate(objectProto);
  def(out, 'report', reportObj);
  def(out, 'exitCode', 2);
  return out;
}

function hasNul(value) {
  for (let i = 0; i < value.length; i++) {
    if (reflectApply(stringCharCodeAt, value, [i]) === 0) return true;
  }
  return false;
}

function checkJsonStructure(source) {
  const stackKind = objectCreate(null);
  const stackExpectKey = objectCreate(null);
  const stackKeys = objectCreate(null);
  let depth = 0;
  const len = source.length;
  for (let index = 0; index < len; index++) {
    const ch = reflectApply(stringCharCodeAt, source, [index]);
    if (ch === 34) {
      const start = index;
      for (index++; index < len; index++) {
        const cur = reflectApply(stringCharCodeAt, source, [index]);
        if (cur === 92) index++;
        else if (cur === 34) break;
      }
      if (index >= len) throw makeInvalid();
      if (depth > 0 && stackKind[depth - 1] === 1 && stackExpectKey[depth - 1] === true) {
        const key = jsonParse(reflectApply(stringSlice, source, [start, index + 1]));
        const seen = stackKeys[depth - 1];
        if (seen[key] === true) throw makeInvalid();
        seen[key] = true;
        stackExpectKey[depth - 1] = false;
      }
    } else if (ch === 123 || ch === 91) {
      if (depth >= 16) limit();
      const isObj = ch === 123;
      stackKind[depth] = isObj ? 1 : 0;
      stackExpectKey[depth] = isObj;
      stackKeys[depth] = isObj ? objectCreate(null) : null;
      depth++;
    } else if (ch === 125 || ch === 93) {
      const expectedKind = ch === 125 ? 1 : 0;
      if (depth <= 0 || stackKind[depth - 1] !== expectedKind) throw makeInvalid();
      depth--;
    } else if (ch === 44 && depth > 0 && stackKind[depth - 1] === 1) {
      stackExpectKey[depth - 1] = true;
    }
  }
}

async function jsonFile(path) {
  if (typeof path !== 'string' || path.length === 0 || hasNul(path)) throw makeInvalid();
  const initial = await lstat(path);
  if (!initial.isFile() || initial.isSymbolicLink()) throw makeInvalid();
  if (initial.size > MAX_INPUT_BYTES) limit();
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  let buffer;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== initial.dev || stat.ino !== initial.ino) throw makeInvalid();
    if (stat.size > MAX_INPUT_BYTES) limit();
    const capacity = stat.size + 1;
    buffer = new NativeUint8Array(capacity);
    let length = 0;
    while (length < capacity) {
      const { bytesRead } = await handle.read(buffer, length, capacity - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > stat.size) limit();
    const view = new NativeUint8Array(
      reflectApply(typedArrayBufferGet, buffer, []),
      reflectApply(typedArrayByteOffsetGet, buffer, []),
      length,
    );
    const source = reflectApply(decodeUtf8, decoder, [view]);
    checkJsonStructure(source);
    return jsonParse(source);
  } finally {
    if (buffer !== undefined) reflectApply(typedArrayFill, buffer, [0]);
    await handle.close();
  }
}

/** Exposes no review-policy argument. Imported files cannot produce a promoted or approved release. */
export async function acceptanceReport(candidatePath, recordsPath) {
  try {
    const candidate = await jsonFile(candidatePath);
    const records = await jsonFile(recordsPath);
    const report = await evaluateGate(records, candidate);
    const out = objectCreate(objectProto);
    def(out, 'report', report);
    def(out, 'exitCode', report.ok ? (report.value.decision === 'passed' ? 0 : 1) : 2);
    return out;
  } catch (error) {
    // Error identity, rather than foreign property reads, distinguishes local limit refusals.
    return refused(
      typeof error === 'object' && error !== null && reflectApply(weakSetHas, limits, [error]) === true
        ? 'LIMIT_EXCEEDED'
        : 'INVALID_INPUT',
    );
  }
}

if (isMain(import.meta.url)) {
  const result = process.argv.length === 4 ? await acceptanceReport(process.argv[2], process.argv[3]) : refused('INVALID_INPUT');
  process.stdout.write(jsonStringify(result.report) + '\n');
  process.exitCode = result.exitCode;
}
