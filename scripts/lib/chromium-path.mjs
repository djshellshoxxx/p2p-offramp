import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { types } from 'node:util';

const bundledRoot = '/opt/pw-browsers';
const NativeBigInt = BigInt;
const isProxy = types.isProxy;
const objectCreate = Object.create;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const reflectApply = Reflect.apply;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;
const stringTrim = String.prototype.trim;

function hasNul(value) {
  for (let i = 0; i < value.length; i++) {
    if (reflectApply(stringCharCodeAt, value, [i]) === 0) return true;
  }
  return false;
}

function startsWithLiteral(value, prefix) {
  if (value.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (reflectApply(stringCharCodeAt, value, [i]) !== reflectApply(stringCharCodeAt, prefix, [i])) return false;
  }
  return true;
}

function parseChromiumBuildNumber(name) {
  const prefix = 'chromium-';
  if (typeof name !== 'string' || name.length <= prefix.length || !startsWithLiteral(name, prefix)) return null;
  for (let i = prefix.length; i < name.length; i++) {
    const ch = reflectApply(stringCharCodeAt, name, [i]);
    if (ch < 48 || ch > 57) return null;
  }
  return NativeBigInt(reflectApply(stringSlice, name, [prefix.length]));
}

function sortBuildsDesc(items, n) {
  if (n <= 1) return items;
  let src = items;
  let dst = objectCreate(null);
  for (let width = 1; width < n; width *= 2) {
    for (let left = 0; left < n; left += width * 2) {
      const mid = left + width < n ? left + width : n;
      const right = left + width * 2 < n ? left + width * 2 : n;
      let i = left;
      let j = mid;
      let k = left;
      while (i < mid && j < right) {
        if (src[i].num >= src[j].num) dst[k++] = src[i++];
        else dst[k++] = src[j++];
      }
      while (i < mid) dst[k++] = src[i++];
      while (j < right) dst[k++] = src[j++];
    }
    const tmp = src;
    src = dst;
    dst = tmp;
  }
  return src;
}

/**
 * Resolve the Chromium executable for the browser fixtures. Order: P2P_CHROMIUM, the system
 * package path, then the newest bundled Playwright Chromium. Undefined lets playwright-core choose.
 */
export function resolveChromiumPath(env = process.env, root = bundledRoot) {
  if (typeof env === 'object' && env !== null && !isProxy(env)) {
    const desc = objectGetOwnPropertyDescriptor(env, 'P2P_CHROMIUM');
    if (
      desc !== undefined && objectHasOwn(desc, 'enumerable') && desc.enumerable === true &&
      objectHasOwn(desc, 'value') && typeof desc.value === 'string'
    ) {
      const configured = desc.value;
      if (reflectApply(stringTrim, configured, []).length > 0 && !hasNul(configured)) {
        return configured;
      }
    }
  }
  const scanRoot = typeof root === 'string' && root.length > 0 && !hasNul(root) ? root : bundledRoot;
  if (scanRoot === bundledRoot && existsSync('/usr/bin/chromium')) return '/usr/bin/chromium';
  let entries;
  try {
    entries = readdirSync(scanRoot);
  } catch {
    return undefined;
  }
  const builds = objectCreate(null);
  let buildCount = 0;
  for (let i = 0; i < entries.length; i++) {
    const name = entries[i];
    const num = parseChromiumBuildNumber(name);
    if (num !== null) {
      const rec = objectCreate(null);
      rec.name = name;
      rec.num = num;
      builds[buildCount++] = rec;
    }
  }
  const sorted = sortBuildsDesc(builds, buildCount);
  for (let i = 0; i < buildCount; i++) {
    const build = sorted[i].name;
    let dirs;
    try {
      dirs = readdirSync(join(scanRoot, build));
    } catch {
      continue;
    }
    for (let j = 0; j < dirs.length; j++) {
      const dir = dirs[j];
      if (typeof dir !== 'string' || !startsWithLiteral(dir, 'chrome-linux')) continue;
      const candidate = join(scanRoot, build, dir, 'chrome');
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}
