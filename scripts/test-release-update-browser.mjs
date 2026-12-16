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
const requests = [], modules = new Set(), responses = new Map(), served = new Set();
const pass = 'T66 owned source synthetic passphrase', nextPass = 'T66 fresh destination synthetic passphrase';
const casRounds = 5;
// Signed asset paths use the verifier's code-unit order, never a locale collation.
const byPath = ([a], [b]) => a < b ? -1 : a > b ? 1 : 0;
// While set, a fault replaces exact served responses (`host path` -> bytes); served replacements are recorded.
let browser, server, unexpected = 0, fault = new Map();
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
  let origins = [];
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
    const target = host + ' ' + url.pathname, bytes = fault.get(target) ?? record;
    if (fault.has(target)) served.add(target);
    res.setHeader('Content-Length', bytes.length); res.end(bytes);
  });
  await new Promise((done, bad) => { server.once('error', bad); server.listen(0, '127.0.0.1', done); });
  const port = server.address().port, sourceHost = RAW_CID + '.ipfs.localhost', updateHost = 'updates.localhost';
  const candidateHost = DAG_PB_CID + '.ipfs.localhost';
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
  const candidateBytes = encode(canonical(candidateManifest));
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
  const locatorBytes = encode(canonical(locator)), locatorDomain = 'p2p-offramp/release-locator/v1\n';
  const detached = ({ keyId, alg, signature }) => encode(JSON.stringify({ keyId, alg, signature }));
  const signedLocator = release.makeEnvelope(locatorBytes, locatorDomain);
  responses.set(updateHost + ' /locator.json', locatorBytes);
  responses.set(updateHost + ' /locator-signature.json', detached(signedLocator));

  // Each fault replaces exact served responses and must be refused for its expected reason. Every signed candidate
  // asset, code (JS entry, vault Worker) and data (wallet registry, HTML, text) alike, is tampered alone by one bit at
  // an unchanged length. The manifest gets a corrupted signature and a foreign signing key. The signed locator gets
  // altered bytes under its original signature, a corrupted signature, a trusted signature under the manifest domain,
  // a foreign signing key, and, validly signed, each manifest binding (digest, channel, sequence, times) changed.
  const flipped = bytes => { const copy = new Uint8Array(bytes); copy[0] ^= 1; return copy; };
  const corrupt = ({ signature, ...rest }) =>
    ({ ...rest, signature: (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1) });
  const json = value => encode(JSON.stringify(value)), envelopeAt = candidateHost + ' /release-signature.json';
  const locatorAt = updateHost + ' /locator.json', locatorEnvelopeAt = updateHost + ' /locator-signature.json';
  const servedEnvelope = JSON.parse(new TextDecoder().decode(responses.get(envelopeAt)));
  const rebind = (field, value) => {
    const bytes = encode(canonical({ ...locator, [field]: value }));
    const signed = detached(release.makeEnvelope(bytes, locatorDomain));
    return [`locator binding ${field}`, { [locatorAt]: bytes, [locatorEnvelopeAt]: signed }, 'ASSET_MISMATCH'];
  };
  const tampering = [
    ...candidateManifest.assets.map(({ path }) =>
      ['asset ' + path, { [candidateHost + ' /' + path]: flipped(candidateAssets.get(path)) }, 'ASSET_MISMATCH']),
    ['manifest signature', { [envelopeAt]: json(corrupt(servedEnvelope)) }, 'SIGNATURE_INVALID'],
    ['manifest key', { [envelopeAt]: json(other.makeEnvelope(candidateBytes)) }, 'KEY_UNTRUSTED'],
    ['locator bytes', { [locatorAt]: encode(canonical({ ...locator, archiveSha256: 'e'.repeat(64) })) }, 'SIGNATURE_INVALID'],
    ['locator signature', { [locatorEnvelopeAt]: detached(corrupt(signedLocator)) }, 'SIGNATURE_INVALID'],
    ['locator domain', { [locatorEnvelopeAt]: detached(release.makeEnvelope(locatorBytes)) }, 'SIGNATURE_INVALID'],
    ['locator key', { [locatorEnvelopeAt]: detached(other.makeEnvelope(locatorBytes, locatorDomain)) }, 'KEY_UNTRUSTED'],
    rebind('manifestSha256', sha(sourceBytes)), rebind('channel', 'fixture-other'), rebind('sequence', 3),
    rebind('createdAt', locator.createdAt - 1), rebind('expiresAt', locator.expiresAt - 1),
  ];
  const faultsOf = kind => tampering.filter(([name]) => name.startsWith(kind + ' ')), assetFaults = faultsOf('asset');
  assert.equal(assetFaults.length, candidateManifest.assets.length);
  for (const path of ['update-fixture.js', workerAssets[0], 'wallet-registry.json']) {
    assert.ok(assetFaults.some(([name]) => name === 'asset ' + path), `tampered ${path}`);
  }

  browser = await chromium.launch({ executablePath: resolveChromiumPath(), args: ['--no-sandbox', '--no-proxy-server',
    `--ignore-certificate-errors-spki-list=${spki}`, '--host-resolver-rules=MAP *.localhost 127.0.0.1'] });
  const context = await browser.newContext({ serviceWorkers: 'block' }), errors = [];
  // While armed, the destination navigation request is held until another source-origin document reads the floor.
  let peer, holdNavigation = false, floorAtNavigation;
  // The navigating document cannot be evaluated while its request is held, so it reports its decision and every
  // acceptUpdate result on the console.
  const reportPrefix = 'LOCAL update navigation ', navigationReports = [];
  const acceptPrefix = 'LOCAL update accept ', acceptReports = [];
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
      if (message.type() === 'info' && message.text().startsWith(acceptPrefix)) {
        acceptReports.push(JSON.parse(message.text().slice(acceptPrefix.length)));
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
  // Each round both documents compare-and-set from the same expected row while one read/write transaction holds the
  // floor store, and the round is released only after each document has queued its own transaction. Both then run
  // against the same committed state: exactly one writes and the other conflicts. A read and a write in separate
  // transactions would let both reads see the expected row, so both would write.
  let casWinner = null;
  for (let round = 0; round < casRounds; round++) {
    assert.deepEqual(await page.evaluate(() => window.updateFixture.casRead()), casWinner);
    await page.evaluate(() => window.updateFixture.holdFloor());
    const documents = [page, peer];
    const transactions = p => p.evaluate(() => window.updateFixture.snapshot().metrics.casTransactions);
    const queued = await Promise.all(documents.map(transactions));
    const racing = documents.map((p, i) => p.evaluate(({ expected, sequence }) => window.updateFixture.cas(expected, sequence),
      { expected: casWinner, sequence: 3 + 2 * round + i }));
    await Promise.all(documents.map((p, i) =>
      p.waitForFunction(count => window.updateFixture.snapshot().metrics.casTransactions > count, queued[i])));
    await page.evaluate(() => window.updateFixture.releaseFloor());
    const race = await Promise.all(racing);
    assert.deepEqual([...race].sort(), ['conflict', 'written'], `CAS round ${round}: ${race}`);
    casWinner = await page.evaluate(() => window.updateFixture.casRead());
    assert.equal(casWinner.sequence, 3 + 2 * round + race.indexOf('written'));
    assert.deepEqual(await peer.evaluate(() => window.updateFixture.casRead()), casWinner);
  }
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

  // Each fault (see `tampering`) is actually served and refused for its expected reason; the floor stays empty.
  for (const [name, replacements, reason] of tampering) {
    fault = new Map(Object.entries(replacements)); served.clear();
    assert.equal(await page.evaluate(() => window.updateFixture.check()), 'untrusted', name);
    assert.equal((await snap(page)).lastReason, reason, name);
    assert.deepEqual([...served].sort(), [...fault.keys()].sort(), `${name} served`);
    fault = new Map();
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
  // When navigation was requested, the source document had disconnected its adapter and its profile was locked: the
  // actual vault Worker had replied to exactly one lock command (its own reply, recorded before the runtime saw it)
  // and the controller's captured selection lease was still current in its locked phase.
  assert.equal(decision.walletDisconnects, 1); assert.equal(decision.walletPending, 0);
  assert.deepEqual(decision.source, { session: false, listeners: 0, state: 'locked', profileId: null,
    selectionCurrent: true, workerLocks: [{ ok: true, state: 'locked' }] },
    'source wallet disconnected and Worker-acknowledged lock before navigation');
  // The accept itself succeeded after requesting navigation: its final owner, backup and wallet lease checks passed.
  assert.deepEqual(acceptReports.map(result => result.ok ? 'ok' : result.error.code),
    ['BACKUP_REQUIRED', 'BACKUP_REQUIRED', 'BUSY', 'BUSY', 'ok']);
  assert.deepEqual(acceptReports.at(-1), { ok: true, value: { destination: candidateOrigin + '/', acceptedSequence: 2,
    releaseEnabled: false } });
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
    assetTamperRefusals: assetFaults.length, manifestTamperRefusals: faultsOf('manifest').length,
    locatorTamperRefusals: faultsOf('locator').length,
    actualAcceptedIndexedDB: true, atomicTwoDocumentCAS: true, casRaceRounds: casRounds, corruptFloorNoReset: true,
    foreignNamespacePreserved: true, currentBackupRequired: true, runtimeSelectionLease: true, actualT34: true,
    heldActualAdapterProviderRefusedThroughAbort: true, acceptedFloorBeforeNavigation: true,
    sourceLockedAndDisconnectedBeforeNavigation: true, workerAcknowledgedLockBeforeNavigation: true, acceptResultOk: true,
    sourceSequence: 1, candidateSequence: 2, newOriginLocked: true,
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
