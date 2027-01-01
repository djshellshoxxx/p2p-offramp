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
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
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

  // 1. inspectApplicationSource: benign code incl. regex rescan (incl. return/!/&&/||), nested template literals,
  // non-call references to forbidden callees, non-assignment style read, comments, and non-bracket string literals.
  const benignSamples = [
    'const rx = /innerHTML|eval\\(/g; const label = "serviceWorker"; // fetch("x")\nexport const ok = 1;',
    'const nested = `outer ${`inner ${1 + 2} end`} tail`; export const v = nested;',
    'function f(obj) { obj.write("ok"); obj.setAttribute("data-id", "123"); const styleObj = obj.style; return styleObj; }',
    'const cond = true ? /foo/ : /bar/; const arr = [/eval/]; const ret = () => /fetch/;',
    'function g() { const a = !/eval(/; const b = a && /innerHTML/; const c = b || /fetch(/; return /serviceWorker/; }',
    'export const refs = [eval, Function, fetch, WebSocket, XMLHttpRequest, EventSource];',
  ];
  for (let i = 0; i < benignSamples.length; i++) {
    assert.doesNotThrow(
      () => inspectApplicationSource(`src/benign-${i}.ts`, benignSamples[i]),
      `${tag} benign=${i}: clean TS source passes`,
    );
  }

  // Template-literal rescan security probes (kills reScanTemplateToken and templates.pop() bypasses).
  assert.throws(
    () => inspectApplicationSource('src/tpl-xss.ts', 'const s = `a ${1} b ` + el.innerHTML + ` c`;'),
    /^Error: SOURCE_POLICY: src\/tpl-xss\.ts$/,
    `${tag}: forbidden token between template literals detected via reScanTemplateToken`,
  );
  assert.throws(
    () => inspectApplicationSource('src/tpl-pop.ts', 'function f() { const s = `a ${1} b`; } eval("1");'),
    /^Error: SOURCE_POLICY: src\/tpl-pop\.ts$/,
    `${tag}: forbidden call after function closing brace following template detected via templates.pop()`,
  );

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

  // 6. inspectArtifactFiles: clean bundle (multi-byte UTF-8 + all 4 sink tokens) + path guard + complete refusal matrix.
  const cleanFiles = {
    'index.html': '<!doctype html><a href="#/vault/settings">v</a><link rel="stylesheet" href="./assets/app.css"><script type="module" src="./assets/app.js"></script>',
    'assets/app.css': 'body { background-image: url(./font.woff2); }',
    'assets/font.woff2': 'font-bytes',
    'assets/app.js': 'const s = ["innerHTML","outerHTML","insertAdjacentHTML","dangerouslySetInnerHTML","é€"]; export { s };',
  };
  const cleanReport = inspectArtifactFiles(cleanFiles);
  assert.equal(cleanReport.files, 4, `${tag}: clean artifact file count`);
  assert.equal(cleanReport.bundledSinkTokensRequiringFrameworkReview, 4, `${tag}: counts all 4 framework sink tokens`);
  assert.equal(cleanReport.completeXssProof, false, `${tag}: completeXssProof is false`);
  const expectedUtf8Bytes = Object.values(cleanFiles).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  const naiveCharLen = Object.values(cleanFiles).reduce((sum, text) => sum + text.length, 0);
  assert.notEqual(expectedUtf8Bytes, naiveCharLen, `${tag}: fixture contains multi-byte UTF-8`);
  assert.equal(cleanReport.bytes, expectedUtf8Bytes, `${tag}: exact UTF-8 byte total`);

  // Invalid artifact path key inside inspectArtifactFiles -> ARTIFACT_PATH.
  assert.throws(
    () => inspectArtifactFiles({ '../evil.js': 'export const x = 1;' }),
    /^Error: ARTIFACT_PATH$/,
    `${tag}: unsafe artifact key refused via safeArtifactPath`,
  );

  // Case-insensitive collision.
  assert.throws(
    () => inspectArtifactFiles({ 'assets/App.js': '1', 'assets/app.js': '2' }),
    /^Error: ARTIFACT_POLICY: paths$/,
    `${tag}: case-insensitive duplicate paths refused`,
  );

  // Refusal cases across .map, secrets, eval/Function/serviceWorker, HTML (incl. object/embed/prototype ref), CSS, JS (incl. http:).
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
    ['html-object', { 'index.html': '<object data="./a.js"></object>', 'a.js': '' }, 'index.html'],
    ['html-embed', { 'index.html': '<embed src="./a.js">', 'a.js': '' }, 'index.html'],
    ['html-base', { 'index.html': '<base href="./">' }, 'index.html'],
    ['html-style-tag', { 'index.html': '<style>body{}</style>' }, 'index.html'],
    ['html-inline-script', { 'index.html': '<script src="./a.js">alert(1)</script>', 'a.js': '' }, 'index.html'],
    ['html-script-no-src', { 'index.html': '<script></script>' }, 'index.html'],
    ['html-missing-local-ref', { 'index.html': '<script src="./missing.js"></script>' }, 'index.html'],
    ['html-prototype-ref', { 'index.html': '<script src="toString"></script>' }, 'index.html'],
    ['html-external-href', { 'index.html': '<a href="https://example.invalid/">x</a>' }, 'index.html'],
    ['html-bad-hash', { 'index.html': '<a href="#/UPPER">x</a>' }, 'index.html'],
    ['css-at-import', { 'assets/a.css': '@import "./b.css";' }, 'assets/a.css'],
    ['css-external-url', { 'assets/a.css': 'body { background: url(https://example.invalid/a.png); }' }, 'assets/a.css'],
    ['css-dotdot-url', { 'assets/a.css': 'body { background: url(../secret.png); }' }, 'assets/a.css'],
    ['css-mid-dotdot-url', { 'assets/a.css': 'body { background: url(./a/../secret.png); }' }, 'assets/a.css'],
    ['js-import-https', { 'assets/a.js': 'import("https://example.invalid/x.js");' }, 'assets/a.js'],
    ['js-import-http', { 'assets/a.js': 'import("http://example.invalid/x.js");' }, 'assets/a.js'],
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

  // Refusals in qrDecoderGraph (incl. 4 distinct modules with unauthorized path to kill checkedModules allowlist removal).
  assert.throws(() => qrDecoderGraph(validModules.slice(0, 3), validBundle, repoPath), /^Error: QR_DECODER_MODULE$/, `${tag}: short modules refused`);
  assert.throws(
    () => qrDecoderGraph([validModules[0], validModules[0], validModules[2], validModules[3]], validBundle, repoPath),
    /^Error: QR_DECODER_MODULE$/,
    `${tag}: duplicate module path refused`,
  );
  assert.throws(
    () => qrDecoderGraph(
      [validModules[0], validModules[1], { path: 'apps/web/src/main.tsx', sha256: randHex(rng, 32) }, validModules[3]],
      validBundle,
      repoPath,
    ),
    /^Error: QR_DECODER_MODULE: apps\/web\/src\/main\.tsx$/,
    `${tag}: 4 distinct modules containing unauthorized path refused`,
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
    () => qrDecoderGraph(
      validModules,
      {
        ...validBundle,
        'assets/decode.worker-Two2.js': { type: 'chunk', isEntry: true, fileName: 'assets/decode.worker-Two2.js', facadeModuleId: `/repo/${QR_DECODER_ENTRY}`, code: 'export default 2;' },
      },
      repoPath,
    ),
    /^Error: QR_DECODER_ASSET$/,
    `${tag}: two entry chunks refused`,
  );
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
    ['graph-version-2', { ...validQrFiles, [QR_DECODER_GRAPH]: JSON.stringify({ ...graph, version: 2 }) }, 'QR_DECODER_GRAPH'],
    ['graph-scope-wrong', { ...validQrFiles, [QR_DECODER_GRAPH]: JSON.stringify({ ...graph, scope: 'other' }) }, 'QR_DECODER_GRAPH'],
    ['graph-entry-wrong', { ...validQrFiles, [QR_DECODER_GRAPH]: JSON.stringify({ ...graph, entry: 'apps/web/src/other.ts' }) }, 'QR_DECODER_GRAPH'],
    ['graph-modules-short', { ...validQrFiles, [QR_DECODER_GRAPH]: JSON.stringify({ ...graph, modules: validModules.slice(0, 3) }) }, 'QR_DECODER_MODULE'],
    ['graph-jsqr-pin-drift', { ...validQrFiles, [QR_DECODER_GRAPH]: JSON.stringify({ ...graph, modules: validModules.map(m => (m.path.includes('jsqr') ? { ...m, sha256: '0'.repeat(64) } : m)) }) }, 'QR_DECODER_PIN'],
    ['authority-not-none', { ...validQrFiles, [QR_DECODER_GRAPH]: JSON.stringify({ ...graph, authority: 'network' }) }, 'QR_DECODER_GRAPH'],
    ['private-runtime-true', { ...validQrFiles, [QR_DECODER_GRAPH]: JSON.stringify({ ...graph, privateRuntime: true }) }, 'QR_DECODER_GRAPH'],
    ['network-true', { ...validQrFiles, [QR_DECODER_GRAPH]: JSON.stringify({ ...graph, network: true }) }, 'QR_DECODER_GRAPH'],
    ['missing-asset', { [QR_DECODER_GRAPH]: JSON.stringify(graph), 'third-party-licenses.json': validLicensesJson([jsqrLic]) }, 'QR_DECODER_ASSET'],
    ['two-assets', { ...validQrFiles, 'assets/decode.worker-second.js': 'x' }, 'QR_DECODER_ASSET'],
    ['asset-path-mismatch', { ...validQrFiles, [QR_DECODER_GRAPH]: JSON.stringify({ ...graph, asset: { path: 'assets/decode.worker-OTHER.js', sha256: sha256Hex(workerCode) } }) }, 'QR_DECODER_ASSET'],
    ['asset-sha-drift', { ...validQrFiles, [workerAsset]: workerCode + '//drift' }, 'QR_DECODER_ASSET'],
    ['missing-jsqr-license', { ...validQrFiles, 'third-party-licenses.json': validLicensesJson() }, 'LICENSE_ATTRIBUTION_MISSING'],
    ['wrong-jsqr-version', { ...validQrFiles, 'third-party-licenses.json': validLicensesJson([{ ...jsqrLic, version: '1.3.0' }]) }, 'LICENSE_ATTRIBUTION_MISSING'],
    ['wrong-jsqr-id', { ...validQrFiles, 'third-party-licenses.json': validLicensesJson([{ ...jsqrLic, identifier: 'MIT' }]) }, 'LICENSE_ATTRIBUTION_MISSING'],
    ['missing-apache-name', { ...validQrFiles, 'third-party-licenses.json': validLicensesJson([{ ...jsqrLic, text: 'Version 2.0 only' }]) }, 'LICENSE_ATTRIBUTION_MISSING'],
    ['missing-apache-ver', { ...validQrFiles, 'third-party-licenses.json': validLicensesJson([{ ...jsqrLic, text: 'Apache License only' }]) }, 'LICENSE_ATTRIBUTION_MISSING'],
    ['bad-license-json', { ...validQrFiles, 'third-party-licenses.json': '{broken' }, 'LICENSE_ATTRIBUTION_MISSING'],
  ]) {
    assert.throws(
      () => inspectQrArtifact(filesMut, docWithQr, nativeMods),
      err => err instanceof Error && err.message === errCode,
      `${tag} qrArtifact=${label}: refused with ${errCode}`,
    );
  }

  // 4. completeQrWorkerLicense: ENOENT no-op, parseGraph check, append, idempotent match, mismatch (incl. version/text), manifest/license/pin checks.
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

    // Conflicting existing entries (identifier, version, text) -> LICENSE_ATTRIBUTION_MISSING.
    for (const [label, badExisting] of [
      ['bad-id', { name: 'jsqr', version: '1.4.0', identifier: 'MIT', text: JSQR_LICENSE_TEXT }],
      ['bad-ver', { name: 'jsqr', version: '1.3.0', identifier: 'Apache-2.0', text: JSQR_LICENSE_TEXT }],
      ['bad-text', { name: 'jsqr', version: '1.4.0', identifier: 'Apache-2.0', text: 'Apache License Version 2.0 tampered' }],
    ]) {
      await assert.rejects(
        () => completeQrWorkerLicense(outDir, [badExisting], deps),
        /^Error: LICENSE_ATTRIBUTION_MISSING$/,
        `${tag} existing=${label}: conflicting existing jsqr license refused`,
      );
    }

    // Corrupt qr-graph-worker.json -> QR_DECODER_GRAPH (verifies parseGraph runs).
    await writeFile(join(outDir, QR_DECODER_GRAPH), JSON.stringify({ ...graph, authority: 'network' }));
    await assert.rejects(
      () => completeQrWorkerLicense(outDir, [], deps),
      /^Error: QR_DECODER_GRAPH$/,
      `${tag}: tampered qr-graph-worker.json refused via parseGraph`,
    );
    await writeFile(join(outDir, QR_DECODER_GRAPH), JSON.stringify(graph));

    // Tampered package.json fields & LICENSE text -> QR_DECODER_PIN.
    for (const [label, pkgPatch, licText] of [
      ['bad-pkg-name', { name: 'jsqr-other', version: '1.4.0', license: 'Apache-2.0' }, JSQR_LICENSE_TEXT],
      ['bad-pkg-ver', { name: 'jsqr', version: '1.4.1', license: 'Apache-2.0' }, JSQR_LICENSE_TEXT],
      ['bad-pkg-lic', { name: 'jsqr', version: '1.4.0', license: 'MIT' }, JSQR_LICENSE_TEXT],
      ['bad-lic-no-apache', { name: 'jsqr', version: '1.4.0', license: 'Apache-2.0' }, 'Version 2.0 only'],
      ['bad-lic-no-ver', { name: 'jsqr', version: '1.4.0', license: 'Apache-2.0' }, 'Apache License only'],
    ]) {
      await writeFile(join(deps, 'jsqr/package.json'), JSON.stringify(pkgPatch));
      await writeFile(join(deps, 'jsqr/LICENSE'), licText);
      await assert.rejects(
        () => completeQrWorkerLicense(outDir, [], deps),
        /^Error: QR_DECODER_PIN$/,
        `${tag} depTamper=${label}: refused with QR_DECODER_PIN`,
      );
    }
    await writeFile(join(deps, 'jsqr/package.json'), JSON.stringify({ name: 'jsqr', version: '1.4.0', license: 'Apache-2.0' }));
    await writeFile(join(deps, 'jsqr/LICENSE'), JSQR_LICENSE_TEXT);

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
test('PBT: source-locale localizeShellHtml exact positional placeholder substitution and missing/duplicate/unknown refusals', () => {
  const seed = 0x10530001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=source-locale`;
  const copy = englishGroup('document');
  const expectedByMarker = {
    __P2P_SOURCE_LANG__: SOURCE_LOCALE.locale,
    __P2P_SOURCE_DIRECTION__: SOURCE_LOCALE.direction,
    __P2P_SOURCE_TITLE__: copy.title,
    __P2P_SOURCE_LOADING__: copy.loading,
    __P2P_SOURCE_NOSCRIPT__: copy.noscript,
    __P2P_SOURCE_POLICY_NOTICE__: copy.policyNotice,
  };
  const markers = Object.keys(expectedByMarker);

  // 1. Seeded permutations of all 6 markers substitute into exact positional slots (no swapped/blanked values).
  for (let trial = 0; trial < 12; trial++) {
    const shuffled = [...markers].sort(() => rng() - 0.5);
    const tpl = shuffled.map((m, i) => `<div data-i="${i}">${m}</div>`).join('\n');
    const expected = shuffled.map((m, i) => `<div data-i="${i}">${expectedByMarker[m]}</div>`).join('\n');
    const out = localizeShellHtml(tpl);
    assert.equal(out.includes('__P2P_SOURCE_'), false, `${tag} trial=${trial}: no leftover marker`);
    assert.equal(out, expected, `${tag} trial=${trial}: exact positional substitution for all 6 markers`);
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

  // 1. offlinePolicy, localnetPolicy, policyMarkup global attribute escaping (repeated &, ", <).
  const offMeta = offlinePolicy('meta');
  const locMeta = localnetPolicy('meta', 'ws://127.0.0.1:7777');
  assert.deepEqual(offMeta.manifest.connectOrigins, [], `${tag}: offline policy has zero connectOrigins`);
  assert.deepEqual(locMeta.manifest.connectOrigins, ['ws://127.0.0.1:7777'], `${tag}: localnet policy pins exact relay origin`);
  const escaped = policyMarkup({ meta: [{ httpEquiv: 'X-Test', content: 'a&b&"c"d<e<' }, { name: 'referrer', content: 'no-referrer' }] });
  assert.equal(
    escaped,
    '<meta http-equiv="X-Test" content="a&amp;b&amp;&quot;c&quot;d&lt;e&lt;">\n    <meta name="referrer" content="no-referrer">',
    `${tag}: policyMarkup globally escapes repeated & " < and formats httpEquiv/name meta tags`,
  );

  // 2. assertModuleAdmitted across default, localnet, solanaLocalnet, and privateWorker flags.
  // Invalid inputs & mutual exclusion.
  assert.throws(() => assertModuleAdmitted(''), /^Error: NON_CORE_MODULE$/, `${tag}: empty path refused`);
  assert.throws(() => assertModuleAdmitted(null), /^Error: NON_CORE_MODULE$/, `${tag}: non-string path refused`);
  assert.throws(() => assertModuleAdmitted('apps/web/src/main.tsx', true, true, false), /^Error: LOCALNET_PROFILE_EXCLUSIVE$/, `${tag}: localnet && solanaLocalnet refused`);
  assert.throws(() => assertModuleAdmitted(QR_DECODER_ENTRY, false, false, true), /^Error: QR_DECODER_SCOPE:/, `${tag}: QR decoder refused in native worker`);
  for (const badSyntax of ['/abs.ts', 'a/', 'a//b.ts', 'a\\b.ts', 'C:/x.ts', 'a/b.ts?raw', 'a/b.ts#h', 'a/%2e.ts', '../outside.ts', 'a/../b.ts', '.', 'apps/web/src/a\u0000.ts', 'apps/web/src/a\u001f.ts', 'apps/web/src/a\u007f.ts']) {
    assert.throws(() => assertModuleAdmitted(badSyntax), /^Error: NON_CORE_MODULE$/, `${tag} syntax=${JSON.stringify(badSyntax)}: refused`);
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

  // Default profile admissions & refusals (incl. case-insensitive LOCALNET_ONLY_MODULES checks).
  for (const ok of ['apps/web/src/main.tsx', 'packages/domain/src/index.ts', 'node_modules/react/index.js', 'node_modules/scheduler/index.js']) {
    assert.doesNotThrow(() => assertModuleAdmitted(ok, false, false, false), `${tag} defaultOk=${ok}: admitted`);
  }
  for (const bad of [
    'apps/web/src/localnet/LocalnetRoot.tsx',
    'APPS/WEB/SRC/LOCALNET/LocalnetRoot.tsx',
    'apps/web/src/solana-localnet/SolanaLocalnetRoot.tsx',
    'packages/wallet/localnet.ts',
    'PACKAGES/WALLET/LOCALNET.TS',
    'packages/wallet/src/discovery.ts',
    'packages/wallet/src/evm-execution.ts',
    'packages/chain-evm/src/reader.ts',
    'packages/chain-solana/src/codec.ts',
    'packages/relay/src/pool.ts',
    'packages/exchange/src/exchange.ts',
    'PACKAGES/EXCHANGE/SRC/exchange.ts',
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

  // EVM localnet profile admissions & refusals (incl. test/tests/fixtures bans).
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
    'apps/web/src/test/helper.ts',
    'packages/domain/fixtures/sample.ts',
  ]) {
    assert.throws(() => assertModuleAdmitted(bad, true, false, false), /^Error: NON_CORE_MODULE$/, `${tag} localnetBad=${bad}: refused`);
  }
  assert.throws(
    () => assertModuleAdmitted('node_modules/evil-pkg/index.js', true, false, false),
    /^Error: UNREVIEWED_DEPENDENCY:/,
    `${tag}: unreviewed dep refused in localnet`,
  );

  // Solana localnet profile admissions & refusals (incl. packages/domain/localnet.ts & test/tests/fixtures).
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
    'packages/domain/localnet.ts',
    'packages/chain-evm/src/reader.ts',
    'packages/relay/src/pool.ts',
    'foo/packages/chain-solana/src/codec.ts',
    'apps/web/src/tests/helper.ts',
    'packages/chain-solana/fixtures/sample.ts',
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

  // Header delivery does not inject a meta CSP, so a script tag before the placeholder is permitted (kills delivery === 'meta' -> true).
  const headerPlugin = staticBuildPlugin(ROOT, 'header', false);
  const headerInjected = headerPlugin.transformIndexHtml.handler('<html><head><script src="./a.js"></script><!-- OFFLINE_CONTENT_POLICY --></head></html>');
  assert.equal(headerInjected.includes('<!-- OFFLINE_CONTENT_POLICY -->'), false, `${tag}: header delivery replaces placeholder even after script`);
  assert.equal(headerInjected.includes('http-equiv="Content-Security-Policy"'), false, `${tag}: header delivery omits meta CSP`);

  // 4. generateBundle end-to-end with synthetic temp repo & Rollup context!
  await withTempDir('pbt-sbp-', async repo => {
    await writeTree(repo, {
      'apps/web/index.html': '<!doctype html><html><head><!-- OFFLINE_CONTENT_POLICY --></head><body></body></html>\n',
      'apps/web/src/main.tsx': `export const v = '${randHex(rng, 6)}';\n`,
      'apps/web/src/xss.ts': 'export const bad = el => { el.innerHTML = "x"; };\n',
      'apps/web/src/ws-bad.ts': 'export const bad = u => new WebSocket(u);\n',
      'apps/web/src/style.css': 'body { color: #222; }\n',
      'apps/web/src/bad.css': '@import "./other.css";\n',
      'apps/web/src/bad-url.css': 'body { background: url(./img.png); }\n',
      'apps/web/src/bad.wasm': 'wasm',
      'apps/web/src/localnet/ws-bad.ts': 'export const bad = u => new WebSocket(u);\n',
      'packages/relay/src/pool.ts': 'export const open = u => new WebSocket(u);\n',
      'apps/web/src/solana-localnet/rpc.ts': 'export const call = u => fetch(u);\n',
      'apps/web/src/solana-localnet/fetch-bad.ts': 'export const call = u => fetch(u);\n',
      'apps/web/src/qr/decode.worker.ts': 'export const entry = 1;\n',
      'apps/web/src/qr/decoder.ts': 'export const dec = 1;\n',
      'apps/web/src/qr/protocol.ts': 'export const proto = 1;\n',
      'node_modules/jsqr/dist/jsQR.js': JSQR_DIST_BYTES,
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

    // Non-worker document builds for localnet and solanaLocalnet emit profile-specific _headers & content-policy.json (kills hardcoding offlinePolicy('header')).
    const locDocRelay = 'ws://127.0.0.1:7777';
    const locDocEmit = await runBundle(
      staticBuildPlugin(repo, 'meta', false, { relayOrigin: locDocRelay }),
      [join(repo, 'apps/web/src/main.tsx')],
      { 'assets/app.js': { type: 'chunk', code: 'export const x = 1;' } },
    );
    const expectedLocHdr = buildLocalnetContentPolicy({ version: 1, releaseId: 'local-development', delivery: 'header', relayOrigin: locDocRelay });
    const locHdrCsp = /^\s*Content-Security-Policy: (.*)$/m.exec(locDocEmit['_headers'])?.[1];
    assert.equal(locHdrCsp, expectedLocHdr.headers['Content-Security-Policy'], `${tag}: localnet document _headers carries exact localnet CSP`);
    assert.deepEqual(JSON.parse(locDocEmit['content-policy.json']).manifest.connectOrigins, [locDocRelay], `${tag}: localnet document content-policy pins relayOrigin`);

    const solDocRpc = 'http://127.0.0.1:8899';
    const solDocEmit = await runBundle(
      staticBuildPlugin(repo, 'meta', false, null, { rpcOrigin: solDocRpc }),
      [join(repo, 'apps/web/src/main.tsx')],
      { 'assets/app.js': { type: 'chunk', code: 'export const x = 1;' } },
    );
    const expectedSolHdr = buildSolanaLocalnetContentPolicy({ version: 1, releaseId: 'local-development', delivery: 'header', rpcOrigin: solDocRpc });
    const solHdrCsp = /^\s*Content-Security-Policy: (.*)$/m.exec(solDocEmit['_headers'])?.[1];
    assert.equal(solHdrCsp, expectedSolHdr.headers['Content-Security-Policy'], `${tag}: solana document _headers carries exact solana CSP`);
    assert.deepEqual(JSON.parse(solDocEmit['content-policy.json']).manifest.connectOrigins, [solDocRpc], `${tag}: solana document content-policy pins rpcOrigin`);

    // QR decoder worker happy path in default profile emits qr-graph-worker.json!
    const qrEmit = await runBundle(
      staticBuildPlugin(repo, 'meta', true),
      QR_DECODER_MODULES.map(rel => join(repo, rel)),
      {
        'assets/decode.worker-ok1.js': {
          type: 'chunk',
          isEntry: true,
          fileName: 'assets/decode.worker-ok1.js',
          facadeModuleId: join(repo, QR_DECODER_ENTRY),
          code: 'export const ok = 1;',
        },
      },
    );
    const qrGraph = JSON.parse(qrEmit[QR_DECODER_GRAPH]);
    assert.equal(qrGraph.scope, 'public-qr-decoder', `${tag}: QR worker emits public-qr-decoder graph`);
    assert.equal(qrGraph.asset.path, 'assets/decode.worker-ok1.js', `${tag}: QR worker graph binds emitted asset path`);
    assert.equal(qrGraph.modules.length, 4, `${tag}: QR worker graph binds all 4 modules`);

    // QR decoder STILL runs inspectApplicationSource on node_modules/jsqr/dist/jsQR.js (before qrDecoderGraph pin check)!
    await writeFile(join(repo, 'node_modules/jsqr/dist/jsQR.js'), 'export const bad = el => { el.innerHTML = "x"; };\n');
    await assert.rejects(
      () => runBundle(
        staticBuildPlugin(repo, 'meta', true),
        QR_DECODER_MODULES.map(rel => join(repo, rel)),
        {
          'assets/decode.worker-ok1.js': {
            type: 'chunk',
            isEntry: true,
            fileName: 'assets/decode.worker-ok1.js',
            facadeModuleId: join(repo, QR_DECODER_ENTRY),
            code: 'export const ok = 1;',
          },
        },
      ),
      /^Error: SOURCE_POLICY: node_modules\/jsqr\/dist\/jsQR\.js$/,
      `${tag}: QR decoder enforces inspectApplicationSource on node_modules/jsqr`,
    );
    await writeFile(join(repo, 'node_modules/jsqr/dist/jsQR.js'), JSQR_DIST_BYTES);

    // Localnet allows new WebSocket ONLY in pool.ts; Solana localnet worker allows fetch ONLY in rpc.ts (worker=true).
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

    // Source-policy, scoped-permission, CSS, artifact-policy, and asset-origin refusals inside generateBundle!
    await assert.rejects(() => runBundle(staticBuildPlugin(repo, 'meta', false), [join(repo, 'apps/web/src/xss.ts')]), /^Error: SOURCE_POLICY: apps\/web\/src\/xss\.ts$/, `${tag}: inspectApplicationSource enforced in generateBundle`);
    await assert.rejects(() => runBundle(staticBuildPlugin(repo, 'meta', false), [join(repo, 'apps/web/src/ws-bad.ts')]), /^Error: SOURCE_POLICY: apps\/web\/src\/ws-bad\.ts$/, `${tag}: WebSocket refused in default generateBundle`);
    await assert.rejects(() => runBundle(staticBuildPlugin(repo, 'meta', true, { relayOrigin: 'ws://127.0.0.1:7777' }), [join(repo, 'apps/web/src/localnet/ws-bad.ts')]), /^Error: SOURCE_POLICY: apps\/web\/src\/localnet\/ws-bad\.ts$/, `${tag}: WebSocket refused outside pool.ts in localnet`);
    await assert.rejects(() => runBundle(staticBuildPlugin(repo, 'meta', true, null, { rpcOrigin: 'http://127.0.0.1:8899' }), [join(repo, 'apps/web/src/solana-localnet/fetch-bad.ts')]), /^Error: SOURCE_POLICY: apps\/web\/src\/solana-localnet\/fetch-bad\.ts$/, `${tag}: fetch refused outside rpc.ts in solana worker`);
    await assert.rejects(() => runBundle(staticBuildPlugin(repo, 'meta', false, null, { rpcOrigin: 'http://127.0.0.1:8899' }), [join(repo, 'apps/web/src/solana-localnet/rpc.ts')]), /^Error: SOURCE_POLICY: apps\/web\/src\/solana-localnet\/rpc\.ts$/, `${tag}: fetch refused in solana document mode`);
    await assert.rejects(() => runBundle(staticBuildPlugin(repo, 'meta', false), [join(repo, 'apps/web/src/main.tsx')], { 'assets/evil.js': { type: 'chunk', code: 'eval("1");' } }), /^Error: ARTIFACT_POLICY: assets\/evil\.js$/, `${tag}: inspectArtifactFiles enforced on output chunks`);
    await assert.rejects(() => runBundle(staticBuildPlugin(repo, 'meta', false), [join(repo, 'apps/web/src/main.tsx')], { 'assets/app.js.map': { type: 'asset', fileName: 'assets/app.js.map', source: '{}' } }), /^Error: ARTIFACT_POLICY: assets\/app\.js\.map$/, `${tag}: inspectArtifactFiles enforced on output assets`);
    await assert.rejects(() => runBundle(staticBuildPlugin(repo, 'meta', false), ['\0evil-virtual']), /^Error: NON_CORE_MODULE$/, `${tag}: unknown virtual module refused`);
    await assert.rejects(() => runBundle(staticBuildPlugin(repo, 'meta', false), [join(repo, 'apps/web/src/main.tsx')], {}, new Set([join(repo, 'apps/web/src/main.tsx')])), /^Error: EXTERNAL_MODULE$/, `${tag}: external module refused`);
    await assert.rejects(() => runBundle(staticBuildPlugin(repo, 'meta', false), [join(repo, 'apps/web/src/bad.wasm')]), /^Error: UNREVIEWED_MODULE_TYPE$/, `${tag}: .wasm module refused`);
    await assert.rejects(() => runBundle(staticBuildPlugin(repo, 'meta', false), [join(repo, 'apps/web/src/link.tsx')]), /^Error: NON_CORE_MODULE$/, `${tag}: symlinked module refused`);
    await assert.rejects(() => runBundle(staticBuildPlugin(repo, 'meta', false), [join(repo, 'apps/web/src/bad.css')]), /^Error: SOURCE_POLICY: apps\/web\/src\/bad\.css$/, `${tag}: CSS @import refused in generateBundle`);
    await assert.rejects(() => runBundle(staticBuildPlugin(repo, 'meta', false), [join(repo, 'apps/web/src/bad-url.css')]), /^Error: SOURCE_POLICY: apps\/web\/src\/bad-url\.css$/, `${tag}: CSS url(...) refused in generateBundle`);
    await assert.rejects(
      () => runBundle(staticBuildPlugin(repo, 'meta', true, { relayOrigin: 'ws://127.0.0.1:7777' }), [join(repo, QR_DECODER_ENTRY)]),
      /^Error: QR_DECODER_SCOPE$/,
      `${tag}: QR decoder worker refused in localnet profile`,
    );
    await assert.rejects(
      () => runBundle(
        staticBuildPlugin(repo, 'meta', false),
        [join(repo, 'apps/web/src/main.tsx')],
        { 'index.html': { type: 'asset', fileName: 'index.html', source: '<!doctype html>', originalFileNames: ['src/main.tsx'] } },
      ),
      /^Error: NON_CORE_MODULE$/,
      `${tag}: index.html asset with wrong originalFileNames refused`,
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
test('PBT: testnet-trust fail-closed KEY_UNPINNED, signature/expiry/asset/keyId/ABI/network checks, rollback protection, and loadTestnetTrust', async () => {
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

    // 1b. Non-rollback verifyRelease failures: expired manifest, tampered signature, tampered signed registry!
    assert.deepEqual(
      await verifyTestnetTrust(okRoot, { nowSeconds: () => FIXED_NOW + 31 * 86_400, pinnedKeyId: owner.keyId }),
      { ok: false, error: { code: 'MANIFEST_EXPIRED' } },
      `${tag}: expired manifest -> MANIFEST_EXPIRED`,
    );
    const badSigRoot = join(base, 'bad-sig');
    await writeTestnetTrust(badSigRoot, { now: FIXED_NOW, owner, sequence: 3 });
    const rawEnv = JSON.parse(await readFile(resolve(badSigRoot, TESTNET_TRUST_FILES.envelope), 'utf8'));
    const sigBytes = Buffer.from(rawEnv.signature, 'base64url');
    sigBytes[0] ^= 0xff;
    await writeFile(resolve(badSigRoot, TESTNET_TRUST_FILES.envelope), JSON.stringify({ ...rawEnv, signature: sigBytes.toString('base64url') }));
    assert.deepEqual(
      await verifyTestnetTrust(badSigRoot, { nowSeconds, pinnedKeyId: owner.keyId }),
      { ok: false, error: { code: 'SIGNATURE_INVALID' } },
      `${tag}: tampered signature -> SIGNATURE_INVALID`,
    );
    const badRegBytesRoot = join(base, 'bad-reg-bytes');
    await writeTestnetTrust(badRegBytesRoot, { now: FIXED_NOW, owner, sequence: 3 });
    const origRegBytes = await readFile(resolve(badRegBytesRoot, TESTNET_TRUST_FILES.registry));
    await writeFile(resolve(badRegBytesRoot, TESTNET_TRUST_FILES.registry), Buffer.concat([origRegBytes, Buffer.from(' ')]));
    assert.deepEqual(
      await verifyTestnetTrust(badRegBytesRoot, { nowSeconds, pinnedKeyId: owner.keyId }),
      { ok: false, error: { code: 'ASSET_MISMATCH' } },
      `${tag}: modified registry bytes after signing -> ASSET_MISMATCH`,
    );

    // 1c. Caller-supplied highestSequence rollback guard (without sepolia.accepted.json).
    assert.deepEqual(
      await verifyTestnetTrust(okRoot, { nowSeconds, pinnedKeyId: owner.keyId, highestSequence: 4 }),
      { ok: false, error: { code: 'RELEASE_ROLLBACK' } },
      `${tag}: caller highestSequence > manifest sequence -> RELEASE_ROLLBACK`,
    );

    // 2. Rollback protection via sepolia.accepted.json (same seq+same hash ok; same seq+other hash -> RELEASE_ROLLBACK;
    // higher accepted seq -> RELEASE_ROLLBACK; malformed accepted incl. isolated bad-hex regex -> ACCEPTED_INVALID).
    await writeFile(resolve(okRoot, TESTNET_ACCEPTED_FILE), JSON.stringify({ sequence: 3, manifestSha256: info.manifestSha256 }));
    assert.equal((await verifyTestnetTrust(okRoot, { nowSeconds, pinnedKeyId: owner.keyId })).ok, true, `${tag}: identical accepted manifest passes`);
    await writeFile(resolve(okRoot, TESTNET_ACCEPTED_FILE), JSON.stringify({ sequence: 3, manifestSha256: randHex(rng, 32) }));
    assert.deepEqual(await verifyTestnetTrust(okRoot, { nowSeconds, pinnedKeyId: owner.keyId }), { ok: false, error: { code: 'RELEASE_ROLLBACK' } }, `${tag}: same seq different manifest -> RELEASE_ROLLBACK`);
    await writeFile(resolve(okRoot, TESTNET_ACCEPTED_FILE), JSON.stringify({ sequence: 4, manifestSha256: randHex(rng, 32) }));
    assert.deepEqual(await verifyTestnetTrust(okRoot, { nowSeconds, pinnedKeyId: owner.keyId }), { ok: false, error: { code: 'RELEASE_ROLLBACK' } }, `${tag}: lower seq than accepted -> RELEASE_ROLLBACK`);
    for (const [label, badAcc] of [
      ['bad-json', '{broken'],
      ['seq-0', JSON.stringify({ sequence: 0, manifestSha256: 'a'.repeat(64) })],
      ['bad-hex-only', JSON.stringify({ sequence: 1, manifestSha256: 'Z'.repeat(64) })],
      ['extra-key', JSON.stringify({ sequence: 1, manifestSha256: 'a'.repeat(64), extra: 1 })],
    ]) {
      await writeFile(resolve(okRoot, TESTNET_ACCEPTED_FILE), badAcc);
      assert.deepEqual(await verifyTestnetTrust(okRoot, { nowSeconds, pinnedKeyId: owner.keyId }), { ok: false, error: { code: 'ACCEPTED_INVALID' } }, `${tag} accepted=${label}: -> ACCEPTED_INVALID`);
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

    // 6. Validly signed non-Sepolia registry -> NETWORK; custom genesisHash override honored!
    const badNetRoot = join(base, 'bad-net');
    const mainnetReg = fixtureRegistry();
    mainnetReg.networks[0].chainIdentity = '1';
    await writeTestnetTrust(badNetRoot, { now: FIXED_NOW, owner, registry: mainnetReg });
    assert.deepEqual(await verifyTestnetTrust(badNetRoot, { nowSeconds, pinnedKeyId: owner.keyId }), { ok: false, error: { code: 'NETWORK' } }, `${tag}: signed non-Sepolia chainId -> NETWORK`);

    const customGen = `0x${randHex(rng, 32)}`;
    const customGenReg = fixtureRegistry();
    customGenReg.networks[0].genesisHash = customGen;
    const customGenRoot = join(base, 'custom-genesis');
    await writeTestnetTrust(customGenRoot, { now: FIXED_NOW, owner, registry: customGenReg });
    assert.deepEqual(await verifyTestnetTrust(customGenRoot, { nowSeconds, pinnedKeyId: owner.keyId }), { ok: false, error: { code: 'NETWORK' } }, `${tag}: custom genesis refused under default Sepolia pin`);
    assert.equal((await verifyTestnetTrust(customGenRoot, { nowSeconds, pinnedKeyId: owner.keyId, genesisHash: customGen })).ok, true, `${tag}: matching genesisHash override accepted`);
  });
});

// ============================================================================
// TEST 6: apps/web/scripts/build.mjs (scanBuild + buildWeb guards)
// ============================================================================
test('PBT: build.mjs scanBuild profile isolation, single-signal contamination refusals, and buildWeb fail-closed guards', async () => {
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

    // 2. Clean demo & testnet scans + ISOLATED single-signal contamination refusals (zero cross-signal shadowing).
    const demoDir = await mkDir('demo-ok', makeMinimalBuildFiles({
      extraDocModules: [{ path: 'apps/web/src/demo/samples.ts', sha256: randHex(rng, 32) }],
      extraJs: `export const m = '${SYNTHETIC_MARKERS[0]}';\n`,
    }));
    assert.equal((await scanBuild(demoDir, { syntheticDemo: true })).syntheticDemo, true, `${tag}: demo scan passes`);
    await assert.rejects(() => scanBuild(defDir, { syntheticDemo: true }), /^Error: SYNTHETIC_DEMO_DATA_MISSING$/, `${tag}: default dir fails demo scan`);
    const demoMarkerOnly = await mkDir('demo-marker-only', makeMinimalBuildFiles({ extraJs: `export const m = '${SYNTHETIC_MARKERS[0]}';\n` }));
    await assert.rejects(() => scanBuild(demoMarkerOnly), /^Error: SYNTHETIC_DATA_IN_DEFAULT_BUILD$/, `${tag}: synthetic marker alone rejected in default scan`);
    const demoModOnly = await mkDir('demo-mod-only', makeMinimalBuildFiles({ extraDocModules: [{ path: 'apps/web/src/demo/samples.ts', sha256: randHex(rng, 32) }] }));
    await assert.rejects(() => scanBuild(demoModOnly), /^Error: SYNTHETIC_DATA_IN_DEFAULT_BUILD$/, `${tag}: demo graph module alone rejected in default scan`);

    const tnDir = await mkDir('testnet-ok', makeMinimalBuildFiles({
      extraDocModules: [{ path: 'apps/web/src/testnet/sepolia-source.ts', sha256: randHex(rng, 32) }],
      extraJs: `export const fmt = '${TESTNET_TRUST_FORMAT_PREFIX}v2';\n`,
    }));
    assert.equal((await scanBuild(tnDir, { testnet: true })).testnet, true, `${tag}: testnet scan passes`);
    await assert.rejects(() => scanBuild(defDir, { testnet: true }), /^Error: TESTNET_TRUST_DATA_MISSING$/, `${tag}: default dir fails testnet scan`);
    const tnPrefixOnly = await mkDir('tn-prefix-only', makeMinimalBuildFiles({ extraJs: `export const fmt = '${TESTNET_TRUST_FORMAT_PREFIX}v2';\n` }));
    await assert.rejects(() => scanBuild(tnPrefixOnly), /^Error: TESTNET_DATA_IN_NON_TESTNET_BUILD$/, `${tag}: testnet prefix alone rejected in default scan`);
    const tnModOnly = await mkDir('tn-mod-only', makeMinimalBuildFiles({ extraDocModules: [{ path: 'apps/web/src/testnet/sepolia-source.ts', sha256: randHex(rng, 32) }] }));
    await assert.rejects(() => scanBuild(tnModOnly), /^Error: TESTNET_DATA_IN_NON_TESTNET_BUILD$/, `${tag}: testnet graph module alone rejected in default scan`);

    // Isolated localnet contamination signals in default build: ws:// alone, LOCALNET_MARKERS alone, policy profile alone, graph module alone!
    const wsOnly = await mkDir('ws-only', makeMinimalBuildFiles({ extraJs: 'export const relay = "ws://127.0.0.1:7777";\n' }));
    await assert.rejects(() => scanBuild(wsOnly), /^Error: LOCALNET_DATA_IN_NON_LOCALNET_BUILD$/, `${tag}: bare ws:// string rejected in default scan`);
    const locMarkerOnly = await mkDir('loc-marker-only', makeMinimalBuildFiles({ extraJs: `export const m = '${LOCALNET_MARKERS[0]}';\n` }));
    await assert.rejects(() => scanBuild(locMarkerOnly), /^Error: LOCALNET_DATA_IN_NON_LOCALNET_BUILD$/, `${tag}: localnet marker alone rejected in default scan`);
    const locModOnly = await mkDir('loc-mod-only', makeMinimalBuildFiles({ extraDocModules: [{ path: 'apps/web/src/localnet/LocalnetRoot.tsx', sha256: randHex(rng, 32) }] }));
    await assert.rejects(() => scanBuild(locModOnly), /^Error: LOCALNET_DATA_IN_NON_LOCALNET_BUILD$/, `${tag}: localnet graph module alone rejected in default scan`);
    const locPolOnlyFiles = makeMinimalBuildFiles();
    const parsedDefPol = JSON.parse(locPolOnlyFiles['content-policy.json']);
    parsedDefPol.manifest.profile = 'localnet';
    locPolOnlyFiles['content-policy.json'] = JSON.stringify(parsedDefPol);
    const locPolOnly = await mkDir('loc-pol-only', locPolOnlyFiles);
    await assert.rejects(() => scanBuild(locPolOnly), /^Error: LOCALNET_DATA_IN_NON_LOCALNET_BUILD$/, `${tag}: localnet content-policy profile alone rejected in default scan`);

    // 3. Clean EVM localnet & Solana localnet scans + complete policy/release/marker/license checks!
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

    const locRelEnabled = await mkDir('localnet-rel1', { ...locFiles, 'assets/app.js': `export const cfg = { ReleaseEnabled: 1, fmt: '${LOCALNET_MARKERS[0]}', banner: '${LOCALNET_MARKERS[1]}' };\n` });
    await assert.rejects(() => scanBuild(locRelEnabled, { localnet: { relayOrigin } }), /^Error: LOCALNET_RELEASE_ENABLED$/, `${tag}: localnet ReleaseEnabled=1 refused`);
    const locNoStated = await mkDir('localnet-nostated', { ...locFiles, 'assets/app.js': `export const cfg = { fmt: '${LOCALNET_MARKERS[0]}', banner: '${LOCALNET_MARKERS[1]}' };\n` });
    await assert.rejects(() => scanBuild(locNoStated, { localnet: { relayOrigin } }), /^Error: LOCALNET_RELEASE_ENABLED$/, `${tag}: localnet missing ReleaseEnabled statement refused`);
    const locPolRel1Files = { ...locFiles, 'content-policy.json': JSON.stringify({ ...JSON.parse(locFiles['content-policy.json']), ReleaseEnabled: 1 }) };
    const locPolRel1 = await mkDir('localnet-pol-rel1', locPolRel1Files);
    await assert.rejects(() => scanBuild(locPolRel1, { localnet: { relayOrigin } }), /^Error: LOCALNET_RELEASE_ENABLED$/, `${tag}: localnet policy.ReleaseEnabled=1 refused`);
    const locBadPol = await mkDir('localnet-badpol', { ...locFiles, '_headers': '/*\n  Content-Security-Policy: default-src *\n' });
    await assert.rejects(() => scanBuild(locBadPol, { localnet: { relayOrigin } }), /^Error: LOCALNET_POLICY_MISMATCH$/, `${tag}: localnet bad CSP header refused`);
    const locBadMeta = await mkDir('localnet-badmeta', { ...locFiles, 'index.html': '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><link rel="stylesheet" href="./assets/app.css"></head><body><script type="module" src="./assets/app.js"></script></body></html>\n' });
    await assert.rejects(() => scanBuild(locBadMeta, { localnet: { relayOrigin } }), /^Error: LOCALNET_POLICY_MISMATCH$/, `${tag}: localnet bad document meta CSP refused`);
    const locNoLic = await mkDir('localnet-nolic', { ...locFiles, 'third-party-licenses.json': validLicensesJson() });
    await assert.rejects(() => scanBuild(locNoLic, { localnet: { relayOrigin } }), /^Error: LICENSE_ATTRIBUTION_MISSING$/, `${tag}: localnet missing @noble license refused`);
    const locNoRoot = await mkDir('localnet-noroot', {
      ...locFiles,
      'core-graph-document.json': JSON.stringify({ version: 1, scope: 'document', modules: [{ path: 'apps/web/src/main.tsx', sha256: 'a'.repeat(64) }] }, null, 2) + '\n',
    });
    await assert.rejects(() => scanBuild(locNoRoot, { localnet: { relayOrigin } }), /^Error: LOCALNET_DATA_MISSING$/, `${tag}: localnet missing LocalnetRoot.tsx graph entry refused`);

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
    // Isolated single-signal Solana contamination in default build: graph module alone, marker alone, policy profile alone!
    const solLeakOnly = await mkDir('solana-leak-only', makeMinimalBuildFiles({
      extraDocModules: [{ path: 'apps/web/src/solana-localnet/SolanaLocalnetRoot.tsx', sha256: randHex(rng, 32) }],
    }));
    await assert.rejects(() => scanBuild(solLeakOnly), /^Error: SOLANA_DATA_IN_NON_SOLANA_BUILD$/, `${tag}: solana module without @noble triggers SOLANA_DATA_IN_NON_SOLANA_BUILD`);
    const solMarkerOnly = await mkDir('solana-marker-only', makeMinimalBuildFiles({ extraJs: `export const m = '${SOLANA_LOCALNET_MARKERS[0]}';\n` }));
    await assert.rejects(() => scanBuild(solMarkerOnly), /^Error: SOLANA_DATA_IN_NON_SOLANA_BUILD$/, `${tag}: solana marker alone triggers SOLANA_DATA_IN_NON_SOLANA_BUILD`);
    const solPolOnlyFiles = makeMinimalBuildFiles();
    const parsedSolPol = JSON.parse(solPolOnlyFiles['content-policy.json']);
    parsedSolPol.manifest.profile = 'solana-localnet';
    solPolOnlyFiles['content-policy.json'] = JSON.stringify(parsedSolPol);
    const solPolOnly = await mkDir('solana-pol-only', solPolOnlyFiles);
    await assert.rejects(() => scanBuild(solPolOnly), /^Error: SOLANA_DATA_IN_NON_SOLANA_BUILD$/, `${tag}: solana content-policy profile alone triggers SOLANA_DATA_IN_NON_SOLANA_BUILD`);

    const solRel1 = await mkDir('solana-rel1', { ...solFiles, 'assets/app.js': `export const cfg = { ReleaseEnabled: 1, fmt: '${SOLANA_LOCALNET_MARKERS[0]}', banner: '${SOLANA_LOCALNET_MARKERS[1]}' };\n` });
    await assert.rejects(() => scanBuild(solRel1, { solanaLocalnet: { rpcOrigin } }), /^Error: SOLANA_LOCALNET_RELEASE_ENABLED$/, `${tag}: solana ReleaseEnabled=1 refused`);
    const solNoStated = await mkDir('solana-nostated', { ...solFiles, 'assets/app.js': `export const cfg = { fmt: '${SOLANA_LOCALNET_MARKERS[0]}', banner: '${SOLANA_LOCALNET_MARKERS[1]}' };\n` });
    await assert.rejects(() => scanBuild(solNoStated, { solanaLocalnet: { rpcOrigin } }), /^Error: SOLANA_LOCALNET_RELEASE_ENABLED$/, `${tag}: solana missing ReleaseEnabled statement refused`);
    const solNoRpc = await mkDir('solana-norpc', {
      ...solFiles,
      'core-graph-worker.json': JSON.stringify({
        version: 1,
        scope: 'native-worker',
        modules: [
          { path: 'apps/web/src/workers/vault.worker.ts', sha256: 'b'.repeat(64) },
          { path: 'node_modules/@noble/hashes/sha2.js', sha256: randHex(rng, 32) },
        ],
      }, null, 2) + '\n',
    });
    await assert.rejects(() => scanBuild(solNoRpc, { solanaLocalnet: { rpcOrigin } }), /^Error: SOLANA_LOCALNET_DATA_MISSING$/, `${tag}: solana missing rpc.ts graph entry refused`);
    const solBadPol = await mkDir('solana-badpol', { ...solFiles, '_headers': '/*\n  Content-Security-Policy: default-src *\n' });
    await assert.rejects(() => scanBuild(solBadPol, { solanaLocalnet: { rpcOrigin } }), /^Error: SOLANA_LOCALNET_POLICY_MISMATCH$/, `${tag}: solana bad CSP header refused`);
    const solNoLic = await mkDir('solana-nolic', { ...solFiles, 'third-party-licenses.json': validLicensesJson() });
    await assert.rejects(() => scanBuild(solNoLic, { solanaLocalnet: { rpcOrigin } }), /^Error: LICENSE_ATTRIBUTION_MISSING$/, `${tag}: solana missing @noble license refused`);

    // 4. Core scanBuild checks: inspectArtifactFiles, worker count (0 and 2), core licenses, CORE_GRAPH_MISSING, QR artifact check, symlinks, profile exclusivity.
    await assert.rejects(() => scanBuild(defDir, { localnet: { relayOrigin }, syntheticDemo: true }), /^Error: LOCALNET_PROFILE_EXCLUSIVE$/, `${tag}: localnet+demo refused`);
    await assert.rejects(() => scanBuild(defDir, { solanaLocalnet: { rpcOrigin }, testnet: true }), /^Error: LOCALNET_PROFILE_EXCLUSIVE$/, `${tag}: solana+testnet refused`);
    const symDir = await mkDir('sym-dir', makeMinimalBuildFiles());
    await symlink(join(symDir, 'index.html'), join(symDir, 'alias.html'));
    await assert.rejects(() => scanBuild(symDir), /^Error: ARTIFACT_SYMLINK$/, `${tag}: symlink in artifact refused`);

    const badArtDir = await mkDir('bad-artifact', makeMinimalBuildFiles({ extraJs: 'eval("1");\n' }));
    await assert.rejects(() => scanBuild(badArtDir), /^Error: ARTIFACT_POLICY: assets\/app\.js$/, `${tag}: scanBuild enforces inspectArtifactFiles`);

    const noWorker = makeMinimalBuildFiles();
    delete noWorker['assets/vault.worker-abc123.js'];
    const noWorkerDir = await mkDir('no-worker', noWorker);
    await assert.rejects(() => scanBuild(noWorkerDir), /^Error: NATIVE_WORKER_ASSET_MISSING$/, `${tag}: missing worker refused`);

    const twoWorkersDir = await mkDir('two-workers', { ...makeMinimalBuildFiles(), 'assets/vault.worker-def456.js': 'export const w2 = 1;\n' });
    await assert.rejects(() => scanBuild(twoWorkersDir), /^Error: NATIVE_WORKER_ASSET_MISSING$/, `${tag}: two workers refused`);

    const wrongWorker = makeMinimalBuildFiles({ workerName: 'assets/localnet.worker-abc123.js' });
    const wrongWorkerDir = await mkDir('wrong-worker', wrongWorker);
    await assert.rejects(() => scanBuild(wrongWorkerDir), /^Error: WORKER_PROFILE_MISMATCH$/, `${tag}: wrong worker prefix for default profile refused`);

    const missingCoreLicDir = await mkDir('no-react-lic', { ...makeMinimalBuildFiles(), 'third-party-licenses.json': '[]\n' });
    await assert.rejects(() => scanBuild(missingCoreLicDir), /^Error: LICENSE_ATTRIBUTION_MISSING$/, `${tag}: missing react/react-dom/scheduler MIT licenses refused`);

    const noDocGraph = makeMinimalBuildFiles();
    delete noDocGraph['core-graph-document.json'];
    const noDocGraphDir = await mkDir('no-doc-graph', noDocGraph);
    await assert.rejects(() => scanBuild(noDocGraphDir), /^Error: CORE_GRAPH_MISSING$/, `${tag}: missing core-graph-document.json refused`);

    const qrMissingDir = await mkDir('qr-missing', makeMinimalBuildFiles({
      extraDocModules: [{ path: 'apps/web/src/ui/QrPanel.tsx', sha256: randHex(rng, 32) }],
    }));
    await assert.rejects(() => scanBuild(qrMissingDir), /^Error: QR_DECODER_GRAPH$/, `${tag}: scanBuild enforces inspectQrArtifact when QrPanel present`);

    const nonCanonDisc = await mkDir('noncanon-disc', makeMinimalBuildFiles({
      extraDocModules: [{ path: 'packages/wallet/src/discovery-evil.ts', sha256: randHex(rng, 32) }],
    }));
    await assert.rejects(() => scanBuild(nonCanonDisc), /^Error: NON_CORE_MODULE$/, `${tag}: noncanonical wallet discovery path refused`);

    // 5. buildWeb fail-closed pre-build guards (incl. localOutputDirectory ordinary-dist & symlink refusal) + CLI refusals (zero Vite build executed!).
    await assert.rejects(() => buildWeb({ delivery: 'production' }), /^Error: UNSUPPORTED_BUILD_PROFILE$/, `${tag}: unsupported delivery refused`);
    await assert.rejects(() => buildWeb({ delivery: 'meta', localnet: {} }), /^Error: LOCALNET_PROFILE_ONLY$/, `${tag}: localnet option on meta refused`);
    await assert.rejects(() => buildWeb({ delivery: 'localnet' }), /^Error: LOCALNET_CONFIG_REQUIRED$/, `${tag}: localnet without config refused`);
    await assert.rejects(() => buildWeb({ delivery: 'meta', solanaLocalnet: {} }), /^Error: SOLANA_LOCALNET_PROFILE_ONLY$/, `${tag}: solanaLocalnet option on meta refused`);
    await assert.rejects(() => buildWeb({ delivery: 'solana-localnet' }), /^Error: SOLANA_LOCALNET_CONFIG_REQUIRED$/, `${tag}: solana-localnet without config refused`);
    await assert.rejects(() => buildWeb({ delivery: 'meta', testOnlyLocalProof: { pinnedKeyId: 'a'.repeat(64) } }), /^Error: TESTNET_LOCAL_PROOF_INVALID$/, `${tag}: testOnlyLocalProof outside testnet refused`);
    await assert.rejects(() => buildWeb({ delivery: 'testnet', trustRoot: base, testOnlyLocalProof: { pinnedKeyId: 'a'.repeat(64) } }), /^Error: TESTNET_LOCAL_PROOF_INVALID$/, `${tag}: testOnlyLocalProof without outDir refused`);
    await assert.rejects(() => buildWeb({ delivery: 'testnet', outDir: join(base, 'o'), testOnlyLocalProof: { pinnedKeyId: 'a'.repeat(64) } }), /^Error: TESTNET_LOCAL_PROOF_INVALID$/, `${tag}: testOnlyLocalProof without trustRoot refused`);
    await assert.rejects(() => buildWeb({ delivery: 'testnet', outDir: join(base, 'o'), trustRoot: base, testOnlyLocalProof: { pinnedKeyId: 'bad' } }), /^Error: TESTNET_LOCAL_PROOF_INVALID$/, `${tag}: bad testOnlyLocalProof keyId refused`);

    // Valid localnet config reaches localOutputDirectory() before Vite and refuses missing/ordinary/symlinked dist paths!
    const localReg = fixtureRegistry();
    localReg.networks[0].id = 'local-evm';
    localReg.networks[0].chainIdentity = '31337';
    localReg.networks[0].environment = 'local';
    localReg.networks[0].endpoints = [{ id: 'local-rpc', url: 'http://127.0.0.1:8545/' }];
    const localRegJson = JSON.stringify(localReg);
    const validLocalnetOption = {
      registryJson: localRegJson,
      registrySha256: sha256Hex(localRegJson),
      escrowLayouts: { [localReg.networks[0].deployments[0].runtime.keccak256]: 'canonical-get-trade-v1' },
      relayUrl: `${relayOrigin}/`,
    };
    await assert.rejects(() => buildWeb({ delivery: 'localnet', localnet: validLocalnetOption }), /^Error: LOCALNET_OUTPUT_DIR_REQUIRED$/, `${tag}: localnet missing outDir refused pre-Vite`);
    await assert.rejects(() => buildWeb({ delivery: 'localnet', outDir: resolve(ROOT, 'apps/web/dist'), localnet: validLocalnetOption }), /^Error: LOCALNET_OUTPUT_DIR$/, `${tag}: localnet ordinary apps/web/dist refused pre-Vite`);
    const linkToWeb = join(base, 'link-to-web');
    await symlink(resolve(ROOT, 'apps/web'), linkToWeb);
    await assert.rejects(() => buildWeb({ delivery: 'localnet', outDir: join(linkToWeb, 'dist-demo'), localnet: validLocalnetOption }), /^Error: LOCALNET_OUTPUT_DIR$/, `${tag}: localnet symlink resolving into apps/web/dist-demo refused pre-Vite`);

    const cliLoc = spawnSync(process.execPath, [resolve(ROOT, 'apps/web/scripts/build.mjs'), 'localnet'], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(cliLoc.status, 1, `${tag}: CLI localnet exits 1`);
    assert.equal(cliLoc.stderr.includes(LOCALNET_CLI_REFUSAL), true, `${tag}: CLI localnet prints exact refusal`);

    const cliSol = spawnSync(process.execPath, [resolve(ROOT, 'apps/web/scripts/build.mjs'), 'solana-localnet'], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.notEqual(cliSol.status, 0, `${tag}: CLI solana-localnet exits non-zero`);
    assert.equal(cliSol.stderr.includes('SOLANA_LOCALNET_CONFIG_REQUIRED'), true, `${tag}: CLI solana-localnet prints refusal`);
  });
});

// ============================================================================
// TEST 7: scripts/verify-web-artifact.mjs
// ============================================================================
test('PBT: verify-web-artifact parseVerifyArgs, independent evidence identity, mode propagation, tamper refusal & CLI exit codes', async () => {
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

  // 2. verifyWebArtifact against synthetic build directories across default, demo, and testnet modes.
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

    // Valid demo & testnet verifications (verifies scanBuild(root, flags) mode propagation!).
    const demoDist = join(base, 'dist-demo');
    await mkdir(demoDist, { recursive: true });
    await writeTree(demoDist, makeMinimalBuildFiles({
      extraDocModules: [{ path: 'apps/web/src/demo/samples.ts', sha256: randHex(rng, 32) }],
      extraJs: `export const m = '${SYNTHETIC_MARKERS[0]}';\n`,
    }));
    const demoRefBytes = JSON.stringify(await scanBuild(demoDist, { syntheticDemo: true }), null, 2) + '\n';
    await writeFile(join(demoDist, 'local-build-evidence.json'), demoRefBytes);
    const demoRefPath = join(base, 'retained-demo.json');
    await writeFile(demoRefPath, demoRefBytes);
    const demoRes = await verifyWebArtifact(demoDist, demoRefPath, { mode: 'demo' });
    assert.equal(demoRes.mode, 'demo', `${tag}: verified mode == demo`);
    assert.equal(demoRes.syntheticDemo, true, `${tag}: verified demo syntheticDemo true`);
    assert.equal(demoRes.testnet, false, `${tag}: verified demo testnet false`);

    const tnDist = join(base, 'dist-testnet');
    await mkdir(tnDist, { recursive: true });
    await writeTree(tnDist, makeMinimalBuildFiles({
      extraDocModules: [{ path: 'apps/web/src/testnet/sepolia-source.ts', sha256: randHex(rng, 32) }],
      extraJs: `export const fmt = '${TESTNET_TRUST_FORMAT_PREFIX}v2';\n`,
    }));
    const tnRefBytes = JSON.stringify(await scanBuild(tnDist, { testnet: true }), null, 2) + '\n';
    await writeFile(join(tnDist, 'local-build-evidence.json'), tnRefBytes);
    const tnRefPath = join(base, 'retained-testnet.json');
    await writeFile(tnRefPath, tnRefBytes);
    const tnRes = await verifyWebArtifact(tnDist, tnRefPath, { mode: 'testnet' });
    assert.equal(tnRes.mode, 'testnet', `${tag}: verified mode == testnet`);
    assert.equal(tnRes.syntheticDemo, false, `${tag}: verified testnet syntheticDemo false`);
    assert.equal(tnRes.testnet, true, `${tag}: verified testnet testnet true`);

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

    // External symlink pointing to a different regular file inside dist -> INDEPENDENT_EVIDENCE_REQUIRED (kills dropping realpath(referenceFile))!
    const insideOther = join(dist, 'other-copy.json');
    await writeFile(insideOther, refBytes);
    const symRef = join(base, 'sym-to-inside.json');
    await symlink(insideOther, symRef);
    await assert.rejects(
      () => verifyWebArtifact(dist, symRef),
      /^Error: INDEPENDENT_EVIDENCE_REQUIRED$/,
      `${tag}: external symlink targeting file inside dist refused via realpath`,
    );
    await rm(insideOther);

    // Hard-linked reference outside build directory (same dev/ino!) -> INDEPENDENT_EVIDENCE_REQUIRED!
    const hardlinkPath = join(base, 'hardlink-evidence.json');
    await link(join(dist, 'local-build-evidence.json'), hardlinkPath);
    await assert.rejects(
      () => verifyWebArtifact(dist, hardlinkPath),
      /^Error: INDEPENDENT_EVIDENCE_REQUIRED$/,
      `${tag}: hard-linked reference sharing dev/ino refused`,
    );

    // Non-file referenceFile (directory) -> INVALID_LOCAL_BUILD_EVIDENCE!
    const refDir = join(base, 'ref-dir');
    await mkdir(refDir, { recursive: true });
    await assert.rejects(
      () => verifyWebArtifact(dist, refDir),
      /^Error: INVALID_LOCAL_BUILD_EVIDENCE$/,
      `${tag}: directory passed as referenceFile refused`,
    );

    // Mode mismatch (default reference verified under demo mode) -> BUILD_MODE_MISMATCH!
    await assert.rejects(
      () => verifyWebArtifact(dist, refPath, { mode: 'demo' }),
      /^Error: BUILD_MODE_MISMATCH$/,
      `${tag}: mode mismatch refused`,
    );

    // Malformed reference fields (incl. non-boolean syntheticDemo / testnet) -> INVALID_LOCAL_BUILD_EVIDENCE!
    for (const [label, patch] of [
      ['bad-version', { version: 2 }],
      ['release-enabled-1', { ReleaseEnabled: 1 }],
      ['signed-release-true', { signedRelease: true }],
      ['release-acceptance-true', { releaseAcceptance: true }],
      ['demo-not-bool', { syntheticDemo: 0 }],
      ['testnet-not-bool', { testnet: 'false' }],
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

    // Tampered copied local-build-evidence.json while payload assets stay identical -> ARTIFACT_INTEGRITY_MISMATCH!
    const tamperInvDist = join(base, 'dist-tamper-inv');
    await mkdir(tamperInvDist, { recursive: true });
    await writeTree(tamperInvDist, makeMinimalBuildFiles());
    await writeFile(join(tamperInvDist, 'local-build-evidence.json'), refBytes + ' ');
    await assert.rejects(
      () => verifyWebArtifact(tamperInvDist, refPath),
      /^Error: ARTIFACT_INTEGRITY_MISMATCH$/,
      `${tag}: tampered copied inventory sha256 refused`,
    );

    // Tampered payload asset -> ARTIFACT_INTEGRITY_MISMATCH!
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

  // 1. OPTIONAL_PACKAGE_NAMES exact 9 D7 packages + seeded obfuscation matrix (incl. %00 post-decode control & ?raw without trailing slash).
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
      `packages/${pkg}?raw`,
      `../../packages/${pkg}/src/a.ts?raw#h`,
      `packages\\${pkg}\\src\\a.ts`,
      `packages%2F${pkg}%2Findex.ts`,
      `packages%252f${pkg}%252findex.ts`,
      `foo%ZZ/packages%2F${pkg}%2Findex.ts`,
      `packages/${upper}/index.ts`,
      `packages/\u0000${pkg}\u001f/index.ts`,
      `packages/%00${pkg}/index.ts`,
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
  // Windows drive-prefix handling (exact resolved path assertion!).
  const winSources = new Set(['C:\\repo\\packages\\domain\\src\\a.ts']);
  assert.equal(resolveLocalModule('C:\\repo', 'C:\\repo\\packages\\domain\\src\\x.ts', 'D:\\repo\\a.ts', winSources, { pathSep: '\\' }).escaped, true, `${tag}: cross-drive escaped`);
  assert.equal(resolveLocalModule('C:\\repo', 'C:\\repo\\packages\\domain\\src\\x.ts', 'C:relative.ts', winSources, { pathSep: '\\' }).escaped, true, `${tag}: drive-relative escaped`);
  assert.equal(resolveLocalModule('C:\\repo', 'C:\\repo\\packages\\domain\\src\\x.ts', '/posix-root.ts', winSources, { pathSep: '\\' }).escaped, true, `${tag}: leading slash on drive root escaped`);
  const winSibling = resolveLocalModule('C:\\repo', 'C:\\repo\\packages\\domain\\src\\x.ts', './a.js', winSources, { pathSep: '\\' });
  assert.equal(winSibling.escaped, undefined, `${tag}: same-drive sibling not escaped`);
  assert.equal(winSibling.path, 'C:\\repo\\packages\\domain\\src\\a.ts', `${tag}: same-drive sibling resolves exact Windows .ts path`);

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

    // 3e. Comprehensive AST + CSS violation matrix verified by exact (relativeFile, code, detail) tuples (ZERO mutual shadowing!).
    const optTarget = pick(rng, OPTIONAL_PACKAGE_NAMES);
    const badRepo = await mkRepo('violations', {
      'packages/domain/index.ts': 'export * from "./src/bad.ts";\n',
      'packages/domain/src/bad.ts': [
        'import fs from "node:fs";',
        'import ext from "some-npm-dep";',
        'import priv from "../../other/src/priv.ts";',
        'import loc from "../../wallet/localnet.ts";',
        'import solLoc from "../../chain-solana/localnet.ts";',
        'import pkgPers from "../../personalization/favorites.ts";',
        'import appSrc from "../../../apps/web/src/main.tsx";',
        'import outside from "../../../outside-script.ts";',
        'export const g1 = window;',
        'export const g2 = globalThis.fetch;',
        'export const g3 = globalThis["indexedDB"];',
        'export const g4 = ethereum;',
        'export const g5 = globalThis.solana;',
        'export const g6 = globalThis["ethereum"];',
        'export const keep = [fs, ext, priv, loc, solLoc, pkgPers, appSrc, outside];',
      ].join('\n'),
      'packages/other/src/priv.ts': 'export const p = 1;\n',
      'packages/wallet/localnet.ts': 'export const w = 1;\n',
      'packages/chain-solana/localnet.ts': 'export const s = 1;\n',
      'packages/personalization/favorites.ts': 'export const fav = 1;\n',
      [`packages/${optTarget}/index.ts`]: 'export const opt = 1;\n',
      'apps/web/src/localnet/root.ts': 'export const lr = 1;\n',
      'apps/web/src/solana-localnet/root.ts': 'export const sr = 1;\n',
      'apps/web/src/glob-bad.ts': `export const glob = import.meta.glob("../../../packages/${optTarget}/*.ts");\n`,
      'apps/web/src/req-bad.ts': 'export const reqs = [require("node:crypto"), require.resolve("node:fs")];\n',
      'apps/web/src/worker-bad.ts': [
        'export const urlMod = new URL("../../../packages/other/src/priv.ts", import.meta.url);',
        'export const directWorker = new Worker("../../../outside-script.ts");',
      ].join('\n'),
      'apps/web/src/type-bad.ts': 'export type BadType = import("../../../packages/other/src/priv.ts").P;\n',
      'apps/web/src/ext-src-bad.ts': 'import internal from "third-party-lib/src/internal"; export const v = internal;\n',
      'apps/web/src/styles.css': [
        '@import "https://example.invalid/a.css";',
        'body { background: url(../../../../outside.png); }',
        `div { background: url(../../../packages/${optTarget}/x.png); }`,
        '@\\69 mport "fallback.css";',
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
        'import appOutside from "../../../outside-script.ts";',
        'import extUrl from "https://example.invalid/m.js";',
        'import escaped from "../../../../escape.ts";',
        'import queryBad from "./localnet/root.ts?raw";',
        'import { glob } from "./glob-bad.ts";',
        'import { reqs } from "./req-bad.ts";',
        'import { urlMod, directWorker } from "./worker-bad.ts";',
        'import type { BadType } from "./type-bad.ts";',
        'import { v as extSrc } from "./ext-src-bad.ts";',
        'const dyn = x => import(x);',
        'export const all = [path, pFav, locFac, solFac, locStatic, solStatic, pkgPriv, optMod, appOutside, extUrl, escaped, queryBad, glob, reqs, urlMod, directWorker, extSrc, dyn] as unknown as BadType;',
      ].join('\n'),
      'outside-script.ts': 'export const o = 1;\n',
    });
    const realBadRoot = await realpath(badRepo);
    const badRes = await inspectImportBoundaries(badRepo);
    const tuples = new Set(
      badRes.findings.map(f => `${relative(realBadRoot, f.file).split(sep).join('/')}|${f.code}|${f.detail}`),
    );
    const expectedTuples = [
      // packages/domain/src/bad.ts (pure core + cross-package + personalization + localnet/solana facades + all 6 browser/provider globals)
      'packages/domain/src/bad.ts|CORE_NODE_IMPORT|node:fs',
      'packages/domain/src/bad.ts|CORE_EXTERNAL_IMPORT|some-npm-dep',
      'packages/domain/src/bad.ts|CROSS_PACKAGE_PRIVATE_IMPORT|../../other/src/priv.ts',
      'packages/domain/src/bad.ts|PACKAGE_IMPORT_LOCALNET_FACADE|../../wallet/localnet.ts',
      'packages/domain/src/bad.ts|PACKAGE_IMPORT_LOCALNET_FACADE|../../chain-solana/localnet.ts',
      'packages/domain/src/bad.ts|PERSONALIZATION_OUTSIDE_VAULT_WORKER|../../personalization/favorites.ts',
      'packages/domain/src/bad.ts|PACKAGE_IMPORT_APP_SOURCE|../../../apps/web/src/main.tsx',
      'packages/domain/src/bad.ts|PACKAGE_IMPORT_OUTSIDE_BOUNDARY|../../../outside-script.ts',
      'packages/domain/src/bad.ts|CORE_BROWSER_GLOBAL|window',
      'packages/domain/src/bad.ts|CORE_BROWSER_GLOBAL|globalThis.fetch',
      'packages/domain/src/bad.ts|CORE_BROWSER_GLOBAL|globalThis[indexedDB]',
      'packages/domain/src/bad.ts|CORE_PROVIDER_GLOBAL|ethereum',
      'packages/domain/src/bad.ts|CORE_PROVIDER_GLOBAL|globalThis.solana',
      'packages/domain/src/bad.ts|CORE_PROVIDER_GLOBAL|globalThis[ethereum]',
      // apps/web/src/styles.css (verifies scanCssImports + fallback @\ line scan independently of TS AST)
      'apps/web/src/styles.css|EXTERNAL_URL_IMPORT|https://example.invalid/a.css',
      'apps/web/src/styles.css|IMPORT_PATH_ESCAPE|../../../../outside.png',
      `apps/web/src/styles.css|CORE_GRAPH_FORBIDDEN_MODULE|packages/${optTarget}/x.png`,
      'apps/web/src/styles.css|APP_IMPORT_OUTSIDE_BOUNDARY|@\\69 mport "fallback.css";',
      // Isolated AST extractors: import.meta.glob (call + pattern literal), require/require.resolve, new URL/Worker, import() type, external /src/ subpath
      'apps/web/src/glob-bad.ts|NON_LITERAL_IMPORT|cannot resolve statically',
      `apps/web/src/glob-bad.ts|APP_PACKAGE_PRIVATE_IMPORT|../../../packages/${optTarget}/*.ts`,
      'apps/web/src/req-bad.ts|CORE_NODE_IMPORT|node:crypto',
      'apps/web/src/req-bad.ts|CORE_NODE_IMPORT|node:fs',
      'apps/web/src/worker-bad.ts|APP_PACKAGE_PRIVATE_IMPORT|../../../packages/other/src/priv.ts',
      'apps/web/src/worker-bad.ts|APP_IMPORT_OUTSIDE_BOUNDARY|../../../outside-script.ts',
      'apps/web/src/type-bad.ts|APP_PACKAGE_PRIVATE_IMPORT|../../../packages/other/src/priv.ts',
      'apps/web/src/ext-src-bad.ts|APP_PACKAGE_PRIVATE_IMPORT|third-party-lib/src/internal',
      // apps/web/src/main.tsx (app node builtin, personalization, EVM+Solana facades & static imports, outside boundary, unsafe syntax, entry-graph walk)
      'apps/web/src/main.tsx|CORE_NODE_IMPORT|node:path',
      'apps/web/src/main.tsx|PERSONALIZATION_OUTSIDE_VAULT_WORKER|../../../packages/personalization/favorites.ts',
      'apps/web/src/main.tsx|APP_LOCALNET_FACADE_OUTSIDE_LOCALNET|../../../packages/wallet/localnet.ts',
      'apps/web/src/main.tsx|APP_LOCALNET_FACADE_OUTSIDE_LOCALNET|../../../packages/chain-solana/localnet.ts',
      'apps/web/src/main.tsx|APP_LOCALNET_STATIC_IMPORT|./localnet/root.ts',
      'apps/web/src/main.tsx|APP_LOCALNET_STATIC_IMPORT|./solana-localnet/root.ts',
      'apps/web/src/main.tsx|APP_PACKAGE_PRIVATE_IMPORT|../../../packages/other/src/priv.ts',
      `apps/web/src/main.tsx|CORE_GRAPH_FORBIDDEN_MODULE|packages/${optTarget}/index.ts`,
      'apps/web/src/main.tsx|APP_IMPORT_OUTSIDE_BOUNDARY|../../../outside-script.ts',
      'apps/web/src/main.tsx|EXTERNAL_URL_IMPORT|https://example.invalid/m.js',
      'apps/web/src/main.tsx|IMPORT_PATH_ESCAPE|../../../../escape.ts',
      'apps/web/src/main.tsx|IMPORT_PATH_ESCAPE|./localnet/root.ts?raw',
      'apps/web/src/main.tsx|NON_LITERAL_IMPORT|cannot resolve statically',
    ];
    for (const expectedTuple of expectedTuples) {
      assert.equal(tuples.has(expectedTuple), true, `${tag}: exact finding tuple detected: ${expectedTuple}`);
    }
  });
});
