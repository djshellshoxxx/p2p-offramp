/** LOCAL compiled signed-asset update composition. The update controller, HTTP reader, accepted-floor store (behind
 * a recording forwarder), G05 broker, app services with their vault Worker and the EVM wallet adapter are actual
 * sources. Trust, address, certificate, direct-consent registry and the EIP-1193 provider are synthetic public
 * fixture data only. */
import { createAssetUpdateController, type UpdateCheck, type UpdateWalletLease } from '../../packages/security/src/release-update.ts';
import {
  IndexedDbAcceptedReleaseStore, acceptedRelease, type AcceptedRelease, type AcceptedReleaseStore,
} from '../../packages/security/src/release-update-store.ts';
import { UpdateHttpReader, type HttpFetchPort, type UpdateEndpoint } from '../../packages/security/src/release-update-http.ts';
import { verifyRelease, readUntrustedReleaseManifest } from '../../packages/security/src/release-manifest.ts';
import { SessionTransportPolicy, type TrustedTransportRegistryCapability } from '../../packages/transport/index.ts';
import { parseStrictJsonBytes } from '../../packages/schemas/index.ts';
import { startAppServices } from '../../apps/web/src/app-services.ts';
import { RegistryService } from '../../packages/domain/index.ts';
import { EvmWalletAdapter, type Eip1193Provider } from '../../packages/wallet/src/evm-adapter.ts';

declare const __UPDATE_LOCAL_KEY__: JsonWebKey;
declare const __UPDATE_LOCAL_KEY_ID__: string;
declare const __UPDATE_LOCAL_GATEWAY__: string;
declare const __UPDATE_LOCAL_LOCATOR_ORIGIN__: string;
const key = __UPDATE_LOCAL_KEY__, keyId = __UPDATE_LOCAL_KEY_ID__, gateway = __UPDATE_LOCAL_GATEWAY__;
const locatorOrigin = __UPDATE_LOCAL_LOCATOR_ORIGIN__, channel = 'fixture-beta';
const fail = (code: string): never => { throw Error(code); };

const metrics = { fetches: 0, defaultFetches: 0, strictFetches: 0, opens: 0, walletPending: 0, walletDisconnects: 0,
  walletCalls: [] as string[], walletOutcome: 'none', nativeAdvance: 'none', navigation: 'none' };
const endpoints = new Map<string, string>();
const register = (url: string): UpdateEndpoint => {
  for (const [endpointId, known] of endpoints) if (known === url) return { endpointId, url };
  const endpointId = 'update-' + endpoints.size;
  endpoints.set(endpointId, url); return { endpointId, url };
};
let ownerCurrent = true, gesture = false, exclusive = false;
const invalidations = new Set<() => void>();
// Synthetic direct-consent registry for the exact registered loopback endpoints only. It grants read and nothing else.
const evidence = () => ({ channel: 'update', coverage: 'direct', adapterId: 'local-direct',
  expiresAt: Math.ceil(performance.now() + 60_000) });
const registry: TrustedTransportRegistryCapability = {
  inspect: evidence, subscribeInvalidation: () => () => {},
  capture(request, owner) {
    const url = endpoints.get(request.endpointId);
    if (!url || request.channel !== 'update' || request.method !== 'read') return null;
    return { owner, current: who => who === owner && ownerCurrent,
      snapshot: () => ({ version: 1, request, endpoint: { id: request.endpointId, channel: 'update', url,
        adapterId: 'local-direct', methods: ['read'] }, evidence: evidence(), directConsent: true }),
      subscribeInvalidation: () => () => {}, dispose() {} };
  },
};
const transport = new SessionTransportPolicy({ trustedRegistry: registry });
const nativeFetch: HttpFetchPort = (url, init) => { metrics.fetches++; return fetch(url, init); };
const reader = new UpdateHttpReader(transport, nativeFetch);
const read = (path: string, maximum: number) => reader.read(register(new URL(path, location.origin).href), maximum,
  new AbortController().signal, () => { if (!ownerCurrent) fail('CANCELLED'); });

// No compiled trust: the controller must answer without reading any other option or fetching anything.
const nullController = createAssetUpdateController({ trust: null, get source(): never { return fail('DEFAULT_SOURCE_READ'); } });
const beforeDefault = metrics.fetches;
if ((await nullController.checkForUpdate()).kind !== 'untrusted' || metrics.fetches !== beforeDefault) fail('DEFAULT_NETWORK');
metrics.defaultFetches = metrics.fetches - beforeDefault;

