/**
 * W16-1 vault create, commit and restore under abrupt browser process kill (SIGKILL), then reopen the same on-disk
 * profile. The stored vault must be the complete old or the complete new state, never partial, and unlockable; an
 * acknowledged write must survive. Loopback only, synthetic data. A process kill is not a power loss or disk failure.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { resolveChromiumPath } from './lib/chromium-path.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = await mkdtemp(resolve(tmpdir(), 'p2p-vault-crash-'));
const PASS = 'crash source passphrase', DESTINATION = 'crash destination passphrase';
/** `write` kills that many ms after the IndexedDB write request was issued, `ack` after the operation reported success,
 * and `start` counts from the start of the operation. */
const TRIALS = [...[0, 0, 2, 10, 25].map(ms => ({ from: 'write', ms })), ...[0, 200].map(ms => ({ from: 'start', ms })),
  ...[0, 0].map(ms => ({ from: 'ack', ms }))];
let server;
const sleep = ms => new Promise(done => setTimeout(done, ms));
/** Every Chromium process launched for this exact user-data-dir. */
function pids(dir) {
  try { return execFileSync('pgrep', ['-f', dir], { encoding: 'utf8' }).trim().split('\n').map(Number); } catch { return []; }
}
/** SIGKILL gives no shutdown hooks. Repeated until nothing with this directory is left; returns how many were signalled. */
async function killAll(dir, known = pids(dir)) {
  let killed = 0;
  for (let round = 0; round < 50 && known.length > 0; round++) {
    for (const pid of known) { try { process.kill(pid, 'SIGKILL'); killed++; } catch { /* Already gone. */ } }
    await sleep(20); known = pids(dir);
  }
  assert.equal(known.length, 0, 'no Chromium process survived the kill'); return killed;
}
try {
  execFileSync(resolve(root, 'node_modules/.bin/tsc'), [
    '--ignoreConfig', '--target', 'ES2023', '--module', 'ESNext', '--moduleResolution', 'Bundler',
    '--strict', '--noUncheckedIndexedAccess', '--exactOptionalPropertyTypes', '--rewriteRelativeImportExtensions',
    '--rootDir', 'packages', '--outDir', resolve(output, 'js'), 'packages/storage/src/backup-service.ts', 'packages/storage/src/vault-service.ts',
  ], { cwd: root, stdio: 'inherit' });
  server = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; connect-src 'none'");
    if (pathname === '/') { response.setHeader('Content-Type', 'text/html'); response.end('<!doctype html><title>Vault crash fixture</title>'); return; }
    const target = resolve(output, 'js', `.${pathname}`);
    if (!target.startsWith(`${resolve(output, 'js')}${sep}`) || !target.endsWith('.js')) { response.writeHead(404); response.end(); return; }
    void readFile(target).then(body => { response.setHeader('Content-Type', 'text/javascript'); response.end(body); }, () => { response.writeHead(404); response.end(); });
  });
  await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const open = async (dir, mark = () => {}) => {
    const context = await chromium.launchPersistentContext(dir, { executablePath: resolveChromiumPath(), args: ['--no-sandbox'], serviceWorkers: 'block' });
    const page = context.pages()[0] ?? await context.newPage();
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.exposeBinding('__mark', (_source, name, value) => { mark(name, value); }); await page.goto(origin);
    await page.evaluate(async () => {
      const { IndexedDbVaultStore } = await import('/storage/src/idb-vault-store.js');
      const { EncryptedVaultService } = await import('/storage/src/vault-service.js');
      const { EncryptedBackupService } = await import('/storage/src/backup-service.js');
      window.store = new IndexedDbVaultStore(); window.vault = new EncryptedVaultService(window.store, crypto, { lifecycle: false });
      window.backup = new EncryptedBackupService(window.store);
      window.ok = result => { if (!result.ok) throw new Error(result.error.code); return result.value; };
      // One generation spans several megabytes and every record, so a mixed or truncated state cannot look complete.
      window.generation = n => Array.from({ length: 12 }, (_, index) => ({ op: 'put', record: { id: (index + 1).toString(16).padStart(32, '0'),
        kind: 'preference', schemaVersion: 1, payload: btoa(String.fromCharCode(n, index).repeat(120_000)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '') } }));
      window.complete = (records, n) => JSON.stringify(records) === JSON.stringify(window.generation(n).map(item => item.record));
      // Negative control: one record of another generation, or one missing record, is not a complete state.
      const mixed = window.generation(1).map(item => item.record); mixed[11] = window.generation(2)[11].record;
      if (window.complete(mixed, 1) || window.complete(mixed.slice(0, 11), 1)) throw new Error('INCOMPLETE_STATE_ACCEPTED');
      for (const name of ['add', 'put']) {
        const native = IDBObjectStore.prototype[name];
        IDBObjectStore.prototype[name] = function (...args) { const request = Reflect.apply(native, this, args); void window.__mark('write'); return request; };
      }
    });
    return { context, page };
  };
  /** Seeds an acknowledged old state, starts one operation, kills the browser at the chosen point and reopens the directory. */
  async function trial(operation, { from, ms }) {
    const dir = await mkdtemp(resolve(tmpdir(), 'p2p-vault-crash-profile-'));
    try {
      let armed = false, acknowledged = null, written, confirmed;
      const writing = new Promise(done => { written = done; }), confirming = new Promise(done => { confirmed = done; });
      const first = await open(dir, (name, value) => { if (!armed) return; if (name === 'write') written(); if (name === 'ack') { acknowledged = value; confirmed(); } });
      const seed = operation === 'create' ? null : await first.page.evaluate(async pass => {
        const session = window.ok(await window.vault.create(pass)); window.ok(await window.vault.commit(session.sessionId, 0, window.generation(1)));
        window.session = session; window.file = await window.backup.export(session.profileId);
        return { profileId: session.profileId, row: JSON.stringify(await window.store.get(session.profileId)) };
      }, PASS);
      const live = pids(dir); assert.ok(live.length > 0, 'live Chromium processes exist before the kill'); armed = true;
      await first.page.evaluate(([operation, pass, destination]) => {
        const run = operation === 'create' ? window.vault.create(pass).then(result => window.ok(result).profileId)
          : operation === 'commit' ? window.vault.commit(window.session.sessionId, 1, window.generation(2)).then(result => String(window.ok(result)))
          : window.backup.restore(window.file, pass, destination).then(receipt => receipt.newProfileId);
        void run.then(value => window.__mark('ack', value));
      }, [operation, PASS, DESTINATION]);
      if (from === 'write') await writing;
      if (from === 'ack') await confirming;
      if (ms > 0) await sleep(ms);
      // Only an acknowledgement already received here is a durability promise that the reopened store must keep.
      const promised = acknowledged; assert.ok(await killAll(dir, live) > 0, 'live Chromium processes were SIGKILLed');
      await first.context.close().catch(() => undefined);
      const second = await open(dir);
      const after = await second.page.evaluate(async ([operation, seed, pass, destination]) => {
        const ids = window.ok(await window.vault.listProfiles()).profileIds, others = ids.filter(id => id !== seed?.profileId);
        const row = seed ? JSON.stringify(await window.store.get(seed.profileId)) : null; let source = null;
        if (seed) {
          const session = window.ok(await window.vault.unlock(seed.profileId, pass)), records = window.ok(await window.vault.list(session.sessionId));
          source = { revision: session.revision, complete: window.complete(records, session.revision), same: row === seed.row };
          // The reopened profile is still usable, not only readable.
          source.next = window.ok(await window.vault.commit(session.sessionId, session.revision, window.generation(3)));
        }
        const added = [];
        for (const id of others) {
          const session = window.ok(await window.vault.unlock(id, operation === 'create' ? pass : destination)), records = window.ok(await window.vault.list(session.sessionId));
          added.push({ id, complete: session.revision === 0 && (operation === 'create' ? records.length === 0 : window.complete(records, 1)) });
        }
        return { source, added };
      }, [operation, seed, PASS, DESTINATION]);
      await second.context.close();
      const label = `${operation} killed ${ms}ms after ${from}`;
      if (operation === 'commit') {
        assert.equal(after.added.length, 0, label); assert.equal(after.source.complete, true, `${label}: one complete generation`);
        assert.ok(after.source.revision === 1 ? after.source.same : after.source.revision === 2, `${label}: revision ${after.source.revision}`);
        if (promised !== null) assert.equal(after.source.revision, 2, `${label}: acknowledged commit survived`);
      } else {
        if (seed) assert.deepEqual({ ...after.source, next: 2 }, { revision: 1, complete: true, same: true, next: 2 }, `${label}: source byte-identical`);
        assert.ok(after.added.length <= 1, label); assert.ok(after.added.every(item => item.complete), `${label}: no partial new profile`);
        if (promised !== null) assert.equal(after.added[0]?.id, promised, `${label}: acknowledged profile survived`);
      }
      if (seed) assert.equal(after.source.next, after.source.revision + 1, `${label}: reopened profile accepts a commit`);
      return { state: operation === 'commit' ? after.source.revision === 2 ? 'new' : 'old' : after.added.length ? 'new' : 'old',
        phase: promised !== null ? 'acknowledged' : from === 'write' ? 'in-flight' : 'before-acknowledgement' };
    } finally { await killAll(dir); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  }
  let total = 0, inFlight = 0;
  for (const operation of ['create', 'commit', 'restore']) {
    const results = [];
    for (const point of TRIALS) results.push(await trial(operation, point));
    const count = test => results.filter(test).length; total += results.length; inFlight += count(item => item.phase === 'in-flight');
    console.log(`${operation}: ${results.length} kills; old ${count(item => item.state === 'old')}, new ${count(item => item.state === 'new')}, partial 0; ` +
      `write in flight ${count(item => item.phase === 'in-flight')}, before acknowledgement ${count(item => item.phase === 'before-acknowledgement')}, acknowledged ${count(item => item.phase === 'acknowledged')}` +
      ` [${results.map((item, index) => `${TRIALS[index].from}+${TRIALS[index].ms}ms:${item.state}/${item.phase}`).join(' ')}]`);
  }
  assert.ok(inFlight > 0, 'at least one kill landed between the write request and its acknowledgement');
  console.log(`PASS: ${total} SIGKILLs over vault create, commit and restore; every reopened vault was complete old or new and unlockable. Chromium/Linux process kill only, not power loss.`);
} finally {
  if (server) await new Promise(done => server.close(done));
  await rm(output, { recursive: true, force: true });
}
