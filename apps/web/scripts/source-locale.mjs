/** Build/dev HTML copy shares the app's draft English catalog. No runtime locale fetch or authority. */
import { types } from 'node:util';
import { englishGroup, SOURCE_LOCALE } from '../src/ui/locale/en.ts';

const NativeError = Error;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const stringIndexOf = Function.prototype.call.bind(String.prototype.indexOf);
const stringSlice = Function.prototype.call.bind(String.prototype.slice);
const isProxy = types.isProxy;

const PLACEHOLDER_ENTRIES = [
  ['LANG', 'locale', true],
  ['DIRECTION', 'direction', true],
  ['TITLE', 'title', false],
  ['LOADING', 'loading', false],
  ['NOSCRIPT', 'noscript', false],
  ['POLICY_NOTICE', 'policyNotice', false],
];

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

function replaceLiteralAll(input, search, replacement) {
  let pos = stringIndexOf(input, search);
  if (pos === -1) return input;
  let out = '';
  let last = 0;
  const step = search.length;
  while (pos !== -1) {
    out += stringSlice(input, last, pos) + replacement;
    last = pos + step;
    pos = stringIndexOf(input, search, last);
  }
  return out + stringSlice(input, last);
}

function escapeHtml(value) {
  let out = replaceLiteralAll(value, '&', '&amp;');
  out = replaceLiteralAll(out, '<', '&lt;');
  out = replaceLiteralAll(out, '>', '&gt;');
  out = replaceLiteralAll(out, '"', '&quot;');
  out = replaceLiteralAll(out, "'", '&#39;');
  return out;
}

export function localizeShellHtml(template) {
  if (typeof template !== 'string') throw new NativeError('SOURCE_LOCALE_PLACEHOLDER');
  const copy = englishGroup('document');
  if (!isPlainNonProxy(copy) || !isPlainNonProxy(SOURCE_LOCALE)) throw new NativeError('SOURCE_LOCALE_PLACEHOLDER');
  let output = template;
  for (let i = 0; i < PLACEHOLDER_ENTRIES.length; i++) {
    const entry = PLACEHOLDER_ENTRIES[i];
    const key = entry[0];
    const field = entry[1];
    const fromMeta = entry[2];
    const rawVal = fromMeta ? ownData(SOURCE_LOCALE, field) : ownData(copy, field);
    if (typeof rawVal !== 'string') throw new NativeError('SOURCE_LOCALE_PLACEHOLDER');
    const marker = `__P2P_SOURCE_${key}__`;
    const first = stringIndexOf(output, marker);
    if (first === -1 || stringIndexOf(output, marker, first + marker.length) !== -1) {
      throw new NativeError('SOURCE_LOCALE_PLACEHOLDER');
    }
    output = stringSlice(output, 0, first) + escapeHtml(rawVal) + stringSlice(output, first + marker.length);
  }
  if (stringIndexOf(output, '__P2P_SOURCE_') !== -1) throw new NativeError('SOURCE_LOCALE_PLACEHOLDER');
  return output;
}

export function sourceLocalePlugin() {
  const transformIndexHtml = {};
  def(transformIndexHtml, 'order', 'pre');
  def(transformIndexHtml, 'handler', localizeShellHtml);
  const plugin = {};
  def(plugin, 'name', 'p2p-source-locale');
  def(plugin, 'transformIndexHtml', transformIndexHtml);
  return plugin;
}