// The running origin proves its own installed release over actual HTTPS before any app service starts.
const rawManifest = await read('/installed-release.json', 1_048_576), index = readUntrustedReleaseManifest(rawManifest);
const manifestIndex = index.ok ? index.value : fail(index.error.code);
const initialAssets: { path: string; bytes: Uint8Array }[] = [];
for (const asset of manifestIndex.assets) initialAssets.push({ path: asset.path, bytes: await read('/' + asset.path, asset.bytes) });
const initialEnvelope = parseStrictJsonBytes(await read('/installed-signature.json', 4096), 4096);
const installedResult = await verifyRelease(rawManifest, initialEnvelope, [key], 0, { channel, assets: initialAssets });
const installed = installedResult.ok && installedResult.value.keyId === keyId ? installedResult.value : fail('INSTALLED_UNTRUSTED');
const walletRegistryBytes = initialAssets.find(asset => asset.path === 'wallet-registry.json')?.bytes ?? fail('WALLET_REGISTRY');
const walletRegistry = new RegistryService();
const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(walletRegistryBytes))),
  byte => byte.toString(16).padStart(2, '0')).join('');
if (!(await walletRegistry.load(walletRegistryBytes, digest)).ok) fail('WALLET_REGISTRY');
for (const asset of initialAssets) asset.bytes.fill(0);

const started = await startAppServices();
const services = started.ok ? started.value : fail(started.error.code);
const seller = '0x' + '11'.repeat(20), buyer = '0x' + '33'.repeat(20), escrow = '0x' + '22'.repeat(20);
let finishProvider: (() => void) | undefined, walletAbort: AbortController | undefined, walletTask: Promise<void> | undefined;
const providerListeners = new Map<string, Set<(...args: unknown[]) => void>>();
// A held synthetic provider: the typed-data prompt stays pending until the harness releases it, then refuses.
const provider: Eip1193Provider = {
  on(event, listener) {
    const listeners = providerListeners.get(event) ?? new Set(); listeners.add(listener); providerListeners.set(event, listeners);
  },
  removeListener(event, listener) { providerListeners.get(event)?.delete(listener); },
  async request({ method }) {
    if (exclusive) fail('BUSY');
    metrics.walletPending++; metrics.walletCalls.push(method);
    try {
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [seller];
      if (method === 'eth_chainId') return '0x7a69';
      if (method === 'eth_signTypedData_v4') {
        await new Promise<void>(done => { finishProvider = done; });
        throw Object.assign(Error('Synthetic user refusal.'), { code: 4001 });
      }
      return fail('UNSUPPORTED');
    } finally { metrics.walletPending--; }
  },
};
const adapter = new EvmWalletAdapter(provider, 'local-held-provider', walletRegistry);
/** The actual adapter's session and the provider event listeners it still holds in this document. */
const walletState = () => ({ session: adapter.inspect() !== null,
  listeners: [...providerListeners.values()].reduce((count, listeners) => count + listeners.size, 0) });
