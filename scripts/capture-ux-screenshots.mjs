#!/usr/bin/env node
/**
 * Captures documentation screenshots of the SYNTHETIC demo build (Home, Offers and a fresh sample trade review) at a
 * desktop and a phone viewport. Loopback only; every non-origin request is aborted. No wallet,
 * relay, RPC or funds are involved. Usage:
 * node --import ./scripts/test-support/register-tsx.mjs scripts/capture-ux-screenshots.mjs <output-dir> <label>
 */
import { createServer } from 'node:http';
import { lstatSync, realpathSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveChromiumPath } from './lib/chromium-path.mjs';
import { isMain } from './lib/is-main.mjs';
import { buildWeb } from '../apps/web/scripts/build.mjs';

export const PAGES_PATH = '/p2p-offramp/';
const LABEL_PATTERN = /^[a-z0-9-]{1,32}$/;
const SHOT_FILENAME_PATTERN = /^[a-z0-9-]{1,64}\.png$/;
const ALLOWED_EXT_PATTERN = /\.(?:html|js|css|json)$/;
const CONTENT_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
});
const VIEWPORTS = Object.freeze({
  desktop: Object.freeze({ width: 1280, height: 900 }),
  phone: Object.freeze({ width: 390, height: 844 }),
});

function readOwnString(arr, index) {
  const desc = Object.getOwnPropertyDescriptor(arr, String(index));
  if (!desc || !Object.prototype.hasOwnProperty.call(desc, 'value') || typeof desc.value !== 'string') {
    throw new RangeError('usage: capture-ux-screenshots.mjs <output-dir> <label: [a-z0-9-]{1,32}>');
  }
  return desc.value;
}

export function parseCaptureArgs(argv) {
  if (!Array.isArray(argv) || argv.length !== 2) {
    throw new RangeError('usage: capture-ux-screenshots.mjs <output-dir> <label: [a-z0-9-]{1,32}>');
  }
  const outputArg = readOwnString(argv, 0);
  const labelArg = readOwnString(argv, 1);
  if (
    outputArg.trim().length === 0 ||
    outputArg.length > 4096 ||
    outputArg.includes('\0') ||
    labelArg.includes('\0') ||
    !LABEL_PATTERN.test(labelArg)
  ) {
    throw new RangeError('usage: capture-ux-screenshots.mjs <output-dir> <label: [a-z0-9-]{1,32}>');
  }
  const output = resolve(outputArg);
  try {
    const st = lstatSync(output);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new RangeError('output directory must be a non-symlink directory');
    }
  } catch (error) {
    if (error instanceof RangeError) throw error;
    if (!error || typeof error !== 'object' || error.code !== 'ENOENT') {
      throw new RangeError('output directory cannot be inspected');
    }
  }
  return Object.freeze({ output, label: labelArg });
}

export function isSameOriginRouteUrl(url, origin) {
  if (typeof url !== 'string' || typeof origin !== 'string' || url.length === 0 || origin.length === 0) return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

export function assertSafeScreenshotPath(dir, filename) {
  if (typeof dir !== 'string' || dir.length === 0 || dir.includes('\0')) {
    throw new RangeError('invalid screenshot directory');
  }
  if (typeof filename !== 'string' || filename.includes('\0') || !SHOT_FILENAME_PATTERN.test(filename)) {
    throw new RangeError('invalid screenshot filename');
  }
  const resolvedDir = resolve(dir);
  const target = resolve(resolvedDir, filename);
  const rel = relative(resolvedDir, target);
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
    if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
      response.writeHead(400, { 'Cache-Control': 'no-store' });
      response.end();
      return;
    }

    let pathname;
    try {
      const parsed = new URL(rawUrl, 'http://127.0.0.1');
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
    if (!target.startsWith(outPrefix) || !ALLOWED_EXT_PATTERN.test(target)) {
      response.writeHead(404, { 'Cache-Control': 'no-store' });
      response.end();
      return;
    }

    const ext = target.slice(target.lastIndexOf('.'));
    const contentType = CONTENT_TYPES[ext];
    if (!contentType) {
      response.writeHead(404, { 'Cache-Control': 'no-store' });
      response.end();
      return;
    }

    void (async () => {
      try {
        const st = await lstat(target);
        if (st.isSymbolicLink() || !st.isFile()) {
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
        const bytes = await readFile(realTarget);
        response.writeHead(200, {
          'Content-Type': contentType,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        });
        response.end(method === 'HEAD' ? undefined : bytes);
      } catch {
        if (!response.headersSent) {
          response.writeHead(404, { 'Cache-Control': 'no-store' });
        }
        response.end();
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
    return Object.freeze({ ok: true, output: realOutput, label });
  } finally {
    try { await browser?.close(); } catch { /* Ensure server and temp dir still clean up. */ }
    if (server) {
      try { await new Promise(done => server.close(done)); } catch { /* Ignore close errors. */ }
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
  const summary = await captureUxScreenshots([parsed.output, parsed.label]);
  console.log(JSON.stringify(summary));
  return 0;
}

if (isMain(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
