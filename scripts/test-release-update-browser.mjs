/** Finite LOCAL HTTPS signed-asset update qualification: actual update sources over native TLS, native IndexedDB
 * accepted floor, held actual wallet adapter and one real cross-origin transition. The release key, certificate,
 * address and provider are ephemeral or synthetic. No production trust, bootstrap or route claim. */
import assert from 'node:assert/strict';
import { createServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright-core';
import { resolveChromiumPath } from './lib/chromium-path.mjs';
import { resolveTool } from './lib/tool-path.mjs';
import { fixture, canonical, encode, sha } from '../packages/security/test/lib/release-fixture.mjs';
import { registryFixture } from '../packages/security/test/lib/release-registry-fixture.mjs';
import { RAW_CID, DAG_PB_CID } from '../packages/security/test/lib/locator-fixture.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const entry = resolve(root, 'scripts/fixtures/release-update-browser.ts');
const temporary = await mkdtemp(resolve(tmpdir(), 'p2p-update-')), out = resolve(temporary, 'out');
const release = fixture(), other = fixture(), wallet = registryFixture();
const faults = new Set(), requests = [], modules = new Set(), responses = new Map();
const pass = 'T66 owned source synthetic passphrase', nextPass = 'T66 fresh destination synthetic passphrase';
// Signed asset paths use the verifier's code-unit order, never a locale collation.
const byPath = ([a], [b]) => a < b ? -1 : a > b ? 1 : 0;
let browser, server, unexpected = 0;
try {
  // Strict type check of the fixture composition against main's current APIs; Vite only transpiles.
  const config = resolve(temporary, 'fixture-tsconfig.json');
  await writeFile(config, JSON.stringify({ compilerOptions: {
    target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true, allowImportingTsExtensions: true, noEmit: true, lib: ['ES2023', 'DOM'], types: [],
    skipLibCheck: false }, files: [entry] }));
  execFileSync(resolve(root, 'node_modules/.bin/tsc'), ['-p', config], { cwd: root, stdio: 'inherit' });

  const certPath = resolve(temporary, 'local.crt'), keyPath = resolve(temporary, 'local.key');
  execFileSync(resolveTool('openssl'), ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath,
    '-days', '1', '-subj', '/CN=local-only-update-fixture',
    '-addext', 'subjectAltName=DNS:*.ipfs.localhost,DNS:updates.localhost'], { stdio: 'ignore' });
  const cert = await readFile(certPath);
  const spki = createHash('sha256').update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  let origins = [], candidateHost = '', candidateBytes;
  server = createServer({ key: await readFile(keyPath), cert }, (req, res) => {
    const url = new URL(req.url ?? '/', `https://${req.headers.host}`), host = url.hostname;
    requests.push({ host, path: url.pathname, query: url.search, method: req.method });
    const record = req.method === 'GET' ? responses.get(host + ' ' + url.pathname) : undefined;
    if (!record) { unexpected++; res.writeHead(404); res.end(); return; }
    res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'self'; worker-src 'self'; connect-src ${origins.join(' ')}; ` +
      "base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'");
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', url.pathname.endsWith('.js') ? 'text/javascript'
      : url.pathname.endsWith('.html') || url.pathname === '/' ? 'text/html' : 'application/json');
    let bytes = record;
    if (host === candidateHost && faults.has('asset') && url.pathname === '/version.txt') { bytes = new Uint8Array(record); bytes[0] ^= 1; }
    if (host === candidateHost && faults.has('signature') && url.pathname === '/release-signature.json') {
      const envelope = JSON.parse(new TextDecoder().decode(record));
      envelope.signature = (envelope.signature[0] === 'A' ? 'B' : 'A') + envelope.signature.slice(1);
      bytes = encode(JSON.stringify(envelope));
    }
    if (host === candidateHost && faults.has('key') && url.pathname === '/release-signature.json') {
      bytes = encode(JSON.stringify(other.makeEnvelope(candidateBytes)));
    }
    res.setHeader('Content-Length', bytes.length); res.end(bytes);
  });
  await new Promise((done, bad) => { server.once('error', bad); server.listen(0, '127.0.0.1', done); });
  const port = server.address().port, sourceHost = RAW_CID + '.ipfs.localhost', updateHost = 'updates.localhost';
  candidateHost = DAG_PB_CID + '.ipfs.localhost';
  const sourceOrigin = `https://${sourceHost}:${port}`, candidateOrigin = `https://${candidateHost}:${port}`;
  const updateOrigin = `https://${updateHost}:${port}`;
  origins = [sourceOrigin, candidateOrigin, updateOrigin];

  const graph = () => ({ name: 'actual-update-composition', generateBundle(_options, bundle) {
    for (const chunk of Object.values(bundle)) if (chunk.type === 'chunk') {
      for (const [id, info] of Object.entries(chunk.modules)) if (info.renderedLength) modules.add(id);
    }
  } });
  await build({ configFile: false, logLevel: 'warn', plugins: [graph()],
    define: { __UPDATE_LOCAL_KEY__: JSON.stringify(release.key), __UPDATE_LOCAL_KEY_ID__: JSON.stringify(release.keyId),
      __UPDATE_LOCAL_GATEWAY__: JSON.stringify(`https://ipfs.localhost:${port}/`),
      __UPDATE_LOCAL_LOCATOR_ORIGIN__: JSON.stringify(updateOrigin) },
    worker: { format: 'es', plugins: () => [graph()] },
    build: { target: 'esnext', outDir: out, emptyOutDir: true, minify: false,
      lib: { entry, formats: ['es'], fileName: () => 'update-fixture.js' } } });
  for (const suffix of ['packages/security/src/release-update.ts', 'packages/security/src/release-update-http.ts',
    'packages/security/src/release-update-store.ts', 'packages/security/src/release-manifest.ts',
    'packages/security/src/release-locator.ts', 'packages/transport/src/policy.ts', 'apps/web/src/app-services.ts',
    'apps/web/src/runtime/app-runtime.ts', 'apps/web/src/runtime/worker-endpoint.ts', 'packages/storage/src/vault-service.ts',
    'packages/wallet/src/evm-adapter.ts']) {
    assert.ok([...modules].some(path => path.endsWith(suffix)), `actual source missing ${suffix}`);
  }
  const files = new Map();
  async function walk(dir) {
    for (const ent of await readdir(dir, { withFileTypes: true })) {
      const path = resolve(dir, ent.name);
      if (ent.isDirectory()) await walk(path);
      else files.set(relative(out, path).split(sep).join('/'), new Uint8Array(await readFile(path)));
    }
  }
  await walk(out);
  // The actual vault Worker is a separate same-origin signed asset, never an inline blob or data URL.
  const workerAssets = [...files.keys()].filter(path => /^assets\/vault\.worker-[A-Za-z0-9_-]+\.js$/.test(path));
  assert.equal(workerAssets.length, 1, 'one emitted vault Worker asset');
  assert.ok(files.has('update-fixture.js'), 'emitted fixture entry');
  assert.doesNotMatch(new TextDecoder().decode(files.get('update-fixture.js')), /data:text\/javascript|URL\.createObjectURL/);
  files.set('index.html', encode('<!doctype html><html lang="en"><meta charset="utf-8"><title>LOCAL signed asset update</title>' +
    '<body><script type="module" src="/update-fixture.js"></script></body></html>'));
  files.set('wallet-registry.json', wallet.registryBytes); files.set('version.txt', encode('source version one'));
  const sourceAssets = new Map(files), candidateAssets = new Map(files);
  candidateAssets.set('version.txt', encode('candidate version two'));
  const now = Math.floor(Date.now() / 1000);
  const makeManifest = (assets, sequence) => ({ ...release.manifest, releaseId: 'local-update-' + sequence, sequence,
    createdAt: now - 10, expiresAt: now + 3600,
    assets: [...assets].sort(byPath).map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: sha(bytes) })) });
  const sourceManifest = makeManifest(sourceAssets, 1), candidateManifest = makeManifest(candidateAssets, 2);
  const sourceBytes = encode(canonical(sourceManifest));
  candidateBytes = encode(canonical(candidateManifest));
  for (const [host, assets, bytes] of [[sourceHost, sourceAssets, sourceBytes], [candidateHost, candidateAssets, candidateBytes]]) {
    for (const [path, content] of assets) {
      responses.set(host + ' /' + path, content);
      if (path === 'index.html') responses.set(host + ' /', content);
    }
    const signed = encode(JSON.stringify(release.makeEnvelope(bytes)));
    responses.set(host + ' /installed-release.json', bytes); responses.set(host + ' /installed-signature.json', signed);
    responses.set(host + ' /release.json', bytes); responses.set(host + ' /release-signature.json', signed);
  }
  const locator = { v: 1, channel: candidateManifest.channel, sequence: 2, manifestSha256: sha(candidateBytes), cid: DAG_PB_CID,
    archiveSha256: null, createdAt: candidateManifest.createdAt, expiresAt: candidateManifest.expiresAt };
  const locatorBytes = encode(canonical(locator));
  const signedLocator = release.makeEnvelope(locatorBytes, 'p2p-offramp/release-locator/v1\n');
  responses.set(updateHost + ' /locator.json', locatorBytes);
  responses.set(updateHost + ' /locator-signature.json',
    encode(JSON.stringify({ keyId: signedLocator.keyId, alg: signedLocator.alg, signature: signedLocator.signature })));

  browser = await chromium.launch({ executablePath: resolveChromiumPath(), args: ['--no-sandbox', '--no-proxy-server',
    `--ignore-certificate-errors-spki-list=${spki}`, '--host-resolver-rules=MAP *.localhost 127.0.0.1'] });
  const context = await browser.newContext({ serviceWorkers: 'block' }), errors = [];
  // While armed, the destination navigation request is held until another source-origin document reads the floor.
  let peer, holdNavigation = false, floorAtNavigation;
  // The navigating document cannot be evaluated while its request is held, so it reports its decision on the console.
  const reportPrefix = 'LOCAL update navigation ', navigationReports = [];
  await context.route('**/*', async route => {
    const request = route.request(), u = new URL(request.url());
    if (request.method() === 'GET' && origins.includes(u.origin) && !u.search && !u.hash &&
      responses.has(u.hostname + ' ' + u.pathname)) {
      if (holdNavigation && request.isNavigationRequest() && u.origin === candidateOrigin) {
        holdNavigation = false; floorAtNavigation = await peer.evaluate(() => window.updateFixture.floor());
      }
      return route.continue();
    }
    unexpected++; return route.abort();
  });
  await context.routeWebSocket('**/*', socket => { unexpected++; socket.close(); });
  async function open() {
    const page = await context.newPage(); page.setDefaultTimeout(60_000);
    page.on('pageerror', error => errors.push(String(error)));
    page.on('console', message => {
      if (message.type() === 'error') errors.push('console: ' + message.text());
      if (message.type() === 'info' && message.text().startsWith(reportPrefix)) {
        navigationReports.push(JSON.parse(message.text().slice(reportPrefix.length)));
      }
    });
    await page.goto(sourceOrigin); await page.waitForFunction(() => !!window.updateFixture); return page;
  }
  const page = await open(), snap = p => p.evaluate(() => window.updateFixture.snapshot());
  const tls = await page.evaluate(() => ({ protocol: location.protocol, secure: isSecureContext }));
  assert.deepEqual(tls, { protocol: 'https:', secure: true });
  // Each accept is correlated with its own result: wait for the result count to move past the pre-click count.
  const click = async () => {
    const before = (await snap(page)).accepts; await page.locator('#update-accept').click();
    await page.waitForFunction(count => window.updateFixture.snapshot().accepts > count, before);
    const after = await snap(page); assert.equal(after.accepts, before + 1); return after.lastAccept;
  };
  assert.equal((await snap(page)).metrics.defaultFetches, 0);
  assert.equal((await page.evaluate(() => window.updateFixture.strictCheck())).reason, 'POLICY_BLOCKED');
  assert.equal((await snap(page)).metrics.strictFetches, 0);
  assert.equal(await page.evaluate(() => window.updateFixture.check()), 'candidate', JSON.stringify(await snap(page)));
  assert.equal((await click()).error.code, 'BACKUP_REQUIRED');
  assert.equal(await page.evaluate(() => window.updateFixture.floor()), null);
  const profileId = await page.evaluate(pass => window.updateFixture.create(pass), pass);
  const sourceFile = await page.evaluate(() => window.updateFixture.export());
  // An unlocked profile and an unchecked export are not a verified backup of the current profile.
  assert.equal((await click()).error.code, 'BACKUP_REQUIRED');
  assert.equal(await page.evaluate(() => window.updateFixture.floor()), null);
  const verified = await page.evaluate(({ bytes, pass }) => window.updateFixture.verify(bytes, pass), { bytes: sourceFile, pass });
  assert.equal(verified.profileId, profileId); assert.equal(verified.revision, 0);

  peer = await open();
  assert.equal(await page.evaluate(() => window.updateFixture.casRead()), null);
  const race = await Promise.all([page, peer].map((p, i) =>
    p.evaluate(({ expected, sequence }) => window.updateFixture.cas(expected, sequence), { expected: null, sequence: 3 + i })));
  assert.equal(race.filter(x => x === 'written').length, 1); assert.equal(race.filter(x => x === 'conflict').length, 1);
  const casWinner = await page.evaluate(() => window.updateFixture.casRead());
  assert.equal(await peer.evaluate(value => window.updateFixture.cas(value, value.sequence), casWinner), 'same');
  await peer.evaluate(() => window.updateFixture.corruptCas());
  await assert.rejects(page.evaluate(() => window.updateFixture.casRead()), /STORAGE_UNAVAILABLE/);
  await assert.rejects(peer.evaluate(() => window.updateFixture.cas(null, 10)), /STORAGE_UNAVAILABLE/);
  assert.equal(await page.evaluate(() => window.updateFixture.floor()), null);
  const encrypted = async (p, id) => p.evaluate(id => new Promise((done, bad) => {
    const req = indexedDB.open('p2p-offramp-vault', 1);
    req.onupgradeneeded = () => { req.transaction?.abort(); bad(Error('MISSING_DATABASE')); };
    req.onerror = () => bad(Error('DB'));
    req.onsuccess = () => {
      const db = req.result, tx = db.transaction('vaults', 'readonly'), get = tx.objectStore('vaults').get(id);
      get.onsuccess = () => done(get.result ?? null); tx.oncomplete = () => db.close();
    };
  }), id);
  const originalRow = await encrypted(peer, profileId);
  assert.equal(originalRow.profileId, profileId); assert.ok(!JSON.stringify(originalRow).includes(pass));

  // Each fault is refused for its own reason: tampered asset bytes, a corrupted signature, a foreign signing key.
  const tampering = [['asset', 'ASSET_MISMATCH'], ['signature', 'SIGNATURE_INVALID'], ['key', 'KEY_UNTRUSTED']];
  for (const [fault, reason] of tampering) {
    faults.add(fault);
    assert.equal(await page.evaluate(() => window.updateFixture.check()), 'untrusted', fault);
    assert.equal((await snap(page)).lastReason, reason, fault);
    faults.delete(fault);
    assert.equal(await page.evaluate(() => window.updateFixture.floor()), null);
  }
  assert.equal(await page.evaluate(() => window.updateFixture.check()), 'candidate');
  await page.evaluate(() => window.updateFixture.startWallet());
  await page.waitForFunction(() => window.updateFixture.snapshot().metrics.walletPending === 1);
  assert.equal((await click()).error.code, 'BUSY');
  await page.evaluate(() => window.updateFixture.cancelWallet());
  assert.equal((await snap(page)).metrics.walletPending, 1);
  assert.equal((await click()).error.code, 'BUSY');
  assert.equal(await page.evaluate(() => window.updateFixture.floor()), null);
  await page.evaluate(() => window.updateFixture.finishWallet());
  assert.equal((await snap(page)).metrics.walletOutcome, 'CANCELLED');
  assert.equal((await snap(page)).metrics.opens, 0); assert.equal((await snap(page)).metrics.nativeAdvance, 'none');
  // Before the accept, the source holds an unlocked profile and a connected adapter with its provider listeners.
  const beforeAccept = await snap(page);
  assert.deepEqual(beforeAccept.wallet, { session: true, listeners: 3 });
  assert.equal(beforeAccept.metrics.walletDisconnects, 0);
  assert.equal(beforeAccept.state, 'unlocked'); assert.equal(beforeAccept.profileId, profileId);

  await page.evaluate(() => window.updateFixture.armNavigationProbe());
  holdNavigation = true; const navigation = page.waitForURL(candidateOrigin + '/');
  await page.locator('#update-accept').click();
  await navigation.catch(async error => {
    const { metrics } = await snap(page);
    throw Error('destination navigation not requested: ' + JSON.stringify(metrics), { cause: error });
  });
  assert.equal(holdNavigation, false, 'the destination navigation request was observed');
  // The only location.assign follows a committed native advance and an independent read created at the
  // openVerifiedDestination call, so the floor was committed before navigation was requested.
  assert.equal(navigationReports.length, 1); const [decision] = navigationReports;
  assert.equal(decision.opens, 1); assert.equal(decision.nativeAdvance, 'written');
  assert.equal(decision.navigation, 'assigned', 'native floor committed before navigation was requested');
  // When navigation was requested, the source document had disconnected its adapter and locked its profile.
  assert.equal(decision.walletDisconnects, 1); assert.equal(decision.walletPending, 0);
  assert.deepEqual(decision.source, { session: false, listeners: 0, state: 'locked', profileId: null },
    'source wallet disconnected and profile locked before navigation');
  assert.deepEqual(floorAtNavigation, { v: 1, channel: 'fixture-beta', keyId: release.keyId, sequence: 2,
    manifestSha256: sha(candidateBytes) }, 'the floor is visible to another source-origin document before the ' +
    'destination document is served');
  await page.waitForFunction(() => !!window.updateFixture);
  const destinationSnapshot = await snap(page);
  assert.equal(destinationSnapshot.state, 'locked'); assert.equal(destinationSnapshot.profileId, null);
  assert.equal(destinationSnapshot.metrics.walletCalls.length, 0); assert.equal(destinationSnapshot.installedSequence, 2);
  const accepted = await peer.evaluate(() => window.updateFixture.floor());
  assert.equal(accepted.sequence, 2); assert.equal(accepted.manifestSha256, sha(candidateBytes));
  // The accepted write touched only its own namespace: the malformed foreign-namespace row is retained unchanged.
  const rows = new Map(await peer.evaluate(() => window.updateFixture.acceptedRows()));
  assert.deepEqual([...rows.keys()].sort(), ['fixture-beta\n' + release.keyId, 'fixture-cas\n' + release.keyId]);
  assert.deepEqual(rows.get('fixture-cas\n' + release.keyId), { v: 99, publicFixture: 'malformed' });
  await assert.rejects(peer.evaluate(() => window.updateFixture.casRead()), /STORAGE_UNAVAILABLE/);
  assert.equal(await page.evaluate(() => window.updateFixture.floor()), null, 'destination origin has its own empty floor');

  assert.equal((await page.evaluate(() => window.updateFixture.profiles())).profileIds.length, 0);
  assert.equal(await page.evaluate(({ bytes, next }) => window.updateFixture.restore(bytes, 'wrong structured passphrase', next),
    { bytes: sourceFile, next: nextPass }), 'AUTHENTICATION_FAILED');
  const restored = await page.evaluate(({ bytes, pass, next }) => window.updateFixture.restore(bytes, pass, next),
    { bytes: sourceFile, pass, next: nextPass });
  assert.notEqual(restored.newProfileId, profileId);
  assert.equal(await page.evaluate(({ id, pass }) => window.updateFixture.unlock(id, pass),
    { id: restored.newProfileId, pass: nextPass }), 'unlocked');
  // The source file authenticates its own profile only; it is never backup proof for the restored destination.
  assert.equal(await page.evaluate(({ bytes, pass }) => window.updateFixture.verify(bytes, pass),
    { bytes: sourceFile, pass }), 'CONFLICT');
  const destinationFile = await page.evaluate(() => window.updateFixture.export());
  const destinationReceipt = await page.evaluate(({ bytes, pass }) => window.updateFixture.verify(bytes, pass),
    { bytes: destinationFile, pass: nextPass });
  assert.equal(destinationReceipt.profileId, restored.newProfileId); assert.equal(destinationReceipt.revision, 0);
  const destinationRow = await encrypted(page, restored.newProfileId);
  assert.notEqual(destinationRow.keyId, originalRow.keyId);
  assert.notEqual(destinationRow.snapshot.ciphertext, originalRow.snapshot.ciphertext);
  assert.deepEqual(await encrypted(peer, profileId), originalRow); assert.equal(await encrypted(page, profileId), null);

  assert.ok(requests.every(req => !req.query && req.method === 'GET')); assert.equal(unexpected, 0); assert.deepEqual(errors, []);
  await page.evaluate(() => window.updateFixture.close()); await peer.evaluate(() => window.updateFixture.close());
  const hosts = [...new Set(requests.map(req => req.host))].sort();
  assert.deepEqual(hosts, [candidateHost, sourceHost, updateHost].sort());
  console.log(JSON.stringify({ fixture: 'local-supported-asset-update', browser: browser.version(), actualHTTPS: true,
    certificate: 'ephemeral-local-SPKI-only', compiledEphemeralReleaseKey: true, strictFixtureTypecheck: true, actualG05: true,
    defaultNullNoFetch: true, strictDirectNoFetch: true, completeAssetAndLocatorVerification: true, tamperRefused: true,
    actualAcceptedIndexedDB: true, atomicTwoDocumentCAS: true, corruptFloorNoReset: true, foreignNamespacePreserved: true,
    currentBackupRequired: true, runtimeSelectionLease: true, actualT34: true, heldActualAdapterProviderRefusedThroughAbort: true,
    acceptedFloorBeforeNavigation: true, sourceLockedAndDisconnectedBeforeNavigation: true, sourceSequence: 1,
    candidateSequence: 2, newOriginLocked: true,
    freshKeyExplicitRestore: true, sourceCiphertextPreserved: true, sourceFileNotDestinationBackupProof: true,
    httpsRequests: requests.length, externalRequests: unexpected, productionTrust: false, productionWalletIntegration: false,
    releaseEnabled: false }));
  await context.close();
} finally {
  // Nested so the temporary directory (ephemeral TLS private key and build) is removed even if a close throws.
  try { await browser?.close(); } finally {
    try { if (server) { server.closeAllConnections(); await new Promise(done => server.close(done)); } } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
}
