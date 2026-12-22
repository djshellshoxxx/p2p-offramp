import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, posix, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { isOptionalPackagePath } from '../../../scripts/lib/optional-packages.mjs';
import { buildLocalnetContentPolicy, buildSolanaLocalnetContentPolicy, buildOfflineContentPolicy } from '../../../packages/security/src/content-policy.ts';
import { inspectApplicationSource, inspectArtifactFiles, safeArtifactPath } from './artifact-policy.mjs';
import { QR_DECODER_ENTRY, QR_DECODER_GRAPH, assertQrDecoderModule, assertNotQrDecoderModule, qrDecoderGraph } from './qr-build-policy.mjs';

const escapeAttribute = value => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const ALLOWED_VIRTUAL_MODULE_IDS = new Set([
  '\0vite/preload-helper.js',
  '\0vite/modulepreload-polyfill.js',
  '\0vite/dynamic-import-helper.js',
  '\0vite/wasm-helper.js',
  '\0rolldown/runtime.js',
  'vite/modulepreload-polyfill',
  'vite/preload-helper',
  'rolldown:runtime',
]);
const hasUnsafePathSyntax = value => /[\u0000-\u001f\u007f?#%]/.test(value);
const caseInsensitive = pattern => new RegExp(pattern.source, 'i');
function splitDrivePrefix(posixPath) {
  const match = /^([A-Za-z]:)(\/.*)$/.exec(posixPath);
  if (match) return { drive: match[1].toUpperCase(), path: match[2] };
  return { drive: '', path: posixPath };
}
function toSplitPosix(value) {
  const slash = value.replaceAll('\\', '/');
  if (/^[A-Za-z]:(?:$|[^/])/.test(slash)) throw new Error('NON_CORE_MODULE');
  const split = splitDrivePrefix(slash);
  if (split.drive) return { drive: split.drive, path: posix.normalize(split.path) };
  const resolvedSlash = resolve(value).replaceAll('\\', '/');
  const resolvedSplit = splitDrivePrefix(resolvedSlash);
  return { drive: resolvedSplit.drive, path: posix.normalize(resolvedSplit.path) };
}
export function offlinePolicy(delivery) {
  return buildOfflineContentPolicy({ version: 1, releaseId: 'local-development', delivery });
}
/** Localnet build profile only: the offline policy with connect-src naming exactly the injected loopback relay origin. */
export function localnetPolicy(delivery, relayOrigin) {
  return buildLocalnetContentPolicy({ version: 1, releaseId: 'local-development', delivery, relayOrigin });
}
export function policyMarkup(policy) {
  return policy.meta.map(record => 'httpEquiv' in record
    ? `<meta http-equiv="${record.httpEquiv}" content="${escapeAttribute(record.content)}">`
    : `<meta name="${record.name}" content="${record.content}">`).join('\n    ');
}
/**
 * Module admission (A3). The localnet profile is the ONLY profile with exceptions: the reviewed EVM wallet modules,
 * chain-evm, relay (its WebSocket( token only in packages/relay/src/pool.ts), exchange, the three localnet facades, the
 * apps/web/src/localnet subtree and the @noble/{curves,hashes,ciphers} dependencies. Every other profile keeps the prior
 * rules and additionally refuses each localnet-only module, so a default/demo/testnet build that reached one fails.
 */
const LOCALNET_WALLET_MODULES = /^packages\/wallet\/src\/(?:discovery|evm-(?:adapter|terms|submit|escrow|payment-preflight|peer-acceptance|peer-envelope|peer-replay|peer-verifier|peer-port))\.ts$/;
const LOCALNET_ONLY_MODULES = [LOCALNET_WALLET_MODULES, /^packages\/(?:wallet|domain|chain-evm)\/localnet\.ts$/, /^packages\/(?:chain-evm|relay|exchange)\//, /^apps\/web\/src\/localnet\//];
const LOCALNET_DEPENDENCIES = /^node_modules\/@noble\/(?:curves|hashes|ciphers)\//;
export const LOCALNET_WEBSOCKET_MODULE = 'packages/relay/src/pool.ts';
const PERSONALIZATION_WORKER_MODULES = new Set(['packages/personalization/favorites.ts', 'packages/personalization/src/favorites.ts',
  'packages/personalization/templates.ts', 'packages/personalization/src/trade-draft-store.ts']);
/** Throws NON_CORE_MODULE / UNREVIEWED_DEPENDENCY for a repository-relative module path the profile does not admit. */
export function assertModuleAdmitted(path, localnet = false, solanaLocalnet = false, privateWorker = false) {
  if (typeof path !== 'string' || path.length === 0) throw new Error('NON_CORE_MODULE');
  // Optional packages have no document or private Worker exception in any profile.
  if (isOptionalPackagePath(path)) throw new Error('NON_CORE_MODULE');
  if (localnet && solanaLocalnet) throw new Error('LOCALNET_PROFILE_EXCLUSIVE');
  assertNotQrDecoderModule(path);
  if (hasUnsafePathSyntax(path) || path.includes('\\') || path.startsWith('/') || path.endsWith('/') || path.includes('//') || /^[a-zA-Z]:/.test(path)) {
    throw new Error('NON_CORE_MODULE');
  }
  const normalized = posix.normalize(path);
  assertNotQrDecoderModule(normalized);
  if (normalized !== path || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error('NON_CORE_MODULE');
  }
  // Exactly the reviewed favorites/templates facades and native consumers are Worker-only.
  // The broad package barrel and nested/look-alike paths never acquire this permission.
  if (/(?:^|\/)packages\/personalization(?:\/|$)/i.test(path) && (!privateWorker || !PERSONALIZATION_WORKER_MODULES.has(path))) throw new Error('NON_CORE_MODULE');
  if (/(?:^|\/)packages\/wallet\/src\/discovery/i.test(path) && !LOCALNET_WALLET_MODULES.test(path)) throw new Error('NON_CORE_MODULE');
  if (solanaLocalnet) {
    if (path.startsWith('../') || /(?:^|\/)(?:test|tests|fixtures)(?:\/|$)/i.test(path) ||
        /(?:^|\/)packages\/(?:extensions|chain-evm|relay|exchange|wallet)(?:\/|$)|(?:^|\/)(?:05_ADVANCED|06_)/i.test(path) ||
        /^apps\/web\/src\/localnet\//i.test(path)) throw new Error('NON_CORE_MODULE');
    if (/(?:^|\/)packages\/chain-solana\//i.test(path) && !/^packages\/chain-solana\//.test(path)) throw new Error('NON_CORE_MODULE');
    if (/^packages\/[^/]+\/localnet\.ts$/i.test(path) && path !== 'packages/chain-solana/localnet.ts') throw new Error('NON_CORE_MODULE');
    if (/^node_modules\//i.test(path) && !/^node_modules\/(?:react|react-dom|scheduler)\//.test(path) && !LOCALNET_DEPENDENCIES.test(path)) throw new Error(`UNREVIEWED_DEPENDENCY: ${path}`);
    return;
  }
  if (/^apps\/web\/src\/solana-localnet\//i.test(path)) throw new Error('NON_CORE_MODULE');
  if (localnet) {
    if (/^packages\/wallet\/src\/evm-/i.test(path) && !LOCALNET_WALLET_MODULES.test(path)) throw new Error('NON_CORE_MODULE');
    // chain-evm and relay are admitted only at their own top-level package roots, never as nested look-alike paths.
    const evmOrRelay = /(?:^|\/)packages\/(?:chain-evm|relay)(?:\/|$)/i.test(path) && !/^packages\/(?:chain-evm|relay)\//.test(path);
    if (path.startsWith('../') || /(?:^|\/)(?:test|tests|fixtures)(?:\/|$)/i.test(path) || evmOrRelay || /(?:^|\/)packages\/(?:extensions|chain-solana)(?:\/|$)|(?:^|\/)(?:05_ADVANCED|06_)/i.test(path)) throw new Error('NON_CORE_MODULE');
    if (/^packages\/[^/]+\/localnet\.ts$/i.test(path) && !LOCALNET_ONLY_MODULES[1].test(path)) throw new Error('NON_CORE_MODULE');
    if (/^node_modules\//i.test(path) && !/^node_modules\/(?:react|react-dom|scheduler)\//.test(path) && !LOCALNET_DEPENDENCIES.test(path)) throw new Error(`UNREVIEWED_DEPENDENCY: ${path}`);
    return;
  }
  if (LOCALNET_ONLY_MODULES.some(pattern => caseInsensitive(pattern).test(path))) throw new Error('NON_CORE_MODULE');
  if (/^packages\/wallet\/src\/evm-(?:execution|adapter|terms)\.ts$/i.test(path)) throw new Error('NON_CORE_MODULE');
  if (path.startsWith('../') || /(?:^|\/)(?:test|tests|fixtures)(?:\/|$)/i.test(path) || /(?:^|\/)packages\/(?:extensions|chain-evm|chain-solana|relay)(?:\/|$)|(?:^|\/)(?:05_ADVANCED|06_)/i.test(path)) throw new Error('NON_CORE_MODULE');
  if (/^node_modules\//i.test(path) && !/^node_modules\/(?:react|react-dom|scheduler)\//.test(path)) throw new Error(`UNREVIEWED_DEPENDENCY: ${path}`);
}
function localnetProfile(localnet) {
  if (localnet === null || localnet === undefined) return null;
  if (typeof localnet !== 'object' || Object.getPrototypeOf(localnet) !== Object.prototype || Object.keys(localnet).join() !== 'relayOrigin') throw new Error('LOCALNET_PROFILE_INVALID');
  return Object.freeze({ relayOrigin: localnet.relayOrigin });
}
/**
 * Runs for document and native Worker builds; records real bundler module graphs. `localnet` ({ relayOrigin }) is set
 * only by the library-only localnet build (apps/web/vite.config.ts createViteConfig); every other build omits it.
 */
export function staticBuildPlugin(repositoryRoot, delivery = 'meta', worker = false, localnet = null, solanaLocalnet = null) {
  const profile = localnetProfile(localnet);
  if (profile && solanaLocalnet) throw new Error('LOCALNET_PROFILE_EXCLUSIVE');
  if (solanaLocalnet !== null && (typeof solanaLocalnet !== 'object' || Object.getPrototypeOf(solanaLocalnet) !== Object.prototype || Object.keys(solanaLocalnet).join() !== 'rpcOrigin')) throw new Error('SOLANA_LOCALNET_PROFILE_INVALID');
  const solanaPolicy = level => buildSolanaLocalnetContentPolicy({ version: 1, releaseId: 'local-development', delivery: level, rpcOrigin: solanaLocalnet.rpcOrigin });
  const policy = solanaLocalnet ? solanaPolicy(delivery) : profile ? localnetPolicy(delivery, profile.relayOrigin) : offlinePolicy(delivery);
  let viteRoot = null;
  return {
    name: `p2p-offline-static-${worker ? 'worker' : 'document'}`,
    apply: 'build',
    enforce: 'post',
    configResolved(resolvedConfig) {
      if (typeof resolvedConfig?.root === 'string' && resolvedConfig.root.length > 0) {
        viteRoot = resolvedConfig.root;
      }
    },
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        if (!html.includes('<!-- OFFLINE_CONTENT_POLICY -->')) throw new Error('POLICY_PLACEHOLDER_MISSING');
        const protectedHtml = html.replace('<!-- OFFLINE_CONTENT_POLICY -->', policyMarkup(policy));
        if (delivery === 'meta' && protectedHtml.indexOf('http-equiv="Content-Security-Policy"') > protectedHtml.search(/<(?:script|link|img)\b/i)) throw new Error('POLICY_ORDER');
        return protectedHtml;
      },
    },
    async generateBundle(_options, bundle) {
      const modules = [];
      const admittedModulePaths = new Set();
      const rootResolved = resolve(repositoryRoot);
      const rootSplit = toSplitPosix(repositoryRoot);
      const viteRootSplit = viteRoot !== null
        ? toSplitPosix(viteRoot)
        : { drive: rootSplit.drive, path: posix.resolve(rootSplit.path, 'apps/web') };
      if (viteRootSplit.drive !== rootSplit.drive) throw new Error('NON_CORE_MODULE');
      const htmlEntryRel = posix.relative(rootSplit.path, posix.resolve(viteRootSplit.path, 'index.html'));
      const stripQuery = id => {
        const queryIndex = id.indexOf('?');
        return queryIndex >= 0 ? id.slice(0, queryIndex) : id;
      };
      const resolveModuleId = id => {
        if (typeof id !== 'string' || id.length === 0) throw new Error('NON_CORE_MODULE');
        if (isOptionalPackagePath(id)) throw new Error('NON_CORE_MODULE');
        if (ALLOWED_VIRTUAL_MODULE_IDS.has(id)) return { virtual: true };
        if (id.startsWith('\0')) throw new Error('NON_CORE_MODULE');
        const clean = stripQuery(id);
        const cleanIsAbs = isAbsolute(clean) || /^[A-Za-z]:[\\/]/.test(clean);
        if (hasUnsafePathSyntax(clean) || (sep === '/' && clean.includes('\\')) || !cleanIsAbs) {
          throw new Error('NON_CORE_MODULE');
        }
        const cleanSlash = clean.replaceAll('\\', '/');
        if (/^[A-Za-z]:(?:$|[^/])/.test(cleanSlash)) throw new Error('NON_CORE_MODULE');
        const cleanSplit = splitDrivePrefix(cleanSlash);
        if (cleanSplit.drive !== rootSplit.drive) throw new Error('NON_CORE_MODULE');
        const cleanPosix = posix.normalize(cleanSplit.path);
        if (cleanSplit.path !== cleanPosix) throw new Error('NON_CORE_MODULE');
        const path = posix.relative(rootSplit.path, cleanPosix);
        if (isOptionalPackagePath(path)) throw new Error('NON_CORE_MODULE');
        return { virtual: false, clean: `${cleanSplit.drive}${cleanPosix}`, path };
      };
      const repositoryPath = id => {
        try {
          const resolved = resolveModuleId(id);
          return resolved.virtual ? '' : resolved.path;
        } catch {
          return '';
        }
      };
      const qrDecoder = worker && [...this.getModuleIds()].some(id => repositoryPath(id) === QR_DECODER_ENTRY);
      if (qrDecoder && (profile !== null || solanaLocalnet !== null)) throw new Error('QR_DECODER_SCOPE');
      let realRootSplit = null;
      for (const id of this.getModuleIds()) {
        if (typeof id === 'string' && isOptionalPackagePath(id)) throw new Error('NON_CORE_MODULE');
        const info = this.getModuleInfo(id);
        if (!info || info.isExternal) throw new Error('EXTERNAL_MODULE');
        const resolved = resolveModuleId(id);
        if (resolved.virtual) continue;
        const { clean, path } = resolved;
        if (qrDecoder) assertQrDecoderModule(path); else assertModuleAdmitted(path, profile !== null, solanaLocalnet !== null, worker);
        if (!/\.(?:[cm]?[jt]sx?|css|html)$/.test(clean)) throw new Error('UNREVIEWED_MODULE_TYPE');
        const parts = path.split('/');
        let current = rootResolved;
        let leafStat;
        for (let i = 0; i < parts.length; i++) {
          current = resolve(current, parts[i]);
          const entryStat = await lstat(current, { bigint: true });
          if (entryStat.isSymbolicLink()) throw new Error(qrDecoder ? `QR_DECODER_MODULE: ${path}` : 'NON_CORE_MODULE');
          if (i === parts.length - 1) leafStat = entryStat;
        }
        if (!leafStat?.isFile()) throw new Error(qrDecoder ? `QR_DECODER_MODULE: ${path}` : 'NON_CORE_MODULE');
        realRootSplit ??= toSplitPosix(await realpath(rootResolved));
        const realTargetSplit = toSplitPosix(await realpath(clean));
        if (realTargetSplit.drive !== realRootSplit.drive) throw new Error(qrDecoder ? `QR_DECODER_MODULE: ${path}` : 'NON_CORE_MODULE');
        const realRel = posix.relative(realRootSplit.path, realTargetSplit.path);
        if (realRel !== path) throw new Error(qrDecoder ? `QR_DECODER_MODULE: ${path}` : 'NON_CORE_MODULE');
        if (qrDecoder) assertQrDecoderModule(realRel); else assertModuleAdmitted(realRel, profile !== null, solanaLocalnet !== null, worker);
        let source;
        const handle = await open(clean, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
        try {
          const fdStat = await handle.stat({ bigint: true });
          if (!fdStat.isFile() || fdStat.dev !== leafStat.dev || fdStat.ino !== leafStat.ino || fdStat.size !== leafStat.size) {
            throw new Error(qrDecoder ? `QR_DECODER_MODULE: ${path}` : 'NON_CORE_MODULE');
          }
          source = await handle.readFile({ encoding: 'utf8' });
        } finally {
          await handle.close();
        }
        if (clean.endsWith('.css') && /@(?:import\b|\\)|url\s*\(/i.test(source)) {
          throw new Error(`SOURCE_POLICY: ${path}`);
        }
        if ((!path.startsWith('node_modules/') || qrDecoder) && /\.[cm]?[jt]sx?$/.test(clean)) inspectApplicationSource(path, source, {
          allowWebSocketConstructor: profile !== null && path === LOCALNET_WEBSOCKET_MODULE,
          allowFetch: solanaLocalnet !== null && worker && path === 'apps/web/src/solana-localnet/rpc.ts',
        });
        admittedModulePaths.add(path);
        modules.push({ path, sha256: createHash('sha256').update(source).digest('hex') });
      }
      for (const asset of Object.values(bundle)) {
        if (!asset || asset.type !== 'asset') continue;
        const originals = Array.isArray(asset.originalFileNames) ? asset.originalFileNames : [];
        for (const rawOriginal of originals) {
          if (typeof rawOriginal !== 'string' || rawOriginal.length === 0) throw new Error('NON_CORE_MODULE');
          if (isOptionalPackagePath(rawOriginal)) throw new Error('NON_CORE_MODULE');
          if (hasUnsafePathSyntax(rawOriginal) || (sep === '/' && rawOriginal.includes('\\'))) throw new Error('NON_CORE_MODULE');
          const originalSlash = rawOriginal.replaceAll('\\', '/');
          if (/^[A-Za-z]:(?:$|[^/])/.test(originalSlash)) throw new Error('NON_CORE_MODULE');
          const originalSplit = splitDrivePrefix(originalSlash);
          const originalIsAbs = isAbsolute(rawOriginal) || originalSplit.drive !== '' || originalSlash.startsWith('/');
          let resolvedPosix;
          if (originalIsAbs) {
            if (originalSplit.drive !== rootSplit.drive) throw new Error('NON_CORE_MODULE');
            resolvedPosix = posix.normalize(originalSplit.path);
            if (originalSplit.path !== resolvedPosix) throw new Error('NON_CORE_MODULE');
          } else {
            resolvedPosix = posix.resolve(viteRootSplit.path, originalSlash);
          }
          const rel = posix.relative(rootSplit.path, resolvedPosix);
          if (isOptionalPackagePath(rel)) throw new Error('NON_CORE_MODULE');
          if (qrDecoder) assertQrDecoderModule(rel);
          else assertModuleAdmitted(rel, profile !== null, solanaLocalnet !== null, worker);
          const assetName = typeof asset.fileName === 'string' ? asset.fileName : '';
          if (assetName === 'index.html') {
            if (rel !== htmlEntryRel) throw new Error('NON_CORE_MODULE');
          } else if (assetName.endsWith('.css')) {
            if (rel !== htmlEntryRel && !admittedModulePaths.has(rel)) throw new Error('NON_CORE_MODULE');
          } else {
            throw new Error('UNREVIEWED_MODULE_TYPE');
          }
        }
      }
      modules.sort((a, b) => a.path.localeCompare(b.path, 'en'));
      const graph = qrDecoder ? qrDecoderGraph(modules, bundle, repositoryPath) : { version: 1, scope: worker ? 'native-worker' : 'document', modules,
        frameworkDomInternals: 'React DOM contains internal HTML sink code. Application token checks and browser hostile-text probes are separate evidence.', completeXssProof: false };
      this.emitFile({ type: 'asset', fileName: qrDecoder ? QR_DECODER_GRAPH : worker ? 'core-graph-worker.json' : 'core-graph-document.json', source: JSON.stringify(graph, null, 2) + '\n' });
      if (!worker) {
        this.emitFile({ type: 'asset', fileName: 'content-policy.json', source: JSON.stringify({ ...policy, releaseAcceptance: false, ReleaseEnabled: 0 }, null, 2) + '\n' });
        const headerPolicy = solanaLocalnet ? solanaPolicy('header') : profile ? localnetPolicy('header', profile.relayOrigin) : offlinePolicy('header');
        this.emitFile({ type: 'asset', fileName: '_headers', source: '/*\n' + Object.entries(headerPolicy.headers).map(([name, value]) => `  ${name}: ${value}`).join('\n') + '\n' });
      }
      // This first scan runs before final HTML emission. The build CLI scans the on-disk final set.
      inspectArtifactFiles(Object.fromEntries(Object.entries(bundle).map(([name, file]) => [safeArtifactPath(name), file.type === 'chunk' ? file.code : typeof file.source === 'string' ? file.source : Buffer.from(file.source).toString('utf8')])));
    },
  };
}
