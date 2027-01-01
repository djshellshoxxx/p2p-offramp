/**
 * Deterministic seeded property-based invariant suite for Web Build Policy, Static Build Plugin,
 * QR Decoder Isolation, Source Locale, Testnet Trust, Artifact Verification & AST Import Boundaries.
 *
 * Production targets covered (9 modules, zero production edits):
 *   1. apps/web/scripts/artifact-policy.mjs
 *   2. apps/web/scripts/qr-build-policy.mjs
 *   3. apps/web/scripts/source-locale.mjs
 *   4. apps/web/scripts/static-build-plugin.mjs
 *   5. apps/web/scripts/testnet-trust.mjs
 *   6. apps/web/scripts/build.mjs (scanBuild + buildWeb fail-closed guards)
 *   7. scripts/verify-web-artifact.mjs
 *   8. scripts/lib/optional-packages.mjs
 *   9. scripts/check-import-boundaries.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  inspectApplicationSource,
  inspectArtifactFiles,
  safeArtifactPath,
} from '../scripts/artifact-policy.mjs';
import {
  JSQR_DIST_SHA256,
  QR_DECODER_ENTRY,
  QR_DECODER_GRAPH,
  QR_DECODER_MODULES,
  assertNotQrDecoderModule,
  assertQrDecoderModule,
  completeQrWorkerLicense,
  inspectQrArtifact,
  qrDecoderGraph,
} from '../scripts/qr-build-policy.mjs';
import {
  localizeShellHtml,
  sourceLocalePlugin,
} from '../scripts/source-locale.mjs';
import {
  LOCALNET_WEBSOCKET_MODULE,
  assertModuleAdmitted,
  localnetPolicy,
  offlinePolicy,
  policyMarkup,
  staticBuildPlugin,
} from '../scripts/static-build-plugin.mjs';
import {
  TESTNET_ACCEPTED_FILE,
  TESTNET_TRUST_FILES,
  TESTNET_TRUST_FORMAT,
  TESTNET_TRUST_FORMAT_PREFIX,
  loadTestnetTrust,
  verifyTestnetTrust,
} from '../scripts/testnet-trust.mjs';
import {
  LOCALNET_CLI_REFUSAL,
  LOCALNET_MARKERS,
  SOLANA_LOCALNET_MARKERS,
  SYNTHETIC_MARKERS,
  buildWeb,
  scanBuild,
} from '../scripts/build.mjs';
import {
  parseVerifyArgs,
  verifyWebArtifact,
} from '../../../scripts/verify-web-artifact.mjs';
import {
  OPTIONAL_PACKAGE_NAMES,
  isOptionalPackagePath,
} from '../../../scripts/lib/optional-packages.mjs';
import {
  inspectImportBoundaries,
  resolveLocalModule,
} from '../../../scripts/check-import-boundaries.mjs';
import {
  buildLocalnetContentPolicy,
  buildOfflineContentPolicy,
  buildSolanaLocalnetContentPolicy,
} from '../../../packages/security/src/content-policy.ts';
import { englishGroup, SOURCE_LOCALE } from '../src/ui/locale/en.ts';
import { SEPOLIA_RELEASE_KEY_ID } from '../src/testnet/sepolia-network.ts';
import { keygen } from '../../../scripts/sepolia/owner-release.mjs';
import { fixtureRegistry, writeTestnetTrust } from '../../../scripts/lib/testnet-fixture.mjs';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const JSQR_DIST_BYTES = await readFile(resolve(ROOT, 'node_modules/jsqr/dist/jsQR.js'));
const JSQR_LICENSE_TEXT = await readFile(resolve(ROOT, 'node_modules/jsqr/LICENSE'), 'utf8');
const CANONICAL_ABI_BYTES = await readFile(resolve(ROOT, 'contracts/evm/abi/BasicEscrow.json'));

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

function randHex(rng, bytes) {
  let out = '';
  for (let i = 0; i < bytes; i++) {
    out += Math.floor(rng() * 256).toString(16).padStart(2, '0');
  }
  return out;
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = resolve(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
}

function validLicensesJson(extra = []) {
  const base = ['react', 'react-dom', 'scheduler'].map(name => ({
    name,
    version: '19.3.1',
    identifier: 'MIT',
    text: 'MIT License\nPermission is hereby granted, free of charge, to any person obtaining a copy.',
  }));
  return JSON.stringify([...base, ...extra], null, 2) + '\n';
}

function makeMinimalBuildFiles({
  profile = 'default',
  workerName = 'assets/vault.worker-abc123.js',
  relayOrigin = 'ws://127.0.0.1:7777',
  rpcOrigin = 'http://127.0.0.1:8899',
  extraDocModules = [],
  extraWorkerModules = [],
  extraLicenses = [],
  extraJs = 'export const ReleaseEnabled = 0;\n',
} = {}) {
  const metaPol = profile === 'localnet'
    ? buildLocalnetContentPolicy({ version: 1, releaseId: 'local-development', delivery: 'meta', relayOrigin })
    : profile === 'solana-localnet'
      ? buildSolanaLocalnetContentPolicy({ version: 1, releaseId: 'local-development', delivery: 'meta', rpcOrigin })
      : buildOfflineContentPolicy({ version: 1, releaseId: 'local-development', delivery: 'meta' });
  const hdrPol = profile === 'localnet'
    ? buildLocalnetContentPolicy({ version: 1, releaseId: 'local-development', delivery: 'header', relayOrigin })
    : profile === 'solana-localnet'
      ? buildSolanaLocalnetContentPolicy({ version: 1, releaseId: 'local-development', delivery: 'header', rpcOrigin })
      : buildOfflineContentPolicy({ version: 1, releaseId: 'local-development', delivery: 'header' });
  const html = `<!doctype html><html><head>${policyMarkup(metaPol)}<link rel="stylesheet" href="./assets/app.css"></head><body><script type="module" src="./assets/app.js"></script></body></html>\n`;
  const headers = '/*\n' + Object.entries(hdrPol.headers).map(([k, v]) => `  ${k}: ${v}`).join('\n') + '\n';
  const docModules = [{ path: 'apps/web/src/main.tsx', sha256: 'a'.repeat(64) }, ...extraDocModules];
  const workerModules = [{ path: 'apps/web/src/workers/vault.worker.ts', sha256: 'b'.repeat(64) }, ...extraWorkerModules];
  return {
    'index.html': html,
    'assets/app.css': 'body { color: #111; }\n',
    'assets/app.js': extraJs,
    [workerName]: 'export const workerReady = true;\n',
    'content-policy.json': JSON.stringify({ ...metaPol, releaseAcceptance: false, ReleaseEnabled: 0 }, null, 2) + '\n',
    '_headers': headers,
    'third-party-licenses.json': validLicensesJson(extraLicenses),
    'core-graph-document.json': JSON.stringify({ version: 1, scope: 'document', modules: docModules }, null, 2) + '\n',
    'core-graph-worker.json': JSON.stringify({ version: 1, scope: 'native-worker', modules: workerModules }, null, 2) + '\n',
  };
}

// ============================================================================
// TEST 1: apps/web/scripts/artifact-policy.mjs
// ============================================================================
test('PBT: artifact-policy inspectApplicationSource, safeArtifactPath, and inspectArtifactFiles invariants', () => {
  const seed = 0x10510001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=artifact-policy`;

  // 1. inspectApplicationSource: benign code incl. regex rescan, nested template literals, comments, non-bracket string literals.
  const benignSamples = [
    'const rx = /innerHTML|eval\\(/g; const label = "serviceWorker"; // fetch("x")\nexport const ok = 1;',
    'const nested = `outer ${`inner ${1 + 2} end`} tail`; export const v = nested;',
    'function f(obj) { obj.write("ok"); obj.setAttribute("data-id", "123"); const styleObj = 1; return styleObj; }',
    'const cond = true ? /foo/ : /bar/; const arr = [/eval/]; const ret = () => /fetch/;',
  ];
  for (let i = 0; i < benignSamples.length; i++) {
    assert.doesNotThrow(
      () => inspectApplicationSource(`src/benign-${i}.ts`, benignSamples[i]),
      `${tag} benign=${i}: clean TS source passes`,
    );
  }

  // 2. All 6 forbidden members as identifiers AND computed string-literal bracket access.
  const forbiddenMembers = ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'dangerouslySetInnerHTML', 'serviceWorker', 'sendBeacon'];
  for (const member of forbiddenMembers) {
    assert.throws(
      () => inspectApplicationSource('src/m.ts', `el.${member} = "x";`),
      /^Error: SOURCE_POLICY: src\/m\.ts$/,
      `${tag} member=${member}: identifier rejected`,
    );
    assert.throws(
      () => inspectApplicationSource('src/m.ts', `el['${member}'] = "x";`),
      /^Error: SOURCE_POLICY: src\/m\.ts$/,
      `${tag} member=${member}: bracket string-literal rejected`,
    );
  }

  // 3. All 6 forbidden call identifiers + scoped opt-in flags (allowWebSocketConstructor requires `new`, allowFetch only allows `fetch`).
  for (const callee of ['eval', 'Function', 'fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource']) {
    assert.throws(
      () => inspectApplicationSource('src/c.ts', `${callee}("x");`),
      /^Error: SOURCE_POLICY: src\/c\.ts$/,
      `${tag} callee=${callee}: call rejected by default`,
    );
  }
  assert.doesNotThrow(
    () => inspectApplicationSource('packages/relay/src/pool.ts', 'const s = new WebSocket(url);', { allowWebSocketConstructor: true }),
    `${tag}: allowWebSocketConstructor permits new WebSocket(...)`,
  );
  assert.throws(
    () => inspectApplicationSource('packages/relay/src/pool.ts', 'const s = WebSocket(url);', { allowWebSocketConstructor: true }),
    /^Error: SOURCE_POLICY:/,
    `${tag}: allowWebSocketConstructor still refuses non-new WebSocket(...)`,
  );
  assert.throws(
    () => inspectApplicationSource('packages/relay/src/pool.ts', 'fetch(url);', { allowWebSocketConstructor: true }),
    /^Error: SOURCE_POLICY:/,
    `${tag}: allowWebSocketConstructor still refuses fetch(...)`,
  );
  assert.doesNotThrow(
    () => inspectApplicationSource('apps/web/src/solana-localnet/rpc.ts', 'const r = fetch(url);', { allowFetch: true }),
    `${tag}: allowFetch permits fetch(...)`,
  );
  assert.throws(
    () => inspectApplicationSource('apps/web/src/solana-localnet/rpc.ts', 'new WebSocket(url);', { allowFetch: true }),
    /^Error: SOURCE_POLICY:/,
    `${tag}: allowFetch still refuses WebSocket(...)`,
  );

  // 4. document.write/writeln, style =, and setAttribute('on...'/'style').
  for (const [label, code] of [
    ['document.write', 'document.write("x");'],
    ['document.writeln', 'document.writeln("x");'],
    ['style-assign', 'node.style = "color:red";'],
    ['setAttribute-onclick', 'node.setAttribute("onclick", "x()");'],
    ['setAttribute-ONLOAD', 'node.setAttribute("ONLOAD", "x()");'],
    ['setAttribute-style', 'node.setAttribute("style", "color:red");'],
    ['setAttribute-STYLE', 'node.setAttribute("STYLE", "color:red");'],
  ]) {
    assert.throws(
      () => inspectApplicationSource('src/dom.ts', code),
      /^Error: SOURCE_POLICY: src\/dom\.ts$/,
      `${tag} dom=${label}: refused`,
    );
  }

  // 5. safeArtifactPath valid seeded paths, 240/241 length boundary, and invalid path rejection.
  const segChars = 'abcdefghijklmnopqrstuvwxyz0123456789._-';
  for (let i = 0; i < 40; i++) {
    const segCount = 1 + Math.floor(rng() * 4);
    const parts = [];
    for (let s = 0; s < segCount; s++) {
      const len = 1 + Math.floor(rng() * 8);
      let seg = 'a';
      for (let k = 1; k < len; k++) seg += segChars[Math.floor(rng() * segChars.length)];
      parts.push(seg);
    }
    const rel = parts.join('/');
    assert.equal(safeArtifactPath(rel), rel, `${tag} validPath=${i}: returned unchanged`);
  }
  const exact240 = 'a'.repeat(240);
  assert.equal(safeArtifactPath(exact240), exact240, `${tag}: length 240 accepted`);
  for (const [label, bad] of [
    ['non-string', 123],
    ['empty', ''],
    ['len-241', 'a'.repeat(241)],
    ['leading-slash', '/assets/a.js'],
    ['trailing-slash', 'assets/'],
    ['double-slash', 'assets//a.js'],
    ['dot-segment', './assets/a.js'],
    ['dotdot-segment', 'assets/../a.js'],
    ['space', 'assets/a b.js'],
    ['backslash', 'assets\\a.js'],
    ['query', 'assets/a.js?x=1'],
    ['hash', 'assets/a.js#x'],
    ['percent', 'assets/%2e.js'],
  ]) {
    assert.throws(() => safeArtifactPath(bad), /^Error: ARTIFACT_PATH$/, `${tag} badPath=${label}: refused`);
  }

  // 6. inspectArtifactFiles: clean bundle + exact sink count + complete refusal matrix.
  const cleanFiles = {
    'index.html': '<!doctype html><a href="#/vault/settings">v</a><link rel="stylesheet" href="./assets/app.css"><script type="module" src="./assets/app.js"></script>',
    'assets/app.css': 'body { background-image: url(./font.woff2); }',
    'assets/font.woff2': 'font-bytes',
    'assets/app.js': 'const a = "innerHTML"; const b = "dangerouslySetInnerHTML"; export { a, b };',
  };
  const cleanReport = inspectArtifactFiles(cleanFiles);
  assert.equal(cleanReport.files, 4, `${tag}: clean artifact file count`);
  assert.equal(cleanReport.bundledSinkTokensRequiringFrameworkReview, 2, `${tag}: counts framework sink tokens`);
  assert.equal(cleanReport.completeXssProof, false, `${tag}: completeXssProof is false`);
  assert.equal(
    cleanReport.bytes,
    Object.values(cleanFiles).reduce((sum, text) => sum + Buffer.byteLength(text), 0),
    `${tag}: exact byte total`,
  );

  // Case-insensitive collision.
  assert.throws(
    () => inspectArtifactFiles({ 'assets/App.js': '1', 'assets/app.js': '2' }),
    /^Error: ARTIFACT_POLICY: paths$/,
    `${tag}: case-insensitive duplicate paths refused`,
  );

  // Refusal cases across .map, secrets, eval/Function/serviceWorker, HTML, CSS, JS.
  const badBundles = [
    ['sourcemap-file', { 'assets/app.js.map': '{}' }, 'assets/app.js.map'],
    ['sourceMappingURL', { 'assets/app.js': '//# sourceMappingURL=x.map' }, 'assets/app.js'],
    ['private-key-pem', { 'notes.txt': '-----BEGIN EC PRIVATE KEY-----' }, 'notes.txt'],
    ['eval-in-js', { 'assets/a.js': 'eval("1")' }, 'assets/a.js'],
    ['new-Function-in-html', { 'index.html': 'new Function("1")' }, 'index.html'],
    ['sw-register-in-css', { 'assets/a.css': '/* serviceWorker.register("/sw.js") */' }, 'assets/a.css'],
    ['html-onclick', { 'index.html': '<div onclick="x()"></div>' }, 'index.html'],
    ['html-style-attr', { 'index.html': '<div style="color:red"></div>' }, 'index.html'],
    ['html-srcset', { 'index.html': '<img srcset="a.png">' }, 'index.html'],
    ['html-poster', { 'index.html': '<video poster="a.png"></video>' }, 'index.html'],
    ['html-action', { 'index.html': '<form action="/x"></form>' }, 'index.html'],
    ['html-meta-refresh', { 'index.html': '<meta http-equiv="refresh" content="0">' }, 'index.html'],
    ['html-iframe', { 'index.html': '<iframe></iframe>' }, 'index.html'],
    ['html-base', { 'index.html': '<base href="./">' }, 'index.html'],
    ['html-style-tag', { 'index.html': '<style>body{}</style>' }, 'index.html'],
    ['html-inline-script', { 'index.html': '<script src="./a.js">alert(1)</script>', 'a.js': '' }, 'index.html'],
    ['html-script-no-src', { 'index.html': '<script></script>' }, 'index.html'],
    ['html-missing-local-ref', { 'index.html': '<script src="./missing.js"></script>' }, 'index.html'],
    ['html-external-href', { 'index.html': '<a href="https://example.invalid/">x</a>' }, 'index.html'],
    ['html-bad-hash', { 'index.html': '<a href="#/UPPER">x</a>' }, 'index.html'],
    ['css-at-import', { 'assets/a.css': '@import "./b.css";' }, 'assets/a.css'],
    ['css-external-url', { 'assets/a.css': 'body { background: url(https://example.invalid/a.png); }' }, 'assets/a.css'],
    ['css-dotdot-url', { 'assets/a.css': 'body { background: url(../secret.png); }' }, 'assets/a.css'],
    ['js-import-https', { 'assets/a.js': 'import("https://example.invalid/x.js");' }, 'assets/a.js'],
    ['js-import-proto-rel', { 'assets/a.js': 'import "//example.invalid/x.js";' }, 'assets/a.js'],
    ['js-export-data', { 'assets/a.js': 'export * from "data:text/javascript,1";' }, 'assets/a.js'],
    ['js-import-blob', { 'assets/a.js': 'import x from "blob:https://example.invalid/1";' }, 'assets/a.js'],
  ];
  for (const [label, bundle, errPath] of badBundles) {
    assert.throws(
      () => inspectArtifactFiles(bundle),
      err => err instanceof Error && err.message === `ARTIFACT_POLICY: ${errPath}`,
      `${tag} badBundle=${label}: refused on ${errPath}`,
    );
  }
});