const destination = (cid: string) => {
  const base = new URL(gateway); return `https://${cid}.${base.hostname}${base.port ? ':' + base.port : ''}/`;
};
const source = {
  locator: register(locatorOrigin + '/locator.json'), locatorEnvelope: register(locatorOrigin + '/locator-signature.json'),
  destination,
  resolve(cid: string, kind: 'manifest' | 'manifest-envelope' | 'asset', path?: string) {
    const name = kind === 'manifest' ? 'release.json' : kind === 'manifest-envelope' ? 'release-signature.json'
      : path ?? fail('ASSET_PATH');
    return register(new URL(name, destination(cid)).href);
  },
};
const nativeStore = new IndexedDbAcceptedReleaseStore(channel, keyId);
let nativeWritten: AcceptedRelease | undefined, probe: IDBDatabase | undefined;
// The controller receives the native result unchanged. Native advance resolves 'written' only on a strict-durability
// complete event, and only that committed floor is recorded for the destination check below.
const store: AcceptedReleaseStore = {
  read: signal => nativeStore.read(signal),
  async advance(expected, next, signal, current) {
    const result = await nativeStore.advance(expected, next, signal, current);
    metrics.nativeAdvance = result; if (result === 'written') nativeWritten = next;
    return result;
  },
  close: () => nativeStore.close(),
};
// The wallet lease refuses while the actual adapter's provider request is still pending, including after abort.
const walletQuiescence = { acquire(): UpdateWalletLease | null {
  if (metrics.walletPending || exclusive) return null;
  exclusive = true; let alive = true;
  return { current: () => alive && exclusive && metrics.walletPending === 0,
    async disconnect(signal) {
      if (signal.aborted || metrics.walletPending) fail('BUSY');
      await adapter.disconnect(); metrics.walletDisconnects++;
    },
    release() { alive = false; exclusive = false; } };
} };
const controller = createAssetUpdateController({
  trust: { keyId, key, channel, storageSchema: 1, gateway,
    current: { sequence: installed.manifest.sequence, manifestSha256: installed.manifestSha256 } },
  source, transport, fetch: nativeFetch, acceptedStore: store,
  owner: { current: () => ownerCurrent,
    subscribeInvalidation(listener) { invalidations.add(listener); return () => { invalidations.delete(listener); }; },
    isUserGesture() { const yes = gesture; gesture = false; return yes; } },
  // The app runtime's opaque selection lease: a fresh Worker backup recheck and exactly one own acknowledged lock.
  backup: { capture: services.captureBackupSelection },
  walletQuiescence,
  // Navigates only after the native store committed this floor and a read-only transaction, created now on an
  // independent connection, returns it. That transaction sees every write issued before this call and none after.
  // The source wallet and profile are captured when the controller requests navigation and reported with the decision.
  navigation: { openVerifiedDestination(url) {
    metrics.opens++; const expected = nativeWritten;
    const source = { ...walletState(), state: services.current.state, profileId: services.profileId };
    if (!expected || !probe) { metrics.navigation = 'FLOOR_NOT_WRITTEN'; return; }
    const tx = probe.transaction('accepted', 'readonly'), get = tx.objectStore('accepted').get(channel + '\n' + keyId);
    tx.oncomplete = () => {
      let row: AcceptedRelease | null = null;
      try { row = acceptedRelease(get.result ?? null, channel, keyId); } catch { /* malformed: refused below */ }
      if (!row || row.sequence !== expected.sequence || row.manifestSha256 !== expected.manifestSha256) {
        metrics.navigation = 'FLOOR_NOT_DURABLE'; return;
      }
      metrics.navigation = 'assigned';
      console.info('LOCAL update navigation ' + JSON.stringify({ ...metrics, source }));
      location.assign(url);
    };
    tx.onabort = () => { metrics.navigation = 'STORAGE_UNAVAILABLE'; };
  } },
});

let candidate: object | undefined, lastCheck: UpdateCheck | undefined;
const accepts: unknown[] = [];
const title = document.createElement('h1'); title.textContent = 'LOCAL supported signed-asset update';
const status = document.createElement('p'); status.id = 'update-status';
status.textContent = 'Ready; production trust and network are not configured.';
const warning = document.createElement('p');
warning.textContent = 'Compiled ephemeral key, local HTTPS certificate and synthetic direct-consent/wallet provider only. ' +
  'No production trust, private route, deployment, physical device or live-wallet integration qualification.';
const accept = document.createElement('button'); accept.id = 'update-accept'; accept.textContent = 'Confirm reviewed origin transition';
accept.onclick = event => {
  gesture = event.isTrusted && navigator.userActivation.isActive;
  void controller.acceptUpdate(candidate).then(result => {
    accepts.push(result); status.textContent = result.ok ? 'Transition requested.' : result.error.code;
  });
};
document.body.append(title, warning, accept, status);
const casStore = new IndexedDbAcceptedReleaseStore('fixture-cas', keyId);
const signal = () => new AbortController().signal;
/** Public synthetic floor rows of this origin, read through an independent read-only connection. */
const acceptedRows = () => new Promise<[string, unknown][]>((done, bad) => {
  const request = indexedDB.open('p2p-offramp-accepted-releases', 1);
  request.onupgradeneeded = () => { request.transaction?.abort(); bad(Error('MISSING_DATABASE')); };
  request.onerror = () => bad(Error('STORAGE_UNAVAILABLE'));
  request.onsuccess = () => {
    const db = request.result, tx = db.transaction('accepted', 'readonly'), rows: [string, unknown][] = [];
    const cursor = tx.objectStore('accepted').openCursor();
    cursor.onsuccess = () => { const at = cursor.result; if (at) { rows.push([String(at.key), at.value]); at.continue(); } };
    tx.oncomplete = () => { db.close(); done(rows); };
    tx.onabort = tx.onerror = () => { db.close(); bad(Error('STORAGE_UNAVAILABLE')); };
  };
});

