#!/usr/bin/env node
/**
 * Zero-dependency developer & AI context navigator for p2p-offramp.
 * Fast (<150 ms) read-only orientation: summary, feature lookup, test mapping,
 * workspace dependency graph, and D8 tier / minimal verification hints for diffs.
 */
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, posix as pathPosix, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/is-main.mjs';
import { OPTIONAL_PACKAGE_NAMES } from '../lib/optional-packages.mjs';
import { resolveTool } from '../lib/tool-path.mjs';

export const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const OPTIONAL_SET = new Set(OPTIONAL_PACKAGE_NAMES);
const OPTIONAL_SET_LOWER = new Set(OPTIONAL_PACKAGE_NAMES.map(name => name.toLowerCase()));
const CHAIN_PACKAGES = new Set(['wallet', 'chain-evm', 'chain-solana', 'escrow-evm']);
const PURE_CORE_PACKAGES = new Set(['schemas', 'domain']);
const SOURCE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.mts']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'dist-demo', 'dist-testnet', 'dist-localnet', 'dist-lab', 'target', 'out', 'cache', 'lib']);
const SPEC_PILLAR_RE = /^0[0-5]_/;

// Linear-time non-overlapping import/export specifiers (zero nested/backtracking wildcards).
const FROM_IMPORT_RE = /\bfrom[ \t]*['"]([^'"\n]+)['"]/g;
const SIDE_EFFECT_IMPORT_RE = /(?:^|[;\n])[ \t]*(?:import|export)[ \t]*['"]([^'"\n]+)['"]/g;
const DYNAMIC_IMPORT_RE = /\bimport[ \t]*\([ \t]*['"]([^'"\n]+)['"][ \t]*\)/g;
const REF_PATTERN = /^[A-Za-z0-9_./~^@{}:-]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const COMMIT_HEX_RE = /^[0-9a-f]{40,64}$/;

const FEATURE_ALIASES = Object.freeze(Object.assign(Object.create(null), {
  escrow: ['escrow', 'basicescrow', 'chain-evm', 'chain-solana', 'escrow-evm', 'wallet', 'settlement'],
  vault: ['vault', 'storage', 'idb', 'backup', 'reseal', 'recovery-slot'],
  backup: ['backup', 'vault', 'storage', 'restore'],
  solana: ['solana', 'chain-solana', 'spl', 'anchor', 'd5'],
  evm: ['evm', 'chain-evm', 'escrow-evm', 'basicescrow', 'eip1271', 'sepolia', 'wallet'],
  qr: ['qr', 'base45', 'd6', 'scanner', 'decode'],
  nostr: ['nostr', 'nip17', 'nip44', 'nip59', 'relay', 'messaging', 'identity', 'exchange'],
  relay: ['relay', 'nostr', 'pool', 'ad', 'exchange'],
  exchange: ['exchange', 'negotiation', 'peer-acceptance', 'd1', 'relay', 'nostr'],
  recovery: ['recovery', 'recover', 'restore', 'd3', 'd9', 'intent-journal'],
  d1: ['d1', 'peer-acceptance', 'evm-peer', 'exchange'],
  d2: ['d2', 'sepolia', 'testnet-trust', 'release-key'],
  d3: ['d3', 'release-manifest', 'recovery', 'sepolia'],
  d4: ['d4', 'capabilities', 'trade-terms'],
  d5: ['d5', 'solana', 'spl', 'chain-solana'],
  d6: ['d6', 'qr', 'base45'],
  d7: ['d7', 'optional', 'boundaries', 'arbitration', 'courier', 'liquidity', 'meetup', 'stealth', 'proof-jobs', 'proof-inputs', 'privacy-policy', 'privacy-controls'],
  d8: ['d8', 'merge', 'tier', 'governance'],
  d9: ['d9', 'sendmarkedat', 'intent-journal', 'tx-lifecycle', 'marksending'],
  claims: ['claims', 'wiki-source', 'en.ts', 'bindings', 'locale'],
  locale: ['locale', 'en.ts', 'i18n', 'claims', 'source-locale'],
  governance: ['governance', 'assurance', 'evidence-manifest', 'decision'],
  privacy: ['privacy', 'stealth', 'transport', 'proof-jobs', 'proof-inputs', 'privacy-policy', 'privacy-controls'],
}));

// Aligned with docs/adr/proposed/D8-merge-policy-and-branch-protection.md:31.
// Matched case-insensitively with directory boundaries so uppercase or directory-dot variants cannot downgrade Tier C.
const TIER_C_PATTERNS = [
  { re: /^packages\/schemas\/src\/registry\.ts$/i, reason: 'registry trust / strict release-verification JSON parser' },
  { re: /^contracts(?:\/|$)/i, reason: 'smart contract / escrow code (contracts/**)' },
  { re: /^packages\/escrow-evm(?:\/|$)/i, reason: 'EVM escrow package (packages/escrow-evm/**)' },
  { re: /^packages\/wallet\/(?:src(?:\/|$)|localnet\.ts$|contract-acceptance\.ts$)/i, reason: 'wallet signing / EIP-712 / peer acceptance / execution (packages/wallet)' },
  { re: /^packages\/(?:chain-evm|chain-solana)\/(?:src(?:\/|$)|localnet\.ts$)/i, reason: 'chain custody / settlement adapter' },
  { re: /^packages\/nostr-crypto\/(?:src(?:\/|$)|index\.ts$)/i, reason: 'Nostr NIP-44/NIP-59/NIP-17 cryptographic boundary' },
  { re: /^packages\/identity(?:\/|$)/i, reason: 'messaging identity key lifecycle (packages/identity/**)' },
  { re: /^packages\/security\/(?:src(?:\/|$)|index\.ts$|release-context\.ts$|update-view\.ts$)/i, reason: 'G15 release verification / registry trust (packages/security)' },
  { re: /^packages\/storage\/(?:index\.ts$|src\/(?:vault-crypto|vault-service|backup-service|recovery-slot|migration-service|idb-vault-store)\.ts$)/i, reason: 'vault crypto / encrypted recovery storage' },
  { re: /^packages\/domain\/(?:index\.ts$|localnet\.ts$|src\/(?:trade-terms|terms-review|authority|registry|intent-journal|tx-lifecycle|payment-preflight)\.ts$)/i, reason: 'terms binding / registry / D9 tx-lifecycle authority' },
  { re: /^packages\/exchange\/src\/(?:messages|peer-acceptance)\.ts$/i, reason: 'exchange message / D1 peer-acceptance carrier' },
  { re: /^docs\/governance(?:\/|$)/i, reason: 'governance decision packets (docs/governance/**)' },
  { re: /^scripts\/(?:recovery|sepolia)(?:\/|$)/i, reason: 'offline recovery / Sepolia release tooling' },
  { re: /^(?:security|registry)(?:\/|$)/i, reason: 'trust-root / signed registry metadata' },
  { re: /^apps\/web\/src\/(?:workers\/vault\.worker\.ts$|testnet(?:\/|$)|localnet(?:\/|$)|solana-localnet(?:\/|$))/i, reason: 'vault worker / testnet trust / localnet custody surface' },
  { re: /^apps\/web\/scripts\/testnet-trust\.mjs$/i, reason: 'testnet G15 bundle verifier' },
  { re: /^docs\/wiki-source\/(?:claims-register|docs-manifest)\.json$/i, reason: 'immutable claims/wiki binding manifest' },
];

// Explicit allowlist for Tier A only; all non-allowlisted paths fail closed to Tier B.
const TIER_A_PATTERNS = [
  /^docs\//,
  /^0[0-5]_/,
  /^\.github\//,
  /^agents\.md$/i,
  /^README\.md$/,
  /^SECURITY\.md$/,
  /^THIRD_PARTY_NOTICES\.md$/,
  /^DEVELOPMENT_ROADMAP\.md$/,
  /^tasks\//,
  /^licenses\//,
  /^scripts\/dev\//,
  /^scripts\/tests\//,
  /^scripts\/test-.*\.mjs$/,
  /^scripts\/docs\/.*\.test\.mjs$/,
  /^scripts\/portal\/.*\.test\.mjs$/,
  /^scripts\/lab\/.*\.test\.mjs$/,
  /^scripts\/distribution\/.*\.test\.mjs$/,
  /^packages\/[^/]+\/test\//,
  /^packages\/[^/]+\/README.*\.md$/,
  /^packages\/[^/]+\/docs\//,
  /^apps\/web\/test\//,
  /^apps\/web\/README\.md$/,
  /^apps\/web\/scripts\/.*\.test\.mjs$/,
  /\.test\.[cm]?[jt]sx?$/,
];