// ============================================================================
// TEST 2: apps/web/scripts/qr-build-policy.mjs
// ============================================================================
test('PBT: qr-build-policy exact decoder module set, graph pin, artifact isolation, and worker license completion', async () => {
  const seed = 0x10520001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=qr-build-policy`;

  // 1. Exact pinned constants & frozen module set.
  assert.equal(Object.isFrozen(QR_DECODER_MODULES), true, `${tag}: QR_DECODER_MODULES frozen`);
  assert.deepEqual(
    [...QR_DECODER_MODULES],
    [
      'apps/web/src/qr/decode.worker.ts',
      'apps/web/src/qr/decoder.ts',
      'apps/web/src/qr/protocol.ts',
      'node_modules/jsqr/dist/jsQR.js',
    ],
    `${tag}: exact 4 decoder modules`,
  );
  assert.equal(sha256Hex(JSQR_DIST_BYTES), JSQR_DIST_SHA256, `${tag}: installed jsQR.js matches JSQR_DIST_SHA256`);

  for (const mod of QR_DECODER_MODULES) {
    assert.doesNotThrow(() => assertQrDecoderModule(mod), `${tag} allow=${mod}: admitted`);
  }
  assert.throws(() => assertQrDecoderModule('apps/web/src/main.tsx'), /^Error: QR_DECODER_MODULE:/, `${tag}: non-decoder module refused`);

  for (const forbidden of [QR_DECODER_ENTRY, 'apps/web/src/qr/decoder.ts', 'node_modules/jsqr/dist/jsQR.js', 'sub/node_modules/jsqr/x.js']) {
    assert.throws(() => assertNotQrDecoderModule(forbidden), /^Error: QR_DECODER_SCOPE:/, `${tag} scope=${forbidden}: refused outside decoder`);
  }
  assert.doesNotThrow(() => assertNotQrDecoderModule('apps/web/src/qr/protocol.ts'), `${tag}: protocol.ts allowed in core`);

  // 2. qrDecoderGraph valid & refusal matrix.
  const validModules = QR_DECODER_MODULES.map(path => ({
    path,
    sha256: path === 'node_modules/jsqr/dist/jsQR.js' ? JSQR_DIST_SHA256 : randHex(rng, 32),
  }));
  const workerCode = `/* decoder ${randHex(rng, 8)} */\nexport default 1;\n`;
  const workerAsset = 'assets/decode.worker-AbC_123.js';
  const validBundle = {
    [workerAsset]: { type: 'chunk', isEntry: true, fileName: workerAsset, facadeModuleId: `/repo/${QR_DECODER_ENTRY}`, code: workerCode },
  };
  const repoPath = id => (id.startsWith('/repo/') ? id.slice('/repo/'.length) : id);
  const graph = qrDecoderGraph(validModules, validBundle, repoPath);
  assert.deepEqual(
    graph,
    {
      version: 1,
      scope: 'public-qr-decoder',
      entry: QR_DECODER_ENTRY,
      asset: { path: workerAsset, sha256: sha256Hex(workerCode) },
      modules: validModules,
      authority: 'none',
      privateRuntime: false,
      network: false,
    },
    `${tag}: qrDecoderGraph exact shape`,
  );

  // Refusals in qrDecoderGraph.
  assert.throws(() => qrDecoderGraph(validModules.slice(0, 3), validBundle, repoPath), /^Error: QR_DECODER_MODULE$/, `${tag}: short modules refused`);
  assert.throws(
    () => qrDecoderGraph([validModules[0], validModules[0], validModules[2], validModules[3]], validBundle, repoPath),
    /^Error: QR_DECODER_MODULE$/,
    `${tag}: duplicate module path refused`,
  );
  assert.throws(
    () => qrDecoderGraph(validModules.map((m, i) => (i === 0 ? { ...m, sha256: 'not-hex' } : m)), validBundle, repoPath),
    /^Error: QR_DECODER_MODULE$/,
    `${tag}: bad sha256 refused`,
  );
  assert.throws(
    () => qrDecoderGraph(validModules.map(m => (m.path.includes('jsqr') ? { ...m, sha256: '0'.repeat(64) } : m)), validBundle, repoPath),
    /^Error: QR_DECODER_PIN$/,
    `${tag}: drifted jsqr sha256 refused with QR_DECODER_PIN`,
  );
  assert.throws(() => qrDecoderGraph(validModules, {}, repoPath), /^Error: QR_DECODER_ASSET$/, `${tag}: missing entry chunk refused`);
  assert.throws(
    () => qrDecoderGraph(validModules, { 'assets/other.js': { type: 'chunk', isEntry: true, fileName: 'assets/other.js', facadeModuleId: `/repo/${QR_DECODER_ENTRY}`, code: '' } }, repoPath),
    /^Error: QR_DECODER_ASSET$/,
    `${tag}: bad asset filename refused`,
  );
  assert.throws(
    () => qrDecoderGraph(validModules, { [workerAsset]: { ...validBundle[workerAsset], facadeModuleId: '/repo/apps/web/src/other.ts' } }, repoPath),
    /^Error: QR_DECODER_ASSET$/,
    `${tag}: wrong facadeModuleId refused`,
  );

  // 3. inspectQrArtifact: absent QrPanel vs present QrPanel + all tamper controls.
  const jsqrLic = { name: 'jsqr', version: '1.4.0', identifier: 'Apache-2.0', text: JSQR_LICENSE_TEXT };
  const docNoQr = [{ path: 'apps/web/src/main.tsx', sha256: 'a'.repeat(64) }];
  const docWithQr = [...docNoQr, { path: 'apps/web/src/ui/QrPanel.tsx', sha256: 'b'.repeat(64) }];
  const nativeMods = [{ path: 'apps/web/src/workers/vault.worker.ts', sha256: 'c'.repeat(64) }];

  assert.throws(() => inspectQrArtifact({}, null, nativeMods), /^Error: CORE_GRAPH_INVALID$/, `${tag}: non-array documentModules refused`);
  assert.throws(() => inspectQrArtifact({}, docNoQr, 'bad'), /^Error: CORE_GRAPH_INVALID$/, `${tag}: non-array nativeModules refused`);
  assert.throws(
    () => inspectQrArtifact({}, [...docNoQr, { path: QR_DECODER_ENTRY, sha256: 'd'.repeat(64) }], nativeMods),
    /^Error: QR_DECODER_SCOPE:/,
    `${tag}: decoder entry in document graph refused`,
  );
  assert.throws(
    () => inspectQrArtifact({}, docNoQr, [...nativeMods, { path: 'node_modules/jsqr/dist/jsQR.js', sha256: JSQR_DIST_SHA256 }]),
    /^Error: QR_DECODER_SCOPE:/,
    `${tag}: jsqr in native worker graph refused`,
  );
  assert.equal(inspectQrArtifact({}, docNoQr, nativeMods), null, `${tag}: returns null when QrPanel absent and no decoder files`);
  assert.throws(
    () => inspectQrArtifact({ [workerAsset]: workerCode }, docNoQr, nativeMods),
    /^Error: QR_DECODER_UNREACHABLE$/,
    `${tag}: decoder asset without QrPanel refused`,
  );
  assert.throws(
    () => inspectQrArtifact({ [QR_DECODER_GRAPH]: JSON.stringify(graph) }, docNoQr, nativeMods),
    /^Error: QR_DECODER_UNREACHABLE$/,
    `${tag}: decoder graph without QrPanel refused`,
  );

  const validQrFiles = {
    [workerAsset]: workerCode,
    [QR_DECODER_GRAPH]: JSON.stringify(graph),
    'third-party-licenses.json': validLicensesJson([jsqrLic]),
  };
  assert.deepEqual(
    inspectQrArtifact(validQrFiles, docWithQr, nativeMods),
    {
      decoderVersion: '1.4.0',
      dependencySha256: JSQR_DIST_SHA256,
      graph: QR_DECODER_GRAPH,
      worker: workerAsset,
      authority: 'none',
      physicalDeviceQualification: false,
    },
    `${tag}: valid QR artifact passes with exact metadata`,
  );

  for (const [label, filesMut, errCode] of [
    ['missing-graph', { [workerAsset]: workerCode, 'third-party-licenses.json': validLicensesJson([jsqrLic]) }, 'QR_DECODER_GRAPH'],
    ['bad-graph-json', { ...validQrFiles, [QR_DECODER_GRAPH]: '{bad' }, 'QR_DECODER_GRAPH'],
    ['authority-not-none', { ...validQrFiles, [QR_DECODER_GRAPH]: JSON.stringify({ ...graph, authority: 'network' }) }, 'QR_DECODER_GRAPH'],
    ['private-runtime-true', { ...validQrFiles, [QR_DECODER_GRAPH]: JSON.stringify({ ...graph, privateRuntime: true }) }, 'QR_DECODER_GRAPH'],
    ['network-true', { ...validQrFiles, [QR_DECODER_GRAPH]: JSON.stringify({ ...graph, network: true }) }, 'QR_DECODER_GRAPH'],
    ['missing-asset', { [QR_DECODER_GRAPH]: JSON.stringify(graph), 'third-party-licenses.json': validLicensesJson([jsqrLic]) }, 'QR_DECODER_ASSET'],
    ['two-assets', { ...validQrFiles, 'assets/decode.worker-second.js': 'x' }, 'QR_DECODER_ASSET'],
    ['asset-sha-drift', { ...validQrFiles, [workerAsset]: workerCode + '//drift' }, 'QR_DECODER_ASSET'],
    ['missing-jsqr-license', { ...validQrFiles, 'third-party-licenses.json': validLicensesJson() }, 'LICENSE_ATTRIBUTION_MISSING'],
    ['wrong-jsqr-version', { ...validQrFiles, 'third-party-licenses.json': validLicensesJson([{ ...jsqrLic, version: '1.3.0' }]) }, 'LICENSE_ATTRIBUTION_MISSING'],
    ['wrong-jsqr-id', { ...validQrFiles, 'third-party-licenses.json': validLicensesJson([{ ...jsqrLic, identifier: 'MIT' }]) }, 'LICENSE_ATTRIBUTION_MISSING'],
    ['bad-license-json', { ...validQrFiles, 'third-party-licenses.json': '{broken' }, 'LICENSE_ATTRIBUTION_MISSING'],
  ]) {
    assert.throws(
      () => inspectQrArtifact(filesMut, docWithQr, nativeMods),
      err => err instanceof Error && err.message === errCode,
      `${tag} qrArtifact=${label}: refused with ${errCode}`,
    );
  }

  // 4. completeQrWorkerLicense: ENOENT no-op, append, idempotent match, mismatch, and pin drift.
  await withTempDir('pbt-qr-lic-', async dir => {
    const outDir = join(dir, 'dist');
    const deps = join(dir, 'node_modules');
    await mkdir(outDir, { recursive: true });
    // Missing qr-graph-worker.json -> no-op.
    const invEmpty = [];
    await completeQrWorkerLicense(outDir, invEmpty, deps);
    assert.deepEqual(invEmpty, [], `${tag}: ENOENT qr-graph-worker.json leaves inventory untouched`);

    await writeTree(dir, {
      [`dist/${QR_DECODER_GRAPH}`]: JSON.stringify(graph),
      'node_modules/jsqr/package.json': JSON.stringify({ name: 'jsqr', version: '1.4.0', license: 'Apache-2.0' }),
      'node_modules/jsqr/LICENSE': JSQR_LICENSE_TEXT,
      'node_modules/jsqr/dist/jsQR.js': JSQR_DIST_BYTES,
    });
    const inv = [];
    await completeQrWorkerLicense(outDir, inv, deps);
    assert.equal(inv.length, 1, `${tag}: appends jsqr license`);
    assert.equal(inv[0].name, 'jsqr', `${tag}: appended jsqr entry name`);
    assert.equal(inv[0].identifier, 'Apache-2.0', `${tag}: appended jsqr identifier`);

    // Calling again with identical existing entry is idempotent.
    await completeQrWorkerLicense(outDir, inv, deps);
    assert.equal(inv.length, 1, `${tag}: idempotent on matching existing jsqr license`);

    // Mismatched existing entry -> LICENSE_ATTRIBUTION_MISSING.
    await assert.rejects(
      () => completeQrWorkerLicense(outDir, [{ name: 'jsqr', version: '1.4.0', identifier: 'MIT', text: JSQR_LICENSE_TEXT }], deps),
      /^Error: LICENSE_ATTRIBUTION_MISSING$/,
      `${tag}: conflicting existing jsqr license refused`,
    );

    // Drifted dist/jsQR.js -> QR_DECODER_PIN.
    await writeFile(join(deps, 'jsqr/dist/jsQR.js'), Buffer.concat([JSQR_DIST_BYTES, Buffer.from('\n')]));
    await assert.rejects(
      () => completeQrWorkerLicense(outDir, [], deps),
      /^Error: QR_DECODER_PIN$/,
      `${tag}: drifted dist/jsQR.js refused with QR_DECODER_PIN`,
    );
  });
});

// ============================================================================
// TEST 3: apps/web/scripts/source-locale.mjs
// ============================================================================
test('PBT: source-locale localizeShellHtml exact placeholder substitution, HTML escaping, and missing/duplicate/unknown refusals', () => {
  const seed = 0x10530001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=source-locale`;
  const copy = englishGroup('document');
  const markers = [
    '__P2P_SOURCE_LANG__',
    '__P2P_SOURCE_DIRECTION__',
    '__P2P_SOURCE_TITLE__',
    '__P2P_SOURCE_LOADING__',
    '__P2P_SOURCE_NOSCRIPT__',
    '__P2P_SOURCE_POLICY_NOTICE__',
  ];

  // 1. Seeded permutations of all 6 markers substitute cleanly with zero leftover placeholders.
  for (let trial = 0; trial < 12; trial++) {
    const shuffled = [...markers].sort(() => rng() - 0.5);
    const tpl = shuffled.map((m, i) => `<div data-i="${i}">${m}</div>`).join('\n');
    const out = localizeShellHtml(tpl);
    assert.equal(out.includes('__P2P_SOURCE_'), false, `${tag} trial=${trial}: no leftover marker`);
    assert.equal(out.includes(SOURCE_LOCALE.locale), true, `${tag} trial=${trial}: locale substituted`);
    assert.equal(out.includes(SOURCE_LOCALE.direction), true, `${tag} trial=${trial}: direction substituted`);
    assert.equal(out.includes(copy.title), true, `${tag} trial=${trial}: title substituted`);
    assert.equal(out.includes(copy.loading), true, `${tag} trial=${trial}: loading substituted`);
    assert.equal(out.includes(copy.noscript), true, `${tag} trial=${trial}: noscript substituted`);
    assert.equal(out.includes(copy.policyNotice), true, `${tag} trial=${trial}: policyNotice substituted`);
  }

  // 2. Removing ANY single marker OR duplicating ANY single marker OR adding an unknown marker fails with SOURCE_LOCALE_PLACEHOLDER.
  const fullTpl = markers.join('|');
  for (let idx = 0; idx < markers.length; idx++) {
    const missingOne = markers.filter((_, j) => j !== idx).join('|');
    assert.throws(
      () => localizeShellHtml(missingOne),
      /^Error: SOURCE_LOCALE_PLACEHOLDER$/,
      `${tag} missing=${markers[idx]}: refused`,
    );
    const dupOne = `${fullTpl}|${markers[idx]}`;
    assert.throws(
      () => localizeShellHtml(dupOne),
      /^Error: SOURCE_LOCALE_PLACEHOLDER$/,
      `${tag} dup=${markers[idx]}: refused`,
    );
  }
  assert.throws(
    () => localizeShellHtml(`${fullTpl}|__P2P_SOURCE_UNKNOWN__`),
    /^Error: SOURCE_LOCALE_PLACEHOLDER$/,
    `${tag}: unknown __P2P_SOURCE_* marker refused`,
  );

  // 3. Plugin shape check.
  const plugin = sourceLocalePlugin();
  assert.equal(plugin.name, 'p2p-source-locale', `${tag}: plugin name`);
  assert.equal(plugin.transformIndexHtml.order, 'pre', `${tag}: transformIndexHtml pre order`);
  assert.equal(plugin.transformIndexHtml.handler, localizeShellHtml, `${tag}: plugin handler is localizeShellHtml`);
});

