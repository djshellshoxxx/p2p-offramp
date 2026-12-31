#!/usr/bin/env node
/**
 * Captures documentation screenshots of the SYNTHETIC demo build (Home, Offers and a fresh sample trade review) at a
 * desktop and a phone viewport. Loopback only; every non-origin request is aborted. No wallet,
 * relay, RPC or funds are involved. Usage:
 * node --import ./scripts/test-support/register-tsx.mjs scripts/capture-ux-screenshots.mjs <output-dir> <label>
 */
import { createServer } from 'node:http';
import { constants as fsConstants, lstatSync, realpathSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromiumPath } from './lib/chromium-path.mjs';
import { isMain } from './lib/is-main.mjs';
import { buildWeb } from '../apps/web/scripts/build.mjs';

export const PAGES_PATH = '/p2p-offramp/';
const MAX_STATIC_ASSET_BYTES = 16n * 1024n * 1024n;
const LABEL_PATTERN = /^[a-z0-9-]{1,32}$/;
const SHOT_FILENAME_PATTERN = /^[a-z0-9-]{1,64}\.png$/;
const ALLOWED_EXT_PATTERN = /\.(?:html|js|css|json)$/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

const objFreeze = Object.freeze;
const objGetOwnPropDesc = Object.getOwnPropertyDescriptor;
const objHasOwn = Object.hasOwn;
const arrayIsArray = Array.isArray;
const reflectApply = Reflect.apply;
const regexTest = RegExp.prototype.test;
const NativeURL = URL;

const CONTENT_TYPES = objFreeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
});
const VIEWPORTS = objFreeze({
  desktop: objFreeze({ width: 1280, height: 900 }),
  phone: objFreeze({ width: 390, height: 844 }),
});

function testPattern(pattern, value) {
  return reflectApply(regexTest, pattern, [value]);
}

function readOwnString(arr, index) {
  const desc = objGetOwnPropDesc(arr, String(index));
  if (!desc || !objHasOwn(desc, 'value') || typeof desc.value !== 'string') {
    throw new RangeError('usage: capture-ux-screenshots.mjs <output-dir> <label: [a-z0-9-]{1,32}>');
  }
  return desc.value;
}

function assertNoSymlinkAncestors(targetPath) {
  let cursor = targetPath;
  const suffix = [];
  let nearestStat = null;
  while (true) {
    try {
      nearestStat = lstatSync(cursor);
      break;
    } catch (error) {
      if (!error || typeof error !== 'object' || error.code !== 'ENOENT') {
        throw new RangeError('output directory cannot be inspected');
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      suffix.unshift(basename(cursor));
      cursor = parent;
    }
  }
  if (!nearestStat) throw new RangeError('output directory cannot be inspected');
  if (nearestStat.isSymbolicLink() || !nearestStat.isDirectory()) {
    throw new RangeError('output directory and its parent must be non-symlink directories');
  }
  // Check existing ancestors for symlinks (allow system temp root aliases like /tmp -> /private/tmp on macOS).
  const systemTmp = resolve(tmpdir());
  const realSystemTmp = realpathSync(systemTmp);
  const realCursor = realpathSync(cursor);
  const canonicalExpected = cursor === systemTmp || cursor.startsWith(systemTmp + sep)
    ? join(realSystemTmp, relative(systemTmp, cursor))
    : cursor;
  if (realCursor !== canonicalExpected) {
    throw new RangeError('output directory must not traverse symlinked parent directories');
  }
  return suffix.length > 0 ? join(realCursor, ...suffix) : realCursor;
}

export function parseCaptureArgs(argv) {
  if (!arrayIsArray(argv) || argv.length !== 2) {
    throw new RangeError('usage: capture-ux-screenshots.mjs <output-dir> <label: [a-z0-9-]{1,32}>');
  }
  const outputArg = readOwnString(argv, 0);
  const labelArg = readOwnString(argv, 1);
  if (
    outputArg.trim().length === 0 ||
    outputArg.length > 4096 ||
    outputArg.includes('\0') ||
    labelArg.includes('\0') ||
    !testPattern(LABEL_PATTERN, labelArg)
  ) {
    throw new RangeError('usage: capture-ux-screenshots.mjs <output-dir> <label: [a-z0-9-]{1,32}>');
  }
  const output = resolve(outputArg);
  assertNoSymlinkAncestors(output);
  return objFreeze({ output, label: labelArg });
}

export function isSameOriginRouteUrl(url, origin) {
  if (typeof url !== 'string' || typeof origin !== 'string' || url.length === 0 || origin.length === 0 || origin === 'null') {
    return false;
  }
  try {
    const parsedOrigin = new NativeURL(origin);
    if (
      parsedOrigin.origin === 'null' ||
      parsedOrigin.origin !== origin ||
      (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:')
    ) {
      return false;
    }
    const parsedUrl = new NativeURL(url);
    return parsedUrl.origin !== 'null' && parsedUrl.origin === parsedOrigin.origin;
  } catch {
    return false;
  }
}

export function assertSafeScreenshotPath(dir, filename) {
  if (typeof dir !== 'string' || dir.length === 0 || dir.includes('\0')) {
    throw new RangeError('invalid screenshot directory');
  }
  if (typeof filename !== 'string' || filename.includes('\0') || !testPattern(SHOT_FILENAME_PATTERN, filename)) {
    throw new RangeError('invalid screenshot filename');
  }
  const resolvedDir = resolve(dir);
  let dirStat;
  try {
    dirStat = lstatSync(resolvedDir);
  } catch {
    throw new RangeError('screenshot directory must exist as a non-symlink directory');
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new RangeError('screenshot directory must be a non-symlink directory');
  }
  assertNoSymlinkAncestors(resolvedDir);
  const realDir = realpathSync(resolvedDir);
  const target = resolve(realDir, filename);
  const rel = relative(realDir, target);
  if (!rel || rel.includes(sep) || rel.includes('/') || rel === '..' || isAbsolute(rel)) {
    throw new RangeError('invalid screenshot path');
  }
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new RangeError('screenshot destination must not be a symlink or directory');
    }
  } catch (error) {
    if (error instanceof RangeError) throw error;
    if (!error || typeof error !== 'object' || error.code !== 'ENOENT') {
      throw new RangeError('screenshot destination cannot be inspected');
    }
  }
  return target;
}

