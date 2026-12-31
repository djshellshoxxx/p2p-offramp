import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const bundledRoot = '/opt/pw-browsers';
const objectCreate = Object.create;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const reflectApply = Reflect.apply;
const stringCharCodeAt = String.prototype.charCodeAt;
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
  if (typeof name !== 'string' || name.length <= prefix.length || !startsWithLiteral(name, prefix)) return -1;
  let num = 0;
  for (let i = prefix.length; i < name.length; i++) {
    const ch = reflectApply(stringCharCodeAt, name, [i]);
    if (ch < 48 || ch > 57) return -1;
    num = num * 10 + (ch - 48);
  }
  return num;
}

function sortBuildsDesc(items, n) {
  if (n <= 1) return items;
  let src = items;
  let dst = objectCreate(null);
  for (let width = 1; width < n; width <<= 1) {
    for (let left = 0; left < n; left += width << 1) {
      const mid = left + width < n ? left + width : n;
      const right = left + (width << 1) < n ? left + (width << 1) : n;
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
export function resolveChromiumPath(env = process.env) {
  if (typeof env === 'object' && env !== null) {
    const desc = objectGetOwnPropertyDescriptor(env, 'P2P_CHROMIUM');
    if (desc !== undefined && objectHasOwn(desc, 'value') && typeof desc.value === 'string') {
      const configured = desc.value;
      if (reflectApply(stringTrim, configured, []).length > 0 && !hasNul(configured)) {
        return configured;
      }
    }
  }
  if (existsSync('/usr/bin/chromium')) return '/usr/bin/chromium';
  let entries;
  try {
    entries = readdirSync(bundledRoot);
  } catch {
    return undefined;
  }
  const builds = objectCreate(null);
  let buildCount = 0;
  for (let i = 0; i < entries.length; i++) {
    const name = entries[i];
    const num = parseChromiumBuildNumber(name);
    if (num >= 0) {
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
      dirs = readdirSync(join(bundledRoot, build));
    } catch {
      continue;
    }
    for (let j = 0; j < dirs.length; j++) {
      const dir = dirs[j];
      if (typeof dir !== 'string' || !startsWithLiteral(dir, 'chrome-linux')) continue;
      const candidate = join(bundledRoot, build, dir, 'chrome');
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}
