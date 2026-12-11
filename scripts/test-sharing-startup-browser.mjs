/** Browser acceptance of sharing and private-workspace startup in the ordinary built shell. */
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { chromium, firefox, webkit } from 'playwright-core';
import { buildWeb } from '../apps/web/scripts/build.mjs';
import { resolveChromiumPath } from './lib/chromium-path.mjs';

const engines = { chromium, firefox, webkit };
const engine = process.env.P2P_SHARING_BROWSER ?? process.env.P2P_BROWSER_ENGINE ?? 'chromium';
if (!Object.hasOwn(engines, engine)) throw new Error('Unsupported sharing test browser');
function resolveLaunchOptions() {
  if (engine === 'chromium') return { executablePath: resolveChromiumPath(), args: ['--no-sandbox'] };
  if (process.env.P2P_SHARING_BROWSER_PATH) return { executablePath: process.env.P2P_SHARING_BROWSER_PATH };
  if (existsSync(engines[engine].executablePath())) return {};
  const browsersRoot = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/ms-playwright';
  const prefix = engine + '-';
  try {
    const builds = readdirSync(browsersRoot)
      .filter(name => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
      .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)));
    for (const build of builds) {
      const candidate = engine === 'firefox'
        ? join(browsersRoot, build, 'firefox', 'firefox')
        : join(browsersRoot, build, 'pw_run.sh');
      if (existsSync(candidate)) return { executablePath: candidate };
    }
  } catch { /* Fall through to Playwright's default launch behavior. */ }
  return {};
}
const directory = await mkdtemp(resolve(tmpdir(), 'p2p-sharing-startup-native-'));
const bases = ['/nested/project/', '/ipfs/bafy-local-share-fixture/', '/'];
const failures = [];
let server, browser;
const listen = target => new Promise((ok, fail) => {
  target.once('error', fail);
  target.listen(0, '127.0.0.1', ok);
});
try {
  const evidence = await buildWeb({ outDir: directory });
  assert.equal(evidence.ReleaseEnabled, 0);
  assert.equal(evidence.signedRelease, false);
  server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    if (pathname === '/favicon.ico') { response.writeHead(204); response.end(); return; }
    const base = bases.find(prefix => pathname.startsWith(prefix));
    const relative = base === undefined ? null : pathname.slice(base.length) || 'index.html';
    const target = relative === null ? '' : resolve(directory, relative);
    if (relative === null || !target.startsWith(directory + sep)) { response.writeHead(404); response.end(); return; }
    void readFile(target).then(data => {
      response.setHeader('Content-Type', {
        '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json'
      }[extname(target)] ?? 'application/octet-stream');
      response.end(data);
    }, () => { response.writeHead(404); response.end(); });
  });
  await listen(server);
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await engines[engine].launch(resolveLaunchOptions());
  console.log('Sharing and startup browser:', engine, browser.version());

  async function scenario(label, setup, check, { base = '/', setupArg } = {}) {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const unexpected = [];
    try {
      if (setup) await context.addInitScript(setup, setupArg);
      await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin === origin) return route.continue();
        unexpected.push('cross-origin-request'); return route.abort();
      });
      const page = await context.newPage();
      page.on('pageerror', error => unexpected.push('pageerror:' + error.message));
      await page.goto(origin + base + '?profile=fixture#/settings');
      await page.getByRole('heading', { name: 'Settings', level: 1 }).waitFor();
      await check(page, origin + base);
      assert.deepEqual(unexpected, [], label + ': unexpected network or error');
      console.log('ok - ' + label);
    } finally { await context.close(); }
  }

  const copyButton = page => page.getByRole('button', { name: 'Copy app address', exact: true });
  const shareStatus = page => page.locator('[aria-labelledby="generic-app-share-title"]').getByRole('status');
  const navigate = (page, name) => page.getByRole('navigation', { name: 'Primary navigation' })
    .getByRole('link', { name, exact: true }).click();

  // Recover the nested-host and delayed-copy cases from the historical S06
  // emitted-app sharing driver, using the current Settings route and copy control.
  for (const base of bases) {
    await scenario('copy shares only the app address at ' + base, () => {
      window.__copyCalls = [];
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
        writeText: async value => { window.__copyCalls.push(value); }
      } });
    }, async (page, expected) => {
      const input = page.getByLabel('App address', { exact: true });
      assert.equal(await input.inputValue(), expected);
      assert.deepEqual(await page.evaluate(() => window.__copyCalls), []);
      await copyButton(page).click();
      await shareStatus(page).filter({ hasText: /^App address copied\.$/ }).waitFor();
      assert.deepEqual(await page.evaluate(() => window.__copyCalls), [expected]);
    }, { base });
  }

  await scenario('a pending clipboard write stays owned across navigation', () => {
    window.__copyCalls = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: value => {
        window.__copyCalls.push(value);
        return new Promise(resolve => { window.__finishCopy = resolve; });
      }
    } });
  }, async (page, expected) => {
    await copyButton(page).click();
    await navigate(page, 'Home');
    await page.getByRole('heading', { name: 'Your local workspace', level: 1 }).waitFor();
    await navigate(page, 'Settings');
    await copyButton(page).waitFor();
    assert.equal(await copyButton(page).isDisabled(), true);
    await page.evaluate(() => window.__finishCopy());
    await page.waitForFunction(() => document.querySelector('[aria-labelledby="generic-app-share-title"] button')?.disabled === false);
    assert.equal(await shareStatus(page).innerText(), '');
    assert.deepEqual(await page.evaluate(() => window.__copyCalls), [expected]);
    await copyButton(page).click();
    await page.evaluate(() => window.__finishCopy());
    await shareStatus(page).filter({ hasText: /^App address copied\.$/ }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.__copyCalls), [expected, expected]);
  });

  for (const [api, feature] of [
    ['Worker', 'isolated local processing'], ['indexedDB', 'encrypted local storage'], ['crypto', 'browser encryption'],
  ]) {
    await scenario('missing ' + api + ' leaves recovery guidance available', name => {
      Object.defineProperty(window, name, { configurable: true, value: undefined });
    }, async (page, expected) => {
      const notice = page.locator('[aria-labelledby="startup-compatibility-title"]');
      await notice.getByRole('heading', { name: 'Read-only browser mode' }).waitFor();
      await notice.getByText('Missing or unavailable: ' + feature + '.', { exact: true }).waitFor();
      assert.equal(await page.locator('#generic-app-url').inputValue(), expected);
      await navigate(page, 'Home');
      await page.getByRole('heading', { name: 'Your local workspace', level: 1 }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Unlock existing profile', exact: true }).count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Create new profile', exact: true }).count(), 0);
      await notice.getByRole('link', { name: 'Read recovery guidance', exact: true }).click();
      await page.getByRole('heading', { name: 'Recovery', level: 1 }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Download unchecked encrypted backup', exact: true }).count(), 0);
    }, { setupArg: api });
  }

  for (const clipboard of ['absent', 'denied']) {
    await scenario('clipboard ' + clipboard + ' preserves manual copying and private startup', mode => {
      const value = mode === 'absent' ? undefined : { async writeText() { throw Error('fixture-clipboard-denied'); } };
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value });
    }, async (page, expected) => {
      await page.getByRole('button', { name: 'Refresh vault status', exact: true }).waitFor();
      await copyButton(page).click();
      await shareStatus(page).filter({ hasText: /^Copying is unavailable\. Select and copy the address above\.$/ }).waitFor();
      const input = page.locator('#generic-app-url');
      await input.focus();
      assert.equal(await input.evaluate(field => field.value.slice(field.selectionStart, field.selectionEnd)), expected);
      assert.equal((await page.locator('body').innerText()).includes('fixture-clipboard-denied'), false);
      await navigate(page, 'Home');
      await page.getByRole('button', { name: 'Unlock existing profile', exact: true }).waitFor();
    }, { setupArg: clipboard });
  }

  if (engine === 'chromium') {
    const graph = JSON.parse(await readFile(resolve(directory, 'core-graph-document.json'), 'utf8'));
    for (const modulePath of [
      'apps/web/src/main.tsx',
      'apps/web/src/ui/App.tsx',
      'apps/web/src/ui/Pages.tsx',
      'apps/web/src/ui/GenericAppShare.tsx',
      'apps/web/src/sharing/generic-app-link.ts',
    ]) {
      assert.equal(graph.modules.some(module => module.path === modulePath), true, 'built app graph must include ' + modulePath);
    }
    const html = await readFile(resolve(directory, 'index.html'), 'utf8');
    const mainAsset = /src="\.\/(assets\/index-[A-Za-z0-9_-]+\.js)"/.exec(html)?.[1];
    assert.ok(mainAsset, 'built app index.html must reference the hashed main module');

    for (const base of bases) {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      const unexpected = [];
      const consoleIssues = [];
      const requests = [];
      try {
        await context.addInitScript(() => {
          const probe = { writes: [], outcomes: [], permissionQueries: 0, networkCalls: 0 };
          window.__shareProbe = probe;
          const nativeWrite = Clipboard.prototype.writeText;
          Clipboard.prototype.writeText = function writeText(value) {
            probe.writes.push(value);
            return nativeWrite.call(this, value).then(
              () => { probe.outcomes.push('written'); },
              error => { probe.outcomes.push(error?.name ?? String(error)); throw error; },
            );
          };
          if (typeof Permissions !== 'undefined' && typeof Permissions.prototype.query === 'function') {
            const nativeQuery = Permissions.prototype.query;
            Permissions.prototype.query = function query(...args) {
              probe.permissionQueries++;
              return nativeQuery.apply(this, args);
            };
          }
          const nativeFetch = window.fetch;
          window.fetch = (...args) => { probe.networkCalls++; return nativeFetch.apply(window, args); };
          const nativeBeacon = navigator.sendBeacon.bind(navigator);
          navigator.sendBeacon = (...args) => { probe.networkCalls++; return nativeBeacon(...args); };
          const NativeWebSocket = window.WebSocket, NativeXhr = window.XMLHttpRequest, NativeEventSource = window.EventSource;
          window.WebSocket = class extends NativeWebSocket { constructor(...args) { probe.networkCalls++; super(...args); } };
          window.XMLHttpRequest = class extends NativeXhr { open(...args) { probe.networkCalls++; return super.open(...args); } };
          if (NativeEventSource) {
            window.EventSource = class extends NativeEventSource { constructor(...args) { probe.networkCalls++; super(...args); } };
          }
        });
        await context.route('**/*', route => {
          const url = new URL(route.request().url());
          if (url.origin === origin) return route.continue();
          unexpected.push('cross-origin-request:' + url.href);
          return route.abort();
        });
        await context.routeWebSocket(() => true, socket => {
          unexpected.push('unexpected-websocket:' + socket.url());
          void socket.close();
        });

        const page = await context.newPage();
        page.on('request', request => requests.push(request.url()));
        page.on('pageerror', error => unexpected.push('pageerror:' + error.message));
        page.on('console', message => {
          if (message.type() === 'error' || message.type() === 'warning') {
            consoleIssues.push(message.type() + ':' + message.text());
          }
        });

        const expected = origin + base;
        await page.goto(expected + '?secret=SYNTHETIC_PRIVATE_QUERY#/trade/SYNTHETIC_PRIVATE_ROUTE_01');
        await page.getByRole('heading', { name: 'Trade review', level: 1, exact: true }).waitFor();
        assert.equal(await page.evaluate(() => window.__shareProbe.writes.length), 0, 'startup on trade route must not write to clipboard');
        assert.equal(await page.evaluate(() => window.__shareProbe.permissionQueries), 0, 'startup on trade route must not query permissions');

        await navigate(page, 'Settings');
        await page.getByRole('heading', { name: 'Settings', level: 1, exact: true }).waitFor();
        const address = page.locator('#generic-app-url');
        await address.waitFor();
        assert.ok(requests.includes(expected + mainAsset), 'browser must load the built main module under ' + base);
        assert.equal(requests.every(url => new URL(url).origin === origin), true, 'all browser requests stay same-origin');
        assert.equal(await address.inputValue(), expected, 'generic app URL strips query, fragment, and route');
        assert.equal((await address.inputValue()).includes('PRIVATE'), false);
        assert.equal((await address.inputValue()).includes('secret'), false);
        assert.equal(new URL(page.url()).search, '?secret=SYNTHETIC_PRIVATE_QUERY');
        assert.equal(await address.getAttribute('readonly'), '', 'generic app URL input must be readonly');
        assert.equal(await page.evaluate(() => window.__shareProbe.writes.length), 0, 'Settings render must not write to clipboard');
        assert.equal(await page.evaluate(() => window.__shareProbe.permissionQueries), 0, 'Settings render must not query permissions');

        await address.focus();
        await page.keyboard.press('ControlOrMeta+a');
        assert.equal(
          await address.evaluate(field => field.value.slice(field.selectionStart, field.selectionEnd)),
          expected,
          'generic app URL input must remain keyboard-selectable',
        );

        await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
        const requestsBeforeCopy = requests.length;
        const copy = copyButton(page);
        await copy.focus();
        await page.keyboard.press(base === '/' ? 'Space' : 'Enter');
        await shareStatus(page).filter({ hasText: /^App address copied\.$/ }).waitFor();
        assert.equal(await page.evaluate(() => navigator.clipboard instanceof Clipboard), true, 'navigator.clipboard must remain native');
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), expected, 'native clipboard must match exact generic app URL');
        assert.deepEqual(await page.evaluate(() => window.__shareProbe.writes), [expected]);
        assert.deepEqual(await page.evaluate(() => window.__shareProbe.outcomes), ['written']);
        assert.equal(await page.evaluate(() => window.__shareProbe.permissionQueries), 0);
        assert.equal(requests.length, requestsBeforeCopy, 'clipboard activation must issue zero HTTP requests');

        for (const width of [320, 768, 1024, 1440]) {
          await page.setViewportSize({ width, height: 900 });
          assert.equal(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
            true,
            'viewport reflow must not overflow horizontally at ' + width + 'px (' + base + ')',
          );
          const clippedControls = await page.evaluate(() => {
            const urlRect = document.getElementById('generic-app-url').getBoundingClientRect();
            const copyRect = document.querySelector('[aria-labelledby="generic-app-share-title"] button').getBoundingClientRect();
            return [urlRect, copyRect].filter(rect => rect.left < -1 || rect.right > innerWidth + 1).length;
          });
          assert.equal(clippedControls, 0, 'share controls must not clip horizontally at ' + width + 'px (' + base + ')');
        }

        // Native Chromium CDP permission denial exercises real NotAllowedError without JS stubbing.
        const session = await context.newCDPSession(page);
        try {
          const { targetInfo } = await session.send('Target.getTargetInfo');
          await session.send('Browser.setPermission', {
            permission: { name: 'clipboard-write' },
            setting: 'denied',
            origin,
            browserContextId: targetInfo.browserContextId,
          });
          await copy.focus();
          await page.keyboard.press(base === '/' ? 'Enter' : 'Space');
          await shareStatus(page).filter({ hasText: /^Copying is unavailable\. Select and copy the address above\.$/ }).waitFor();
          assert.equal(await shareStatus(page).filter({ hasText: /App address copied\./ }).count(), 0, 'stale copy-success notice must be cleared on native denial');
          assert.equal(await page.evaluate(() => window.__shareProbe.outcomes.at(-1)), 'NotAllowedError', 'native permission denial must reject with NotAllowedError');
          assert.equal((await page.locator('body').innerText()).includes('Write permission denied'), false, 'native error text must not leak into UI');
          assert.equal(await address.inputValue(), expected);
          assert.equal(await address.getAttribute('readonly'), '');
          assert.equal(await address.isEnabled(), true);
        } finally {
          await session.detach();
        }

        assert.equal(await page.evaluate(() => window.__shareProbe.permissionQueries), 0, 'no permission queries after copy or denial');
        assert.equal(await page.evaluate(() => window.__shareProbe.networkCalls), 0, 'zero app-initiated network calls');
        assert.equal(requests.length, requestsBeforeCopy, 'denial fallback must issue zero HTTP requests');
        assert.deepEqual(consoleIssues, [], base + ': unexpected console errors or warnings');
        assert.deepEqual(unexpected, [], base + ': unexpected network or page error');

        // Confirm cross-origin request attempts from the app context fail closed under CSP/route guard.
        const crossOriginRefused = await page.evaluate(async () => {
          let violationDirective = null;
          const onViolation = event => { violationDirective = event.effectiveDirective; };
          document.addEventListener('securitypolicyviolation', onViolation, { once: true });
          try {
            await fetch('https://cross-origin.invalid/probe');
            return { refused: false, violationDirective };
          } catch {
            await new Promise(done => setTimeout(done, 20));
            return { refused: true, violationDirective };
          } finally {
            document.removeEventListener('securitypolicyviolation', onViolation);
          }
        });
        assert.equal(crossOriginRefused.refused, true, 'cross-origin request must be refused');
        assert.equal(crossOriginRefused.violationDirective, 'connect-src', 'offline CSP must block cross-origin connect');
        assert.deepEqual(unexpected, [], base + ': cross-origin probe must not escape route boundary');
        console.log('ok - chromium native clipboard and permission denial acceptance at ' + base);
      } finally {
        await context.close();
      }
    }
  }
} catch (error) {
  failures.push(error);
  console.error(error);
} finally {
  if (browser) await browser.close();
  if (server) { server.closeAllConnections(); await new Promise(ok => server.close(ok)); }
  await rm(directory, { recursive: true, force: true });
}
if (failures.length) process.exitCode = 1;