// ============================================================================
// TEST 4: apps/web/scripts/static-build-plugin.mjs
// ============================================================================
test('PBT: static-build-plugin module admission across profiles, policyMarkup, HTML injection, and generateBundle isolation', async () => {
  const seed = 0x10540001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=static-build-plugin`;

  // 1. offlinePolicy, localnetPolicy, policyMarkup attribute escaping.
  const offMeta = offlinePolicy('meta');
  const locMeta = localnetPolicy('meta', 'ws://127.0.0.1:7777');
  assert.deepEqual(offMeta.manifest.connectOrigins, [], `${tag}: offline policy has zero connectOrigins`);
  assert.deepEqual(locMeta.manifest.connectOrigins, ['ws://127.0.0.1:7777'], `${tag}: localnet policy pins exact relay origin`);
  const escaped = policyMarkup({ meta: [{ httpEquiv: 'X-Test', content: 'a&"<' }, { name: 'referrer', content: 'no-referrer' }] });
  assert.equal(
    escaped,
    '<meta http-equiv="X-Test" content="a&amp;&quot;&lt;">\n    <meta name="referrer" content="no-referrer">',
    `${tag}: policyMarkup escapes & " < and formats httpEquiv/name meta tags`,
  );

  // 2. assertModuleAdmitted across default, localnet, solanaLocalnet, and privateWorker flags.
  // Invalid inputs & mutual exclusion.
  assert.throws(() => assertModuleAdmitted(''), /^Error: NON_CORE_MODULE$/, `${tag}: empty path refused`);
  assert.throws(() => assertModuleAdmitted(null), /^Error: NON_CORE_MODULE$/, `${tag}: non-string path refused`);
  assert.throws(() => assertModuleAdmitted('apps/web/src/main.tsx', true, true, false), /^Error: LOCALNET_PROFILE_EXCLUSIVE$/, `${tag}: localnet && solanaLocalnet refused`);
  assert.throws(() => assertModuleAdmitted(QR_DECODER_ENTRY, false, false, true), /^Error: QR_DECODER_SCOPE:/, `${tag}: QR decoder refused in native worker`);
  for (const badSyntax of ['/abs.ts', 'a/', 'a//b.ts', 'a\\b.ts', 'C:/x.ts', 'a/b.ts?raw', 'a/b.ts#h', 'a/%2e.ts', '../outside.ts', 'a/../b.ts', '.']) {
    assert.throws(() => assertModuleAdmitted(badSyntax), /^Error: NON_CORE_MODULE$/, `${tag} syntax=${badSyntax}: refused`);
  }
  // All 9 optional packages refused in EVERY profile (default, localnet, solanaLocalnet, worker).
  for (const opt of OPTIONAL_PACKAGE_NAMES) {
    for (const [l, s, w] of [[false, false, false], [false, false, true], [true, false, true], [false, true, true]]) {
      assert.throws(
        () => assertModuleAdmitted(`packages/${opt}/index.ts`, l, s, w),
        /^Error: NON_CORE_MODULE$/,
        `${tag} opt=${opt} l=${l} s=${s} w=${w}: optional package always refused`,
      );
    }
  }
  // Personalization worker-only confinement.
  for (const pMod of [
    'packages/personalization/favorites.ts',
    'packages/personalization/src/favorites.ts',
    'packages/personalization/templates.ts',
    'packages/personalization/src/trade-draft-store.ts',
  ]) {
    assert.doesNotThrow(() => assertModuleAdmitted(pMod, false, false, true), `${tag} pers=${pMod}: admitted in private worker`);
    assert.throws(() => assertModuleAdmitted(pMod, false, false, false), /^Error: NON_CORE_MODULE$/, `${tag} pers=${pMod}: refused in document`);
  }
  assert.throws(() => assertModuleAdmitted('packages/personalization/index.ts', false, false, true), /^Error: NON_CORE_MODULE$/, `${tag}: broad personalization barrel refused even in worker`);

  // Default profile admissions & refusals.
  for (const ok of ['apps/web/src/main.tsx', 'packages/domain/src/index.ts', 'node_modules/react/index.js', 'node_modules/scheduler/index.js']) {
    assert.doesNotThrow(() => assertModuleAdmitted(ok, false, false, false), `${tag} defaultOk=${ok}: admitted`);
  }
  for (const bad of [
    'apps/web/src/localnet/LocalnetRoot.tsx',
    'apps/web/src/solana-localnet/SolanaLocalnetRoot.tsx',
    'packages/wallet/localnet.ts',
    'packages/wallet/src/discovery.ts',
    'packages/wallet/src/evm-execution.ts',
    'packages/chain-evm/src/reader.ts',
    'packages/chain-solana/src/codec.ts',
    'packages/relay/src/pool.ts',
    'packages/exchange/src/exchange.ts',
    'packages/extensions/index.ts',
    'packages/domain/test/a.test.mjs',
    '05_ADVANCED/x.ts',
  ]) {
    assert.throws(() => assertModuleAdmitted(bad, false, false, false), /^Error: NON_CORE_MODULE$/, `${tag} defaultBad=${bad}: refused`);
  }
  assert.throws(
    () => assertModuleAdmitted('node_modules/@noble/hashes/sha2.js', false, false, false),
    /^Error: UNREVIEWED_DEPENDENCY:/,
    `${tag}: @noble refused in default profile`,
  );

  // EVM localnet profile admissions & refusals.
  for (const ok of [
    'apps/web/src/localnet/LocalnetRoot.tsx',
    'packages/wallet/localnet.ts',
    'packages/wallet/src/discovery.ts',
    'packages/wallet/src/evm-adapter.ts',
    LOCALNET_WEBSOCKET_MODULE,
    'packages/chain-evm/src/reader.ts',
    'packages/exchange/src/exchange.ts',
    'node_modules/@noble/curves/secp256k1.js',
  ]) {
    assert.doesNotThrow(() => assertModuleAdmitted(ok, true, false, false), `${tag} localnetOk=${ok}: admitted`);
  }
  for (const bad of [
    'packages/wallet/src/evm-execution.ts',
    'packages/wallet/src/discovery-evil.ts',
    'apps/web/packages/relay/src/pool.ts',
    'packages/security/localnet.ts',
    'packages/chain-solana/localnet.ts',
    'apps/web/src/solana-localnet/rpc.ts',
    'packages/extensions/src/x.ts',
  ]) {
    assert.throws(() => assertModuleAdmitted(bad, true, false, false), /^Error: NON_CORE_MODULE$/, `${tag} localnetBad=${bad}: refused`);
  }
  assert.throws(
    () => assertModuleAdmitted('node_modules/evil-pkg/index.js', true, false, false),
    /^Error: UNREVIEWED_DEPENDENCY:/,
    `${tag}: unreviewed dep refused in localnet`,
  );

  // Solana localnet profile admissions & refusals.
  for (const ok of [
    'apps/web/src/solana-localnet/rpc.ts',
    'packages/chain-solana/localnet.ts',
    'packages/chain-solana/src/codec.ts',
    'node_modules/@noble/hashes/sha2.js',
  ]) {
    assert.doesNotThrow(() => assertModuleAdmitted(ok, false, true, true), `${tag} solOk=${ok}: admitted`);
  }
  for (const bad of [
    'apps/web/src/localnet/LocalnetRoot.tsx',
    'packages/wallet/localnet.ts',
    'packages/chain-evm/src/reader.ts',
    'packages/relay/src/pool.ts',
    'foo/packages/chain-solana/src/codec.ts',
  ]) {
    assert.throws(() => assertModuleAdmitted(bad, false, true, true), /^Error: NON_CORE_MODULE$/, `${tag} solBad=${bad}: refused`);
  }
  assert.throws(
    () => assertModuleAdmitted('node_modules/evil-pkg/index.js', false, true, true),
    /^Error: UNREVIEWED_DEPENDENCY:/,
    `${tag}: unreviewed dep refused in solana-localnet`,
  );

  // 3. staticBuildPlugin constructor guards & transformIndexHtml.
  assert.throws(() => staticBuildPlugin(ROOT, 'meta', false, { relayOrigin: 'ws://127.0.0.1:1' }, { rpcOrigin: 'http://127.0.0.1:2' }), /^Error: LOCALNET_PROFILE_EXCLUSIVE$/, `${tag}: plugin rejects both profiles`);
  assert.throws(() => staticBuildPlugin(ROOT, 'meta', false, { relayOrigin: 'ws://127.0.0.1:1', extra: 1 }), /^Error: LOCALNET_PROFILE_INVALID$/, `${tag}: plugin rejects extra key in localnet`);
  assert.throws(() => staticBuildPlugin(ROOT, 'meta', false, Object.assign(Object.create(null), { relayOrigin: 'ws://127.0.0.1:1' })), /^Error: LOCALNET_PROFILE_INVALID$/, `${tag}: plugin rejects null-proto localnet`);
  assert.throws(() => staticBuildPlugin(ROOT, 'meta', false, null, { bad: 1 }), /^Error: SOLANA_LOCALNET_PROFILE_INVALID$/, `${tag}: plugin rejects bad solanaLocalnet`);

  const docPlugin = staticBuildPlugin(ROOT, 'meta', false);
  assert.throws(
    () => docPlugin.transformIndexHtml.handler('<html><head></head></html>'),
    /^Error: POLICY_PLACEHOLDER_MISSING$/,
    `${tag}: missing placeholder refused`,
  );
  assert.throws(
    () => docPlugin.transformIndexHtml.handler('<html><head><script src="./a.js"></script><!-- OFFLINE_CONTENT_POLICY --></head></html>'),
    /^Error: POLICY_ORDER$/,
    `${tag}: CSP after script tag refused in meta delivery`,
  );
  const injected = docPlugin.transformIndexHtml.handler('<html><head><!-- OFFLINE_CONTENT_POLICY --><script src="./a.js"></script></head></html>');
  assert.equal(injected.includes('http-equiv="Content-Security-Policy"'), true, `${tag}: CSP meta injected before script`);

  // 4. generateBundle end-to-end with synthetic temp repo & Rollup context!
  await withTempDir('pbt-sbp-', async repo => {
    await writeTree(repo, {
      'apps/web/index.html': '<!doctype html><html><head><!-- OFFLINE_CONTENT_POLICY --></head><body></body></html>\n',
      'apps/web/src/main.tsx': `export const v = '${randHex(rng, 6)}';\n`,
      'apps/web/src/style.css': 'body { color: #222; }\n',
      'apps/web/src/bad.css': '@import "./other.css";\n',
      'apps/web/src/bad.wasm': 'wasm',
      'packages/relay/src/pool.ts': 'export const open = u => new WebSocket(u);\n',
      'apps/web/src/solana-localnet/rpc.ts': 'export const call = u => fetch(u);\n',
      [QR_DECODER_ENTRY]: 'export const q = 1;\n',
    });
    await symlink(join(repo, 'apps/web/src/main.tsx'), join(repo, 'apps/web/src/link.tsx'));

    const runBundle = async (plugin, moduleIds, bundle = {}, externalIds = new Set()) => {
      const emitted = Object.create(null);
      const ctx = {
        getModuleIds: () => moduleIds,
        getModuleInfo: id => (externalIds.has(id) ? { isExternal: true } : { isExternal: false }),
        emitFile: item => { emitted[item.fileName] = item.source; },
      };
      plugin.configResolved({ root: join(repo, 'apps/web') });
      await plugin.generateBundle.call(ctx, {}, bundle);
      return emitted;
    };

    // Clean document build emits core-graph-document.json, content-policy.json, _headers and allows known virtual IDs.
    const cleanEmit = await runBundle(
      staticBuildPlugin(repo, 'meta', false),
      ['\0vite/preload-helper.js', join(repo, 'apps/web/src/main.tsx'), join(repo, 'apps/web/src/style.css')],
      {
        'assets/app.js': { type: 'chunk', code: 'export const x = 1;' },
        'assets/style.css': { type: 'asset', fileName: 'assets/style.css', source: 'body{}', originalFileNames: ['src/style.css'] },
      },
    );
    const docGraph = JSON.parse(cleanEmit['core-graph-document.json']);
    assert.equal(docGraph.scope, 'document', `${tag}: emitted document graph scope`);
    assert.deepEqual(docGraph.modules.map(m => m.path), ['apps/web/src/main.tsx', 'apps/web/src/style.css'], `${tag}: sorted emitted modules`);
    const emittedPolicy = JSON.parse(cleanEmit['content-policy.json']);
    assert.equal(emittedPolicy.ReleaseEnabled, 0, `${tag}: emitted content-policy ReleaseEnabled 0`);
    assert.equal(emittedPolicy.releaseAcceptance, false, `${tag}: emitted content-policy releaseAcceptance false`);
    assert.equal(typeof cleanEmit['_headers'], 'string', `${tag}: emitted _headers`);

    // Localnet allows new WebSocket in pool.ts; Solana localnet worker allows fetch in rpc.ts.
    const locEmit = await runBundle(
      staticBuildPlugin(repo, 'meta', true, { relayOrigin: 'ws://127.0.0.1:7777' }),
      [join(repo, LOCALNET_WEBSOCKET_MODULE)],
      { 'assets/localnet.worker-1.js': { type: 'chunk', code: 'export const w = 1;' } },
    );
    assert.equal(JSON.parse(locEmit['core-graph-worker.json']).scope, 'native-worker', `${tag}: worker build emits native-worker graph`);
    assert.equal(Object.hasOwn(locEmit, '_headers'), false, `${tag}: worker build does not emit _headers`);

    await runBundle(
      staticBuildPlugin(repo, 'meta', true, null, { rpcOrigin: 'http://127.0.0.1:8899' }),
      [join(repo, 'apps/web/src/solana-localnet/rpc.ts')],
      { 'assets/solana-localnet.worker-1.js': { type: 'chunk', code: 'export const w = 1;' } },
    );

    // Refusals in generateBundle.
    await assert.rejects(() => runBundle(staticBuildPlugin(repo, 'meta', false), ['\0evil-virtual']), /^Error: NON_CORE_MODULE$/, `${tag}: unknown virtual module refused`);
    await assert.rejects(() => runBundle(staticBuildPlugin(repo, 'meta', false), [join(repo, 'apps/web/src/main.tsx')], {}, new Set([join(repo, 'apps/web/src/main.tsx')])), /^Error: EXTERNAL_MODULE$/, `${tag}: external module refused`);
    await assert.rejects(() => runBundle(staticBuildPlugin(repo, 'meta', false), [join(repo, 'apps/web/src/bad.wasm')]), /^Error: UNREVIEWED_MODULE_TYPE$/, `${tag}: .wasm module refused`);
    await assert.rejects(() => runBundle(staticBuildPlugin(repo, 'meta', false), [join(repo, 'apps/web/src/link.tsx')]), /^Error: NON_CORE_MODULE$/, `${tag}: symlinked module refused`);
    await assert.rejects(() => runBundle(staticBuildPlugin(repo, 'meta', false), [join(repo, 'apps/web/src/bad.css')]), /^Error: SOURCE_POLICY:/, `${tag}: CSS @import refused in generateBundle`);
    await assert.rejects(
      () => runBundle(staticBuildPlugin(repo, 'meta', true, { relayOrigin: 'ws://127.0.0.1:7777' }), [join(repo, QR_DECODER_ENTRY)]),
      /^Error: QR_DECODER_SCOPE$/,
      `${tag}: QR decoder worker refused in localnet profile`,
    );
    await assert.rejects(
      () => runBundle(
        staticBuildPlugin(repo, 'meta', false),
        [join(repo, 'apps/web/src/main.tsx')],
        { 'assets/x.png': { type: 'asset', fileName: 'assets/x.png', source: 'png', originalFileNames: ['src/main.tsx'] } },
      ),
      /^Error: UNREVIEWED_MODULE_TYPE$/,
      `${tag}: non-html/css emitted asset with originalFileNames refused`,
    );
    await assert.rejects(
      () => runBundle(
        staticBuildPlugin(repo, 'meta', false),
        [join(repo, 'apps/web/src/main.tsx')],
        { 'assets/unadmitted.css': { type: 'asset', fileName: 'assets/unadmitted.css', source: 'body{}', originalFileNames: ['src/style.css'] } },
      ),
      /^Error: NON_CORE_MODULE$/,
      `${tag}: CSS asset referencing unadmitted module path refused`,
    );
  });
});