function toPosix(p) {
  return p.split(sep).join('/').replace(/\\/g, '/');
}

function safePathLabel(value) {
  return typeof value === 'string' ? value : '<non-string>';
}

function normalizeStrippedPosixPath(posixPath) {
  const normalized = pathPosix.normalize(posixPath).replace(/^\.\//, '').replace(/\/+$/, '');
  if (normalized === '' || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    return null;
  }
  return normalized;
}

function canonicalizeRepoPath(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0 || CONTROL_CHAR_RE.test(filePath)) return null;
  if (filePath.startsWith('\\\\') || filePath.startsWith('//') || /^[A-Za-z]:/.test(filePath)) return null;
  const posix = toPosix(filePath);
  if (posix.startsWith('/')) return null;
  return normalizeStrippedPosixPath(posix);
}

function extractLeadingSlashTierCCandidate(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0 || CONTROL_CHAR_RE.test(filePath)) return null;
  if (filePath.startsWith('\\\\') || filePath.startsWith('//') || /^[A-Za-z]:/.test(filePath)) return null;
  const posix = toPosix(filePath);
  if (!posix.startsWith('/')) return null;
  const stripped = posix.replace(/^\/+/, '');
  if (stripped.length === 0) return null;
  return normalizeStrippedPosixPath(stripped);
}

function safeReadDir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function safeReadText(filePath) {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function safeReadHead(filePath, maxBytes = 512) {
  let fd;
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return '';
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    const decoder = new StringDecoder('utf8');
    return decoder.write(buf.subarray(0, bytesRead));
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

function walkFiles(dir, { maxDepth = 8, filter = null, skipDirNames = SKIP_DIRS } = {}, depth = 0, out = []) {
  if (depth > maxDepth) return out;
  for (const entry of safeReadDir(dir)) {
    if (entry.isSymbolicLink()) continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipDirNames.has(entry.name)) continue;
      walkFiles(full, { maxDepth, filter, skipDirNames }, depth + 1, out);
    } else if (entry.isFile()) {
      if (!filter || filter(full, entry.name)) out.push(full);
    }
  }
  return out;
}

function listPackages(root) {
  const pkgRoot = resolve(root, 'packages');
  return safeReadDir(pkgRoot)
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .sort();
}

function packageKind(name) {
  if (OPTIONAL_SET.has(name)) return 'optional-d7';
  if (PURE_CORE_PACKAGES.has(name)) return 'core-pure';
  if (CHAIN_PACKAGES.has(name)) return 'chain-custody';
  return 'core-support';
}

function stripComments(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = source[i];
        out += c;
        i++;
        if (c === '\\' && i < n) {
          if (source[i] === '\r' && source[i + 1] === '\n') {
            out += '\r\n';
            i += 2;
          } else {
            out += source[i];
            i++;
          }
          continue;
        }
        if (c === quote) break;
        // Single- and double-quoted JS strings cannot cross unescaped line breaks;
        // breaking prevents unmatched quotes inside regex literals (e.g. /'/) from swallowing later lines.
        if (quote !== '`' && (c === '\n' || c === '\r')) break;
      }
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
      if (i < n) i += 2;
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function extractRelativeSpecifiers(source) {
  const cleaned = stripComments(source);
  const specs = [];
  for (const regex of [FROM_IMPORT_RE, SIDE_EFFECT_IMPORT_RE, DYNAMIC_IMPORT_RE]) {
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(cleaned)) !== null) {
      const spec = match[1];
      if (spec && spec.startsWith('.')) specs.push(spec);
    }
  }
  return specs;
}

export function scanWorkspaceDeps(root = DEFAULT_ROOT) {
  const pkgs = listPackages(root);
  const pkgSet = new Set(pkgs);
  const info = new Map();

  for (const name of pkgs) {
    const pkgDir = resolve(root, 'packages', name);
    const facades = safeReadDir(pkgDir)
      .filter(e => e.isFile() && SOURCE_EXTS.has(extname(e.name)))
      .map(e => e.name)
      .sort();
    info.set(name, {
      name,
      kind: packageKind(name),
      optional: OPTIONAL_SET.has(name),
      facades,
      directDeps: new Set(),
      reverseDeps: new Set(),
      appConsumers: new Set(),
    });
  }

  // Scan package sources
  for (const name of pkgs) {
    const pkgDir = resolve(root, 'packages', name);
    const files = [];
    for (const f of info.get(name).facades) files.push(resolve(pkgDir, f));
    const srcDir = resolve(pkgDir, 'src');
    if (existsSync(srcDir)) {
      walkFiles(srcDir, { filter: (_p, n) => SOURCE_EXTS.has(extname(n)) }, 0, files);
    }
    for (const file of files) {
      const relDir = toPosix(relative(root, dirname(file)));
      for (const spec of extractRelativeSpecifiers(safeReadText(file))) {
        const resolved = pathPosix.normalize(pathPosix.join(relDir, spec));
        const parts = resolved.split('/');
        if (parts[0] === 'packages' && parts[1] && parts[1] !== name && pkgSet.has(parts[1])) {
          info.get(name).directDeps.add(parts[1]);
          info.get(parts[1]).reverseDeps.add(name);
        }
      }
    }
  }

  // Scan apps/web/src for consumers of packages/*
  const appDeps = new Set();
  const appSrcRoot = resolve(root, 'apps/web/src');
  if (existsSync(appSrcRoot)) {
    const appFiles = walkFiles(appSrcRoot, { filter: (_p, n) => SOURCE_EXTS.has(extname(n)) });
    for (const file of appFiles) {
      const relFile = toPosix(relative(root, file));
      const relParts = relFile.split('/');
      const area = relParts.length > 4 ? `apps/web/src/${relParts[3]}` : 'apps/web/src';
      const relDir = toPosix(relative(root, dirname(file)));
      for (const spec of extractRelativeSpecifiers(safeReadText(file))) {
        const resolved = pathPosix.normalize(pathPosix.join(relDir, spec));
        const parts = resolved.split('/');
        if (parts[0] === 'packages' && parts[1] && pkgSet.has(parts[1])) {
          appDeps.add(parts[1]);
          info.get(parts[1]).appConsumers.add(area);
        }
      }
    }
  }

  const normalized = new Map();
  for (const [name, entry] of info.entries()) {
    normalized.set(name, {
      name: entry.name,
      kind: entry.kind,
      optional: entry.optional,
      facades: entry.facades,
      directDeps: [...entry.directDeps].sort(),
      reverseDeps: [...entry.reverseDeps].sort(),
      appConsumers: [...entry.appConsumers].sort(),
    });
  }
  return { packages: normalized, appDeps: [...appDeps].sort() };
}

function transitiveClosure(packagesMap, start, field) {
  const visited = new Set();
  const stack = [...(packagesMap.get(start)?.[field] ?? [])];
  while (stack.length) {
    const cur = stack.pop();
    if (visited.has(cur) || cur === start) continue;
    visited.add(cur);
    for (const next of packagesMap.get(cur)?.[field] ?? []) {
      if (!visited.has(next)) stack.push(next);
    }
  }
  return [...visited].sort();
}