export function createDemoStaticHandler(outDir) {
  const realOut = realpathSync(resolve(outDir));
  const outPrefix = realOut.endsWith(sep) ? realOut : realOut + sep;

  return (request, response) => {
    const method = request.method ?? '';
    if (method !== 'GET' && method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' });
      response.end();
      return;
    }

    const rawUrl = request.url ?? '/';
    if (
      typeof rawUrl !== 'string' ||
      !rawUrl.startsWith('/') ||
      rawUrl.startsWith('//') ||
      rawUrl.includes('\\') ||
      testPattern(CONTROL_CHAR_PATTERN, rawUrl)
    ) {
      response.writeHead(400, { 'Cache-Control': 'no-store' });
      response.end();
      return;
    }

    let pathname;
    try {
      const parsed = new NativeURL(rawUrl, 'http://127.0.0.1');
      if (parsed.origin !== 'http://127.0.0.1') {
        response.writeHead(400, { 'Cache-Control': 'no-store' });
        response.end();
        return;
      }
      pathname = parsed.pathname;
    } catch {
      response.writeHead(400, { 'Cache-Control': 'no-store' });
      response.end();
      return;
    }

    if (!pathname.startsWith(PAGES_PATH) || pathname.includes('\0')) {
      response.writeHead(404, { 'Cache-Control': 'no-store' });
      response.end();
      return;
    }

    let rawRelative = pathname.slice(PAGES_PATH.length) || 'index.html';
    if (rawRelative.endsWith('/')) rawRelative += 'index.html';
    if (rawRelative.includes('%') || rawRelative.includes('\\') || rawRelative.includes('..') || rawRelative.includes('\0')) {
      response.writeHead(404, { 'Cache-Control': 'no-store' });
      response.end();
      return;
    }

    const target = resolve(realOut, rawRelative);
    if (!target.startsWith(outPrefix) || !testPattern(ALLOWED_EXT_PATTERN, target)) {
      response.writeHead(404, { 'Cache-Control': 'no-store' });
      response.end();
      return;
    }

    const ext = target.slice(target.lastIndexOf('.'));
    const contentType = objHasOwn(CONTENT_TYPES, ext) ? CONTENT_TYPES[ext] : undefined;
    if (!contentType) {
      response.writeHead(404, { 'Cache-Control': 'no-store' });
      response.end();
      return;
    }

    void (async () => {
      let handle;
      try {
        const lst = await lstat(target, { bigint: true });
        if (lst.isSymbolicLink() || !lst.isFile() || lst.size < 0n || lst.size > MAX_STATIC_ASSET_BYTES) {
          response.writeHead(404, { 'Cache-Control': 'no-store' });
          response.end();
          return;
        }
        const realTarget = await realpath(target);
        if (!realTarget.startsWith(outPrefix)) {
          response.writeHead(404, { 'Cache-Control': 'no-store' });
          response.end();
          return;
        }
        const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
        handle = await open(realTarget, flags);
        const fst = await handle.stat({ bigint: true });
        if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino || fst.size !== lst.size || fst.size > MAX_STATIC_ASSET_BYTES) {
          response.writeHead(404, { 'Cache-Control': 'no-store' });
          response.end();
          return;
        }
        const headers = {
          'Content-Type': contentType,
          'Content-Length': fst.size.toString(),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        };
        if (method === 'HEAD') {
          response.writeHead(200, headers);
          response.end();
          return;
        }
        const expectedLen = Number(fst.size);
        const buf = Buffer.alloc(expectedLen);
        let offset = 0;
        while (offset < expectedLen) {
          const { bytesRead } = await handle.read(buf, offset, expectedLen - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        if (offset !== expectedLen) {
          response.writeHead(404, { 'Cache-Control': 'no-store' });
          response.end();
          return;
        }
        response.writeHead(200, headers);
        response.end(buf);
      } catch {
        if (!response.headersSent) {
          response.writeHead(404, { 'Cache-Control': 'no-store' });
        }
        response.end();
      } finally {
        if (handle) {
          try { await handle.close(); } catch { /* Ignore close errors. */ }
        }
      }
    })();
  };
}

export async function captureUxScreenshots(argv) {
  const { output, label } = parseCaptureArgs(argv);
  const temporary = await mkdtemp(resolve(await realpath(tmpdir()), 'p2p-ux-shots-'));
  let server;
  let browser;
  try {
    const out = resolve(temporary, 'demo');
    await buildWeb({ delivery: 'demo', outDir: out });
    server = createServer(createDemoStaticHandler(out));
    await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('unexpected server address');
    const origin = `http://127.0.0.1:${addr.port}`;
    browser = await chromium.launch({ executablePath: resolveChromiumPath(), args: ['--no-sandbox'] });
    assertNoSymlinkAncestors(output);
    await mkdir(output, { recursive: true });
    const outStat = await lstat(output);
    if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
      throw new RangeError('output directory must be a non-symlink directory');
    }
    const realOutput = await realpath(output);

    for (const [name, viewport] of Object.entries(VIEWPORTS)) {
      const context = await browser.newContext({ viewport, deviceScaleFactor: 2, serviceWorkers: 'block' });
      try {
        await context.route('**/*', route => (
          isSameOriginRouteUrl(route.request().url(), origin) ? route.continue() : route.abort()
        ));
        const page = await context.newPage();
        await page.clock.setFixedTime(new Date('2026-01-01T00:00:00Z'));
        const shot = async (file) => {
          const targetPath = assertSafeScreenshotPath(realOutput, `${label}-${file}-${name}.png`);
          await page.screenshot({ path: targetPath, fullPage: true });
        };
        await page.goto(`${origin}${PAGES_PATH}#/home`);
        await page.getByRole('heading', { level: 1 }).waitFor();
        await page.waitForTimeout(300);
        await shot('home');
        await page.goto(`${origin}${PAGES_PATH}#/offers`);
        await page.getByRole('button', { name: 'Core native sample (deadlines from now)', exact: true }).waitFor();
        await shot('offers');
        await page.getByRole('button', { name: 'Core native sample (deadlines from now)', exact: true }).click();
        await page.waitForURL(/#\/trade\//);
        await page.getByRole('heading', { level: 1 }).waitFor();
        await page.waitForTimeout(300);
        await shot('trade-review');
      } finally {
        try { await context.close(); } catch { /* Ensure cleanup continues. */ }
      }
    }
    return objFreeze({ ok: true, output: realOutput, label });
  } finally {
    try { await browser?.close(); } catch { /* Ensure server and temp dir still clean up. */ }
    if (server) {
      try {
        server.closeAllConnections?.();
        await new Promise(done => server.close(done));
      } catch { /* Ignore close errors. */ }
    }
    try { await rm(temporary, { recursive: true, force: true }); } catch { /* Ignore cleanup errors. */ }
  }
}

export async function main(argv) {
  let parsed;
  try {
    parsed = parseCaptureArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'usage: capture-ux-screenshots.mjs <output-dir> <label: [a-z0-9-]{1,32}>');
    return 2;
  }
  try {
    const summary = await captureUxScreenshots([parsed.output, parsed.label]);
    console.log(JSON.stringify(summary));
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'capture-ux-screenshots failed');
    return error instanceof RangeError ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