// ============================================================================
// TEST 5: apps/web/scripts/testnet-trust.mjs
// ============================================================================
test('PBT: testnet-trust fail-closed KEY_UNPINNED, signature/keyId/ABI/network checks, rollback protection, and loadTestnetTrust', async () => {
  const seed = 0x10550001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=testnet-trust`;
  const FIXED_NOW = 1_800_000_000;
  const nowSeconds = () => FIXED_NOW;

  assert.equal(SEPOLIA_RELEASE_KEY_ID, null, `${tag}: committed SEPOLIA_RELEASE_KEY_ID stays null (D2)`);
  assert.equal(TESTNET_TRUST_FORMAT, 'p2p-offramp/testnet-trust/v2', `${tag}: format v2 constant`);
  assert.equal(TESTNET_TRUST_FORMAT.startsWith(TESTNET_TRUST_FORMAT_PREFIX), true, `${tag}: format starts with prefix`);

  await withTempDir('pbt-testnet-trust-', async base => {
    const owner = keygen();
    const stranger = keygen();

    // 1. Valid trust root: default null pin refuses KEY_UNPINNED; malformed pin refuses KEY_ID; valid pin passes!
    const okRoot = join(base, 'ok');
    const info = await writeTestnetTrust(okRoot, { now: FIXED_NOW, owner, sequence: 3 });
    assert.deepEqual(await verifyTestnetTrust(okRoot, { nowSeconds }), { ok: false, error: { code: 'KEY_UNPINNED' } }, `${tag}: default null pin -> KEY_UNPINNED`);
    assert.deepEqual(await verifyTestnetTrust(okRoot, { nowSeconds, pinnedKeyId: 'not-a-key-id' }), { ok: false, error: { code: 'KEY_ID' } }, `${tag}: malformed pinnedKeyId -> KEY_ID`);

    const verified = await verifyTestnetTrust(okRoot, { nowSeconds, pinnedKeyId: owner.keyId });
    assert.equal(verified.ok, true, `${tag}: valid trust bundle verified`);
    assert.equal(verified.value.keyPinned, true, `${tag}: keyPinned true`);
    assert.equal(verified.value.verified.manifest.sequence, 3, `${tag}: sequence == 3`);

    const loaded = await loadTestnetTrust(okRoot, { nowSeconds, pinnedKeyId: owner.keyId });
    assert.equal(loaded.bundle.format, TESTNET_TRUST_FORMAT, `${tag}: loaded bundle format v2`);
    assert.equal(loaded.bundle.keyId, owner.keyId, `${tag}: loaded bundle keyId`);
    assert.equal(loaded.summary.sequence, 3, `${tag}: summary sequence`);
    assert.equal(loaded.summary.abiSha256, sha256Hex(CANONICAL_ABI_BYTES), `${tag}: summary canonical ABI sha256`);

    // 2. Rollback protection via sepolia.accepted.json (same seq+same hash ok; same seq+other hash -> RELEASE_ROLLBACK; higher accepted seq -> RELEASE_ROLLBACK; malformed accepted -> ACCEPTED_INVALID).
    await writeFile(resolve(okRoot, TESTNET_ACCEPTED_FILE), JSON.stringify({ sequence: 3, manifestSha256: info.manifestSha256 }));
    assert.equal((await verifyTestnetTrust(okRoot, { nowSeconds, pinnedKeyId: owner.keyId })).ok, true, `${tag}: identical accepted manifest passes`);
    await writeFile(resolve(okRoot, TESTNET_ACCEPTED_FILE), JSON.stringify({ sequence: 3, manifestSha256: randHex(rng, 32) }));
    assert.deepEqual(await verifyTestnetTrust(okRoot, { nowSeconds, pinnedKeyId: owner.keyId }), { ok: false, error: { code: 'RELEASE_ROLLBACK' } }, `${tag}: same seq different manifest -> RELEASE_ROLLBACK`);
    await writeFile(resolve(okRoot, TESTNET_ACCEPTED_FILE), JSON.stringify({ sequence: 4, manifestSha256: randHex(rng, 32) }));
    assert.deepEqual(await verifyTestnetTrust(okRoot, { nowSeconds, pinnedKeyId: owner.keyId }), { ok: false, error: { code: 'RELEASE_ROLLBACK' } }, `${tag}: lower seq than accepted -> RELEASE_ROLLBACK`);
    for (const badAcc of ['{broken', JSON.stringify({ sequence: 0, manifestSha256: 'a'.repeat(64) }), JSON.stringify({ sequence: 1, manifestSha256: 'bad', extra: 1 })]) {
      await writeFile(resolve(okRoot, TESTNET_ACCEPTED_FILE), badAcc);
      assert.deepEqual(await verifyTestnetTrust(okRoot, { nowSeconds, pinnedKeyId: owner.keyId }), { ok: false, error: { code: 'ACCEPTED_INVALID' } }, `${tag}: malformed accepted -> ACCEPTED_INVALID`);
    }
    await rm(resolve(okRoot, TESTNET_ACCEPTED_FILE));

    // 3. Wrong pin -> KEY_ID; swapped trusted.keyId -> KEY_ID.
    assert.deepEqual(await verifyTestnetTrust(okRoot, { nowSeconds, pinnedKeyId: stranger.keyId }), { ok: false, error: { code: 'KEY_ID' } }, `${tag}: mismatched pinnedKeyId -> KEY_ID`);
    await writeFile(resolve(okRoot, TESTNET_TRUST_FILES.key), JSON.stringify({ keyId: stranger.keyId, publicKey: owner.publicKey }));
    assert.deepEqual(await verifyTestnetTrust(okRoot, { nowSeconds, pinnedKeyId: owner.keyId }), { ok: false, error: { code: 'KEY_ID' } }, `${tag}: mismatched announced trusted.keyId -> KEY_ID`);

    // 4. Missing file -> MISSING & loadTestnetTrust throws TESTNET_TRUST_MISSING; corrupt JSON -> JSON & TESTNET_TRUST_INVALID: JSON.
    const missRoot = join(base, 'missing');
    await mkdir(missRoot, { recursive: true });
    assert.deepEqual(await verifyTestnetTrust(missRoot, { nowSeconds, pinnedKeyId: owner.keyId }), { ok: false, error: { code: 'MISSING' } }, `${tag}: missing trust files -> MISSING`);
    await assert.rejects(() => loadTestnetTrust(missRoot, { nowSeconds, pinnedKeyId: owner.keyId }), /^Error: TESTNET_TRUST_MISSING$/, `${tag}: loadTestnetTrust MISSING error`);

    const badJsonRoot = join(base, 'bad-json');
    await writeTestnetTrust(badJsonRoot, { now: FIXED_NOW, owner });
    await writeFile(resolve(badJsonRoot, TESTNET_TRUST_FILES.envelope), '{broken');
    assert.deepEqual(await verifyTestnetTrust(badJsonRoot, { nowSeconds, pinnedKeyId: owner.keyId }), { ok: false, error: { code: 'JSON' } }, `${tag}: corrupt envelope JSON -> JSON`);
    await assert.rejects(() => loadTestnetTrust(badJsonRoot, { nowSeconds, pinnedKeyId: owner.keyId }), /^Error: TESTNET_TRUST_INVALID: JSON$/, `${tag}: loadTestnetTrust JSON error`);

    // 5. Validly signed non-canonical ABI -> ASSET_MISMATCH!
    const badAbiRoot = join(base, 'bad-abi');
    await writeTestnetTrust(badAbiRoot, { now: FIXED_NOW, owner, abi: Buffer.from('[{"type":"function","name":"fake"}]\n') });
    assert.deepEqual(await verifyTestnetTrust(badAbiRoot, { nowSeconds, pinnedKeyId: owner.keyId }), { ok: false, error: { code: 'ASSET_MISMATCH' } }, `${tag}: signed non-canonical ABI -> ASSET_MISMATCH`);

    // 6. Validly signed non-Sepolia registry -> NETWORK!
    const badNetRoot = join(base, 'bad-net');
    const mainnetReg = fixtureRegistry();
    mainnetReg.networks[0].chainIdentity = '1';
    await writeTestnetTrust(badNetRoot, { now: FIXED_NOW, owner, registry: mainnetReg });
    assert.deepEqual(await verifyTestnetTrust(badNetRoot, { nowSeconds, pinnedKeyId: owner.keyId }), { ok: false, error: { code: 'NETWORK' } }, `${tag}: signed non-Sepolia chainId -> NETWORK`);
  });
});

// ============================================================================
// TEST 6: apps/web/scripts/build.mjs (scanBuild + buildWeb guards)
// ============================================================================
test('PBT: build.mjs scanBuild profile isolation, cross-profile contamination refusals, and buildWeb fail-closed guards', async () => {
  const seed = 0x10560001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=build-scan`;

  await withTempDir('pbt-scan-build-', async base => {
    const mkDir = async (name, files) => {
      const dir = join(base, name);
      await mkdir(dir, { recursive: true });
      await writeTree(dir, files);
      return dir;
    };

    // 1. Clean default build passes scanBuild.
    const defDir = await mkDir('default-ok', makeMinimalBuildFiles());
    const defRes = await scanBuild(defDir);
    assert.equal(defRes.version, 1, `${tag}: default version == 1`);
    assert.equal(defRes.ReleaseEnabled, 0, `${tag}: default ReleaseEnabled == 0`);
    assert.equal(defRes.syntheticDemo, false, `${tag}: default syntheticDemo == false`);
    assert.equal(defRes.testnet, false, `${tag}: default testnet == false`);
    assert.equal(defRes.signedRelease, false, `${tag}: default signedRelease == false`);
    assert.equal(defRes.releaseAcceptance, false, `${tag}: default releaseAcceptance == false`);

    // 2. Clean demo & testnet scans pass when markers are present and fail when missing or leaking into default!
    const demoDir = await mkDir('demo-ok', makeMinimalBuildFiles({
      extraDocModules: [{ path: 'apps/web/src/demo/samples.ts', sha256: randHex(rng, 32) }],
      extraJs: `export const m = '${SYNTHETIC_MARKERS[0]}';\n`,
    }));
    assert.equal((await scanBuild(demoDir, { syntheticDemo: true })).syntheticDemo, true, `${tag}: demo scan passes`);
    await assert.rejects(() => scanBuild(demoDir), /^Error: SYNTHETIC_DATA_IN_DEFAULT_BUILD$/, `${tag}: demo data rejected in default scan`);
    await assert.rejects(() => scanBuild(defDir, { syntheticDemo: true }), /^Error: SYNTHETIC_DEMO_DATA_MISSING$/, `${tag}: default dir fails demo scan`);

    const tnDir = await mkDir('testnet-ok', makeMinimalBuildFiles({
      extraDocModules: [{ path: 'apps/web/src/testnet/sepolia-source.ts', sha256: randHex(rng, 32) }],
      extraJs: `export const fmt = '${TESTNET_TRUST_FORMAT_PREFIX}v2';\n`,
    }));
    assert.equal((await scanBuild(tnDir, { testnet: true })).testnet, true, `${tag}: testnet scan passes`);
    await assert.rejects(() => scanBuild(tnDir), /^Error: TESTNET_DATA_IN_NON_TESTNET_BUILD$/, `${tag}: testnet data rejected in default scan`);
    await assert.rejects(() => scanBuild(defDir, { testnet: true }), /^Error: TESTNET_TRUST_DATA_MISSING$/, `${tag}: default dir fails testnet scan`);

    // 3. Clean EVM localnet & Solana localnet scans pass and fail closed on policy/release/marker/license drift!
    const relayOrigin = 'ws://127.0.0.1:7777';
    const nobleLic = { name: '@noble/hashes', version: '2.4.0', identifier: 'MIT', text: 'Permission is hereby granted.' };
    const locFiles = makeMinimalBuildFiles({
      profile: 'localnet',
      workerName: 'assets/localnet.worker-abc123.js',
      relayOrigin,
      extraDocModules: [{ path: 'apps/web/src/localnet/LocalnetRoot.tsx', sha256: randHex(rng, 32) }],
      extraWorkerModules: [{ path: 'node_modules/@noble/hashes/sha2.js', sha256: randHex(rng, 32) }],
      extraLicenses: [nobleLic],
      extraJs: `export const cfg = { ReleaseEnabled: 0, fmt: '${LOCALNET_MARKERS[0]}', banner: '${LOCALNET_MARKERS[1]}' };\n`,
    });
    const locDir = await mkDir('localnet-ok', locFiles);
    const locRes = await scanBuild(locDir, { localnet: { relayOrigin } });
    assert.deepEqual(locRes.localnet, { relayOrigin, testFundsOnly: true, connectOrigins: [relayOrigin] }, `${tag}: localnet scan passes`);
    await assert.rejects(() => scanBuild(locDir), /^Error: LOCALNET_DATA_IN_NON_LOCALNET_BUILD$/, `${tag}: localnet rejected by default scan`);

    const locRelEnabled = await mkDir('localnet-rel1', { ...locFiles, 'assets/app.js': `export const cfg = { ReleaseEnabled: 1, fmt: '${LOCALNET_MARKERS[0]}', banner: '${LOCALNET_MARKERS[1]}' };\n` });
    await assert.rejects(() => scanBuild(locRelEnabled, { localnet: { relayOrigin } }), /^Error: LOCALNET_RELEASE_ENABLED$/, `${tag}: localnet ReleaseEnabled=1 refused`);
    const locBadPol = await mkDir('localnet-badpol', { ...locFiles, '_headers': '/*\n  Content-Security-Policy: default-src *\n' });
    await assert.rejects(() => scanBuild(locBadPol, { localnet: { relayOrigin } }), /^Error: LOCALNET_POLICY_MISMATCH$/, `${tag}: localnet bad CSP header refused`);
    const locNoLic = await mkDir('localnet-nolic', { ...locFiles, 'third-party-licenses.json': validLicensesJson() });
    await assert.rejects(() => scanBuild(locNoLic, { localnet: { relayOrigin } }), /^Error: LICENSE_ATTRIBUTION_MISSING$/, `${tag}: localnet missing @noble license refused`);

    const rpcOrigin = 'http://127.0.0.1:8899';
    const solFiles = makeMinimalBuildFiles({
      profile: 'solana-localnet',
      workerName: 'assets/solana-localnet.worker-abc123.js',
      rpcOrigin,
      extraDocModules: [{ path: 'apps/web/src/solana-localnet/SolanaLocalnetRoot.tsx', sha256: randHex(rng, 32) }],
      extraWorkerModules: [
        { path: 'apps/web/src/solana-localnet/rpc.ts', sha256: randHex(rng, 32) },
        { path: 'node_modules/@noble/hashes/sha2.js', sha256: randHex(rng, 32) },
      ],
      extraLicenses: [nobleLic],
      extraJs: `export const cfg = { ReleaseEnabled: 0, fmt: '${SOLANA_LOCALNET_MARKERS[0]}', banner: '${SOLANA_LOCALNET_MARKERS[1]}' };\n`,
    });
    const solDir = await mkDir('solana-ok', solFiles);
    const solRes = await scanBuild(solDir, { solanaLocalnet: { rpcOrigin } });
    assert.deepEqual(solRes.solanaLocalnet, { rpcOrigin, testFundsOnly: true, connectOrigins: [rpcOrigin] }, `${tag}: solana-localnet scan passes`);
    await assert.rejects(() => scanBuild(solDir), /^Error: LOCALNET_DATA_IN_NON_LOCALNET_BUILD$/, `${tag}: solana-localnet with @noble rejected by default scan`);
    const solLeakOnly = await mkDir('solana-leak-only', makeMinimalBuildFiles({
      extraDocModules: [{ path: 'apps/web/src/solana-localnet/SolanaLocalnetRoot.tsx', sha256: randHex(rng, 32) }],
    }));
    await assert.rejects(() => scanBuild(solLeakOnly), /^Error: SOLANA_DATA_IN_NON_SOLANA_BUILD$/, `${tag}: solana module without @noble triggers SOLANA_DATA_IN_NON_SOLANA_BUILD`);
    const solRel1 = await mkDir('solana-rel1', { ...solFiles, 'assets/app.js': `export const cfg = { ReleaseEnabled: 1, fmt: '${SOLANA_LOCALNET_MARKERS[0]}', banner: '${SOLANA_LOCALNET_MARKERS[1]}' };\n` });
    await assert.rejects(() => scanBuild(solRel1, { solanaLocalnet: { rpcOrigin } }), /^Error: SOLANA_LOCALNET_RELEASE_ENABLED$/, `${tag}: solana ReleaseEnabled=1 refused`);

    // 4. Structural & profile-exclusivity refusals in scanBuild.
    await assert.rejects(() => scanBuild(defDir, { localnet: { relayOrigin }, syntheticDemo: true }), /^Error: LOCALNET_PROFILE_EXCLUSIVE$/, `${tag}: localnet+demo refused`);
    await assert.rejects(() => scanBuild(defDir, { solanaLocalnet: { rpcOrigin }, testnet: true }), /^Error: LOCALNET_PROFILE_EXCLUSIVE$/, `${tag}: solana+testnet refused`);
    const symDir = await mkDir('sym-dir', makeMinimalBuildFiles());
    await symlink(join(symDir, 'index.html'), join(symDir, 'alias.html'));
    await assert.rejects(() => scanBuild(symDir), /^Error: ARTIFACT_SYMLINK$/, `${tag}: symlink in artifact refused`);

    const noWorker = makeMinimalBuildFiles();
    delete noWorker['assets/vault.worker-abc123.js'];
    const noWorkerDir = await mkDir('no-worker', noWorker);
    await assert.rejects(() => scanBuild(noWorkerDir), /^Error: NATIVE_WORKER_ASSET_MISSING$/, `${tag}: missing worker refused`);

    const wrongWorker = makeMinimalBuildFiles({ workerName: 'assets/localnet.worker-abc123.js' });
    const wrongWorkerDir = await mkDir('wrong-worker', wrongWorker);
    await assert.rejects(() => scanBuild(wrongWorkerDir), /^Error: WORKER_PROFILE_MISMATCH$/, `${tag}: wrong worker prefix for default profile refused`);

    const nonCanonDisc = await mkDir('noncanon-disc', makeMinimalBuildFiles({
      extraDocModules: [{ path: 'packages/wallet/src/discovery-evil.ts', sha256: randHex(rng, 32) }],
    }));
    await assert.rejects(() => scanBuild(nonCanonDisc), /^Error: NON_CORE_MODULE$/, `${tag}: noncanonical wallet discovery path refused`);

    // 5. buildWeb fail-closed pre-build guards + CLI localnet refusal (zero Vite build executed!).
    await assert.rejects(() => buildWeb({ delivery: 'production' }), /^Error: UNSUPPORTED_BUILD_PROFILE$/, `${tag}: unsupported delivery refused`);
    await assert.rejects(() => buildWeb({ delivery: 'meta', localnet: {} }), /^Error: LOCALNET_PROFILE_ONLY$/, `${tag}: localnet option on meta refused`);
    await assert.rejects(() => buildWeb({ delivery: 'localnet' }), /^Error: LOCALNET_CONFIG_REQUIRED$/, `${tag}: localnet without config refused`);
    await assert.rejects(() => buildWeb({ delivery: 'meta', solanaLocalnet: {} }), /^Error: SOLANA_LOCALNET_PROFILE_ONLY$/, `${tag}: solanaLocalnet option on meta refused`);
    await assert.rejects(() => buildWeb({ delivery: 'solana-localnet' }), /^Error: SOLANA_LOCALNET_CONFIG_REQUIRED$/, `${tag}: solana-localnet without config refused`);
    await assert.rejects(() => buildWeb({ delivery: 'meta', testOnlyLocalProof: { pinnedKeyId: 'a'.repeat(64) } }), /^Error: TESTNET_LOCAL_PROOF_INVALID$/, `${tag}: testOnlyLocalProof outside testnet refused`);
    await assert.rejects(() => buildWeb({ delivery: 'testnet', outDir: join(base, 'o'), trustRoot: base, testOnlyLocalProof: { pinnedKeyId: 'bad' } }), /^Error: TESTNET_LOCAL_PROOF_INVALID$/, `${tag}: bad testOnlyLocalProof keyId refused`);

    const cliLoc = spawnSync(process.execPath, [resolve(ROOT, 'apps/web/scripts/build.mjs'), 'localnet'], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(cliLoc.status, 1, `${tag}: CLI localnet exits 1`);
    assert.equal(cliLoc.stderr.includes(LOCALNET_CLI_REFUSAL), true, `${tag}: CLI localnet prints exact refusal`);
  });
});

// ============================================================================
// TEST 7: scripts/verify-web-artifact.mjs
// ============================================================================
test('PBT: verify-web-artifact parseVerifyArgs, independent evidence identity, mode enforcement, tamper refusal & CLI exit codes', async () => {
  const seed = 0x10570001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=verify-web-artifact`;

  // 1. parseVerifyArgs valid permutations & USAGE refusals.
  assert.deepEqual(parseVerifyArgs(['dirA', 'refA']), { directory: 'dirA', referenceFile: 'refA', mode: 'default' }, `${tag}: default mode`);
  for (const flag of ['--default', '--demo', '--testnet']) {
    const mode = flag.slice(2);
    assert.deepEqual(parseVerifyArgs([flag, 'd', 'r']), { directory: 'd', referenceFile: 'r', mode }, `${tag} flag=${flag}: leading flag`);
    assert.deepEqual(parseVerifyArgs(['d', flag, 'r']), { directory: 'd', referenceFile: 'r', mode }, `${tag} flag=${flag}: middle flag`);
    assert.deepEqual(parseVerifyArgs(['d', 'r', flag]), { directory: 'd', referenceFile: 'r', mode }, `${tag} flag=${flag}: trailing flag`);
  }
  for (const [label, badArgv] of [
    ['missing-pos', ['--demo', 'onlyOne']],
    ['extra-pos', ['a', 'b', 'c']],
    ['two-flags', ['--demo', '--testnet', 'a', 'b']],
    ['unknown-flag', ['--prod', 'a', 'b']],
  ]) {
    assert.throws(
      () => parseVerifyArgs(badArgv),
      err => err?.code === 'USAGE',
      `${tag} argv=${label}: throws USAGE`,
    );
  }

  // 2. verifyWebArtifact against synthetic build directories.
  await withTempDir('pbt-verify-art-', async base => {
    const dist = join(base, 'dist');
    await mkdir(dist, { recursive: true });
    await writeTree(dist, makeMinimalBuildFiles());
    const scanned = await scanBuild(dist);
    const refBytes = JSON.stringify(scanned, null, 2) + '\n';
    await writeFile(join(dist, 'local-build-evidence.json'), refBytes);
    const refPath = join(base, 'retained.json');
    await writeFile(refPath, refBytes);

    // Valid default verification.
    const res = await verifyWebArtifact(dist, refPath);
    assert.equal(res.mode, 'default', `${tag}: verified mode == default`);
    assert.equal(res.verifiedAssets, scanned.assets.length, `${tag}: verifiedAssets matches payload count`);
    assert.equal(res.referenceSha256, sha256Hex(refBytes), `${tag}: exact referenceSha256`);
    assert.equal(res.syntheticDemo, false, `${tag}: syntheticDemo false`);
    assert.equal(res.testnet, false, `${tag}: testnet false`);

    // Invalid options / mode.
    for (const badOpt of [null, [], { mode: 'prod' }, { mode: 'toString' }]) {
      await assert.rejects(() => verifyWebArtifact(dist, refPath, badOpt), /^Error: UNSUPPORTED_VERIFY_MODE$/, `${tag}: bad options refused`);
    }

    // Reference inside build directory -> INDEPENDENT_EVIDENCE_REQUIRED!
    await assert.rejects(
      () => verifyWebArtifact(dist, join(dist, 'local-build-evidence.json')),
      /^Error: INDEPENDENT_EVIDENCE_REQUIRED$/,
      `${tag}: reference inside artifact directory refused`,
    );

    // Hard-linked reference outside build directory (same dev/ino!) -> INDEPENDENT_EVIDENCE_REQUIRED!
    const hardlinkPath = join(base, 'hardlink-evidence.json');
    await link(join(dist, 'local-build-evidence.json'), hardlinkPath);
    await assert.rejects(
      () => verifyWebArtifact(dist, hardlinkPath),
      /^Error: INDEPENDENT_EVIDENCE_REQUIRED$/,
      `${tag}: hard-linked reference sharing dev/ino refused`,
    );

    // Mode mismatch (default reference verified under demo mode) -> BUILD_MODE_MISMATCH!
    await assert.rejects(
      () => verifyWebArtifact(dist, refPath, { mode: 'demo' }),
      /^Error: BUILD_MODE_MISMATCH$/,
      `${tag}: mode mismatch refused`,
    );

    // Malformed reference fields -> INVALID_LOCAL_BUILD_EVIDENCE!
    for (const [label, patch] of [
      ['bad-version', { version: 2 }],
      ['release-enabled-1', { ReleaseEnabled: 1 }],
      ['signed-release-true', { signedRelease: true }],
      ['release-acceptance-true', { releaseAcceptance: true }],
      ['demo-and-testnet', { syntheticDemo: true, testnet: true }],
      ['assets-not-array', { assets: null }],
    ]) {
      const badRef = join(base, `bad-ref-${label}.json`);
      await writeFile(badRef, JSON.stringify({ ...scanned, ...patch }));
      await assert.rejects(
        () => verifyWebArtifact(dist, badRef),
        /^Error: INVALID_LOCAL_BUILD_EVIDENCE$/,
        `${tag} badRef=${label}: refused`,
      );
    }

    // Tampered asset -> ARTIFACT_INTEGRITY_MISMATCH!
    const tamperDist = join(base, 'dist-tamper');
    await mkdir(tamperDist, { recursive: true });
    await writeTree(tamperDist, makeMinimalBuildFiles({ extraJs: `export const ReleaseEnabled = 0; // ${randHex(rng, 4)}\n` }));
    await writeFile(join(tamperDist, 'local-build-evidence.json'), refBytes);
    await assert.rejects(
      () => verifyWebArtifact(tamperDist, refPath),
      /^Error: ARTIFACT_INTEGRITY_MISMATCH$/,
      `${tag}: tampered asset refused`,
    );

    // Missing copied local-build-evidence.json -> ARTIFACT_INTEGRITY_MISMATCH!
    const noInvDist = join(base, 'dist-no-inv');
    await mkdir(noInvDist, { recursive: true });
    await writeTree(noInvDist, makeMinimalBuildFiles());
    await assert.rejects(
      () => verifyWebArtifact(noInvDist, refPath),
      /^Error: ARTIFACT_INTEGRITY_MISMATCH$/,
      `${tag}: missing copied inventory refused`,
    );

    // CLI exit codes: 0 (pass), 1 (verification failure), 2 (usage error).
    const cliScript = resolve(ROOT, 'scripts/verify-web-artifact.mjs');
    const cOk = spawnSync(process.execPath, [cliScript, '--default', dist, refPath], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(cOk.status, 0, `${tag}: CLI valid exits 0: ${cOk.stderr}`);
    assert.equal(JSON.parse(cOk.stdout).referenceSha256, sha256Hex(refBytes), `${tag}: CLI outputs verified JSON`);

    const cFail = spawnSync(process.execPath, [cliScript, '--demo', dist, refPath], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(cFail.status, 1, `${tag}: CLI verification failure exits 1`);
    assert.equal(cFail.stderr.includes('BUILD_MODE_MISMATCH'), true, `${tag}: CLI failure prints error code`);

    const cUsage = spawnSync(process.execPath, [cliScript, '--invalid'], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(cUsage.status, 2, `${tag}: CLI usage error exits 2`);
  });
});

// ============================================================================
// TEST 8: scripts/lib/optional-packages.mjs & scripts/check-import-boundaries.mjs
// ============================================================================
test('PBT: optional-packages obfuscation detection, resolveLocalModule cross-platform paths, and inspectImportBoundaries AST rules', async () => {
  const seed = 0x10580001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=import-boundaries`;

  // 1. OPTIONAL_PACKAGE_NAMES exact 9 D7 packages + seeded obfuscation matrix.
  assert.equal(Object.isFrozen(OPTIONAL_PACKAGE_NAMES), true, `${tag}: OPTIONAL_PACKAGE_NAMES frozen`);
  assert.deepEqual(
    [...OPTIONAL_PACKAGE_NAMES].sort(),
    ['arbitration', 'courier', 'liquidity', 'meetup', 'privacy-controls', 'privacy-policy', 'proof-inputs', 'proof-jobs', 'stealth'],
    `${tag}: exact 9 D7 optional packages`,
  );
  assert.equal(isOptionalPackagePath(''), false, `${tag}: empty string false`);
  assert.equal(isOptionalPackagePath(null), false, `${tag}: null false`);
  assert.equal(isOptionalPackagePath('packages/domain/src/index.ts'), false, `${tag}: core domain false`);
  assert.equal(isOptionalPackagePath('packages/meetup-notes/index.ts'), false, `${tag}: prefix lookalike false`);

  for (const pkg of OPTIONAL_PACKAGE_NAMES) {
    const upper = pkg.toUpperCase();
    const variants = [
      `packages/${pkg}/index.ts`,
      `../../packages/${pkg}/src/a.ts?raw#h`,
      `packages\\${pkg}\\src\\a.ts`,
      `packages%2F${pkg}%2Findex.ts`,
      `packages%252f${pkg}%252findex.ts`,
      `foo%ZZ/packages%2F${pkg}%2Findex.ts`,
      `packages/${upper}/index.ts`,
      `packages/\u0000${pkg}\u001f/index.ts`,
      `packages/domain/../${pkg}/index.ts`,
    ];
    for (let v = 0; v < variants.length; v++) {
      assert.equal(isOptionalPackagePath(variants[v]), true, `${tag} pkg=${pkg} variant=${v}: detected`);
    }
  }

  // 2. resolveLocalModule: bare externals, JS->TS siblings, Windows drive letters, escapes.
  const unixSources = new Set([
    '/repo/packages/domain/src/a.ts',
    '/repo/packages/domain/src/b.tsx',
    '/repo/packages/domain/src/c.mts',
    '/repo/packages/domain/src/d.cts',
    '/repo/packages/domain/src/dir/index.ts',
  ]);
  assert.deepEqual(resolveLocalModule('/repo', '/repo/apps/web/src/m.ts', '', unixSources), { external: true }, `${tag}: empty specifier external`);
  assert.equal(resolveLocalModule('/repo', '/repo/apps/web/src/m.ts', 'react', unixSources).external, true, `${tag}: bare package external`);
  assert.equal(resolveLocalModule('/repo', '/repo/packages/domain/src/x.ts', './a.js', unixSources).path, '/repo/packages/domain/src/a.ts', `${tag}: .js maps to .ts`);
  assert.equal(resolveLocalModule('/repo', '/repo/packages/domain/src/x.ts', './b.jsx', unixSources).path, '/repo/packages/domain/src/b.tsx', `${tag}: .jsx maps to .tsx`);
  assert.equal(resolveLocalModule('/repo', '/repo/packages/domain/src/x.ts', './c.mjs', unixSources).path, '/repo/packages/domain/src/c.mts', `${tag}: .mjs maps to .mts`);
  assert.equal(resolveLocalModule('/repo', '/repo/packages/domain/src/x.ts', './d.cjs', unixSources).path, '/repo/packages/domain/src/d.cts', `${tag}: .cjs maps to .cts`);
  assert.equal(resolveLocalModule('/repo', '/repo/packages/domain/src/x.ts', './dir', unixSources).path, '/repo/packages/domain/src/dir/index.ts', `${tag}: extensionless dir maps to index.ts`);
  assert.equal(resolveLocalModule('/repo', '/repo/packages/domain/src/x.ts', '../../../../outside.ts', unixSources).escaped, true, `${tag}: .. outside root escaped`);
  // Windows drive-prefix handling.
  const winSources = new Set(['C:\\repo\\packages\\domain\\src\\a.ts']);
  assert.equal(resolveLocalModule('C:\\repo', 'C:\\repo\\packages\\domain\\src\\x.ts', 'D:\\repo\\a.ts', winSources, { pathSep: '\\' }).escaped, true, `${tag}: cross-drive escaped`);
  assert.equal(resolveLocalModule('C:\\repo', 'C:\\repo\\packages\\domain\\src\\x.ts', 'C:relative.ts', winSources, { pathSep: '\\' }).escaped, true, `${tag}: drive-relative escaped`);
  assert.equal(resolveLocalModule('C:\\repo', 'C:\\repo\\packages\\domain\\src\\x.ts', '/posix-root.ts', winSources, { pathSep: '\\' }).escaped, true, `${tag}: leading slash on drive root escaped`);
  assert.equal(resolveLocalModule('C:\\repo', 'C:\\repo\\packages\\domain\\src\\x.ts', './a.js', winSources, { pathSep: '\\' }).escaped, undefined, `${tag}: same-drive sibling resolves`);

  // 3. inspectImportBoundaries on isolated temp synthetic repos!
  await withTempDir('pbt-ast-bound-', async base => {
    const mkRepo = async (name, files) => {
      const r = join(base, name);
      await writeTree(r, {
        'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', jsx: 'react-jsx' }, include: ['packages', 'apps'] }),
        ...files,
      });
      return r;
    };

    // 3a. Clean synthetic repo passes with 0 findings and graphChecked=true (object property `{ window: 1 }` is NOT flagged!).
    const cleanRepo = await mkRepo('clean', {
      'packages/domain/index.ts': 'export { ok } from "./src/ok.ts";\n',
      'packages/domain/src/ok.ts': 'export const ok = { window: 1, ethereum: 2 };\n',
      'packages/personalization/favorites.ts': 'export const fav = 1;\n',
      'apps/web/src/runtime/worker-endpoint.ts': 'import { fav } from "../../../../packages/personalization/favorites.ts"; export const f = fav;\n',
      'apps/web/src/localnet/entry.ts': 'import { x } from "../../../../packages/wallet/localnet.ts"; export const lx = x;\n',
      'packages/wallet/localnet.ts': 'export const x = 1;\n',
      'apps/web/src/main.tsx': 'import { ok } from "../../../packages/domain/index.ts"; import { f } from "./runtime/worker-endpoint.ts"; export const load = () => import("./localnet/entry.ts"); export const v = [ok, f];\n',
    });
    const cleanRes = await inspectImportBoundaries(cleanRepo);
    assert.deepEqual(cleanRes.findings, [], `${tag}: clean synthetic repo has 0 findings`);
    assert.equal(cleanRes.graphChecked, true, `${tag}: clean repo graphChecked == true`);
    assert.equal(cleanRes.graphModules >= 5, true, `${tag}: clean repo graphModules walked`);

    // 3b. Empty production sources -> NO_PRODUCTION_SOURCES.
    const emptyRepo = await mkRepo('empty', {});
    await mkdir(join(emptyRepo, 'packages'), { recursive: true });
    await mkdir(join(emptyRepo, 'apps/web/src'), { recursive: true });
    const emptyRes = await inspectImportBoundaries(emptyRepo);
    assert.equal(emptyRes.findings[0]?.code, 'NO_PRODUCTION_SOURCES', `${tag}: empty repo reports NO_PRODUCTION_SOURCES`);

    // 3c. Missing app main/index entry -> CORE_GRAPH_NOT_CHECKED.
    const noEntryRepo = await mkRepo('no-entry', {
      'packages/domain/index.ts': 'export const a = 1;\n',
      'apps/web/src/helper.ts': 'export const h = 1;\n',
    });
    const noEntryRes = await inspectImportBoundaries(noEntryRepo);
    assert.equal(noEntryRes.graphChecked, false, `${tag}: no main/index -> graphChecked false`);
    assert.equal(noEntryRes.findings.some(f => f.code === 'CORE_GRAPH_NOT_CHECKED'), true, `${tag}: reports CORE_GRAPH_NOT_CHECKED`);

    // 3d. Symlink inside packages/ -> SOURCE_ENUMERATION_FAILED.
    const symRepo = await mkRepo('sym', {
      'packages/domain/index.ts': 'export const a = 1;\n',
      'apps/web/src/main.ts': 'export const b = 2;\n',
    });
    await symlink(join(symRepo, 'packages/domain/index.ts'), join(symRepo, 'packages/domain/alias.ts'));
    const symRes = await inspectImportBoundaries(symRepo);
    assert.equal(symRes.findings.some(f => f.code === 'SOURCE_ENUMERATION_FAILED'), true, `${tag}: symlink reports SOURCE_ENUMERATION_FAILED`);

    // 3e. Comprehensive AST violation matrix in a single multi-file synthetic repo!
    const optTarget = pick(rng, OPTIONAL_PACKAGE_NAMES);
    const badRepo = await mkRepo('violations', {
      'packages/domain/index.ts': 'export * from "./src/bad.ts";\n',
      'packages/domain/src/bad.ts': [
        'import fs from "node:fs";',
        'import ext from "some-npm-dep";',
        'import priv from "../../other/src/priv.ts";',
        'import loc from "../../wallet/localnet.ts";',
        'import appSrc from "../../../apps/web/src/main.tsx";',
        'import outside from "../../../outside-script.ts";',
        'export const g1 = window;',
        'export const g2 = globalThis.fetch;',
        'export const g3 = globalThis["indexedDB"];',
        'export const g4 = ethereum;',
        'export const g5 = globalThis.solana;',
        'export const g6 = globalThis["ethereum"];',
        'export const keep = [fs, ext, priv, loc, appSrc, outside];',
      ].join('\n'),
      'packages/other/src/priv.ts': 'export const p = 1;\n',
      'packages/wallet/localnet.ts': 'export const w = 1;\n',
      'packages/chain-solana/localnet.ts': 'export const s = 1;\n',
      'packages/personalization/favorites.ts': 'export const fav = 1;\n',
      [`packages/${optTarget}/index.ts`]: 'export const opt = 1;\n',
      'apps/web/src/localnet/root.ts': 'export const lr = 1;\n',
      'apps/web/src/solana-localnet/root.ts': 'export const sr = 1;\n',
      'apps/web/src/styles.css': [
        '@import "https://example.invalid/a.css";',
        'body { background: url(../../../../outside.png); }',
        `div { background: url(../../../packages/${optTarget}/x.png); }`,
      ].join('\n'),
      'apps/web/src/main.tsx': [
        'import path from "node:path";',
        'import pFav from "../../../packages/personalization/favorites.ts";',
        'import locFac from "../../../packages/wallet/localnet.ts";',
        'import solFac from "../../../packages/chain-solana/localnet.ts";',
        'import locStatic from "./localnet/root.ts";',
        'import solStatic from "./solana-localnet/root.ts";',
        'import pkgPriv from "../../../packages/other/src/priv.ts";',
        `import optMod from "../../../packages/${optTarget}/index.ts";`,
        'import extUrl from "https://example.invalid/m.js";',
        'import escaped from "../../../../escape.ts";',
        'import queryBad from "./localnet/root.ts?raw";',
        'const dyn = x => import(x);',
        'const glob = import.meta.glob("./*.ts");',
        'export const all = [path, pFav, locFac, solFac, locStatic, solStatic, pkgPriv, optMod, extUrl, escaped, queryBad, dyn, glob];',
      ].join('\n'),
      'outside-script.ts': 'export const o = 1;\n',
    });
    const badRes = await inspectImportBoundaries(badRepo);
    const codes = new Set(badRes.findings.map(f => f.code));
    for (const expectedCode of [
      'CORE_NODE_IMPORT',
      'CORE_EXTERNAL_IMPORT',
      'CORE_BROWSER_GLOBAL',
      'CORE_PROVIDER_GLOBAL',
      'CROSS_PACKAGE_PRIVATE_IMPORT',
      'PACKAGE_IMPORT_LOCALNET_FACADE',
      'PACKAGE_IMPORT_APP_SOURCE',
      'PACKAGE_IMPORT_OUTSIDE_BOUNDARY',
      'PERSONALIZATION_OUTSIDE_VAULT_WORKER',
      'APP_LOCALNET_FACADE_OUTSIDE_LOCALNET',
      'APP_LOCALNET_STATIC_IMPORT',
      'APP_PACKAGE_PRIVATE_IMPORT',
      'CORE_GRAPH_FORBIDDEN_MODULE',
      'EXTERNAL_URL_IMPORT',
      'IMPORT_PATH_ESCAPE',
      'NON_LITERAL_IMPORT',
    ]) {
      assert.equal(codes.has(expectedCode), true, `${tag}: violation matrix detected ${expectedCode}`);
    }
  });
});