export function getDeps(root = DEFAULT_ROOT, rawTarget) {
  if (!rawTarget || typeof rawTarget !== 'string') {
    throw Object.assign(new Error('deps requires a package name (e.g. exchange, domain, apps/web)'), { exitCode: 2 });
  }
  const graph = scanWorkspaceDeps(root);
  const cleaned = rawTarget.trim().replace(/^\/+|\/+$/g, '').replace(/^packages\//, '');

  if (cleaned === 'apps/web' || cleaned === 'web') {
    return {
      target: 'apps/web',
      kind: 'app',
      optional: false,
      facades: ['apps/web/src/main.tsx'],
      directDeps: graph.appDeps,
      reverseDeps: [],
      appConsumers: [],
      transitiveDeps: [...new Set([
        ...graph.appDeps,
        ...graph.appDeps.flatMap(p => transitiveClosure(graph.packages, p, 'directDeps')),
      ])].sort(),
      transitiveReverseDeps: [],
    };
  }

  const entry = graph.packages.get(cleaned);
  if (!entry) {
    const available = [...graph.packages.keys()];
    throw Object.assign(new Error(`Unknown package "${rawTarget}". Available: ${available.join(', ')}, apps/web`), { exitCode: 1 });
  }

  return {
    target: entry.name,
    kind: entry.kind,
    optional: entry.optional,
    facades: entry.facades.map(f => `packages/${entry.name}/${f}`),
    directDeps: entry.directDeps,
    reverseDeps: entry.reverseDeps,
    appConsumers: entry.appConsumers,
    transitiveDeps: transitiveClosure(graph.packages, entry.name, 'directDeps'),
    transitiveReverseDeps: transitiveClosure(graph.packages, entry.name, 'reverseDeps'),
  };
}

function sanitizeStringMap(value) {
  const out = Object.create(null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function loadPackageJson(root) {
  try {
    const parsed = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { name: 'p2p-offramp', engines: Object.create(null), scripts: Object.create(null) };
    }
    return {
      name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name : 'p2p-offramp',
      engines: sanitizeStringMap(parsed.engines),
      scripts: sanitizeStringMap(parsed.scripts),
    };
  } catch {
    return { name: 'p2p-offramp', engines: Object.create(null), scripts: Object.create(null) };
  }
}

export function getSummary(root = DEFAULT_ROOT) {
  const pkgs = listPackages(root);
  const corePkgs = pkgs.filter(p => !OPTIONAL_SET.has(p));
  const optionalPkgs = pkgs.filter(p => OPTIONAL_SET.has(p));

  const apps = safeReadDir(resolve(root, 'apps')).filter(e => e.isDirectory()).map(e => e.name).sort();
  const contracts = safeReadDir(resolve(root, 'contracts')).filter(e => e.isDirectory()).map(e => e.name).sort();
  const specDirs = safeReadDir(root).filter(e => e.isDirectory() && SPEC_PILLAR_RE.test(e.name)).map(e => e.name).sort();
  let specCount = 0;
  for (const d of specDirs) {
    specCount += walkFiles(resolve(root, d), { filter: (_p, n) => /^spec-.*\.md$/.test(n) }).length;
  }

  const pkgJson = loadPackageJson(root);

  return {
    repo: pkgJson.name,
    nodeEngine: typeof pkgJson.engines.node === 'string' && pkgJson.engines.node ? pkgJson.engines.node : '>=24',
    counts: {
      packagesTotal: pkgs.length,
      packagesCore: corePkgs.length,
      packagesOptionalD7: optionalPkgs.length,
      apps: apps.length,
      contracts: contracts.length,
      specPillars: specDirs.length,
      specs: specCount,
      npmScripts: Object.keys(pkgJson.scripts).length,
    },
    packages: { core: corePkgs, optionalD7: optionalPkgs },
    apps,
    contracts,
    authoritativeDocs: [
      'agents.md',
      'docs/ENGINEERING_MAP.md',
      'docs/adr/ACCEPTED-DECISIONS-2026-11-04.md',
      'docs/adr/ADR-CLIENT-SIDE-2026-10-24.md',
      'docs/engineering/CORE_INTEGRATION_20261220.md',
      'docs/OPERATOR.md',
    ],
    invariants: [
      'ReleaseEnabled=0 and connectOrigins=[] in default/demo/testnet builds',
      'Static client + native module Worker only (no app-owned server or custody)',
      'domain & schemas are pure (zero npm imports, Node builtins, or browser/wallet globals)',
      '9 D7 optional packages statically excluded from all core builds',
      'apps/web/src/ui/locale/en.ts has 6 monitored claim strings bound in docs/wiki-source/claims-register.json',
      'D8 merge policy: Tier A = green CI + independent review (0 High/Med); Tier B = Tier A + CodeRabbit or Qodo review pass with findings answered in the PR; Tier C (contracts/signing/terms/vault-crypto/recovery/trust) = written owner approval',
      'D9 sendMarkedAt is monotonic in markSending CAS; never cleared or auto-resent',
    ],
    keyCommands: [
      'npm test',
      'npm run typecheck',
      'npm run check:boundaries',
      'npm run check:specs',
      'npm run check:docs && npm run check:docs:bindings',
      'npm run check:governance',
      'npm run test:build-policy',
      'npm run test:tooling',
    ],
  };
}

function tokenizeQuery(query) {
  const base = query.toLowerCase().split(/[^a-z0-9-]+/).filter(Boolean);
  const expanded = new Set(base);
  for (const tok of base) {
    if (Object.hasOwn(FEATURE_ALIASES, tok)) {
      for (const a of FEATURE_ALIASES[tok]) expanded.add(a);
    }
  }
  return { raw: base, expanded: [...expanded] };
}

function scoreText(text, tokens) {
  const lower = text.toLowerCase();
  let score = 0;
  for (const t of tokens.raw) {
    if (lower.includes(t)) score += 10;
  }
  for (const t of tokens.expanded) {
    if (lower.includes(t)) score += 3;
  }
  return score;
}

export function findFeature(root = DEFAULT_ROOT, query, options = {}) {
  if (typeof query !== 'string' || !query.trim()) {
    throw Object.assign(new Error('feature requires a search query (e.g. escrow, vault, solana, d1)'), { exitCode: 2 });
  }
  const safeOptions = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const limit = safeOptions.limit === undefined ? 15 : safeOptions.limit;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    const label = typeof limit === 'number' || typeof limit === 'string' ? String(limit) : typeof limit;
    throw Object.assign(new Error(`feature limit must be an integer between 1 and 500 (got ${label})`), { exitCode: 2 });
  }
  const tokens = tokenizeQuery(query);

  // 1. Packages
  const pkgHits = [];
  for (const name of listPackages(root)) {
    const pkgDir = resolve(root, 'packages', name);
    const readmeHead = safeReadHead(resolve(pkgDir, 'README.md'), 320);
    const srcFiles = walkFiles(resolve(pkgDir, 'src'), { maxDepth: 3, filter: (_p, n) => SOURCE_EXTS.has(extname(n)) })
      .map(f => toPosix(relative(root, f)));
    let score = scoreText(name, tokens) * 2;
    for (const t of tokens.raw) {
      if (readmeHead.toLowerCase().includes(t)) score += 6;
    }
    const matchedSrc = srcFiles.filter(f => scoreText(basename(f), tokens) > 0);
    if (matchedSrc.length) score += Math.min(matchedSrc.length * 4, 20);
    if (score > 0) {
      pkgHits.push({
        package: name,
        optional: OPTIONAL_SET.has(name),
        score,
        matchedFiles: matchedSrc.slice(0, 5),
      });
    }
  }
  pkgHits.sort((a, b) => b.score - a.score || a.package.localeCompare(b.package));

  // 2. Specs
  const specHits = [];
  for (const entry of safeReadDir(root)) {
    if (!entry.isDirectory() || !SPEC_PILLAR_RE.test(entry.name)) continue;
    const files = walkFiles(resolve(root, entry.name), { filter: (_p, n) => /^spec-.*\.md$/.test(n) });
    for (const f of files) {
      const rel = toPosix(relative(root, f));
      const score = scoreText(rel, tokens);
      if (score > 0) {
        const heading = safeReadHead(f, 200).split('\n').find(l => l.startsWith('# '))?.replace(/^#\s+/, '') ?? '';
        specHits.push({ path: rel, title: heading, score });
      }
    }
  }
  specHits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

  // 3. Apps & contracts
  const appHits = [];
  for (const baseDir of ['apps/web/src', 'contracts/evm/src', 'contracts/solana/programs/basic-escrow/src']) {
    const full = resolve(root, baseDir);
    if (!existsSync(full)) continue;
    for (const f of walkFiles(full, { maxDepth: 4 })) {
      const rel = toPosix(relative(root, f));
      const score = scoreText(rel, tokens);
      if (score > 0) appHits.push({ path: rel, score });
    }
  }
  appHits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

  // 4. Tests
  const testHits = [];
  const testRoots = [
    ...listPackages(root).map(p => resolve(root, 'packages', p, 'test')),
    resolve(root, 'apps/web/test'),
    resolve(root, 'contracts/evm/test'),
    resolve(root, 'contracts/solana/programs/basic-escrow/tests'),
    resolve(root, 'scripts/tests'),
    resolve(root, 'scripts/dev'),
  ];
  for (const dir of testRoots) {
    if (!existsSync(dir)) continue;
    for (const f of walkFiles(dir, { maxDepth: 2 })) {
      const rel = toPosix(relative(root, f));
      const score = scoreText(rel, tokens);
      if (score > 0) testHits.push({ path: rel, score });
    }
  }
  for (const entry of safeReadDir(resolve(root, 'scripts'))) {
    if (!entry.isFile() || !/^test-.*\.mjs$/.test(entry.name)) continue;
    const rel = `scripts/${entry.name}`;
    const score = scoreText(rel, tokens);
    if (score > 0) testHits.push({ path: rel, score });
  }
  testHits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

  // 5. Active docs (exclude archive, evidence, execution, screenshots)
  const docHits = [];
  const skipDocs = new Set([...SKIP_DIRS, 'archive', 'evidence', 'execution', 'screenshots']);
  for (const f of walkFiles(resolve(root, 'docs'), { maxDepth: 4, skipDirNames: skipDocs, filter: (_p, n) => n.endsWith('.md') })) {
    const rel = toPosix(relative(root, f));
    const score = scoreText(rel, tokens);
    if (score > 0) docHits.push({ path: rel, score });
  }
  docHits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

  return {
    query,
    matchedTokens: tokens.expanded,
    packages: pkgHits.slice(0, limit),
    specs: specHits.slice(0, limit),
    appAndContracts: appHits.slice(0, limit),
    tests: testHits.slice(0, limit),
    docs: docHits.slice(0, Math.min(limit, 10)),
  };
}

function loadPackageScripts(root) {
  return loadPackageJson(root).scripts;
}

function isContainedPath(realRoot, candidate) {
  const rel = relative(realRoot, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function buildNodeTestSuiteCommand(dirPrefix, files, { needsTsx = true } = {}) {
  const prefix = `${dirPrefix}/`;
  const isTopLevel = file => file.startsWith(prefix) && !file.slice(prefix.length).includes('/') && file.endsWith('.test.mjs');
  const topLevel = files.filter(isTopLevel);
  const nested = files.filter(file => !isTopLevel(file));
  const targets = [];
  if (topLevel.length) targets.push(`${dirPrefix}/*.test.mjs`);
  if (nested.length) targets.push(...nested);
  if (!targets.length) return null;
  const runner = needsTsx ? 'node --import ./scripts/test-support/register-tsx.mjs --test' : 'node --test';
  return `${runner} ${targets.join(' ')}`;
}

export function findTests(root = DEFAULT_ROOT, rawTarget) {
  if (!rawTarget || typeof rawTarget !== 'string' || !rawTarget.trim()) {
    throw Object.assign(new Error('tests requires a file path or package name (e.g. packages/domain/src/tx-lifecycle.ts or domain)'), { exitCode: 2 });
  }
  if (CONTROL_CHAR_RE.test(rawTarget)) {
    throw Object.assign(new Error(`Invalid path containing control character: "${rawTarget}"`), { exitCode: 2 });
  }
  const trimmed = rawTarget.trim();
  if (isAbsolute(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed)) {
    throw Object.assign(new Error(`Path must be relative to repository root: "${rawTarget}"`), { exitCode: 2 });
  }

  let realRoot;
  try {
    realRoot = realpathSync(root);
  } catch {
    throw Object.assign(new Error(`Repository root not found: "${safePathLabel(root)}"`), { exitCode: 2 });
  }
  const normalized = pathPosix.normalize(toPosix(trimmed)).replace(/^\.\//, '').replace(/\/+$/, '');
  const pkgs = new Set(listPackages(realRoot));
  const scripts = loadPackageScripts(realRoot);

  let targetKind = 'path';
  let pkgName = null;
  let sourcePath = null;
  let stem = null;

  if (pkgs.has(normalized)) {
    targetKind = 'package';
    pkgName = normalized;
  } else if (normalized === 'web' || normalized === 'apps/web') {
    targetKind = 'app';
    pkgName = 'apps/web';
  } else if (normalized === 'evm' || normalized === 'contracts/evm') {
    targetKind = 'contract';
    pkgName = 'contracts/evm';
  } else if (normalized === 'solana' || normalized === 'contracts/solana') {
    targetKind = 'contract';
    pkgName = 'contracts/solana';
  } else if (/^packages\/([^/]+)$/.test(normalized) && !normalized.includes('..')) {
    const m = /^packages\/([^/]+)$/.exec(normalized);
    if (!pkgs.has(m[1])) throw Object.assign(new Error(`Unknown package "${normalized}"`), { exitCode: 1 });
    targetKind = 'package';
    pkgName = m[1];
  } else {
    const candidate = resolve(realRoot, normalized);
    if (!isContainedPath(realRoot, candidate)) {
      throw Object.assign(new Error(`Path escapes repository root: "${rawTarget}"`), { exitCode: 2 });
    }
    let st;
    try {
      st = lstatSync(candidate);
    } catch {
      throw Object.assign(new Error(`Path or package not found: "${rawTarget}"`), { exitCode: 1 });
    }
    let realFull;
    try {
      realFull = realpathSync(candidate);
    } catch {
      if (st.isSymbolicLink()) {
        throw Object.assign(new Error(`Path escapes repository root via dangling symlink: "${rawTarget}"`), { exitCode: 2 });
      }
      throw Object.assign(new Error(`Path or package not found: "${rawTarget}"`), { exitCode: 1 });
    }
    if (!isContainedPath(realRoot, realFull)) {
      throw Object.assign(new Error(`Path escapes repository root via symlink: "${rawTarget}"`), { exitCode: 2 });
    }
    // Derive canonical repo-relative path BEFORE classifying package/app/script scope.
    sourcePath = toPosix(relative(realRoot, realFull));
    stem = basename(sourcePath, extname(sourcePath));
    const pkgMatch = /^packages\/([^/]+)\//.exec(sourcePath);
    if (pkgMatch && pkgs.has(pkgMatch[1])) pkgName = pkgMatch[1];
    else if (sourcePath.startsWith('apps/web/')) pkgName = 'apps/web';
    else if (sourcePath.startsWith('contracts/evm/')) pkgName = 'contracts/evm';
    else if (sourcePath.startsWith('contracts/solana/')) pkgName = 'contracts/solana';
  }

  const directTests = new Set();
  const packageTests = new Set();
  const integrationTests = new Set();
  const npmScripts = [];

  const isTestFile = p => /\.test\.[cm]?[jt]sx?$/.test(p) || /\.t\.sol$/.test(p) || /\/tests\/.*\.rs$/.test(p);

  if (sourcePath && isTestFile(sourcePath)) {
    directTests.add(sourcePath);
  }

  if (pkgName && pkgs.has(pkgName)) {
    const testDir = resolve(realRoot, 'packages', pkgName, 'test');
    const tests = walkFiles(testDir, { maxDepth: 4, filter: (_p, n) => /\.test\.mjs$/.test(n) || /browser\.mjs$/.test(n) || /memory\.mjs$/.test(n) })
      .map(f => toPosix(relative(realRoot, f)))
      .sort();
    for (const t of tests) {
      packageTests.add(t);
      if (stem) {
        const tBase = basename(t, '.test.mjs').toLowerCase();
        const sLow = stem.toLowerCase();
        if (tBase === sLow || tBase.startsWith(`${sLow}-`) || tBase.includes(sLow)) {
          directTests.add(t);
        } else {
          const content = safeReadText(resolve(realRoot, t));
          if (content.includes(`/${stem}.`) || content.includes(`/${stem}'`) || content.includes(`/${stem}"`)) {
            directTests.add(t);
          }
        }
      }
    }
  } else if (pkgName === 'apps/web') {
    const testDir = resolve(realRoot, 'apps/web/test');
    const scriptTests = walkFiles(resolve(realRoot, 'apps/web/scripts'), { maxDepth: 1, filter: (_p, n) => /\.test\.mjs$/.test(n) })
      .map(f => toPosix(relative(realRoot, f)));
    const allWebTests = [
      ...walkFiles(testDir, { maxDepth: 3, filter: (_p, n) => /\.test\.mjs$/.test(n) }).map(f => toPosix(relative(realRoot, f))),
      ...scriptTests,
    ].sort();
    for (const t of allWebTests) {
      packageTests.add(t);
      if (stem) {
        const sLow = stem.toLowerCase();
        const kebab = stem.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
        const tLow = basename(t).toLowerCase();
        if (tLow.includes(sLow) || tLow.includes(kebab)) {
          directTests.add(t);
        } else if (sourcePath && safeReadText(resolve(realRoot, t)).includes(stem)) {
          directTests.add(t);
        }
      }
    }
  } else if (pkgName === 'contracts/evm') {
    for (const f of walkFiles(resolve(realRoot, 'contracts/evm/test'), { maxDepth: 3, filter: (_p, n) => n.endsWith('.sol') })) {
      const rel = toPosix(relative(realRoot, f));
      packageTests.add(rel);
      if (stem && rel.toLowerCase().includes(stem.toLowerCase())) directTests.add(rel);
    }
  } else if (pkgName === 'contracts/solana') {
    for (const f of walkFiles(resolve(realRoot, 'contracts/solana/programs/basic-escrow/tests'), { maxDepth: 3, filter: (_p, n) => n.endsWith('.rs') })) {
      packageTests.add(toPosix(relative(realRoot, f)));
    }
    const vecTest = 'contracts/solana/vectors/derive.test.mjs';
    if (existsSync(resolve(realRoot, vecTest))) packageTests.add(vecTest);
  } else if (sourcePath && sourcePath.startsWith('scripts/')) {
    const sibling = sourcePath.replace(/\.mjs$/, '.test.mjs');
    if (existsSync(resolve(realRoot, sibling))) directTests.add(sibling);
    const inTests = `scripts/tests/${stem}.test.mjs`;
    if (existsSync(resolve(realRoot, inTests))) directTests.add(inTests);
    for (const f of walkFiles(resolve(realRoot, 'scripts/tests'), { maxDepth: 1, filter: (_p, n) => /\.test\.mjs$/.test(n) })) {
      const rel = toPosix(relative(realRoot, f));
      if (basename(rel).toLowerCase().includes(stem.toLowerCase())) directTests.add(rel);
    }
  }

  // Match integration scripts & npm scripts
  const keywords = new Set(
    [pkgName, stem]
      .filter(Boolean)
      .flatMap(v => v.toLowerCase().split(/[^a-z0-9]+/))
      .filter(w => w.length >= 3 && !['packages', 'apps', 'src', 'index', 'test', 'scripts', 'mjs'].includes(w))
  );
  if (pkgName === 'chain-solana' || pkgName === 'contracts/solana') keywords.add('solana');
  if (pkgName === 'chain-evm' || pkgName === 'contracts/evm' || pkgName === 'wallet') keywords.add('evm');
  if (pkgName === 'storage') keywords.add('vault');
  if (pkgName === 'personalization') { keywords.add('templates'); keywords.add('favorites'); }

  for (const entry of safeReadDir(resolve(realRoot, 'scripts'))) {
    if (!entry.isFile() || !/^test-.*\.mjs$/.test(entry.name)) continue;
    const low = entry.name.toLowerCase();
    for (const kw of keywords) {
      if (low.includes(kw)) {
        integrationTests.add(`scripts/${entry.name}`);
        break;
      }
    }
  }

  for (const [name, cmd] of Object.entries(scripts)) {
    if (!name.startsWith('test') && !name.startsWith('check:') && !name.startsWith('typecheck')) continue;
    const hay = `${name} ${cmd}`.toLowerCase();
    let matched = false;
    if (sourcePath && cmd.includes(sourcePath)) matched = true;
    else if (pkgName && pkgs.has(pkgName) && name === 'test' && pkgName !== 'escrow-evm') matched = true;
    else if (pkgName === 'apps/web' && (name === 'test' || name === 'typecheck' || name === 'test:build-policy')) matched = true;
    else if (pkgName === 'escrow-evm' && name === 'test:escrow') matched = true;
    else {
      for (const kw of keywords) {
        if (name.toLowerCase().includes(kw) || (kw.length >= 4 && hay.includes(kw))) {
          matched = true;
          break;
        }
      }
    }
    if (matched) npmScripts.push({ name, command: cmd });
  }
  npmScripts.sort((a, b) => a.name.localeCompare(b.name));

  // Build concrete minimal commands
  const recommendedCommands = [];
  const directList = [...directTests].sort();
  const nodeDirect = directList.filter(t => t.endsWith('.test.mjs'));
  if (pkgName === 'escrow-evm') {
    recommendedCommands.push('npm run test:escrow');
  } else if (nodeDirect.length) {
    const needsTsx = nodeDirect.some(t => !t.startsWith('scripts/dev/') && !t.startsWith('apps/web/scripts/'));
    recommendedCommands.push(
      needsTsx
        ? `node --import ./scripts/test-support/register-tsx.mjs --test ${nodeDirect.join(' ')}`
        : `node --test ${nodeDirect.join(' ')}`
    );
  } else if (pkgName && pkgs.has(pkgName) && packageTests.size) {
    const pkgNodeTests = [...packageTests].filter(t => t.endsWith('.test.mjs'));
    if (pkgNodeTests.length) {
      recommendedCommands.push(`node --import ./scripts/test-support/register-tsx.mjs --test packages/${pkgName}/test/*.test.mjs`);
    }
  } else if (pkgName === 'apps/web') {
    const hasScript = name => Object.hasOwn(scripts, name) && typeof scripts[name] === 'string' && scripts[name].trim().length > 0;
    const webNodeTests = [...packageTests].filter(t => t.startsWith('apps/web/test/') && t.endsWith('.test.mjs'));
    const webScriptTests = [...packageTests].filter(t => t.startsWith('apps/web/scripts/') && t.endsWith('.test.mjs'));

    if (sourcePath?.startsWith('apps/web/scripts/')) {
      const scriptCmd = buildNodeTestSuiteCommand('apps/web/scripts', webScriptTests, { needsTsx: false });
      const fallbackWebCmd = scriptCmd ? null : buildNodeTestSuiteCommand('apps/web/test', webNodeTests, { needsTsx: true });
      if (scriptCmd) recommendedCommands.push(scriptCmd);
      else if (fallbackWebCmd) recommendedCommands.push(fallbackWebCmd);
    } else {
      const webCmd = buildNodeTestSuiteCommand('apps/web/test', webNodeTests, { needsTsx: true });
      if (webCmd) recommendedCommands.push(webCmd);
      if (webScriptTests.length && (!webCmd || (!sourcePath && !hasScript('test:build-policy')))) {
        const scriptCmd = buildNodeTestSuiteCommand('apps/web/scripts', webScriptTests, { needsTsx: false });
        if (scriptCmd) recommendedCommands.push(scriptCmd);
      }
    }

    if (hasScript('test:build-policy')) {
      recommendedCommands.push('npm run test:build-policy');
    }
    if (sourcePath?.startsWith('apps/web/src/localnet/') && hasScript('test:localnet:browser')) {
      recommendedCommands.push('npm run test:localnet:browser');
    } else if (sourcePath?.startsWith('apps/web/src/solana-localnet/') && hasScript('test:solana:browser')) {
      recommendedCommands.push('npm run test:solana:browser');
    } else if (sourcePath?.startsWith('apps/web/src/qr/') && hasScript('test:qr:browser')) {
      recommendedCommands.push('npm run test:qr:browser');
    } else if (sourcePath?.startsWith('apps/web/src/ui/') && hasScript('test:web:browser')) {
      recommendedCommands.push('npm run test:web:browser');
    } else if (
      (sourcePath?.startsWith('apps/web/src/workers/') ||
        sourcePath?.startsWith('apps/web/src/runtime/') ||
        sourcePath?.startsWith('apps/web/src/content-policy/')) &&
      hasScript('test:browser')
    ) {
      recommendedCommands.push('npm run test:browser');
    }
  }
  if (pkgName === 'contracts/evm') recommendedCommands.push('npm run test:evm');
  if (pkgName === 'contracts/solana') recommendedCommands.push('npm run test:solana:browser');
  if (pkgName && pkgName !== 'escrow-evm' && (pkgs.has(pkgName) || pkgName === 'apps/web')) {
    recommendedCommands.push('npm run typecheck');
    recommendedCommands.push('npm run check:boundaries');
  }
  if (sourcePath === 'apps/web/src/ui/locale/en.ts') {
    recommendedCommands.push('npm run check:docs && npm run check:docs:bindings');
  }

  return {
    target: rawTarget,
    targetKind,
    package: pkgName,
    sourcePath,
    directTests: directList,
    packageTests: [...packageTests].sort(),
    integrationTests: [...integrationTests].sort(),
    npmScripts: npmScripts.slice(0, 12),
    recommendedCommands: [...new Set(recommendedCommands)],
  };
}

export function classifyPathTier(filePath) {
  const p = canonicalizeRepoPath(filePath);
  if (p === null) {
    // Escalate leading-slash Tier C paths (e.g. /contracts/...) to Tier C, while failing closed to Tier B for all other non-canonical/absolute/UNC/control paths.
    const slashCandidate = extractLeadingSlashTierCCandidate(filePath);
    if (slashCandidate !== null) {
      for (const rule of TIER_C_PATTERNS) {
        if (rule.re.test(slashCandidate)) return { tier: 'Tier C', reason: rule.reason };
      }
    }
    return { tier: 'Tier B', reason: 'invalid or non-canonical path (fail-closed)' };
  }
  for (const rule of TIER_C_PATTERNS) {
    if (rule.re.test(p)) return { tier: 'Tier C', reason: rule.reason };
  }
  for (const re of TIER_A_PATTERNS) {
    if (re.test(p)) return { tier: 'Tier A', reason: 'docs / specs / tests / CI / dev tooling' };
  }
  if (/^(?:packages|apps)\//.test(p)) {
    return { tier: 'Tier B', reason: 'non-custody product code' };
  }
  if (/^scripts\/(?:governance|docs|check-import-boundaries|verify-web-artifact|distribution|portal|lab|lib\/optional-packages)/.test(p)) {
    return { tier: 'Tier B', reason: 'policy / governance / build / boundary tooling script' };
  }
  // Fail-closed default: any non-allowlisted path (e.g. package.json, lockfile, tsconfig, unknown top-level) requires Tier B review.
  return { tier: 'Tier B', reason: 'default fail-closed classification (non-allowlisted path)' };
}

export function classifyChangesTier(files) {
  const rank = Object.assign(Object.create(null), { 'Tier A': 1, 'Tier B': 2, 'Tier C': 3 });
  let highest = 'Tier A';
  const reasonsByTier = Object.assign(Object.create(null), {
    'Tier A': new Set(),
    'Tier B': new Set(),
    'Tier C': new Set(),
  });
  const warnings = new Set();

  if (!Array.isArray(files)) {
    return {
      tier: 'Tier B',
      approvalHint: 'Green CI + CodeRabbit or Qodo review pass, findings answered in the PR + independent review with 0 open High/Medium findings (D8 Tier B)',
      reasons: ['<invalid files list>: invalid or non-canonical path (fail-closed)'],
      warnings: [],
    };
  }

  for (const raw of files) {
    const canonical = canonicalizeRepoPath(raw);
    const label = canonical ?? safePathLabel(raw);
    const { tier, reason } = classifyPathTier(raw);
    if (rank[tier] > rank[highest]) highest = tier;
    reasonsByTier[tier].add(`${label}: ${reason}`);
    if (canonical === null) continue;
    const lower = canonical.toLowerCase();
    if (lower === 'apps/web/src/ui/locale/en.ts') {
      warnings.add('apps/web/src/ui/locale/en.ts is bound to docs/wiki-source/claims-register.json; run check:docs:bindings (regenerating bindings requires reviewed origin/main).');
    }
    if (lower === 'docs/wiki-source' || lower.startsWith('docs/wiki-source/')) {
      warnings.add('docs/wiki-source/** is hash-bound in docs-manifest.json and claims-register.json.');
    }
    if (lower === 'docs/execution/assurance' || lower.startsWith('docs/execution/assurance/')) {
      warnings.add('docs/execution/assurance/** is checked by npm run check:governance.');
    }
    const optMatch = /^packages\/([^/]+)(?:\/|$)/.exec(lower);
    if (optMatch && OPTIONAL_SET_LOWER.has(optMatch[1])) {
      warnings.add(`packages/${optMatch[1]} is a D7 optional package; keep excluded from core build graphs.`);
    }
  }

  return {
    tier: highest,
    approvalHint:
      highest === 'Tier C'
        ? 'Written owner approval + green CI + independent review required (D8 Tier C)'
        : highest === 'Tier B'
          ? 'Green CI + CodeRabbit or Qodo review pass, findings answered in the PR + independent review with 0 open High/Medium findings (D8 Tier B)'
          : 'Green CI + review (D8 Tier A: docs/tests/CI/dev-tooling)',
    reasons: [...reasonsByTier[highest]].slice(0, 12),
    warnings: [...warnings],
  };
}

function validateGitRefSyntax(ref) {
  if (
    typeof ref !== 'string' ||
    !ref.length ||
    ref.length > 128 ||
    ref.startsWith('-') ||
    ref.startsWith('^') ||
    !REF_PATTERN.test(ref)
  ) {
    throw Object.assign(new Error(`Invalid git ref "${safePathLabel(ref)}"`), { exitCode: 2 });
  }
}

function verifyCommitRef(git, root, ref, originalInput) {
  validateGitRefSyntax(ref);
  try {
    const resolved = execFileSync(git, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!COMMIT_HEX_RE.test(resolved)) {
      throw new Error('non-commit rev-parse output');
    }
  } catch {
    throw Object.assign(new Error(`Invalid git ref "${safePathLabel(originalInput)}"`), { exitCode: 2 });
  }
}

function verifyGitDiffTarget(git, root, baseRef) {
  validateGitRefSyntax(baseRef);
  if (baseRef.includes('..')) {
    const sepToken = baseRef.includes('...') ? '...' : '..';
    const parts = baseRef.split(sepToken);
    if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0].includes('..') || parts[1].includes('..')) {
      throw Object.assign(new Error(`Invalid git ref "${baseRef}"`), { exitCode: 2 });
    }
    verifyCommitRef(git, root, parts[0], baseRef);
    verifyCommitRef(git, root, parts[1], baseRef);
    return;
  }
  verifyCommitRef(git, root, baseRef, baseRef);
}

function getGitChangedFiles(root, baseRef) {
  let realRoot;
  try {
    realRoot = realpathSync(root);
  } catch {
    throw Object.assign(new Error(`Repository root not found: "${safePathLabel(root)}"`), { exitCode: 2 });
  }
  const git = resolveTool('git');
  verifyGitDiffTarget(git, realRoot, baseRef);
  const files = new Set();
  try {
    // --no-renames preserves Tier C source paths on moves; --end-of-options and -- prevent option/pathspec ambiguity; -z preserves exact UTF-8 and spaced paths losslessly.
    const diffOut = execFileSync(git, ['-c', 'core.quotepath=false', 'diff', '-z', '--name-only', '--no-renames', '--end-of-options', baseRef, '--'], {
      cwd: realRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const entry of diffOut.split('\0')) {
      if (entry.length > 0) files.add(entry);
    }
  } catch (err) {
    throw Object.assign(new Error(`git diff failed for ref "${baseRef}": ${err.stderr?.toString()?.trim() || err.message}`), { exitCode: 1 });
  }

  // Include untracked working-tree files for any single-ref diff (HEAD, main, HEAD~1, etc.), but not committed A..B ranges.
  if (!baseRef.includes('..')) {
    try {
      const statusOut = execFileSync(git, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall'], {
        cwd: realRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const tokens = statusOut.split('\0');
      for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.length < 4 || token[2] !== ' ') continue;
        const xy = token.slice(0, 2);
        const pathPart = token.slice(3);
        if (xy === '??' && pathPart.length > 0) {
          files.add(pathPart);
        }
        // In porcelain v1 -z mode, renames and copies emit an extra NUL-terminated orig_path token.
        if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
          i++;
        }
      }
    } catch {
      // Non-fatal if status unavailable (e.g. bare repository)
    }
  }
  return [...files].sort();
}

export function analyzeChanged(root = DEFAULT_ROOT, baseRef = 'HEAD', options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const rawEntries = Array.isArray(safeOpts.files)
    ? safeOpts.files
    : getGitChangedFiles(root, baseRef);

  const canonicalEntries = [];
  const canonicalSet = new Set();
  const changedFileLabels = new Set();
  const tierInputs = [...rawEntries];

  for (const raw of rawEntries) {
    const canonical = canonicalizeRepoPath(raw);
    if (canonical !== null) {
      changedFileLabels.add(canonical);
      if (!canonicalSet.has(canonical)) {
        canonicalSet.add(canonical);
        canonicalEntries.push(canonical);
      }
    } else {
      changedFileLabels.add(safePathLabel(raw));
    }
  }
  const changedFiles = [...changedFileLabels].sort();

  const hasPackageChanges = canonicalEntries.some(f => f.startsWith('packages/'));
  const graph = hasPackageChanges ? scanWorkspaceDeps(root) : null;
  const affectedPackages = new Set();
  const reverseDependentPackages = new Set();
  const affectedAreas = new Set();
  const verificationCommands = new Set();
  const fallbackCommands = new Set();
  const directTests = new Set();
  let realRoot = null;
  try {
    realRoot = realpathSync(root);
  } catch {
    realRoot = null;
  }

  for (const file of canonicalEntries) {
    const lower = file.toLowerCase();
    const pkgMatch = /^packages\/([^/]+)\//.exec(file);
    if (pkgMatch && graph?.packages.has(pkgMatch[1])) {
      affectedPackages.add(pkgMatch[1]);
      for (const rev of graph.packages.get(pkgMatch[1]).reverseDeps) {
        reverseDependentPackages.add(rev);
      }
    } else if (file.startsWith('apps/web/')) {
      affectedAreas.add('apps/web');
    } else if (file.startsWith('apps/portal/')) {
      affectedAreas.add('apps/portal');
    } else if (file.startsWith('contracts/evm/')) {
      affectedAreas.add('contracts/evm');
    } else if (file.startsWith('contracts/solana/')) {
      affectedAreas.add('contracts/solana');
    } else if (SPEC_PILLAR_RE.test(file)) {
      affectedAreas.add('specs');
    } else if (lower === 'docs/wiki-source' || lower.startsWith('docs/wiki-source/')) {
      affectedAreas.add('docs/wiki-source');
    } else if (
      lower === 'docs/governance' ||
      lower.startsWith('docs/governance/') ||
      lower === 'docs/execution/assurance' ||
      lower.startsWith('docs/execution/assurance/')
    ) {
      affectedAreas.add('governance');
    } else if (file.startsWith('docs/') || file === 'agents.md' || file === 'README.md') {
      affectedAreas.add('docs');
    } else if (file.startsWith('scripts/dev/')) {
      affectedAreas.add('scripts/dev');
    } else if (
      file.startsWith('scripts/docs/') ||
      file.startsWith('scripts/governance/') ||
      file.startsWith('scripts/lab/') ||
      file.startsWith('scripts/portal/') ||
      file.startsWith('scripts/distribution/') ||
      file.startsWith('scripts/tests/') ||
      file.startsWith('scripts/lib/')
    ) {
      affectedAreas.add('tooling');
    }

    // Collect direct tests or per-file fallback verification commands using symlink-safe containment.
    if (realRoot !== null) {
      const candidate = resolve(realRoot, file);
      if (isContainedPath(realRoot, candidate)) {
        let st = null;
        try {
          st = lstatSync(candidate);
        } catch {
          st = null;
        }
        if (st !== null) {
          let realTarget = null;
          try {
            realTarget = realpathSync(candidate);
          } catch {
            realTarget = null;
          }
          if (realTarget !== null && isContainedPath(realRoot, realTarget)) {
            const realRel = toPosix(relative(realRoot, realTarget));
            if (realRel !== file) {
              tierInputs.push(realRel);
            }
            if (file.startsWith('packages/') || file.startsWith('apps/web/') || file.startsWith('scripts/dev/')) {
              try {
                const res = findTests(realRoot, file);
                for (const t of res.directTests) directTests.add(t);
                if (res.directTests.length === 0) {
                  for (const command of res.recommendedCommands) fallbackCommands.add(command);
                }
              } catch {
                // Ignore deleted or non-mappable files
              }
            }
          } else {
            // Symlink (leaf or ancestor directory) escapes repository root or is dangling: fail closed (never Tier A).
            tierInputs.push(null);
          }
        }
      }
    }
  }

  for (const pkg of affectedPackages) reverseDependentPackages.delete(pkg);

  // Recommend minimal targeted verification commands
  if (canonicalEntries.length > 0) {
    const devDirectTests = [...directTests].filter(t => t.startsWith('scripts/dev/') && t.endsWith('.test.mjs')).sort();
    const pkgWebDirectTests = [...directTests].filter(t => !t.startsWith('scripts/dev/') && t.endsWith('.test.mjs')).sort();

    if (affectedAreas.has('scripts/dev')) {
      if (devDirectTests.length) {
        verificationCommands.add(`node --test ${devDirectTests.join(' ')}`);
      } else {
        verificationCommands.add('node --test scripts/dev/repo-nav.test.mjs');
      }
    }
    if (affectedAreas.has('docs') || affectedAreas.has('docs/wiki-source') || affectedAreas.has('specs') || affectedAreas.has('governance')) {
      verificationCommands.add('npm run check:specs');
      verificationCommands.add('npm run check:docs');
      verificationCommands.add('npm run check:docs:bindings');
      verificationCommands.add('npm run check:governance');
    }
    if (affectedAreas.has('tooling')) {
      verificationCommands.add('npm run test:tooling');
    }
    if (affectedPackages.size > 0 || affectedAreas.has('apps/web')) {
      verificationCommands.add('npm run typecheck');
      verificationCommands.add('npm run check:boundaries');
      if (pkgWebDirectTests.length) {
        verificationCommands.add(`node --import ./scripts/test-support/register-tsx.mjs --test ${pkgWebDirectTests.join(' ')}`);
      }
      if (affectedPackages.has('proof-inputs')) verificationCommands.add('npm run typecheck:proof-inputs');
      if (affectedPackages.has('proof-jobs')) verificationCommands.add('npm run typecheck:proof-jobs');
      if (affectedPackages.has('escrow-evm')) verificationCommands.add('npm run test:escrow');
    }
    if (affectedAreas.has('apps/web') || canonicalEntries.some(f => f.startsWith('apps/web/scripts/'))) {
      verificationCommands.add('npm run test:build-policy');
    }
    if (affectedAreas.has('apps/portal')) {
      verificationCommands.add('npm run test:tooling');
    }
    if (affectedAreas.has('contracts/evm')) {
      verificationCommands.add('npm run test:evm');
    }
    if (affectedAreas.has('contracts/solana')) {
      verificationCommands.add('npm run test:solana:browser');
    }
    if (canonicalEntries.some(f => f.toLowerCase() === 'apps/web/src/ui/locale/en.ts')) {
      verificationCommands.add('npm run check:docs && npm run check:docs:bindings');
    }
  }

  for (const command of fallbackCommands) verificationCommands.add(command);

  const tierInfo = classifyChangesTier(tierInputs);

  return {
    baseRef,
    changedCount: changedFiles.length,
    changedFiles,
    affectedPackages: [...affectedPackages].sort(),
    reverseDependentPackages: [...reverseDependentPackages].sort(),
    affectedAreas: [...affectedAreas].sort(),
    d8Tier: tierInfo.tier,
    approvalHint: tierInfo.approvalHint,
    tierReasons: tierInfo.reasons,
    warnings: tierInfo.warnings,
    directTests: [...directTests].sort(),
    verificationCommands: [...verificationCommands],
  };
}

export function formatSummary(s) {
  return [
    `# ${s.repo} — Compact Repo Summary`,
    `Node: ${s.nodeEngine} | Packages: ${s.counts.packagesTotal} (${s.counts.packagesCore} core/support + ${s.counts.packagesOptionalD7} D7 optional) | Apps: ${s.apps.join(', ')} | Contracts: ${s.contracts.join(', ')} | Specs: ${s.counts.specs} (${s.counts.specPillars} pillars)`,
    '',
    '## Packages',
    `- Core/chain/support (${s.packages.core.length}): ${s.packages.core.join(', ')}`,
    `- D7 optional (excluded from core, ${s.packages.optionalD7.length}): ${s.packages.optionalD7.join(', ')}`,
    '',
    '## Start Here',
    ...s.authoritativeDocs.map(d => `- ${d}`),
    '',
    '## Hard Invariants',
    ...s.invariants.map(i => `- ${i}`),
    '',
    '## Key Verification Commands',
    ...s.keyCommands.map(c => `- ${c}`),
  ].join('\n');
}

export function formatFeature(f) {
  const lines = [`# Feature lookup: "${f.query}"`];
  lines.push(`Tokens: ${f.matchedTokens.join(', ')}`);
  lines.push('', `## Packages (${f.packages.length})`);
  if (!f.packages.length) lines.push('- (none)');
  for (const p of f.packages) {
    const tag = p.optional ? ' [D7 optional]' : '';
    const extra = p.matchedFiles.length ? ` -> ${p.matchedFiles.join(', ')}` : '';
    lines.push(`- packages/${p.package}${tag}${extra}`);
  }
  lines.push('', `## Specs (${f.specs.length})`);
  if (!f.specs.length) lines.push('- (none)');
  for (const s of f.specs) lines.push(`- ${s.path}${s.title ? ` — ${s.title}` : ''}`);
  lines.push('', `## App & Contracts (${f.appAndContracts.length})`);
  if (!f.appAndContracts.length) lines.push('- (none)');
  for (const a of f.appAndContracts) lines.push(`- ${a.path}`);
  lines.push('', `## Tests (${f.tests.length})`);
  if (!f.tests.length) lines.push('- (none)');
  for (const t of f.tests) lines.push(`- ${t.path}`);
  lines.push('', `## Active Docs (${f.docs.length})`);
  if (!f.docs.length) lines.push('- (none)');
  for (const d of f.docs) lines.push(`- ${d.path}`);
  return lines.join('\n');
}

export function formatTests(t) {
  const lines = [
    `# Test map: ${t.target}`,
    `Kind: ${t.targetKind}${t.package ? ` | Scope: ${t.package}` : ''}`,
    '',
    `## Direct Tests (${t.directTests.length})`,
    ...(t.directTests.length ? t.directTests.map(x => `- ${x}`) : ['- (none matched directly by stem/import)']),
    '',
    `## Package / Area Tests (${t.packageTests.length})`,
    ...(t.packageTests.length ? t.packageTests.slice(0, 20).map(x => `- ${x}`) : ['- (none)']),
    ...(t.packageTests.length > 20 ? [`- ... (+${t.packageTests.length - 20} more; use --json for full list)`] : []),
    '',
    `## Integration / Browser Scripts (${t.integrationTests.length})`,
    ...(t.integrationTests.length ? t.integrationTests.map(x => `- ${x}`) : ['- (none)']),
    '',
    `## Relevant npm Scripts (${t.npmScripts.length})`,
    ...(t.npmScripts.length ? t.npmScripts.map(s => `- npm run ${s.name}`) : ['- (none)']),
    '',
    '## Recommended Commands',
    ...(t.recommendedCommands.length ? t.recommendedCommands.map(c => `- ${c}`) : ['- npm test']),
  ];
  return lines.join('\n');
}

export function formatDeps(d) {
  return [
    `# Workspace dependencies: ${d.target}`,
    `Kind: ${d.kind}${d.optional ? ' (D7 optional — barred from core builds)' : ''}`,
    `Facades: ${d.facades.length ? d.facades.join(', ') : '(none)'}`,
    `Direct deps (${d.directDeps.length}): ${d.directDeps.length ? d.directDeps.join(', ') : '(none)'}`,
    `Reverse deps (${d.reverseDeps.length}): ${d.reverseDeps.length ? d.reverseDeps.join(', ') : '(none)'}`,
    `App consumers (${d.appConsumers.length}): ${d.appConsumers.length ? d.appConsumers.join(', ') : '(none)'}`,
    `Transitive deps (${d.transitiveDeps.length}): ${d.transitiveDeps.length ? d.transitiveDeps.join(', ') : '(none)'}`,
    `Transitive reverse deps (${d.transitiveReverseDeps.length}): ${d.transitiveReverseDeps.length ? d.transitiveReverseDeps.join(', ') : '(none)'}`,
  ].join('\n');
}

export function formatChanged(c) {
  const lines = [
    `# Changed files vs ${c.baseRef} (${c.changedCount} file${c.changedCount === 1 ? '' : 's'})`,
    `D8 Tier hint: ${c.d8Tier} — ${c.approvalHint}`,
    `Affected packages: ${c.affectedPackages.length ? c.affectedPackages.join(', ') : '(none)'}`,
    `Reverse dependents: ${c.reverseDependentPackages.length ? c.reverseDependentPackages.join(', ') : '(none)'}`,
    `Affected areas: ${c.affectedAreas.length ? c.affectedAreas.join(', ') : '(none)'}`,
  ];
  if (c.tierReasons.length) {
    lines.push('', '## Tier Classification Reasons', ...c.tierReasons.map(r => `- ${r}`));
  }
  if (c.warnings.length) {
    lines.push('', '## Warnings', ...c.warnings.map(w => `- ${w}`));
  }
  if (c.changedFiles.length) {
    lines.push('', '## Changed Files', ...c.changedFiles.slice(0, 25).map(f => `- ${f}`));
    if (c.changedFiles.length > 25) lines.push(`- ... (+${c.changedFiles.length - 25} more; use --json for full list)`);
  }
  lines.push('', '## Minimal Verification Commands');
  if (c.verificationCommands.length) {
    lines.push(...c.verificationCommands.map(cmd => `- ${cmd}`));
  } else {
    lines.push('- (working tree clean vs base ref)');
  }
  return lines.join('\n');
}

export function usageText() {
  return [
    'Usage: node scripts/dev/repo-nav.mjs <command> [args] [--json] [--root <dir>]',
    '',
    'Commands:',
    '  summary                Compact (<1,500-token) repo orientation',
    '  feature <query>        Find specs, packages, apps, contracts, tests, and docs for a topic',
    '  tests <path-or-pkg>    Map a source file or package to exact tests and npm scripts',
    '  deps <pkg>             Show direct/reverse internal workspace dependencies',
    '  changed [base-ref]     Inspect git diff vs base-ref (default: HEAD), D8 tier, and verification commands',
    '',
    'Options:',
    '  --json                 Emit machine-readable JSON',
    '  --root <dir>           Override repository root (default: auto-detected)',
    '  -h, --help             Show this help message',
  ].join('\n');
}

export function parseCliArgs(argv) {
  if (!Array.isArray(argv)) {
    throw Object.assign(new Error('argv must be an array of strings'), { exitCode: 2 });
  }
  let json = false;
  let help = false;
  let root = DEFAULT_ROOT;
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (typeof arg !== 'string') {
      throw Object.assign(new Error('CLI arguments must be strings'), { exitCode: 2 });
    }
    if (arg === '--json') json = true;
    else if (arg === '-h' || arg === '--help') help = true;
    else if (arg === '--root') {
      const next = argv[++i];
      if (typeof next !== 'string' || !next || next.includes('\0') || next.startsWith('-')) {
        throw Object.assign(new Error('--root requires a directory path'), { exitCode: 2 });
      }
      root = resolve(next);
    } else if (arg.startsWith('--root=')) {
      const val = arg.slice('--root='.length);
      if (!val || val.includes('\0')) {
        throw Object.assign(new Error('--root requires a directory path'), { exitCode: 2 });
      }
      root = resolve(val);
    } else if (arg.startsWith('-')) {
      throw Object.assign(new Error(`Unknown option: ${arg}`), { exitCode: 2 });
    } else {
      positionals.push(arg);
    }
  }

  return { command: positionals[0] ?? null, args: positionals.slice(1), json, help, root };
}

export function runCli(argv, io = { stdout: s => process.stdout.write(`${s}\n`), stderr: s => process.stderr.write(`${s}\n`) }) {
  const wantsJson = Array.isArray(argv) && argv.includes('--json');
  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    const code = err.exitCode ?? 2;
    if (wantsJson) {
      io.stdout(JSON.stringify({ ok: false, error: err.message, exitCode: code }, null, 2));
    } else {
      io.stderr(err.message);
    }
    return code;
  }

  if (parsed.help || !parsed.command) {
    if (!parsed.help && parsed.json) {
      io.stdout(JSON.stringify({ ok: false, error: 'Missing command. Run with --help for usage.', exitCode: 2 }, null, 2));
      return 2;
    }
    io.stdout(usageText());
    return parsed.help ? 0 : 2;
  }

  try {
    let data;
    let formatted;
    switch (parsed.command) {
      case 'summary':
        data = getSummary(parsed.root);
        formatted = formatSummary(data);
        break;
      case 'feature':
        data = findFeature(parsed.root, parsed.args.join(' '));
        formatted = formatFeature(data);
        break;
      case 'tests':
        data = findTests(parsed.root, parsed.args[0]);
        formatted = formatTests(data);
        break;
      case 'deps':
        data = getDeps(parsed.root, parsed.args[0]);
        formatted = formatDeps(data);
        break;
      case 'changed':
        data = analyzeChanged(parsed.root, parsed.args[0] ?? 'HEAD');
        formatted = formatChanged(data);
        break;
      default:
        throw Object.assign(new Error(`Unknown command "${parsed.command}". Run with --help for usage.`), { exitCode: 2 });
    }
    io.stdout(parsed.json ? JSON.stringify(data, null, 2) : formatted);
    return 0;
  } catch (err) {
    const code = err.exitCode ?? 1;
    if (parsed.json) {
      io.stdout(JSON.stringify({ ok: false, error: err.message, exitCode: code }, null, 2));
    } else {
      io.stderr(`Error: ${err.message}`);
    }
    return code;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = runCli(process.argv.slice(2));
}