Object.assign(window, { updateFixture: {
  snapshot: () => ({ metrics: structuredClone(metrics), lastCheck: lastCheck?.kind ?? null,
    lastReason: lastCheck && 'reason' in lastCheck ? lastCheck.reason : null, accepts: accepts.length,
    lastAccept: accepts.at(-1) ?? null, profileId: services.profileId, state: services.current.state,
    wallet: walletState(), installedSequence: installed.manifest.sequence }),
  async check() {
    lastCheck = await controller.checkForUpdate();
    candidate = lastCheck.kind === 'candidate' ? lastCheck.candidate : undefined;
    status.textContent = lastCheck.kind === 'candidate' ? 'Candidate reviewed.' : lastCheck.kind;
    return lastCheck.kind;
  },
  async strictCheck() {
    transport.setMode('strict'); const before = metrics.fetches;
    const result = await controller.checkForUpdate();
    metrics.strictFetches = metrics.fetches - before; transport.setMode('ordinary'); return result;
  },
  async create(pass: string) {
    const result = await services.create(pass); return result.ok ? result.value.profileId : fail(result.error.code);
  },
  async unlock(profileId: string, pass: string) {
    const result = await services.unlock(profileId, pass); return result.ok ? 'unlocked' : result.error.code;
  },
  async export() {
    const result = await services.exportEncrypted(services.profileId ?? fail('LOCKED'));
    return result.ok ? Array.from(result.value.bytes) : fail(result.error.code);
  },
  async verify(bytes: number[], pass: string) {
    const result = await services.verifyBackup(new Uint8Array(bytes), pass); return result.ok ? result.value : result.error.code;
  },
  async restore(bytes: number[], pass: string, next: string) {
    const result = await services.restore(new Uint8Array(bytes), pass, next); return result.ok ? result.value : result.error.code;
  },
  async profiles() { const result = await services.listProfiles(); return result.ok ? result.value : fail(result.error.code); },
  floor: () => store.read(signal()),
  casRead: () => casStore.read(signal()),
  cas: (expected: AcceptedRelease | null, sequence: number) => casStore.advance(expected, { v: 1, channel: 'fixture-cas', keyId,
    sequence, manifestSha256: String(sequence).padStart(64, '0') }, signal(), () => {}),
  acceptedRows,
  /** Opens the independent connection the destination check reads through; the floor database must already exist. */
  armNavigationProbe: () => new Promise<void>((done, bad) => {
    const request = indexedDB.open('p2p-offramp-accepted-releases', 1);
    request.onupgradeneeded = () => { request.transaction?.abort(); bad(Error('MISSING_DATABASE')); };
    request.onerror = () => bad(Error('STORAGE_UNAVAILABLE'));
    request.onsuccess = () => { probe?.close(); probe = request.result; done(); };
  }),
  corruptCas: () => new Promise<void>((done, bad) => {
    const request = indexedDB.open('p2p-offramp-accepted-releases', 1);
    request.onerror = () => bad(Error('STORAGE_UNAVAILABLE'));
    request.onsuccess = () => {
      const db = request.result, tx = db.transaction('accepted', 'readwrite');
      tx.objectStore('accepted').put({ v: 99, publicFixture: 'malformed' }, 'fixture-cas\n' + keyId);
      tx.oncomplete = () => { db.close(); done(); };
      tx.onabort = () => { db.close(); bad(Error('STORAGE_UNAVAILABLE')); };
    };
  }),
  async startWallet() {
    const connected = await adapter.connect('local-evm');
    const session = connected.ok ? connected.value : fail(connected.error.code);
    walletAbort = new AbortController();
    walletTask = adapter.signTerms(session, { chainId: '31337', verifyingContract: escrow }, { orderId: 'a'.repeat(64),
      revision: '1', networkId: 'local-evm', deploymentId: 'escrow-fixture', seller, buyer, assetKind: 'native',
      asset: '0x' + '0'.repeat(40), amountBaseUnits: '1', privateAgreementHash: 'b'.repeat(64), capabilitiesHash: 'c'.repeat(64),
      sellerNonce: 'd'.repeat(64), acceptBeforeSeconds: '1700000000', escrowExpirySeconds: '1700086400' }, 'seller', walletAbort.signal)
      .then(result => { metrics.walletOutcome = result.ok ? 'UNEXPECTED' : result.error.code; });
  },
  cancelWallet() { walletAbort?.abort(); },
  async finishWallet() { finishProvider?.(); await walletTask; },
  async close() {
    ownerCurrent = false; for (const listener of [...invalidations]) listener();
    finishProvider?.(); await walletTask; await controller.dispose(); await nullController.dispose();
    casStore.close(); probe?.close(); adapter.dispose(); transport.dispose(); await services.dispose();
  },
} });
