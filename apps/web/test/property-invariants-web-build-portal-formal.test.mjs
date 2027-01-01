/**
 * Deterministic property-based invariant suite for repo build, portal, formal verification,
 * design-token, parser-fuzz, and CLI-entry helpers:
 *   - scripts/portal/policy.mjs (scriptless CSP directives, frozen headers, _headers recipe)
 *   - scripts/portal/build.mjs (sha256, readPortalSource, validatePortalFiles closed HTML/CSS/CSP/link
 *       grammar, verifyPortalDirectory non-shadowed report/asset/symlink checks, buildPortal & CLI)
 *   - scripts/formal/evm.mjs (canonical codepoint key order, queryIdentity Keccak & byte bounds,
 *       solverAnswer, UTF-8 assertionSpan, classifyProperty/classifyBridge/classifyWholeTarget fail-closed
 *       abstraction & sibling rules, partitionBinding, literalImports, guardOutcome/applyGuardControls,
 *       nativeWitness conservation & distinctness, resolveTools, evidenceDirectory checkout confinement)
 *   - apps/web/scripts/design-tokens.mjs (flattenTokens, renderTokensCss, zero-drift tokens.css,
 *       unsafe token name/value/node refusal)
 *   - scripts/fuzz-evm-agreement-input.mjs (FAMILIES periodicity, validateParams, generateCase determinism
 *       & privacy, evaluateCase acceptance/refusal/resource/intrinsic-restoration oracles, runCampaign
 *       accounting & single-index replay, CLI main() argument & path confinement)
 *   - scripts/lib/is-main.mjs (direct entry, symlink canonicalization, imported non-entry, query/hash
 *       rejection, eval/print flags, missing/malformed inputs)
 *   - scripts/lib/chromium-path.mjs (P2P_CHROMIUM override, /usr/bin/chromium precedence, numeric sort
 *       over /opt/pw-browsers/chromium-<N>, error & missing binary fallback)
 *
 * Pure D8 Tier A test module: zero production edits, zero package.json edits, seeded deterministic PRNG,
 * zero wall-clock/random non-determinism, and complete cleanup of all temp directories and mocks.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { existsSync, statSync } from 'node:fs';
import fsPromises, { chmod, lstat, mkdir, mkdtemp, readFile, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { keccak_256 } from '@noble/hashes/sha3.js';
import {
  PORTAL_META_CSP,
  PORTAL_HEADERS,
  PORTAL_HEADER_RECIPE,
} from '../../../scripts/portal/policy.mjs';
import {
  PORTAL_DOWNLOADS,
  sha256 as portalSha256,
  readPortalSource,
  validatePortalFiles,
  verifyPortalDirectory,
  buildPortal,
} from '../../../scripts/portal/build.mjs';
import {
  LIMITS as FORMAL_LIMITS,
  Z3_PIN,
  PROBE_SOURCE,
  PARTITION_TARGETS,
  BENIGN_DIAGNOSTIC_CODES,
  ABSTRACTION_TEXT,
  resolveTools,
  canonical,
  queryIdentity,
  solverAnswer,
  assertionSpan,
  classifyProperty,
  partitionBinding,
  classifyBridge,
  classifyPartition,
  classifyWholeTarget,
  literalImports,
  processBounded,
  bridge,
  verifyTools,
  recheckTools,
  validateProbe,
  nativeWitness,
  guardPredicates,
  guardOutcome,
  applyGuardControls,
  evidenceDirectory,
} from '../../../scripts/formal/evm.mjs';
import {
  TOKENS_JSON,
  TOKENS_CSS,
  flattenTokens,
  renderTokensCss,
} from '../scripts/design-tokens.mjs';
import {
  MAPPING_VERSION,
  FAMILIES,
  realParser,
  generateCase,
  evaluateCase,
  validateParams,
  runCampaign,
  main as fuzzMain,
} from '../../../scripts/fuzz-evm-agreement-input.mjs';
import { isMain } from '../../../scripts/lib/is-main.mjs';
import { resolveChromiumPath } from '../../../scripts/lib/chromium-path.mjs';
import { CoreSchemaError } from '../../../packages/schemas/src/core.ts';

const ROOT = fs.realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));

// --- Deterministic PRNG & helpers ---
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}
function randInt(rng, lo, hi) {
  return lo + Math.floor(rng() * (hi - lo + 1));
}
function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}
const HEX = '0123456789abcdef';
function randHex(rng, n) {
  let out = '';
  for (let i = 0; i < n; i++) out += HEX[Math.floor(rng() * 16)];
  return out;
}
function randBytes(rng, n) {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.floor(rng() * 256);
  return out;
}
function shuffle(rng, list) {
  const arr = [...list];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
/** Exact single-occurrence substring substitution without RegExp or String.prototype substitution methods. */
function spliceOnce(text, needle, replacement) {
  const at = text.indexOf(needle);
  if (at < 0) throw new Error(`needle not found: ${needle}`);
  return text.slice(0, at) + replacement + text.slice(at + needle.length);
}
const sha256Hex = data => createHash('sha256').update(data).digest('hex');

async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ============================================================================
// TEST 1: scripts/portal/policy.mjs & scripts/portal/build.mjs
// ============================================================================
test('PBT: portal policy, readPortalSource, validatePortalFiles closed HTML/CSS/CSP/link grammar, verifyPortalDirectory, and buildPortal CLI invariants', async t => {
  const seed = 0x10310001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=portal-build-policy`;

  // 1. Policy constants: exact literal values (zero circular derivation, H3) + deep freeze on PORTAL_DOWNLOADS (L2).
  assert.equal(Object.isFrozen(PORTAL_HEADERS), true, `${tag}: PORTAL_HEADERS is frozen`);
  assert.equal(Object.isFrozen(PORTAL_DOWNLOADS), true, `${tag}: PORTAL_DOWNLOADS is frozen`);
  assert.equal(PORTAL_DOWNLOADS.every(Object.isFrozen), true, `${tag}: every PORTAL_DOWNLOADS entry is frozen (L2)`);
  const LITERAL_META_CSP = "default-src 'none'; script-src 'none'; style-src 'self'; connect-src 'none'; img-src 'none'; font-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'";
  const LITERAL_HEADER_CSP = "default-src 'none'; script-src 'none'; style-src 'self'; connect-src 'none'; img-src 'none'; font-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; frame-ancestors 'none'";
  const LITERAL_RECIPE =
    '/*\n' +
    `  Content-Security-Policy: ${LITERAL_HEADER_CSP}\n` +
    '  Referrer-Policy: no-referrer\n' +
    '  X-Content-Type-Options: nosniff\n' +
    '  X-Frame-Options: DENY\n';
  assert.equal(PORTAL_META_CSP, LITERAL_META_CSP, `${tag}: PORTAL_META_CSP equals exact 11-directive scriptless literal (H3)`);
  assert.equal(PORTAL_META_CSP.split('; ').length, 11, `${tag}: PORTAL_META_CSP has exactly 11 directives (H3)`);
  assert.deepEqual(
    Object.keys(PORTAL_HEADERS),
    ['Content-Security-Policy', 'Referrer-Policy', 'X-Content-Type-Options', 'X-Frame-Options'],
    `${tag}: PORTAL_HEADERS exposes exact 4 header keys without extras (H3)`,
  );
  assert.equal(PORTAL_HEADERS['Content-Security-Policy'], LITERAL_HEADER_CSP, `${tag}: header CSP equals exact literal (H3)`);
  assert.equal(PORTAL_HEADERS['Referrer-Policy'], 'no-referrer', `${tag}: Referrer-Policy is no-referrer`);
  assert.equal(PORTAL_HEADERS['X-Content-Type-Options'], 'nosniff', `${tag}: X-Content-Type-Options is nosniff`);
  assert.equal(PORTAL_HEADERS['X-Frame-Options'], 'DENY', `${tag}: X-Frame-Options is DENY`);
  assert.equal(PORTAL_HEADER_RECIPE, LITERAL_RECIPE, `${tag}: PORTAL_HEADER_RECIPE equals exact literal serialization (H3)`);

  // 2. sha256 oracle across 40 seeded random buffers (0..2048 bytes).
  for (let i = 0; i < 40; i++) {
    const len = i === 0 ? 0 : randInt(rng, 1, 2048);
    const bytes = randBytes(rng, len);
    assert.equal(portalSha256(bytes), sha256Hex(bytes), `${tag} i=${i}: sha256 matches independent node:crypto oracle`);
  }

  // 3. readPortalSource allowlist acceptance, adversarial path refusal, and mocked symlink / TOCTOU guards (M4).
  const allowlisted = [
    ...PORTAL_DOWNLOADS.map(item => item.source),
    'apps/portal/index.html',
    'apps/portal/portal.css',
    'scripts/portal/build.mjs',
    'scripts/portal/policy.mjs',
    'apps/web/src/testnet/sepolia-network.ts',
  ];
  for (const rel of allowlisted) {
    const got = await readPortalSource(rel);
    const expected = await readFile(resolve(ROOT, rel));
    assert.equal(Buffer.from(got).equals(expected), true, `${tag} path=${rel}: readPortalSource matches checkout bytes`);
  }
  for (const badPath of [
    '',
    'package.json',
    '../../.env',
    'apps/portal/../portal/index.html',
    'apps/portal\\index.html',
    'apps/portal/index.html\0',
    'APPS/PORTAL/INDEX.HTML',
    'contracts/evm/src/BasicEscrow.sol/',
    '/etc/passwd',
    `random/${randHex(rng, 8)}.txt`,
  ]) {
    await assert.rejects(() => readPortalSource(badPath), { message: 'PORTAL_SOURCE_PATH' }, `${tag} bad=${badPath}: readPortalSource rejects non-allowlisted path`);
  }
  // M4: readPortalSource symlink rejection (build.mjs:34) via scoped lstat mock.
  {
    const targetPath = resolve(ROOT, 'apps/portal/index.html');
    const origLstat = fsPromises.lstat;
    const mockLstat = t.mock.method(fsPromises, 'lstat', async (p, ...args) => {
      if (resolve(String(p)) === targetPath) return { isSymbolicLink: () => true };
      return origLstat(p, ...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => readPortalSource('apps/portal/index.html'), { message: 'PORTAL_SOURCE_SYMLINK' }, `${tag}: readPortalSource rejects symlink component (M4)`);
    } finally {
      mockLstat.mock.restore();
      syncBuiltinESMExports();
    }
  }
  // M4: readRegularFile TOCTOU check (build.mjs:50) via scoped open mock shifting mtimeNs between stats.
  {
    const targetPath = resolve(ROOT, 'apps/portal/index.html');
    const origOpen = fsPromises.open;
    const mockOpen = t.mock.method(fsPromises, 'open', async (p, ...args) => {
      if (resolve(String(p)) !== targetPath) return origOpen(p, ...args);
      const handle = await origOpen(p, ...args);
      let statCalls = 0;
      const origStat = handle.stat.bind(handle);
      handle.stat = async opts => {
        const st = await origStat(opts);
        statCalls++;
        if (statCalls >= 2) {
          return { ...st, isFile: () => true, size: st.size, mtimeNs: st.mtimeNs + 1n, ctimeNs: st.ctimeNs };
        }
        return st;
      };
      return handle;
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => readPortalSource('apps/portal/index.html'), { message: 'PORTAL_SOURCE_CHANGED' }, `${tag}: readRegularFile rejects concurrent mtimeNs drift (M4)`);
    } finally {
      mockOpen.mock.restore();
      syncBuiltinESMExports();
    }
  }

  // 4. buildPortal determinism, validatePortalFiles exhaustive mutations, verifyPortalDirectory non-shadowed checks & CLI!
  await withTempDir('pbt-portal-', async dir => {
    const outA = join(dir, 'build-a');
    const outB = join(dir, 'build-b');
    const builtA = await buildPortal({ outDir: outA });
    const builtB = await buildPortal({ outDir: outB });

    assert.deepEqual(builtA.report, builtB.report, `${tag}: buildPortal report is deterministic across runs`);
    assert.equal(builtA.report.format, 'p2p-offramp/scriptless-portal/v1', `${tag}: report format pinned`);
    assert.equal(builtA.report.releaseEnabled, false, `${tag}: releaseEnabled=false`);
    assert.equal(builtA.report.approvedDeployment, false, `${tag}: approvedDeployment=false`);
    assert.equal(builtA.report.signedRelease, false, `${tag}: signedRelease=false`);
    assert.equal(builtA.report.keyConfigured, false, `${tag}: keyConfigured=false`);
    assert.equal(builtA.report.hostHeadersVerified, false, `${tag}: hostHeadersVerified=false`);
    assert.equal(builtA.report.reportSelfHashIncluded, false, `${tag}: reportSelfHashIncluded=false`);
    assert.equal(builtA.report.artifactPurpose, 'unsigned-local-source-reference', `${tag}: artifactPurpose pinned`);
    assert.equal(await verifyPortalDirectory(outA, builtA.report), true, `${tag}: verifyPortalDirectory accepts fresh build`);

    // Existing output dir refused without modifying files.
    await assert.rejects(() => buildPortal({ outDir: outA }), err => err?.code === 'EEXIST', `${tag}: buildPortal refuses pre-existing output dir`);

    // Load baseline file map for validatePortalFiles property mutations.
    const baseFiles = Object.fromEntries(
      await Promise.all(builtA.report.assets.map(async a => [a.path, await readFile(join(outA, a.path))])),
    );
    const baseHtml = Buffer.from(baseFiles['index.html']).toString('utf8');
    const baseCss = Buffer.from(baseFiles['portal.css']).toString('utf8');

    const okRes = validatePortalFiles(baseFiles);
    assert.deepEqual(okRes, { scriptless: true, releaseEnabled: false, approvedDeployment: false }, `${tag}: baseline files validate cleanly`);

    // 4a. Exact asset set (missing any asset or adding any extra asset -> PORTAL_ASSET_SET).
    for (const key of Object.keys(baseFiles)) {
      const reduced = { ...baseFiles };
      delete reduced[key];
      assert.throws(() => validatePortalFiles(reduced), { message: 'PORTAL_ASSET_SET' }, `${tag} missing=${key}: missing portal file rejected`);
    }
    assert.throws(
      () => validatePortalFiles({ ...baseFiles, [`extra-${randHex(rng, 4)}.txt`]: Buffer.from('x') }),
      { message: 'PORTAL_ASSET_SET' },
      `${tag}: extra portal file rejected`,
    );

    // 4b. Asset type & MAX_BYTES boundary (exact 1 MiB allowed; 1 MiB + 1 or non-Uint8Array -> PORTAL_ASSET_LIMIT).
    assert.throws(
      () => validatePortalFiles({ ...baseFiles, 'downloads/BasicEscrow.json': 'not-bytes' }),
      { message: 'PORTAL_ASSET_LIMIT' },
      `${tag}: non-Uint8Array asset rejected`,
    );
    assert.throws(
      () => validatePortalFiles({ ...baseFiles, 'downloads/BasicEscrow.json': new Uint8Array(1024 * 1024 + 1) }),
      { message: 'PORTAL_ASSET_LIMIT' },
      `${tag}: asset over 1 MiB rejected`,
    );
    const exactMaxJson = Buffer.from(`[${'0,'.repeat(524286)}0]`.padEnd(1024 * 1024, ' '));
    assert.equal(exactMaxJson.byteLength, 1024 * 1024, `${tag}: exact 1 MiB JSON buffer size`);
    assert.equal(validatePortalFiles({ ...baseFiles, 'downloads/BasicEscrow.json': exactMaxJson }).scriptless, true, `${tag}: exact 1 MiB asset accepted`);

    // 4c. Executable content refusal across every forbidden tag, event/attr, refresh, and unexpanded template token.
    const forbiddenTags = ['script', 'iframe', 'object', 'embed', 'base', 'form', 'input', 'button', 'textarea', 'svg', 'math', 'img', 'audio', 'video'];
    for (const badTag of forbiddenTags) {
      const mixed = rng() < 0.5 ? badTag.toUpperCase() : badTag;
      const html = spliceOnce(baseHtml, '</main>', `<${mixed}></${mixed}></main>`);
      assert.throws(
        () => validatePortalFiles({ ...baseFiles, 'index.html': Buffer.from(html) }),
        { message: 'PORTAL_EXECUTABLE_CONTENT' },
        `${tag} tag=${mixed}: forbidden executable/active tag rejected`,
      );
    }
    for (const [label, snippet] of [
      ['onclick', '<p onclick="x()"></p>'],
      ['onmouseover', '<p onmouseover="x"></p>'],
      ['style-attr', '<p style="color:red"></p>'],
      ['src-attr', '<p src="./portal.css"></p>'],
      ['srcset-attr', '<p srcset="./portal.css"></p>'],
      ['action-attr', '<p action="./portal.css"></p>'],
      ['meta-refresh', '<meta http-equiv="refresh" content="0">'],
      ['template-token', '<p>__PORTAL_UNEXPANDED__</p>'],
    ]) {
      const html = spliceOnce(baseHtml, '</main>', `${snippet}</main>`);
      assert.throws(
        () => validatePortalFiles({ ...baseFiles, 'index.html': Buffer.from(html) }),
        { message: 'PORTAL_EXECUTABLE_CONTENT' },
        `${tag} case=${label}: forbidden attribute/refresh/token rejected`,
      );
    }

    // 4d. Closed HTML grammar refusal (unknown tag, attr on closing tag, duplicate attr, wrong tag-specific attr, valueless non-download attr, unquoted attr).
    for (const [label, snippet] of [
      ['unknown-div', '<div>ok</div>'],
      ['unknown-span', '<span>ok</span>'],
      ['closing-attr', '<p>ok</p id="bad">'],
      ['dup-attr', '<p id="a" id="b">ok</p>'],
      ['p-href', '<p href="./portal.css">ok</p>'],
      ['link-download', '<link rel="stylesheet" href="./portal.css" download>'],
      ['p-valueless-id', '<p id>ok</p>'],
      ['p-download', '<p download>ok</p>'],
      ['unquoted-attr', '<a href=./portal.css>ok</a>'],
      ['unquoted-download-parse', '<a download=./portal.css>ok</a>'],
    ]) {
      const html = spliceOnce(baseHtml, '</main>', `${snippet}</main>`);
      assert.throws(
        () => validatePortalFiles({ ...baseFiles, 'index.html': Buffer.from(html) }),
        { message: 'PORTAL_HTML_GRAMMAR' },
        `${tag} grammar=${label}: HTML outside closed authored grammar rejected`,
      );
    }

    // 4e. CSP / style / CSS / _headers policy checks (PORTAL_POLICY) + non-HTML inspectArtifactFiles defense (H4, build.mjs:93).
    const metaTag = `<meta http-equiv="Content-Security-Policy" content="${PORTAL_META_CSP.split("'").join('&#39;')}">`;
    assert.equal(baseHtml.includes(metaTag), true, `${tag}: baseline HTML contains exact escaped meta CSP`);
    assert.throws(
      () => validatePortalFiles({ ...baseFiles, 'index.html': Buffer.from(spliceOnce(baseHtml, metaTag, '')) }),
      { message: 'PORTAL_POLICY' },
      `${tag}: missing meta CSP rejected`,
    );
    assert.throws(
      () => validatePortalFiles({ ...baseFiles, 'index.html': Buffer.from(spliceOnce(baseHtml, metaTag, `${metaTag}${metaTag}`)) }),
      { message: 'PORTAL_POLICY' },
      `${tag}: duplicated meta CSP rejected`,
    );
    const linkIdx = baseHtml.indexOf('<link ');
    const linkEnd = baseHtml.indexOf('>', linkIdx) + 1;
    const linkTag = baseHtml.slice(linkIdx, linkEnd);
    const reordered = spliceOnce(spliceOnce(baseHtml, metaTag, ''), linkTag, `${linkTag}${metaTag}`);
    assert.throws(
      () => validatePortalFiles({ ...baseFiles, 'index.html': Buffer.from(reordered) }),
      { message: 'PORTAL_POLICY' },
      `${tag}: meta CSP appearing after <link> rejected`,
    );
    assert.throws(
      () => validatePortalFiles({ ...baseFiles, 'portal.css': Buffer.from(`${baseCss}\n@import "./other.css";\n`) }),
      { message: 'PORTAL_POLICY' },
      `${tag}: CSS @import rejected`,
    );
    assert.throws(
      () => validatePortalFiles({ ...baseFiles, 'portal.css': Buffer.from(`${baseCss}\nbody { background: url(x.png); }\n`) }),
      { message: 'PORTAL_POLICY' },
      `${tag}: CSS url() rejected`,
    );
    assert.throws(
      () => validatePortalFiles({ ...baseFiles, _headers: Buffer.from(`${PORTAL_HEADER_RECIPE}  X-Extra: 1\n`) }),
      { message: 'PORTAL_POLICY' },
      `${tag}: modified _headers recipe rejected`,
    );
    assert.throws(
      () => validatePortalFiles({ ...baseFiles, 'portal.css': Buffer.from(`${baseCss}\n/*# sourceMappingURL=x.map */\n`) }),
      { message: 'ARTIFACT_POLICY: portal.css' },
      `${tag}: inspectArtifactFiles rejects sourceMappingURL in non-HTML portal asset (build.mjs:93, H4)`,
    );

    // 4f. Link resolution checks (PORTAL_LINK / ARTIFACT_PATH): valid fragment & ./portal-build.json allowed; missing fragment, external URL, protocol-relative, missing file, traversal refused!
    const validExtraLinksHtml = spliceOnce(
      baseHtml,
      '</main>',
      '<p id="pbt-anchor"><a href="#pbt-anchor">self</a><a href="./portal-build.json">report</a></p></main>',
    );
    assert.equal(validatePortalFiles({ ...baseFiles, 'index.html': Buffer.from(validExtraLinksHtml) }).scriptless, true, `${tag}: valid internal anchor and ./portal-build.json accepted`);
    for (const [label, href] of [
      ['missing-anchor', '#does-not-exist'],
      ['external-scheme', 'https://evil.example/'],
      ['protocol-relative', '//evil.example/x'],
      ['missing-local', './downloads/missing.json'],
      ['bare-relative', 'portal.css'],
    ]) {
      const html = spliceOnce(baseHtml, '</main>', `<p><a href="${href}">bad</a></p></main>`);
      assert.throws(
        () => validatePortalFiles({ ...baseFiles, 'index.html': Buffer.from(html) }),
        { message: 'PORTAL_LINK' },
        `${tag} href=${label}: invalid link refused`,
      );
    }
    assert.throws(
      () => validatePortalFiles({ ...baseFiles, 'index.html': Buffer.from(spliceOnce(baseHtml, '</main>', '<p><a href="./../secret">escape</a></p></main>')) }),
      /ARTIFACT_PATH/,
      `${tag}: ./../secret link rejected by safeArtifactPath (build.mjs:89, L2)`,
    );

    // 4g. verifyPortalDirectory: EVERY report flag mutation rejected (PORTAL_REPORT_MISMATCH).
    for (const [field, badVal] of [
      ['format', 'p2p-offramp/scriptless-portal/v2'],
      ['releaseEnabled', true],
      ['approvedDeployment', true],
      ['signedRelease', true],
      ['keyConfigured', true],
      ['hostHeadersVerified', true],
      ['artifactPurpose', 'approved-production'],
    ]) {
      await assert.rejects(
        () => verifyPortalDirectory(outA, { ...builtA.report, [field]: badVal }),
        { message: 'PORTAL_REPORT_MISMATCH' },
        `${tag} field=${field}: verifyPortalDirectory rejects mutated trust flag`,
      );
    }

    // 4h. Non-shadowed verifyPortalDirectory checks (on-disk report byte tamper at :114, lines 116-121, interior symlink at :106, readRegularFile limits at :42).
    const copyBuild = async name => {
      const dst = join(dir, name);
      await buildPortal({ outDir: dst });
      return dst;
    };
    {
      // H4 (:114): valid report object in caller, tampered on-disk portal-build.json bytes -> ONLY !reportBytes.equals(...) catches this!
      const d0 = await copyBuild('v-tampered-report');
      const tamperedOnDisk = { ...builtA.report, sourceCommit: 'f'.repeat(40) };
      await writeFile(join(d0, 'portal-build.json'), `${JSON.stringify(tamperedOnDisk, null, 2)}\n`);
      await assert.rejects(() => verifyPortalDirectory(d0, builtA.report), { message: 'PORTAL_REPORT_MISMATCH' }, `${tag}: tampered on-disk portal-build.json rejected by exact byte equality (build.mjs:114, H4)`);
    }
    {
      const d1 = await copyBuild('v-len');
      const r1 = { ...builtA.report, assets: builtA.report.assets.slice(0, -1) };
      await writeFile(join(d1, 'portal-build.json'), `${JSON.stringify(r1, null, 2)}\n`);
      await assert.rejects(() => verifyPortalDirectory(d1, r1), { message: 'PORTAL_ASSET_SET' }, `${tag}: report.assets length mismatch rejected at line 116`);
    }
    {
      const d2 = await copyBuild('v-dup');
      const r2 = { ...builtA.report, assets: builtA.report.assets.map(() => builtA.report.assets[0]) };
      await writeFile(join(d2, 'portal-build.json'), `${JSON.stringify(r2, null, 2)}\n`);
      await assert.rejects(() => verifyPortalDirectory(d2, r2), { message: 'PORTAL_ASSET_SET' }, `${tag}: report.assets path set mismatch rejected at line 117`);
    }
    {
      const d3 = await copyBuild('v-bytes');
      const r3 = {
        ...builtA.report,
        assets: builtA.report.assets.map((a, idx) => (idx === 0 ? { ...a, bytes: a.bytes + 1 } : a)),
      };
      await writeFile(join(d3, 'portal-build.json'), `${JSON.stringify(r3, null, 2)}\n`);
      await assert.rejects(() => verifyPortalDirectory(d3, r3), { message: 'PORTAL_ASSET_MISMATCH' }, `${tag}: report.assets byte count mismatch rejected at line 120`);
    }
    {
      const d4 = await copyBuild('v-sha');
      const r4 = {
        ...builtA.report,
        assets: builtA.report.assets.map((a, idx) => (idx === 0 ? { ...a, sha256: '0'.repeat(64) } : a)),
      };
      await writeFile(join(d4, 'portal-build.json'), `${JSON.stringify(r4, null, 2)}\n`);
      await assert.rejects(() => verifyPortalDirectory(d4, r4), { message: 'PORTAL_ASSET_MISMATCH' }, `${tag}: report.assets sha256 mismatch rejected at line 120`);
    }
    {
      const d5 = await copyBuild('v-subdir');
      await mkdir(join(d5, 'extra'));
      await assert.rejects(() => verifyPortalDirectory(d5, builtA.report), { message: 'PORTAL_ASSET_SET' }, `${tag}: unexpected subdirectory rejected`);
    }
    {
      const d6 = await copyBuild('v-missing-report');
      await rm(join(d6, 'portal-build.json'));
      await assert.rejects(() => verifyPortalDirectory(d6, builtA.report), { message: 'PORTAL_REPORT_MISMATCH' }, `${tag}: missing portal-build.json rejected`);
    }
    {
      const linkDir = join(dir, 'v-symlink-root');
      await symlink(outA, linkDir);
      await assert.rejects(() => verifyPortalDirectory(linkDir, builtA.report), { message: 'PORTAL_ARTIFACT_SYMLINK' }, `${tag}: top-level symlink directory rejected`);
    }
    {
      // H4 (:106): interior file symlink rejected inside walk()!
      const d7 = await copyBuild('v-symlink-interior');
      await rm(join(d7, 'downloads/BasicEscrow.json'));
      await symlink(join(d7, 'index.html'), join(d7, 'downloads/BasicEscrow.json'));
      await assert.rejects(() => verifyPortalDirectory(d7, builtA.report), { message: 'PORTAL_ARTIFACT_SYMLINK' }, `${tag}: interior artifact symlink rejected (build.mjs:106, H4)`);
    }
    {
      // M4 (:42): readRegularFile size bounds (0 bytes & MAX_BYTES + 1)!
      const d8 = await copyBuild('v-empty-file');
      await writeFile(join(d8, 'downloads/BasicEscrow.json'), Buffer.alloc(0));
      await assert.rejects(() => verifyPortalDirectory(d8, builtA.report), { message: 'PORTAL_SOURCE_LIMIT' }, `${tag}: 0-byte portal artifact rejected by readRegularFile (build.mjs:42, M4)`);
      await writeFile(join(d8, 'downloads/BasicEscrow.json'), Buffer.alloc(1024 * 1024 + 1, 0x20));
      await assert.rejects(() => verifyPortalDirectory(d8, builtA.report), { message: 'PORTAL_SOURCE_LIMIT' }, `${tag}: >1 MiB portal artifact rejected by readRegularFile (build.mjs:42, M4)`);
    }

    // 4i. M4 (:166): Failed buildPortal preserves a concurrently replaced directory (inode/dev guard) while deleting its own incomplete directory!
    {
      const ownedOut = join(dir, 'cleanup-owned');
      const swappedOut = join(dir, 'cleanup-swapped');
      const retiredOut = join(dir, 'cleanup-retired');
      const origWriteFile = fsPromises.writeFile;
      const mockWrite = t.mock.method(fsPromises, 'writeFile', async (p, ...args) => {
        if (String(p) === join(ownedOut, 'downloads/BasicEscrow.json')) throw new Error('INJECTED_OWNED_FAIL');
        if (String(p) === join(swappedOut, 'downloads/BasicEscrow.json')) {
          await fsPromises.rename(swappedOut, retiredOut);
          await fsPromises.mkdir(swappedOut);
          await origWriteFile(join(swappedOut, 'KEEP.txt'), 'preserve-me', { flag: 'wx' });
          throw new Error('INJECTED_SWAP_FAIL');
        }
        return origWriteFile(p, ...args);
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(() => buildPortal({ outDir: ownedOut }), { message: 'INJECTED_OWNED_FAIL' }, `${tag}: owned failed build propagates write error`);
        await assert.rejects(() => lstat(ownedOut), err => err?.code === 'ENOENT', `${tag}: owned incomplete directory removed on failure (M4)`);
        await assert.rejects(() => buildPortal({ outDir: swappedOut }), { message: 'INJECTED_SWAP_FAIL' }, `${tag}: swapped failed build propagates write error`);
        assert.equal(await readFile(join(swappedOut, 'KEEP.txt'), 'utf8'), 'preserve-me', `${tag}: replacement directory owned by another op preserved via dev/ino check (build.mjs:166, M4)`);
      } finally {
        mockWrite.mock.restore();
        syncBuiltinESMExports();
      }
    }

    // 4j. CLI entrypoint: valid --out succeeds; positional arg / unknown flag / existing --out refused cleanly!
    const buildCli = resolve(ROOT, 'scripts/portal/build.mjs');
    const cliOut = join(dir, 'cli-portal');
    const okCli = spawnSync(process.execPath, [buildCli, '--out', cliOut], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    assert.equal(okCli.status, 0, `${tag}: portal CLI exits 0 on fresh --out (${okCli.stderr})`);
    const okJson = JSON.parse(okCli.stdout);
    assert.equal(okJson.ok, true, `${tag}: portal CLI reports ok:true`);
    assert.equal(okJson.releaseEnabled, false, `${tag}: portal CLI reports releaseEnabled:false`);
    assert.equal(okJson.approvedDeployment, false, `${tag}: portal CLI reports approvedDeployment:false`);
    assert.equal(existsSync(join(cliOut, 'portal-build.json')), true, `${tag}: portal CLI writes portal-build.json`);

    for (const [label, args] of [
      ['existing-out', ['--out', cliOut]],
      ['positional', ['unexpected-pos']],
      ['unknown-flag', ['--bogus', '1']],
    ]) {
      const badCli = spawnSync(process.execPath, [buildCli, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
      assert.equal(badCli.status, 1, `${tag} cli=${label}: refused with exit code 1`);
      assert.deepEqual(JSON.parse(badCli.stdout), { ok: false, error: { code: 'PORTAL_BUILD_REFUSED' } }, `${tag} cli=${label}: exact sanitized refusal JSON`);
    }
  });
});

// ============================================================================
// TEST 2: scripts/formal/evm.mjs
// ============================================================================
test('PBT: formal EVM canonical JSON, Keccak queryIdentity, solverAnswer, UTF-8 assertionSpan, fail-closed classification, partitionBinding, literalImports, guards, nativeWitness, and checkout confinement', async () => {
  const seed = 0x10320001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=formal-evm`;
  const EMPTY_SHA = sha256Hex('');

  // 1. canonical() key-order invariance + UTF-16 codepoint order ('B' < 'a', NOT localeCompare!) across 50 seeded nested objects.
  assert.equal(canonical({ a: 1, B: 2, _: 3 }), '{"B":2,"_":3,"a":1}', `${tag}: canonical uses codepoint < ordering (B < _ < a)`);
  for (let i = 0; i < 50; i++) {
    const keys = ['B', 'a', 'z', 'A', '0', '_', 'é', `k${randHex(rng, 4)}`];
    const entries = keys.map(k => [k, rng() < 0.25 ? [randInt(rng, 0, 9), null, true] : { innerB: randInt(rng, 0, 50), innerA: randHex(rng, 4) }]);
    const obj1 = Object.fromEntries(shuffle(rng, entries));
    const obj2 = Object.fromEntries(shuffle(rng, entries));
    assert.equal(canonical(obj1), canonical(obj2), `${tag} i=${i}: canonical invariant under own-key insertion permutation`);
    assert.deepEqual(JSON.parse(canonical(obj1)), obj1, `${tag} i=${i}: canonical produces valid JSON round-tripping equal structure`);
  }

  // 2. queryIdentity: exact Keccak-256 across 30 seeded UTF-8 strings + exact byte limit boundary!
  const encoder = new TextEncoder();
  for (let i = 0; i < 30; i++) {
    const sample = i === 0 ? '' : `(set-logic HORN) ; é🧪 ${randHex(rng, randInt(rng, 1, 64))}`;
    const expected = `0x${Buffer.from(keccak_256(encoder.encode(sample))).toString('hex')}`;
    assert.equal(queryIdentity(sample), expected, `${tag} i=${i}: queryIdentity matches independent keccak_256`);
  }
  const exactLimitQuery = 'q'.repeat(FORMAL_LIMITS.queryBytes);
  assert.match(queryIdentity(exactLimitQuery), /^0x[0-9a-f]{64}$/, `${tag}: queryIdentity accepts exact queryBytes limit`);
  assert.throws(() => queryIdentity(`${exactLimitQuery}x`), { message: 'QUERY_LIMIT' }, `${tag}: queryIdentity rejects queryBytes + 1`);
  assert.throws(() => queryIdentity('é'.repeat(FORMAL_LIMITS.queryBytes / 2 + 1)), { message: 'QUERY_LIMIT' }, `${tag}: queryIdentity checks UTF-8 byte length, not UTF-16 units`);
  for (const bad of [null, undefined, 42, Buffer.from('sat')]) {
    assert.throws(() => queryIdentity(bad), { message: 'QUERY_LIMIT' }, `${tag} bad=${typeof bad}: queryIdentity rejects non-string`);
  }

  // 3. solverAnswer: exact sat/unsat whitespace normalization, strict unknown fallback, exact byte bound!
  const wsChars = [' ', '\t', '\r', '\n'];
  for (let i = 0; i < 20; i++) {
    const ans = i % 2 === 0 ? 'sat' : 'unsat';
    const pre = Array.from({ length: randInt(rng, 0, 4) }, () => pick(rng, wsChars)).join('');
    const post = Array.from({ length: randInt(rng, 0, 4) }, () => pick(rng, wsChars)).join('');
    assert.equal(solverAnswer(`${pre}${ans}${post}`), ans, `${tag} i=${i}: solverAnswer trims surrounding whitespace for ${ans}`);
  }
  for (const unknownStr of ['', '   ', 'SAT', 'UNSAT', 'unknown', 'timeout', 'sat\nunsat', 'unsat (warning)', 'sat;']) {
    assert.equal(solverAnswer(unknownStr), 'unknown', `${tag} str=${JSON.stringify(unknownStr)}: solverAnswer maps non-exact output to unknown`);
  }
  assert.equal(solverAnswer(`${' '.repeat(FORMAL_LIMITS.solverOutputBytes - 3)}sat`), 'sat', `${tag}: solverAnswer accepts exact solverOutputBytes limit`);
  assert.throws(() => solverAnswer('a'.repeat(FORMAL_LIMITS.solverOutputBytes + 1)), { message: 'SOLVER_OUTPUT_LIMIT' }, `${tag}: solverAnswer rejects solverOutputBytes + 1`);
  assert.throws(() => solverAnswer(null), { message: 'SOLVER_OUTPUT_LIMIT' }, `${tag}: solverAnswer rejects non-string`);

  // 4. assertionSpan: UTF-8 byte offsets (distinct from UTF-16 code units), semicolon strip vs no-semicolon, invalid/missing/duplicate refusals!
  for (let i = 0; i < 20; i++) {
    const prefix = `// ${'é'.repeat(randInt(rng, 1, 5))}${'🧪'.repeat(randInt(rng, 1, 4))} ${randHex(rng, 6)}\n`;
    const body = `assert(x_${i} == ${randInt(rng, 0, 999)})`;
    const withSemi = `${body};`;
    const src = `${prefix}${withSemi}\n// tail`;
    const spanSemi = assertionSpan(src, withSemi);
    const spanNoSemi = assertionSpan(src, body);
    const expectedStart = Buffer.byteLength(prefix, 'utf8');
    const expectedEnd = expectedStart + Buffer.byteLength(body, 'utf8');
    assert.deepEqual(spanSemi, { start: expectedStart, end: expectedEnd }, `${tag} i=${i}: assertionSpan strips trailing semicolon using UTF-8 byte offsets`);
    assert.deepEqual(spanNoSemi, { start: expectedStart, end: expectedEnd }, `${tag} i=${i}: assertionSpan without semicolon matches exact UTF-8 byte span`);
    assert.notEqual(spanSemi.start, prefix.length, `${tag} i=${i}: multibyte prefix distinguishes UTF-8 byte offset from UTF-16 index`);
  }
  for (const [label, src, a, errCode] of [
    ['non-string-src', 123, 'assert(true);', 'PROPERTY_INVALID'],
    ['non-string-assert', 'assert(true);', null, 'PROPERTY_INVALID'],
    ['require-not-assert', 'require(x > 0);', 'require(x > 0);', 'PROPERTY_INVALID'],
    ['missing', 'assert(x == 1);', 'assert(x == 2);', 'PROPERTY_BINDING_MISMATCH'],
    ['duplicate', 'assert(x == 1); assert(x == 1);', 'assert(x == 1);', 'PROPERTY_BINDING_MISMATCH'],
  ]) {
    assert.throws(() => assertionSpan(src, a), { message: errCode }, `${tag} case=${label}: assertionSpan fails closed with ${errCode}`);
  }

  // 5. classifyProperty / classifyBridge / classifyPartition / classifyWholeTarget / validateProbe!
  assert.deepEqual(BENIGN_DIAGNOSTIC_CODES, [], `${tag}: BENIGN_DIAGNOSTIC_CODES remains empty`);
  assert.equal(classifyPartition, classifyBridge, `${tag}: classifyPartition aliases classifyBridge`);

  const spanA = { start: 10, end: 28 };
  const spanB = { start: 40, end: 60 };
  const mkDiag = (code, severity, file, span, message) => ({
    errorCode: code, severity, sourceLocation: { file, ...span }, message,
  });
  const safeA = mkDiag('9576', 'info', 'M.sol', spanA, 'CHC: Assertion violation check is safe!');
  const violA = mkDiag('6328', 'warning', 'M.sol', spanA, 'CHC: Assertion violation happens here.');
  const mightA = mkDiag('6328', 'warning', 'M.sol', spanA, 'CHC: Assertion violation might happen here.');
  const safeB = mkDiag('9576', 'info', 'M.sol', spanB, 'CHC: Assertion violation check is safe!');

  assert.equal(classifyProperty({ errors: [safeA] }, 'M.sol', spanA).result, 'PROVED_UNDER_DECLARED_MODEL', `${tag}: clean 9576 proves under declared model`);
  assert.equal(classifyProperty({ errors: [violA] }, 'M.sol', spanA).result, 'COUNTEREXAMPLE_FOUND', `${tag}: clean 6328 happens-here yields COUNTEREXAMPLE_FOUND`);
  assert.equal(classifyProperty({ errors: [mightA] }, 'M.sol', spanA).toolReported, 'UNANSWERED', `${tag}: 6328 might-happen is UNANSWERED`);
  assert.equal(classifyProperty({ errors: [mightA] }, 'M.sol', spanA).result, 'PROOF_UNKNOWN', `${tag}: 6328 might-happen stays PROOF_UNKNOWN`);
  assert.equal(classifyProperty({ errors: [safeA, violA] }, 'M.sol', spanA).toolReported, 'CONTRADICTORY', `${tag}: duplicate/conflicting diagnostics at span are CONTRADICTORY`);
  assert.equal(classifyProperty({ errors: [safeA, violA] }, 'M.sol', spanA).result, 'PROOF_UNKNOWN', `${tag}: contradictory target stays PROOF_UNKNOWN`);
  assert.equal(classifyProperty({ errors: [{ ...safeA, severity: 'error' }] }, 'M.sol', spanA).result, 'PROOF_UNKNOWN', `${tag}: severity=error never proves`);
  assert.equal(classifyProperty({ errors: [safeA, safeB] }, 'M.sol', spanA, false, [spanB]).result, 'PROVED_UNDER_DECLARED_MODEL', `${tag}: declared sibling diagnostic allowed`);
  assert.equal(classifyProperty({ errors: [safeA, safeB] }, 'M.sol', spanA, false, []).result, 'PROOF_UNKNOWN', `${tag}: undeclared sibling diagnostic blocks`);

  // H2: locatedAt filename binding (evm.mjs:51) & direct classifyProperty incomplete=true guard (evm.mjs:59)!
  const foreignFileDiag = mkDiag('9576', 'info', 'Foreign.sol', spanA, 'CHC: Assertion violation check is safe!');
  assert.equal(classifyProperty({ errors: [foreignFileDiag] }, 'M.sol', spanA).result, 'PROOF_UNKNOWN', `${tag}: foreign-file 9576 at matching byte span never proves (evm.mjs:51, H2)`);
  assert.equal(classifyProperty({ errors: [foreignFileDiag] }, 'M.sol', spanA).toolReported, 'UNPROVED', `${tag}: foreign-file diagnostic does not match target span (H2)`);
  assert.equal(classifyProperty({ errors: [safeA] }, 'M.sol', spanA, true).result, 'PROOF_UNKNOWN', `${tag}: direct classifyProperty incomplete=true blocks 9576 (evm.mjs:59, H2)`);
  assert.equal(classifyProperty({ errors: [violA] }, 'M.sol', spanA, true).result, 'PROOF_UNKNOWN', `${tag}: direct classifyProperty incomplete=true blocks 6328 (evm.mjs:59, H2)`);

  // H1: Unshadowed ABSTRACTION_TEXT second-net check (evm.mjs:57):
  // Use declared sibling diagnostics whose targetReading(...) !== null so expected(error) === true and ONLY ABSTRACTION_TEXT blocks!
  const siblingMight = mkDiag('6328', 'warning', 'M.sol', spanB, 'CHC: Assertion violation might happen here.');
  const siblingMightOut = classifyProperty({ errors: [safeA, siblingMight] }, 'M.sol', spanA, false, [spanB]);
  assert.equal(siblingMightOut.result, 'PROOF_UNKNOWN', `${tag}: declared sibling 6328 might-happen blocked solely by ABSTRACTION_TEXT (evm.mjs:57, H1)`);
  assert.equal(siblingMightOut.unsupported.length, 1, `${tag}: declared sibling might-happen recorded in unsupported (H1)`);

  const abstractionPhrases = [
    'does not yet support this type',
    'does not yet implement opcode',
    'not fully supported here',
    'not yet implemented',
    'UNSUPPORTED inline assembly',
    'over-approximation abstraction used',
    'may cause spurious warnings',
    'potential false positive',
    'CHC analysis was not possible',
    'No Horn solver was available',
    'Assertion violation might happen here.',
    'assertion could not be proved',
    'Error trying to invoke z3',
    'solver timeout occurred',
    'reached time limit',
    'exceeded resource limit',
  ];
  for (const phrase of abstractionPhrases) {
    assert.equal(ABSTRACTION_TEXT.test(phrase), true, `${tag} phrase=${phrase}: matches ABSTRACTION_TEXT`);
    // Prefix with valid 9576 safe wording on declared sibling spanB so targetReading !== null and expected() === true -> ONLY ABSTRACTION_TEXT blocks!
    const siblingWithAbstraction = mkDiag('9576', 'info', 'M.sol', spanB, `CHC: Assertion violation check is safe! ${phrase}`);
    const out = classifyProperty({ errors: [safeA, siblingWithAbstraction] }, 'M.sol', spanA, false, [spanB]);
    assert.equal(out.result, 'PROOF_UNKNOWN', `${tag} phrase=${phrase}: ABSTRACTION_TEXT second net blocks declared safe-prefix sibling (evm.mjs:57, H1)`);
    assert.equal(out.unsupported.length, 1, `${tag} phrase=${phrase}: sibling abstraction diagnostic captured in unsupported (H1)`);
  }

  // classifyBridge clean-work gate: every single dirty bit forces PROOF_UNKNOWN regardless of sat/unsat polarity!
  const mkCleanWork = (errors, answers = ['sat']) => ({
    incomplete: false,
    stopReason: null,
    output: { errors },
    queries: answers.map(answer => ({ answer, exitCode: 0, timedOut: false, limited: false, stderrSha256: EMPTY_SHA })),
    compilerRuns: [{ exitCode: 0, error: null, timedOut: false, limited: false, stderrSha256: EMPTY_SHA }],
  });
  for (const pol of [['sat'], ['unsat'], ['sat', 'unsat']]) {
    assert.equal(classifyBridge(mkCleanWork([safeA], pol), 'M.sol', spanA).result, 'PROVED_UNDER_DECLARED_MODEL', `${tag} pol=${pol.join(',')}: polarity never vetoes clean 9576`);
  }
  const dirtyMutators = [
    ['incomplete', w => { w.incomplete = true; }],
    ['stopReason', w => { w.stopReason = 'ROUND_LIMIT'; }],
    ['zero-queries', w => { w.queries = []; }],
    ['query-unknown', w => { w.queries[0].answer = 'unknown'; }],
    ['query-exit', w => { w.queries[0].exitCode = 1; }],
    ['query-timeout', w => { w.queries[0].timedOut = true; }],
    ['query-limited', w => { w.queries[0].limited = true; }],
    ['query-stderr', w => { w.queries[0].stderrSha256 = sha256Hex('warn'); }],
    ['zero-runs', w => { w.compilerRuns = []; }],
    ['run-exit', w => { w.compilerRuns[0].exitCode = 2; }],
    ['run-error', w => { w.compilerRuns[0].error = 'PIPE_HELD_OPEN'; }],
    ['run-timeout', w => { w.compilerRuns[0].timedOut = true; }],
    ['run-limited', w => { w.compilerRuns[0].limited = true; }],
    ['run-stderr', w => { w.compilerRuns[0].stderrSha256 = sha256Hex('stderr'); }],
  ];
  for (const [label, mutate] of dirtyMutators) {
    const work = mkCleanWork([safeA]);
    mutate(work);
    assert.equal(classifyBridge(work, 'M.sol', spanA).result, 'PROOF_UNKNOWN', `${tag} dirty=${label}: dirty bridge work forced to PROOF_UNKNOWN`);
  }

  // classifyWholeTarget + validateProbe (including >2 queries check for M3)
  const probeSafeSpan = assertionSpan(PROBE_SOURCE, 'assert(x == x);');
  const probeUnsafeSpan = assertionSpan(PROBE_SOURCE, 'assert(x != 7);');
  const probeErrors = [
    mkDiag('9576', 'info', 'ToolProbes.sol', probeSafeSpan, 'CHC: Assertion violation check is safe!'),
    mkDiag('6328', 'warning', 'ToolProbes.sol', probeUnsafeSpan, 'CHC: Assertion violation happens here.'),
  ];
  const wholeRes = classifyWholeTarget(mkCleanWork(probeErrors, ['sat', 'unsat']), 'ToolProbes.sol', PROBE_SOURCE, ['assert(x == x);', 'assert(x != 7);']);
  assert.deepEqual(wholeRes.map(r => r.result), ['PROVED_UNDER_DECLARED_MODEL', 'COUNTEREXAMPLE_FOUND'], `${tag}: classifyWholeTarget classifies sibling assertions independently`);
  const probeVal = validateProbe(mkCleanWork(probeErrors, ['sat', 'unsat']), PROBE_SOURCE);
  assert.equal(probeVal.safe.result, 'PROVED_UNDER_DECLARED_MODEL', `${tag}: validateProbe confirms safe probe`);
  assert.equal(probeVal.unsafe.result, 'COUNTEREXAMPLE_FOUND', `${tag}: validateProbe confirms unsafe probe`);
  assert.throws(() => validateProbe(mkCleanWork(probeErrors, ['sat']), PROBE_SOURCE), { message: 'TOOL_PROBE_INCOMPLETE' }, `${tag}: validateProbe rejects <2 queries`);
  assert.throws(() => validateProbe(mkCleanWork(probeErrors, ['sat', 'unsat', 'sat']), PROBE_SOURCE), { message: 'TOOL_PROBE_INCOMPLETE' }, `${tag}: validateProbe rejects >2 queries (evm.mjs:207, M3)`);
  assert.throws(
    () => validateProbe(mkCleanWork([probeErrors[0], { ...probeErrors[1], errorCode: '9576', message: 'CHC: Assertion violation check is safe!' }], ['sat', 'unsat']), PROBE_SOURCE),
    { message: 'TOOL_PROBE_BINDING_FAILED' },
    `${tag}: validateProbe rejects unsafe probe misclassified as safe`,
  );

  // 6. partitionBinding against real checked-in CanonicalRefinement.t.sol, partitions, and properties.json (plus M3 spec pinning checks)!
  const originalModel = await readFile(resolve(ROOT, 'contracts/evm/formal/CanonicalRefinement.t.sol'), 'utf8');
  const propertiesSpec = JSON.parse(await readFile(resolve(ROOT, 'contracts/evm/formal/properties.json'), 'utf8'));
  for (const target of PARTITION_TARGETS) {
    const partSrc = await readFile(resolve(ROOT, 'contracts/evm', target.source), 'utf8');
    const bound = partitionBinding(target.id, partSrc, originalModel, propertiesSpec);
    assert.equal(bound.target.id, target.id, `${tag} part=${target.id}: bound target matches`);
    assert.equal(bound.fragments.length, target.contract === 'NativeConstructor' ? 1 : 3, `${tag} part=${target.id}: exact fragment count`);
    for (const frag of bound.fragments) {
      const origSlice = Buffer.from(originalModel).subarray(frag.original.start, frag.original.end).toString('utf8');
      const partSlice = Buffer.from(partSrc).subarray(frag.partition.start, frag.partition.end).toString('utf8');
      assert.equal(partSlice, origSlice, `${tag} part=${target.id}: partition fragment byte-identical to original model`);
      assert.equal(sha256Hex(partSlice), frag.sha256, `${tag} part=${target.id}: fragment sha256 matches`);
    }
    assert.throws(() => partitionBinding(target.id, `${partSrc} `, originalModel, propertiesSpec), { message: 'PARTITION_BINDING_MISMATCH' }, `${tag} part=${target.id}: trailing space mutation refused`);
    assert.throws(() => partitionBinding(target.id, partSrc, `${originalModel}\n`, propertiesSpec), { message: 'PARTITION_BINDING_MISMATCH' }, `${tag} part=${target.id}: original model hash drift refused`);
  }
  const firstPartSrc = await readFile(resolve(ROOT, 'contracts/evm', PARTITION_TARGETS[0].source), 'utf8');
  assert.throws(
    () => partitionBinding(PARTITION_TARGETS[0].id, firstPartSrc, originalModel, {
      ...propertiesSpec,
      partitionInvestigation: { ...propertiesSpec.partitionInvestigation, originalModelSourceSha256: '0'.repeat(64) },
    }),
    { message: 'PARTITION_BINDING_MISMATCH' },
    `${tag}: spec originalModelSourceSha256 mismatch refused (evm.mjs:67, M3)`,
  );
  assert.throws(
    () => partitionBinding(PARTITION_TARGETS[0].id, firstPartSrc, originalModel, {
      ...propertiesSpec,
      partitionInvestigation: { ...propertiesSpec.partitionInvestigation, targets: propertiesSpec.partitionInvestigation.targets.slice(0, 2) },
    }),
    { message: 'PARTITION_BINDING_MISMATCH' },
    `${tag}: spec partitionInvestigation.targets drift refused (evm.mjs:67, M3)`,
  );
  assert.throws(() => partitionBinding('UNKNOWN-TARGET', originalModel, originalModel, propertiesSpec), { message: 'PARTITION_BINDING_MISMATCH' }, `${tag}: unknown partition id refused`);

  // 7. literalImports across seeded valid/adversarial Solidity import forms + 1 MiB UTF-8 byte cap (ASCII & multibyte, M3)!
  for (let i = 0; i < 25; i++) {
    const expectedPaths = [];
    const chunks = [];
    const count = randInt(rng, 1, 6);
    for (let j = 0; j < count; j++) {
      const p = `./mod_${i}_${j}_${randHex(rng, 4)}.sol`;
      expectedPaths.push(p);
      const q = j % 2 === 0 ? '"' : "'";
      const form = j % 4;
      if (form === 0) chunks.push(`import ${q}${p}${q};`);
      else if (form === 1) chunks.push(`import { A_${j} as B_${j} } from ${q}${p}${q};`);
      else if (form === 2) chunks.push(`import * as Ns_${j} from ${q}${p}${q} ;`);
      else chunks.push(`import\n{\n  X_${j}\n}\nfrom\t${q}${p}${q};`);
    }
    chunks.splice(1, 0, 'IMPORT "./UPPER.sol";', 'import"./nospace.sol";', 'import "";', 'import orphan');
    assert.deepEqual(literalImports(chunks.join('\n')), expectedPaths, `${tag} i=${i}: literalImports extracts exact ordered literal paths`);
  }
  assert.deepEqual(literalImports('import "./a;b.sol"; import {X} from "./c.sol";'), ['./a;b.sol', './c.sol'], `${tag}: quoted semicolon preserved inside literal import`);
  assert.deepEqual(literalImports('é'.repeat(524288)), [], `${tag}: exact 1 MiB multibyte UTF-8 source (524288 chars) accepted (M3)`);
  assert.throws(() => literalImports('é'.repeat(524289)), { message: 'SOURCE_LIMIT' }, `${tag}: >1 MiB multibyte UTF-8 source (524289 chars) refused by byte length (evm.mjs:96, M3)`);
  assert.throws(() => literalImports('a'.repeat(1048577)), { message: 'SOURCE_LIMIT' }, `${tag}: literalImports refuses >1 MiB ASCII source`);
  assert.throws(() => literalImports(null), { message: 'SOURCE_LIMIT' }, `${tag}: literalImports refuses non-string`);

  // 8. guardOutcome & applyGuardControls truth table!
  assert.deepEqual(guardOutcome({ code: 0, timedOut: false, limited: false, error: null, stdout: 'unsat\n', stderr: '  \n' }), { answer: 'unsat', result: 'PROVED_GUARD_LOGIC_ONLY' }, `${tag}: clean unsat proves guard logic only`);
  assert.deepEqual(guardOutcome({ code: 0, timedOut: false, limited: false, error: null, stdout: 'sat\n', stderr: '' }), { answer: 'sat', result: 'COUNTEREXAMPLE_FOUND' }, `${tag}: clean sat yields COUNTEREXAMPLE_FOUND`);
  for (const [label, patch] of [
    ['code-1', { code: 1 }],
    ['timedOut', { timedOut: true }],
    ['limited', { limited: true }],
    ['error', { error: 'SPAWN_FAILED' }],
    ['stderr-text', { stderr: 'warn' }],
    ['stderr-null', { stderr: null }],
    ['stdout-unknown', { stdout: 'unknown\n' }],
  ]) {
    assert.deepEqual(
      guardOutcome({ code: 0, timedOut: false, limited: false, error: null, stdout: 'unsat\n', stderr: '', ...patch }),
      { answer: 'unknown', result: 'PROOF_UNKNOWN' },
      `${tag} guard=${label}: dirty solver run yields PROOF_UNKNOWN`,
    );
  }
  const sampleProps = [{ id: 'G1', result: 'PROVED_GUARD_LOGIC_ONLY' }, { id: 'G2', result: 'COUNTEREXAMPLE_FOUND' }];
  assert.deepEqual(applyGuardControls([{ answer: 'sat' }, { answer: 'sat' }], sampleProps), sampleProps, `${tag}: all-sat controls retain guard results`);
  for (const badControls of [[], [{ answer: 'unsat' }], [{ answer: 'sat' }, { answer: 'unknown' }], null]) {
    const downgraded = applyGuardControls(badControls, sampleProps);
    assert.deepEqual(downgraded.map(p => p.result), ['PROOF_UNKNOWN', 'PROOF_UNKNOWN'], `${tag} controls=${JSON.stringify(badControls)}: non-sat/empty control downgrades all guard results`);
    assert.equal(downgraded.every(p => typeof p.qualification === 'string' && p.qualification.length > 0), true, `${tag}: downgraded guard results include qualification`);
  }

  // 9. nativeWitness: 20 seeded valid conservation witnesses + every single refusal branch (incl. M3 status & pendingAfterTerminal checks)!
  const suiteKey = `formal/CanonicalRefinement.t.sol:${propertiesSpec.nativeContract}`;
  const goodTestKey = `${propertiesSpec.nativeRefinement.test}()`;
  const badTestKey = `${propertiesSpec.strictModelCounterexample.test}()`;
  const makeWitnessPacket = (principal, surplus, overrides = {}) => {
    const seller = overrides.seller ?? `0x${randHex(rng, 40)}`;
    let buyer = overrides.buyer ?? `0x${randHex(rng, 40)}`;
    while (!overrides.buyer && buyer === seller) buyer = `0x${randHex(rng, 40)}`;
    let caller = overrides.withdrawCaller ?? `0x${randHex(rng, 40)}`;
    while (!overrides.withdrawCaller && (caller === seller || caller === buyer)) caller = `0x${randHex(rng, 40)}`;
    const fields = {
      tradeId: `0x${randHex(rng, 64)}`,
      principal: principal.toString(),
      surplus: surplus.toString(),
      activeAfterTerminal: '0',
      paidAfterTerminal: '0',
      pendingAfterTerminal: principal.toString(),
      custodyAfterTerminal: (principal + surplus).toString(),
      paidAfterWithdrawal: principal.toString(),
      pendingAfterWithdrawal: '0',
      custodyAfterWithdrawal: surplus.toString(),
      seller,
      buyer,
      withdrawCaller: caller,
      ...overrides,
    };
    const logs = Object.entries(fields).map(([k, v]) => `${k}: ${v}`);
    return {
      [suiteKey]: {
        test_results: {
          [goodTestKey]: { status: 'Success', decoded_logs: [...logs] },
          [badTestKey]: {
            status: 'Failure',
            reason: `${propertiesSpec.strictModelCounterexample.expectedReason}: 0 != ${principal.toString()}`,
            decoded_logs: [...logs],
          },
        },
      },
    };
  };
  for (let i = 0; i < 20; i++) {
    const principal = BigInt(randInt(rng, 1, 1_000_000)) * 1_000_000_000_000n + BigInt(randInt(rng, 1, 999));
    const surplus = i === 0 ? 0n : BigInt(randInt(rng, 1, 500_000));
    const pkt = makeWitnessPacket(principal, surplus);
    const res = nativeWitness(pkt, 1, propertiesSpec);
    assert.equal(res.result, 'MODEL_IMPLEMENTATION_GAP', `${tag} w=${i}: valid witness classifies as MODEL_IMPLEMENTATION_GAP`);
    assert.equal(res.nativeRefinement, 'TEST_EVIDENCE_PASSED', `${tag} w=${i}: native refinement passed`);
    assert.equal(res.trace.principal, principal.toString(), `${tag} w=${i}: principal preserved`);
    assert.equal(res.counterexampleDigest, sha256Hex(canonical(res.trace)), `${tag} w=${i}: counterexampleDigest binds canonical trace`);
  }
  const refPkt = makeWitnessPacket(100n, 25n);
  assert.throws(() => nativeWitness(refPkt, 0, propertiesSpec), { message: 'NATIVE_WITNESS_INCOMPLETE' }, `${tag}: exitCode=0 refused`);
  assert.throws(() => nativeWitness({ ...refPkt, extra: {} }, 1, propertiesSpec), { message: 'NATIVE_WITNESS_INCOMPLETE' }, `${tag}: extra suite refused`);
  assert.throws(
    () => {
      const bad = makeWitnessPacket(100n, 25n);
      bad[suiteKey].test_results[goodTestKey].status = 'Failure';
      return nativeWitness(bad, 1, propertiesSpec);
    },
    { message: 'NATIVE_WITNESS_MISMATCH' },
    `${tag}: good test status Failure refused (evm.mjs:217, M3)`,
  );
  assert.throws(
    () => {
      const bad = makeWitnessPacket(100n, 25n);
      bad[suiteKey].test_results[badTestKey].status = 'Success';
      return nativeWitness(bad, 1, propertiesSpec);
    },
    { message: 'NATIVE_WITNESS_MISMATCH' },
    `${tag}: strict counterexample test status Success refused (evm.mjs:217, M3)`,
  );
  assert.throws(
    () => {
      const bad = makeWitnessPacket(100n, 25n);
      bad[suiteKey].test_results[badTestKey].reason = `${propertiesSpec.strictModelCounterexample.expectedReason}: 0 != 99`;
      return nativeWitness(bad, 1, propertiesSpec);
    },
    { message: 'NATIVE_WITNESS_MISMATCH' },
    `${tag}: strict failure reason amount mismatch refused`,
  );
  assert.throws(
    () => {
      const bad = makeWitnessPacket(100n, 25n);
      bad[suiteKey].test_results[badTestKey].decoded_logs[0] = `tradeId: 0x${'f'.repeat(64)}`;
      return nativeWitness(bad, 1, propertiesSpec);
    },
    { message: 'NATIVE_TRACE_MISMATCH' },
    `${tag}: good vs bad trace divergence refused`,
  );
  assert.throws(() => nativeWitness(makeWitnessPacket(0n, 25n), 1, propertiesSpec), { message: 'NATIVE_REFINEMENT_FAILED' }, `${tag} witness=zero-principal: principal=0 refused with NATIVE_REFINEMENT_FAILED`);
  for (const [label, overrides, code] of [
    ['active-nonzero', { activeAfterTerminal: '1' }, 'NATIVE_REFINEMENT_FAILED'],
    ['paid-terminal-nonzero', { paidAfterTerminal: '1' }, 'NATIVE_REFINEMENT_FAILED'],
    ['pending-terminal-mismatch', { pendingAfterTerminal: '99' }, 'NATIVE_REFINEMENT_FAILED'],
    ['custody-leak', { custodyAfterTerminal: '124' }, 'NATIVE_REFINEMENT_FAILED'],
    ['withdraw-short', { paidAfterWithdrawal: '99' }, 'NATIVE_REFINEMENT_FAILED'],
    ['pending-leftover', { pendingAfterWithdrawal: '1' }, 'NATIVE_REFINEMENT_FAILED'],
    ['surplus-lost', { custodyAfterWithdrawal: '24' }, 'NATIVE_REFINEMENT_FAILED'],
    ['seller-eq-buyer', { seller: `0x${'1'.repeat(40)}`, buyer: `0x${'1'.repeat(40)}` }, 'NATIVE_TRACE_INVALID'],
    ['bad-tradeId', { tradeId: '0x1234' }, 'NATIVE_TRACE_INVALID'],
    ['bad-address', { seller: '0x1234' }, 'NATIVE_TRACE_INVALID'],
    ['leading-zero-dec', { surplus: '01' }, 'NATIVE_TRACE_INVALID'],
  ]) {
    assert.throws(() => nativeWitness(makeWitnessPacket(100n, 25n, overrides), 1, propertiesSpec), { message: code }, `${tag} witness=${label}: refused with ${code}`);
  }

  // 10. resolveTools (incl. FORMAL_FOUNDRY_ROOT & FOUNDRY_SOLC overrides, M3) & evidenceDirectory checkout confinement!
  assert.equal(Z3_PIN.version, '4.12.2.0', `${tag}: Z3_PIN version derived from wheel name`);
  for (const badEnv of [{}, { FORMAL_Z3_ROOT: '  ', FORMAL_Z3_ARTIFACT: '/a' }, { FORMAL_Z3_ROOT: '/z', FORMAL_Z3_ARTIFACT: '' }]) {
    assert.throws(() => resolveTools(badEnv), { message: 'TOOL_ROOT_REQUIRED' }, `${tag}: resolveTools fails closed without Z3 root/artifact`);
  }
  const resolvedDefault = resolveTools({ FORMAL_Z3_ROOT: '/opt/z3', FORMAL_Z3_ARTIFACT: '/opt/z3.whl', HOME: '/tmp/home-a' });
  assert.equal(resolvedDefault.z3, '/opt/z3/bin/z3', `${tag}: resolveTools resolves z3 binary path`);
  assert.equal(resolvedDefault.forge, 'forge', `${tag}: resolveTools defaults forge without FORMAL_FOUNDRY_ROOT`);
  assert.equal(resolvedDefault.solc, '/tmp/home-a/.svm/0.8.30/solc-0.8.30', `${tag}: resolveTools defaults solc path under HOME/.svm`);
  await withTempDir('pbt-formal-tools-', async toolDir => {
    const resolvedOverride = resolveTools({
      FORMAL_Z3_ROOT: '/opt/z3',
      FORMAL_Z3_ARTIFACT: '/opt/z3.whl',
      FORMAL_FOUNDRY_ROOT: toolDir,
      FOUNDRY_SOLC: '/opt/custom-solc',
      PATH: '/usr/bin',
      HOME: '/tmp/home-a',
    });
    assert.equal(resolvedOverride.forge, join(toolDir, 'forge'), `${tag}: FORMAL_FOUNDRY_ROOT overrides forge path (evm.mjs:29-31, M3)`);
    assert.equal(resolvedOverride.solc, '/opt/custom-solc', `${tag}: FOUNDRY_SOLC overrides solc path (evm.mjs:30, M3)`);
    assert.equal(resolvedOverride.env.FOUNDRY_SOLC, '/opt/custom-solc', `${tag}: env.FOUNDRY_SOLC propagates override (M3)`);
    assert.equal(resolvedOverride.env.PATH, `${toolDir}:/usr/bin`, `${tag}: env.PATH prepends FORMAL_FOUNDRY_ROOT (M3)`);
  });

  assert.equal(evidenceDirectory(undefined, '.formal-evidence'), resolve(ROOT, '.formal-evidence'), `${tag}: evidenceDirectory resolves default fallback inside checkout`);
  for (const outside of [ROOT, `${ROOT}-sibling/out`, join(ROOT, '.git'), join(ROOT, '.git', 'sub'), join(ROOT, '..', 'outside'), '/tmp/pbt-formal-out']) {
    assert.throws(() => evidenceDirectory(outside), { message: 'FORMAL_OUTPUT_OUTSIDE_REPOSITORY' }, `${tag} out=${outside}: evidenceDirectory blocks outside/root/.git`);
  }
  await withTempDir('pbt-formal-out-', async outsideDir => {
    const parent = join(ROOT, '.formal-evidence');
    const scratch = join(parent, `pbt-sym-${process.pid}-${randHex(rng, 8)}`);
    const existedBefore = existsSync(parent);
    try {
      await mkdir(scratch, { recursive: true });
      await symlink(outsideDir, join(scratch, 'escape'));
      assert.throws(
        () => evidenceDirectory(join(scratch, 'escape', 'nested')),
        { message: 'FORMAL_OUTPUT_OUTSIDE_REPOSITORY' },
        `${tag}: evidenceDirectory resolves deepest ancestor symlink and blocks escape outside checkout`,
      );
    } finally {
      await rm(scratch, { recursive: true, force: true });
      if (!existedBefore) {
        try { await rmdir(parent); } catch { /* another dir present */ }
      }
    }
  });

  // 11. H5: Full coverage of guardPredicates, verifyTools, recheckTools, bridge, and processBounded!
  // 11a. guardPredicates against real contracts/evm/src/BasicEscrow.sol!
  {
    const escrowSrc = await readFile(resolve(ROOT, 'contracts/evm/src/BasicEscrow.sol'), 'utf8');
    const srcSpan = (needle, from = 0) => {
      const at = escrowSrc.indexOf(needle, from);
      assert.equal(at >= 0, true, `${tag}: found ${needle} in BasicEscrow.sol`);
      return `${Buffer.byteLength(escrowSrc.slice(0, at))}:${Buffer.byteLength(needle)}:0`;
    };
    const memberNode = (expr, from) => {
      const [idName, memberName] = expr.split('.');
      return { nodeType: 'MemberAccess', expression: { nodeType: 'Identifier', name: idName }, memberName, src: srcSpan(expr, from) };
    };
    const buildValidAst = () => {
      const nodes = [{ nodeType: 'EnumDefinition', name: 'State', members: ['None', 'Funded', 'Released', 'Refunded'].map(name => ({ name })) }];
      const revertMap = {
        'escrow.state != State.Funded': 'InvalidState(tradeId, escrow.state)',
        'msg.sender != escrow.seller': 'Unauthorized(msg.sender)',
        'block.timestamp >= escrow.deadline': 'DeadlinePassed(escrow.deadline)',
        'block.timestamp < escrow.deadline': 'DeadlineNotReached(escrow.deadline)',
      };
      for (const fnName of ['release', 'refund']) {
        const from = escrowSrc.indexOf(`function ${fnName}(`);
        const conds = fnName === 'release'
          ? ['escrow.state != State.Funded', 'msg.sender != escrow.seller', 'block.timestamp >= escrow.deadline']
          : ['escrow.state != State.Funded', 'block.timestamp < escrow.deadline'];
        const stmts = [{ nodeType: 'VariableDeclarationStatement', src: srcSpan('Escrow storage escrow = _escrows[tradeId]', from) }];
        for (const c of conds) {
          const [lhs, op, rhs] = c.split(' ');
          stmts.push({
            nodeType: 'IfStatement',
            src: srcSpan(`if (${c}) revert ${revertMap[c]}`, from),
            trueBody: { nodeType: 'RevertStatement' },
            condition: {
              nodeType: 'BinaryOperation',
              operator: op,
              leftExpression: memberNode(lhs, from),
              rightExpression: memberNode(rhs, from),
              src: srcSpan(c, from),
            },
          });
        }
        stmts.push(
          { nodeType: 'ExpressionStatement', expression: { nodeType: 'Assignment' }, src: srcSpan(`escrow.state = State.${fnName === 'release' ? 'Released' : 'Refunded'}`, from) },
          {}, {}, {},
        );
        nodes.push({ nodeType: 'FunctionDefinition', name: fnName, body: { statements: stmts } });
      }
      return { nodes: [{ nodeType: 'ContractDefinition', name: 'BasicEscrow', nodes }] };
    };
    const validAst = buildValidAst();
    const gp = guardPredicates(validAst, escrowSrc);
    assert.equal(gp.bindings.length, 5, `${tag}: guardPredicates extracts exact 5 revert guard bindings (H5)`);
    assert.equal(gp.predicates.release, '(and (not (distinct state 1)) (not (distinct caller seller)) (not (>= time deadline)))', `${tag}: exact SMT release predicate (H5)`);
    assert.equal(gp.predicates.refund, '(and (not (distinct state 1)) (not (< time deadline)))', `${tag}: exact SMT refund predicate (H5)`);
    assert.equal(gp.sourceSha256, sha256Hex(escrowSrc), `${tag}: guardPredicates binds exact sourceSha256 (H5)`);

    for (const [label, mutate, errCode] of [
      ['missing-contract', a => { a.nodes[0].name = 'Other'; }, 'GUARD_AST_INVALID'],
      ['enum-reordered', a => { a.nodes[0].nodes[0].members.reverse(); }, 'GUARD_ENUM_CHANGED'],
      ['duplicate-fn', a => { a.nodes[0].nodes.push(structuredClone(a.nodes[0].nodes[1])); }, 'GUARD_FUNCTION_CHANGED'],
      ['inserted-side-effect', a => { a.nodes[0].nodes[1].body.statements.splice(1, 0, { nodeType: 'ExpressionStatement' }); }, 'GUARD_PREFIX_CHANGED'],
      ['false-body-added', a => { a.nodes[0].nodes[1].body.statements[1].falseBody = { nodeType: 'Block' }; }, 'GUARD_PREFIX_CHANGED'],
      ['non-revert-body', a => { a.nodes[0].nodes[1].body.statements[1].trueBody.nodeType = 'Block'; }, 'GUARD_PREFIX_CHANGED'],
      ['mutated-operator', a => { a.nodes[0].nodes[1].body.statements[1].condition.operator = '=='; }, 'GUARD_AST_UNSUPPORTED'],
      ['unknown-atom', a => { a.nodes[0].nodes[1].body.statements[1].condition.leftExpression.nodeType = 'FunctionCall'; }, 'GUARD_AST_UNSUPPORTED'],
      ['wrong-state-assign', a => { a.nodes[0].nodes[1].body.statements[4].expression.nodeType = 'FunctionCall'; }, 'GUARD_PREFIX_CHANGED'],
    ]) {
      const badAst = structuredClone(validAst);
      mutate(badAst);
      assert.throws(() => guardPredicates(badAst, escrowSrc), { message: errCode }, `${tag} gp=${label}: guardPredicates refuses with ${errCode} (H5)`);
    }
    const tamperedSrc = spliceOnce(escrowSrc, 'msg.sender != escrow.seller', 'msg.sender == escrow.seller');
    assert.throws(() => guardPredicates(validAst, tamperedSrc), { message: 'GUARD_PREFIX_CHANGED' }, `${tag}: guardPredicates rejects source text drift (H5)`);
  }

  // 11b. processBounded (clean exit, stdout/stderr isolation, timeout, output overflow, spawn failure — H5)!
  {
    const clean = await processBounded(process.execPath, ['-e', 'process.stdout.write("OUT");process.stderr.write("ERR");'], { timeoutMs: 5000, maxOutput: 4096 });
    assert.equal(clean.code, 0, `${tag}: processBounded clean exit code 0 (H5)`);
    assert.equal(clean.stdout, 'OUT', `${tag}: processBounded captures stdout (H5)`);
    assert.equal(clean.stderr, 'ERR', `${tag}: processBounded captures stderr (H5)`);
    assert.equal(clean.timedOut, false, `${tag}: processBounded clean timedOut=false (H5)`);
    assert.equal(clean.limited, false, `${tag}: processBounded clean limited=false (H5)`);

    const overflow = await processBounded(process.execPath, ['-e', 'process.stdout.write("x".repeat(4096));'], { timeoutMs: 5000, maxOutput: 256 });
    assert.equal(overflow.limited, true, `${tag}: processBounded enforces maxOutput bound (H5)`);

    const timed = await processBounded(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], { timeoutMs: 120, maxOutput: 4096, graceMs: 100 });
    assert.equal(timed.timedOut, true, `${tag}: processBounded enforces timeoutMs and kills process group (H5)`);

    const badSpawn = await processBounded('/nonexistent-pbt-formal-binary-999999', [], { timeoutMs: 2000 });
    assert.equal(badSpawn.error, 'SPAWN_FAILED', `${tag}: processBounded reports SPAWN_FAILED for missing executable (H5)`);
    assert.equal(badSpawn.code, null, `${tag}: SPAWN_FAILED has code=null (H5)`);
  }

  // 11c. verifyTools & recheckTools SHA-256 supply-chain pinning, version/license checks, and post-run drift (H5)!
  await withTempDir('pbt-formal-pin-', async dir => {
    const z3Root = join(dir, 'z3root');
    const pin = { ...Z3_PIN };
    await mkdir(join(z3Root, 'bin'), { recursive: true });
    await mkdir(join(z3Root, 'z3/lib'), { recursive: true });
    await mkdir(join(z3Root, 'z3_solver-4.12.2.0.dist-info'), { recursive: true });
    const artifact = join(dir, 'z3.whl');
    const library = join(z3Root, pin.libraryPath);
    const metadata = join(z3Root, pin.metadataPath);
    const solc = join(dir, 'solc');
    const z3Bin = join(z3Root, 'bin', 'z3');
    await writeFile(artifact, 'pinned-wheel');
    await writeFile(library, 'pinned-lib');
    await writeFile(metadata, `Name: z3-solver\nLicense: ${pin.license}\n`);
    await writeFile(solc, 'pinned-solc');
    await writeFile(z3Bin, `#!${process.execPath}\nconsole.log(${JSON.stringify(pin.reportedVersion)});\n`);
    await chmod(z3Bin, 0o755);

    const hashPath = async p => sha256Hex(await readFile(p));
    Object.assign(pin, {
      artifactSha256: await hashPath(artifact),
      binarySha256: await hashPath(z3Bin),
      librarySha256: await hashPath(library),
      metadataSha256: await hashPath(metadata),
    });
    const tools = { artifact, z3: z3Bin, z3Root, solc };
    const solcSha256 = await hashPath(solc);

    const before = await verifyTools(tools, pin);
    assert.equal(before.reportedVersion, pin.reportedVersion, `${tag}: verifyTools accepts exact pinned files/version/license (H5)`);
    const after = await recheckTools(tools, before, { pin, solcSha256 });
    assert.equal(after.solcSha256, solcSha256, `${tag}: recheckTools confirms unchanged Z3 & solc digests (H5)`);

    for (const hashField of ['artifactSha256', 'binarySha256', 'librarySha256', 'metadataSha256']) {
      await assert.rejects(() => verifyTools(tools, { ...pin, [hashField]: '0'.repeat(64) }), { message: 'TOOL_ARTIFACT_DRIFT' }, `${tag} field=${hashField}: verifyTools rejects hash drift (H5)`);
    }
    await assert.rejects(() => verifyTools({ ...tools, artifact: join(dir, 'missing.whl') }, pin), { message: 'TOOL_ARTIFACT_MISSING' }, `${tag}: verifyTools rejects missing artifact (H5)`);
    await assert.rejects(() => verifyTools(tools, { ...pin, reportedVersion: 'Z3 version 9.9.9' }), { message: 'TOOL_VERSION_MISMATCH' }, `${tag}: verifyTools rejects version mismatch (H5)`);
    await assert.rejects(() => verifyTools(tools, { ...pin, license: 'GPL-3.0' }), { message: 'TOOL_LICENSE_MISMATCH' }, `${tag}: verifyTools rejects license mismatch (H5)`);

    // Post-run drift even if caller supplies updated pin!
    await writeFile(library, 'drifted-lib');
    const shiftedPin = { ...pin, librarySha256: await hashPath(library) };
    await assert.rejects(() => recheckTools(tools, before, { pin: shiftedPin, solcSha256 }), { message: 'TOOL_ARTIFACT_DRIFT' }, `${tag}: recheckTools detects mid-run library drift against before.hashes (H5)`);
    await writeFile(library, 'pinned-lib');
    await writeFile(solc, 'drifted-solc');
    await assert.rejects(() => recheckTools(tools, before, { pin, solcSha256 }), { message: 'TOOL_ARTIFACT_DRIFT' }, `${tag}: recheckTools detects solc drift (H5)`);
    await rm(solc);
    await assert.rejects(() => recheckTools(tools, before, { pin, solcSha256 }), { message: 'TOOL_ARTIFACT_MISSING' }, `${tag}: recheckTools detects missing solc (H5)`);
  });

  // 11d. bridge() compiler/solver loop: clean completion, SOLVER_UNKNOWN (+ stderr + multi-query retention), COMPILER_STDERR/FAILURE/OUTPUT_INVALID/ERROR, QUERY_REQUEST_INVALID/INVALID/KEY_MISMATCH/REPEATED/LIMIT/BYTES_LIMIT, ROUND_LIMIT, ROUND_EXHAUSTED, TOTAL_DEADLINE (H5/R2-M1/R2-L1)!
  await withTempDir('pbt-formal-bridge-', async dir => {
    const mkStub = async (subDir, name, plan, body) => {
      const p = join(subDir, name);
      await writeFile(p, `#!${process.execPath}\nconst plan=${JSON.stringify(plan)};\n${body}\n`);
      await chmod(p, 0o755);
      return p;
    };
    const stubSolcBody = `let raw='';process.stdin.on('data',c=>raw+=c).on('end',()=>{const res=JSON.parse(raw).auxiliaryInput?.smtlib2responses??{};const s=plan.rounds[Math.min(Object.keys(res).length,plan.rounds.length-1)];if(s.raw!==undefined)process.stdout.write(s.raw);else process.stdout.write(JSON.stringify({errors:s.errors??[],...(s.queries!==undefined?{auxiliaryInputRequested:{smtlib2queries:s.queries}}:{})}));if(s.stderr)process.stderr.write(s.stderr);process.exitCode=s.exit??0;});`;
    const stubZ3Body = `let raw='';process.stdin.on('data',c=>raw+=c).on('end',()=>{process.stdout.write(plan.stdout??'');if(plan.stderr)process.stderr.write(plan.stderr);process.exitCode=plan.exit??0;});`;

    const distinctQueries = Array.from({ length: FORMAL_LIMITS.rounds }, (_, i) => {
      const text = `(set-logic HORN)\n; round ${i}\n(check-sat)\n`;
      return { key: queryIdentity(text), text };
    });
    const [{ key: k0, text: q0 }, { key: k1, text: q1 }] = distinctQueries;
    const baseInput = { language: 'Solidity', sources: { 'T.sol': { content: 'contract T {}' } }, settings: {} };

    const scenarios = [
      { label: 'clean-2round', rounds: [{ queries: { [k0]: q0 } }, {}], z3: { stdout: 'sat\n' }, expectStop: null, expectQueries: 1, expectRuns: 2 },
      { label: 'solver-unknown', rounds: [{ queries: { [k0]: q0 } }, {}], z3: { stdout: 'unknown\n' }, expectStop: 'SOLVER_UNKNOWN', expectQueries: 1, expectRuns: 1 },
      { label: 'solver-stderr-retains-round', rounds: [{ queries: { [k0]: q0, [k1]: q1 } }, {}], z3: { stdout: 'sat\n', stderr: 'solver noise\n' }, expectStop: 'SOLVER_UNKNOWN', expectQueries: 2, expectRuns: 1 },
      { label: 'compiler-stderr', rounds: [{ stderr: 'unexpected stderr\n' }], z3: { stdout: 'sat\n' }, expectStop: 'COMPILER_STDERR', expectQueries: 0, expectRuns: 1 },
      { label: 'compiler-failure', rounds: [{ exit: 2 }], z3: { stdout: 'sat\n' }, expectStop: 'COMPILER_FAILURE', expectQueries: 0, expectRuns: 1 },
      { label: 'compiler-bad-json', rounds: [{ raw: '{broken' }], z3: { stdout: 'sat\n' }, expectStop: 'COMPILER_OUTPUT_INVALID', expectQueries: 0, expectRuns: 1 },
      { label: 'compiler-error-diag', rounds: [{ errors: [{ severity: 'error', message: 'SyntaxError' }] }], z3: { stdout: 'sat\n' }, expectStop: 'COMPILER_ERROR', expectQueries: 0, expectRuns: 1 },
      { label: 'query-request-invalid', rounds: [{ queries: [] }], z3: { stdout: 'sat\n' }, expectStop: 'QUERY_REQUEST_INVALID', expectQueries: 0, expectRuns: 1 },
      { label: 'query-invalid-type', rounds: [{ queries: { [k0]: 123 } }], z3: { stdout: 'sat\n' }, expectStop: 'QUERY_INVALID', expectQueries: 0, expectRuns: 1 },
      { label: 'query-key-mismatch', rounds: [{ queries: { [k1]: q0 } }], z3: { stdout: 'sat\n' }, expectStop: 'QUERY_KEY_MISMATCH', expectQueries: 0, expectRuns: 1 },
      { label: 'query-repeated', rounds: [{ queries: { [k0]: q0 } }, { queries: { [k0]: q0 } }], z3: { stdout: 'sat\n' }, expectStop: 'QUERY_REPEATED', expectQueries: 1, expectRuns: 2 },
      { label: 'round-limit', rounds: [{}], z3: { stdout: 'sat\n' }, budget: { queries: 0, bytes: 0, rounds: FORMAL_LIMITS.rounds }, expectStop: 'ROUND_LIMIT', expectQueries: 0, expectRuns: 0 },
      { label: 'round-exhausted', rounds: distinctQueries.map(({ key, text }) => ({ queries: { [key]: text } })), z3: { stdout: 'sat\n' }, expectStop: 'ROUND_EXHAUSTED', expectQueries: FORMAL_LIMITS.rounds, expectRuns: FORMAL_LIMITS.rounds },
      { label: 'query-limit', rounds: [{ queries: { [k0]: q0 } }], z3: { stdout: 'sat\n' }, budget: { queries: FORMAL_LIMITS.queries, bytes: 0, rounds: 0 }, expectStop: 'QUERY_LIMIT', expectQueries: 0, expectRuns: 1 },
      { label: 'query-bytes-limit', rounds: [{ queries: { [k0]: q0 } }], z3: { stdout: 'sat\n' }, budget: { queries: 0, bytes: FORMAL_LIMITS.totalQueryBytes, rounds: 0 }, expectStop: 'QUERY_BYTES_LIMIT', expectQueries: 0, expectRuns: 1 },
      { label: 'total-deadline', rounds: [{}], z3: { stdout: 'sat\n' }, expired: true, expectStop: 'TOTAL_DEADLINE', expectQueries: 0, expectRuns: 0 },
    ];
    for (const sc of scenarios) {
      const work = join(dir, sc.label);
      await mkdir(work);
      const tools = {
        solc: await mkStub(work, 'solc', { rounds: sc.rounds }, stubSolcBody),
        z3: await mkStub(work, 'z3', sc.z3, stubZ3Body),
      };
      const out = await bridge(baseInput, {
        outputDirectory: work,
        deadline: sc.expired ? 0 : Number.MAX_SAFE_INTEGER,
        sourceLabel: 'pbt',
        tools,
        ...(sc.budget ? { budget: sc.budget } : {}),
      });
      assert.equal(out.stopReason, sc.expectStop, `${tag} bridge=${sc.label}: stopReason matches (H5/R2)`);
      assert.equal(out.incomplete, sc.expectStop !== null, `${tag} bridge=${sc.label}: incomplete flag matches stopReason (H5/R2)`);
      assert.equal(out.queries.length, sc.expectQueries, `${tag} bridge=${sc.label}: query count matches (H5/R2)`);
      assert.equal(out.compilerRuns.length, sc.expectRuns, `${tag} bridge=${sc.label}: compilerRuns count matches (H5/R2)`);
    }
  });
});

// ============================================================================
// TEST 3: apps/web/scripts/design-tokens.mjs
// ============================================================================
test('PBT: design-tokens flattenTokens, renderTokensCss source-order/metadata/drift invariants and CSS-smuggling refusal', async () => {
  const seed = 0x10330001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=design-tokens`;

  // 1. Committed tokens.json -> tokens.css exact zero-drift invariant + read-only CLI --check (L1).
  const committedJson = JSON.parse(await readFile(TOKENS_JSON, 'utf8'));
  const committedCss = await readFile(TOKENS_CSS, 'utf8');
  assert.equal(renderTokensCss(committedJson), committedCss, `${tag}: committed tokens.css has zero drift from tokens.json`);
  const cliCheck = spawnSync(process.execPath, [resolve(ROOT, 'apps/web/scripts/design-tokens.mjs'), '--check'], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
  assert.equal(cliCheck.status, 0, `${tag}: design-tokens.mjs --check exits 0 (L1)`);
  assert.equal(cliCheck.stdout.includes('tokens.css matches tokens.json'), true, `${tag}: design-tokens.mjs --check confirms match (L1)`);

  // 2. Seeded valid nested token trees preserve exact source order, skip $-metadata at every depth, and emit exact CSS custom properties!
  const safeValues = ['#182d37', '1rem', '0.25rem', '44px', '120ms', 'cubic-bezier(0.2, 0, 0, 1)', 'rgba(24, 45, 55, 0.08)', '"Segoe UI", sans-serif', '100%'];
  for (let i = 0; i < 40; i++) {
    const groupA = `g-${randHex(rng, 4)}`;
    const groupB = `sub-${randHex(rng, 4)}`;
    const leaf1 = `k1-${randHex(rng, 3)}`;
    const leaf2 = `k2-${randHex(rng, 3)}`;
    const leaf3 = `k3-${randHex(rng, 3)}`;
    const v1 = pick(rng, safeValues);
    const v2 = pick(rng, safeValues);
    const v3 = pick(rng, safeValues);
    const tree = {
      $description: 'root metadata ignored',
      [groupA]: {
        $type: 'dimension',
        [leaf1]: { $value: v1, $description: 'leaf meta' },
        [groupB]: {
          $extensions: { custom: true },
          [leaf2]: { $value: v2 },
        },
      },
      [leaf3]: { $value: v3 },
    };
    const flat = flattenTokens(tree);
    assert.deepEqual(
      flat,
      [[`${groupA}-${leaf1}`, v1], [`${groupA}-${groupB}-${leaf2}`, v2], [leaf3, v3]],
      `${tag} i=${i}: flattenTokens preserves exact source order and ignores $-prefixed metadata`,
    );
    const css = renderTokensCss(tree);
    const lines = css.split('\n');
    assert.equal(lines[0], '/* Generated from tokens.json by apps/web/scripts/design-tokens.mjs. Do not edit by hand. */', `${tag} i=${i}: exact generated header`);
    assert.equal(lines[1], ':root {', `${tag} i=${i}: opens :root block`);
    assert.equal(lines[2], `  --${groupA}-${leaf1}: ${v1};`, `${tag} i=${i}: first custom property`);
    assert.equal(lines[3], `  --${groupA}-${groupB}-${leaf2}: ${v2};`, `${tag} i=${i}: nested custom property`);
    assert.equal(lines[4], `  --${leaf3}: ${v3};`, `${tag} i=${i}: third custom property`);
    assert.equal(lines.includes('  :root { --motion-duration-fast: 0ms; --motion-duration-base: 0ms; }'), true, `${tag} i=${i}: includes reduced-motion override`);
    assert.equal(css.endsWith('\n'), true, `${tag} i=${i}: trailing newline preserved`);
  }

  // 3. Adversarial refusal across all 3 error classes (incl. empty $value & nested dot-path reporting, L1)!
  for (const badKey of ['Upper', 'under_score', 'has space', 'semi;colon', 'dot.name', 'a/b', '']) {
    assert.throws(() => flattenTokens({ [badKey]: { $value: '1px' } }), /TOKEN_NAME_INVALID/, `${tag} key=${JSON.stringify(badKey)}: unsafe token key refused`);
  }
  for (const [label, badVal] of [
    ['empty', ''],
    ['number', 42],
    ['null', null],
    ['array', ['1px']],
    ['url-lower', 'url(https://evil.invalid/x)'],
    ['url-upper', 'URL(x.png)'],
    ['expression', 'expression(alert(1))'],
    ['at-import', '@import "x"'],
    ['semicolon', '1px; color: red'],
    ['braces', '1px } body { color: red'],
    ['backslash', '1px\\003b'],
    ['angle', '<script>'],
    ['newline', '1px\ncolor:red'],
  ]) {
    assert.throws(() => renderTokensCss({ safe: { $value: badVal } }), /TOKEN_VALUE_INVALID/, `${tag} val=${label}: CSS-smuggling, empty, or non-string value refused (L1)`);
  }
  for (const [label, badNode] of [['number-leaf', 3], ['string-leaf', '#ffffff'], ['null-leaf', null], ['bool-leaf', false]]) {
    assert.throws(() => flattenTokens({ safe: badNode }), /TOKEN_NODE_INVALID/, `${tag} node=${label}: non-object/missing-$value node refused`);
  }
  assert.throws(() => flattenTokens({ color: { BadKey: { $value: '#fff' } } }), { message: 'TOKEN_NAME_INVALID: color.BadKey' }, `${tag}: nested invalid key includes full dot path (L1)`);
  assert.throws(() => flattenTokens({ color: { bg: { $value: '' } } }), { message: 'TOKEN_VALUE_INVALID: color.bg' }, `${tag}: nested invalid value includes full dot path (L1)`);
  assert.throws(() => flattenTokens({ color: { bad: 9 } }), { message: 'TOKEN_NODE_INVALID: color.bad' }, `${tag}: nested invalid node includes full dot path (L1)`);
});

// ============================================================================
// TEST 4: scripts/fuzz-evm-agreement-input.mjs
// ============================================================================
test('PBT: fuzz-evm-agreement-input parameter bounds, determinism, privacy, real/fake parser oracles, intrinsic restoration, campaign accounting, and CLI confinement', async () => {
  const seed = 0x10340001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=fuzz-evm-agreement`;

  assert.equal(MAPPING_VERSION, 'p2p-parser-fuzz-08/v2', `${tag}: MAPPING_VERSION pinned`);
  assert.equal(FAMILIES.length, 8, `${tag}: exactly 8 fuzz families`);

  // 1. validateParams exact boundary acceptance & refusal matrix.
  for (const ok of [
    { seed: 0, cases: 8 },
    { seed: 4294967295, cases: 4096, caseIndex: 4095 },
    { seed: 12345, cases: 16, caseIndex: 0 },
  ]) {
    assert.doesNotThrow(() => validateParams(ok), `${tag} ok=${JSON.stringify(ok)}: valid params accepted`);
  }
  for (const bad of [
    {},
    { seed: -1, cases: 8 },
    { seed: 4294967296, cases: 8 },
    { seed: 1.5, cases: 8 },
    { seed: '1', cases: 8 },
    { seed: 1, cases: 7 },
    { seed: 1, cases: 4097 },
    { seed: 1, cases: 8, caseIndex: -1 },
    { seed: 1, cases: 8, caseIndex: 8 },
  ]) {
    assert.throws(() => validateParams(bad), RangeError, `${tag} bad=${JSON.stringify(bad)}: invalid params rejected with RangeError`);
  }

  // 2. Seeded determinism, cross-seed sensitivity (M5), period-8 family mapping, bounded privacy-safe descriptors, and realParser oracle!
  const sampleSeed = randInt(rng, 1000, 999999);
  const otherSeed = sampleSeed + 1;
  let actualInstructionDiffered = false;
  for (let idx = 0; idx < 64; idx++) {
    const c1 = generateCase(sampleSeed, idx);
    const c2 = generateCase(sampleSeed, idx);
    const cOther = generateCase(otherSeed, idx);
    assert.deepEqual(c1.descriptor, c2.descriptor, `${tag} idx=${idx}: generateCase descriptor deterministic`);
    assert.notEqual(c1.descriptor.digest, cOther.descriptor.digest, `${tag} idx=${idx}: different seeds produce distinct descriptor digests (M5)`);
    if (idx % 8 === 0 && c1.input.privateAgreement.paymentInstructions !== cOther.input.privateAgreement.paymentInstructions) {
      actualInstructionDiffered = true;
    }
    assert.equal(c1.descriptor.family, FAMILIES[idx % 8], `${tag} idx=${idx}: period-8 family assignment`);
    const descJson = JSON.stringify(c1.descriptor);
    assert.equal(Buffer.byteLength(descJson) <= 4096, true, `${tag} idx=${idx}: descriptor <= 4096 bytes`);
    assert.equal(descJson.includes('PRIVATE-FIXTURE'), false, `${tag} idx=${idx}: descriptor never leaks PRIVATE-FIXTURE`);
    const res = evaluateCase(c1, realParser);
    assert.equal(res.status, 'pass', `${tag} idx=${idx} mut=${c1.descriptor.mutation}: realParser satisfies oracle`);
  }
  assert.equal(actualInstructionDiffered, true, `${tag}: distinct seeds vary actual generated paymentInstructions payload, not just metadata (M5)`);

  // 3. Complete broken-parser oracle discrimination (H6) + intrinsic restoration on normal & throwing parsers!
  const origEncode = TextEncoder.prototype.encode;
  const origBigInt = globalThis.BigInt;
  const origSet = Uint8Array.prototype.set;

  const findCase = pred => {
    for (let s = 0; s < 12; s++) {
      for (let i = 0; i < 64; i++) {
        const c = generateCase(sampleSeed + s, i);
        if (pred(c)) return c;
      }
    }
    return null;
  };
  const acceptCase = findCase(c => c.expected.accepted);
  const rejectCase = findCase(c => !c.expected.accepted);
  const accessorCase = findCase(c => c.descriptor.family === 'shape' && c.descriptor.mutation === 'accessor');
  const text4097Case = findCase(c => c.descriptor.family === 'resource' && c.descriptor.mutation === 'text-4097');
  const dec5000Case = findCase(c => c.descriptor.family === 'resource' && c.descriptor.mutation.startsWith('decimal5000-'));
  assert.ok(acceptCase && rejectCase && accessorCase && text4097Case && dec5000Case, `${tag}: located all required oracle test cases (H6)`);

  // H6: unexpected-refusal on accepted case (fuzz:321) + finally signature zeroization (fuzz:338)!
  assert.equal(
    evaluateCase(generateCase(sampleSeed, acceptCase.descriptor.index), () => { throw new CoreSchemaError('INVALID_INPUT'); }).why,
    'unexpected-refusal',
    `${tag}: throwing on accepted case caught as unexpected-refusal (fuzz:321, H6)`,
  );
  let capturedSnap = null;
  const passWithCapture = evaluateCase(generateCase(sampleSeed, acceptCase.descriptor.index), input => {
    capturedSnap = realParser(input);
    return capturedSnap;
  });
  assert.equal(passWithCapture.status, 'pass', `${tag}: capture wrapper passes`);
  assert.equal(capturedSnap.acceptances.every(a => a.signature.every(b => b === 0)), true, `${tag}: evaluateCase finally zeroizes returned snapshot signatures (fuzz:338, H6)`);

  assert.equal(evaluateCase(generateCase(sampleSeed, acceptCase.descriptor.index), () => Object.freeze({})).why, 'snapshot-shape', `${tag}: incomplete accepted snapshot caught as snapshot-shape`);
  assert.equal(
    evaluateCase(generateCase(sampleSeed, acceptCase.descriptor.index), input => ({ ...realParser(input) })).why,
    'snapshot-not-frozen',
    `${tag}: unfrozen accepted snapshot caught as snapshot-not-frozen`,
  );
  assert.equal(
    evaluateCase(generateCase(sampleSeed, acceptCase.descriptor.index), input => {
      const s = realParser(input);
      return Object.freeze({ ...s, acceptances: Object.freeze(input.acceptances.map(a => Object.freeze({ ...a }))) });
    }).why,
    'signature-aliased',
    `${tag}: aliased signature buffer caught`,
  );
  // H6: signature-not-compact (fuzz:359): distinct ArrayBuffer of length 66 with byteOffset=1!
  assert.equal(
    evaluateCase(generateCase(sampleSeed, acceptCase.descriptor.index), input => {
      const s = realParser(input);
      const wide = new ArrayBuffer(66);
      const offsetSig = new Uint8Array(wide, 1, 65);
      offsetSig.set(s.acceptances[0].signature);
      return Object.freeze({
        ...s,
        acceptances: Object.freeze([Object.freeze({ ...s.acceptances[0], signature: offsetSig }), s.acceptances[1]]),
      });
    }).why,
    'signature-not-compact',
    `${tag}: non-compact offset signature view caught as signature-not-compact (fuzz:359, H6)`,
  );
  // H6: signature-not-isolated (fuzz:364-367): compact non-aliased copy dynamically reading source input byte!
  assert.equal(
    evaluateCase(generateCase(sampleSeed, acceptCase.descriptor.index), input => {
      const s = realParser(input);
      const leakyAcc0 = Object.freeze({
        termsHash: s.acceptances[0].termsHash,
        role: s.acceptances[0].role,
        walletAccount: s.acceptances[0].walletAccount,
        get signature() {
          return Uint8Array.from(input.acceptances[0].signature);
        },
      });
      return Object.freeze({ ...s, acceptances: Object.freeze([leakyAcc0, s.acceptances[1]]) });
    }).why,
    'signature-not-isolated',
    `${tag}: source-coupled signature caught as signature-not-isolated (fuzz:364-367, H6)`,
  );

  assert.equal(evaluateCase(rejectCase, () => Object.freeze({})).why, 'unexpected-accept', `${tag}: permissive parser caught as unexpected-accept`);
  // H6: wrong-code (fuzz:330)!
  const wrongCode = rejectCase.expected.code === 'INVALID_INPUT' ? 'LIMIT_EXCEEDED' : 'INVALID_INPUT';
  assert.equal(
    evaluateCase(rejectCase, () => { throw new CoreSchemaError(wrongCode); }).why,
    'wrong-code',
    `${tag}: CoreSchemaError with mismatched refusal code caught as wrong-code (fuzz:330, H6)`,
  );
  assert.equal(
    evaluateCase(rejectCase, () => {
      const e = new Error('Invalid core data.');
      e.code = rejectCase.expected.code;
      throw e;
    }).why,
    'foreign-error',
    `${tag}: foreign Error with forged code rejected as foreign-error`,
  );
  assert.equal(
    evaluateCase(rejectCase, () => {
      const e = new CoreSchemaError(rejectCase.expected.code);
      Object.defineProperty(e, 'message', { value: 'LEAKED_INTERNAL_DETAIL' });
      throw e;
    }).why,
    'unsanitized-message',
    `${tag}: unsanitized CoreSchemaError message caught`,
  );
  // H6: getter-invoked (fuzz:331)!
  assert.equal(
    evaluateCase(accessorCase, input => {
      for (const obj of [input, input.privateAgreement, input.domain, input.terms, input.acceptances[0]]) {
        for (const key of Object.keys(obj)) void obj[key];
      }
      throw new CoreSchemaError('INVALID_INPUT');
    }).why,
    'getter-invoked',
    `${tag}: invoking hostile accessor getter caught as getter-invoked (fuzz:331, H6)`,
  );
  // H6: oversized-text-encoded (fuzz:332) & overlength-decimal-bigint (fuzz:333)!
  assert.equal(
    evaluateCase(text4097Case, input => {
      new TextEncoder().encode(input.privateAgreement.paymentInstructions);
      return realParser(input);
    }).why,
    'oversized-text-encoded',
    `${tag}: encoding 4097-char instruction text caught as oversized-text-encoded (fuzz:332, H6)`,
  );
  assert.equal(
    evaluateCase(dec5000Case, input => {
      const decs = [
        input.privateAgreement.fiatMinorUnits,
        input.domain.chainId,
        input.terms.revision,
        input.terms.amountBaseUnits,
        input.terms.acceptBeforeSeconds,
        input.terms.escrowExpirySeconds,
      ];
      for (const d of decs) {
        if (typeof d === 'string' && d.length >= 5000) BigInt(d);
      }
      return realParser(input);
    }).why,
    'overlength-decimal-bigint',
    `${tag}: parsing 5000-digit decimal via BigInt caught as overlength-decimal-bigint (fuzz:333, H6)`,
  );

  evaluateCase(text4097Case, () => { throw new Error('PARSER_CRASH'); });
  assert.equal(TextEncoder.prototype.encode, origEncode, `${tag}: TextEncoder.prototype.encode restored after throwing parser`);
  assert.equal(globalThis.BigInt, origBigInt, `${tag}: globalThis.BigInt restored after throwing parser`);
  assert.equal(Uint8Array.prototype.set, origSet, `${tag}: Uint8Array.prototype.set restored after throwing parser`);

  // 4. runCampaign accounting, determinism, cross-seed corpusDigest (M5), single-index replay, and bounded firstFailure early-stop!
  const campA = runCampaign({ seed: sampleSeed, cases: 64 });
  const campB = runCampaign({ seed: sampleSeed, cases: 64 });
  const campOther = runCampaign({ seed: otherSeed, cases: 64 });
  assert.equal(campA.status, 'pass', `${tag}: campaign passed`);
  assert.equal(campA.executedCases, 64, `${tag}: executedCases=64`);
  assert.equal(campA.passedCases, 64, `${tag}: passedCases=64`);
  assert.equal(campA.generatedValidVariations + campA.mutatedCases, 64, `${tag}: valid + mutated = executed`);
  assert.equal(campA.corpusDigest, campB.corpusDigest, `${tag}: corpusDigest deterministic across runs`);
  assert.notEqual(campA.corpusDigest, campOther.corpusDigest, `${tag}: corpusDigest varies across distinct seeds (M5)`);
  assert.equal(Object.values(campA.perFamily).reduce((acc, f) => acc + f.executed, 0), 64, `${tag}: perFamily counts sum to total`);
  assert.equal(campA.replayNote, null, `${tag}: full campaign has replayNote=null`);

  const replayIdx = randInt(rng, 0, 63);
  const replay = runCampaign({ seed: sampleSeed, cases: 64, caseIndex: replayIdx });
  assert.equal(replay.executedCases, 1, `${tag}: replay executes exactly 1 case`);
  assert.equal(replay.replayCaseIndex, replayIdx, `${tag}: replayCaseIndex matches`);
  assert.equal(typeof replay.replayNote, 'string', `${tag}: replay includes replayNote`);
  assert.equal(replay.perFamily[FAMILIES[replayIdx % 8]].executed, 1, `${tag}: replay counts only target family`);

  const failingCamp = runCampaign({ seed: sampleSeed, cases: 32 }, () => Object.freeze({}));
  assert.equal(failingCamp.status, 'counterexample', `${tag}: broken parser stops campaign with counterexample`);
  assert.equal(failingCamp.executedCases < 32, true, `${tag}: campaign stops early at firstFailure`);
  assert.equal(Buffer.byteLength(JSON.stringify(failingCamp.firstFailure)) <= 4096, true, `${tag}: firstFailure bounded <= 4096 bytes`);

  // 5. CLI main() exit codes, mode 0o600 exclusive write, --case-index replay (M5), overwrite refusal, and path confinement!
  await withTempDir('pbt-fuzz-cli-', async dir => {
    const outPath = join(dir, 'metrics.json');
    const replayOutPath = join(dir, 'replay.json');
    const origStderr = process.stderr.write;
    let capturedErr = '';
    process.stderr.write = chunk => { capturedErr += String(chunk); return true; };
    try {
      assert.equal(fuzzMain(['--seed', String(sampleSeed), '--cases', '16', '--output', outPath]), 0, `${tag}: valid fuzzMain exits 0`);
      assert.equal(statSync(outPath).mode & 0o777, 0o600, `${tag}: metrics file created with 0o600 permissions`);
      const written = JSON.parse(await readFile(outPath, 'utf8'));
      assert.equal(written.executedCases, 16, `${tag}: written metrics reflect cases=16`);
      assert.equal(fuzzMain(['--seed', String(sampleSeed), '--cases', '16', '--output', outPath]), 2, `${tag}: overwriting existing output exits 2`);

      assert.equal(fuzzMain(['--seed', String(sampleSeed), '--cases', '16', '--case-index', '5', '--output', replayOutPath]), 0, `${tag}: fuzzMain --case-index exits 0 (M5)`);
      const writtenReplay = JSON.parse(await readFile(replayOutPath, 'utf8'));
      assert.equal(writtenReplay.executedCases, 1, `${tag}: CLI --case-index runs exactly 1 case (M5)`);
      assert.equal(writtenReplay.replayCaseIndex, 5, `${tag}: CLI --case-index records replayCaseIndex=5 (M5)`);

      const linkToRepo = join(dir, 'repo-link');
      await symlink(ROOT, linkToRepo);
      for (const [label, argv] of [
        ['empty', []],
        ['leading-zero-seed', ['--seed', '01', '--output', join(dir, 'z1.json')]],
        ['relative-out', ['--seed', '1', '--output', 'rel.json']],
        ['inside-repo', ['--seed', '1', '--output', join(ROOT, 'pbt-should-not-exist.json')]],
        ['symlink-to-repo', ['--seed', '1', '--output', join(linkToRepo, 'pbt-sym-nope.json')]],
        ['duplicate-flag', ['--seed', '1', '--seed', '2', '--output', join(dir, 'z2.json')]],
        ['unknown-flag', ['--seed', '1', '--output', join(dir, 'z3.json'), '--bad', '1']],
      ]) {
        assert.equal(fuzzMain(argv), 2, `${tag} argv=${label}: invalid CLI invocation exits 2`);
      }
      assert.equal(existsSync(join(ROOT, 'pbt-should-not-exist.json')), false, `${tag}: no file written inside repo`);
      assert.equal(existsSync(join(ROOT, 'pbt-sym-nope.json')), false, `${tag}: no file written via repo symlink`);
      assert.equal(capturedErr.includes('PRIVATE-FIXTURE'), false, `${tag}: stderr never leaks PRIVATE-FIXTURE`);
    } finally {
      process.stderr.write = origStderr;
    }
  });
});

// ============================================================================
// TEST 5: scripts/lib/is-main.mjs
// ============================================================================
test('PBT: isMain direct entry, benign execArgv, special filename chars, symlink canonicalization, import non-entry, query/hash rejection, eval/print flags, and malformed inputs', async () => {
  const seed = 0x10350001;
  const tag = `seed=0x${seed.toString(16)} tag=lib-is-main`;
  const isMainUrl = pathToFileURL(resolve(ROOT, 'scripts/lib/is-main.mjs')).href;

  // In-process checks: imported module false, query/hash false, malformed/missing false, empty argv[1] false, and --print= in execArgv false (L3)!
  assert.equal(isMain(isMainUrl), false, `${tag}: imported library module is not main`);
  assert.equal(isMain(`${pathToFileURL(process.argv[1]).href}?preload=1`), false, `${tag}: query-suffixed URL cannot impersonate main`);
  assert.equal(isMain(`${pathToFileURL(process.argv[1]).href}#frag`), false, `${tag}: hash-suffixed URL cannot impersonate main`);
  assert.equal(isMain('not a url'), false, `${tag}: malformed URL returns false without throwing`);
  assert.equal(isMain('file:///nonexistent-pbt-is-main-path-999999.mjs'), false, `${tag}: nonexistent path returns false without throwing`);

  const origArgv1 = process.argv[1];
  try {
    process.argv[1] = '';
    assert.equal(isMain(pathToFileURL(origArgv1).href), false, `${tag}: empty process.argv[1] returns false`);
  } finally {
    process.argv[1] = origArgv1;
  }

  // L3: --print= syntax in process.execArgv refused even when moduleUrl matches process.argv[1]!
  const origExecArgv = [...process.execArgv];
  try {
    process.execArgv.length = 0;
    process.execArgv.push('--print=1');
    assert.equal(isMain(pathToFileURL(process.argv[1]).href), false, `${tag}: --print= in execArgv forces isMain=false (L3)`);
  } finally {
    process.execArgv.length = 0;
    process.execArgv.push(...origExecArgv);
  }

  // Subprocess verification across direct entry, benign execArgv (--no-warnings, M2), literal ?/# filename (L3), symlink entry, importer, and -e/-p/-pe/--eval/--print modes!
  await withTempDir('pbt-ismain-', async dir => {
    const entryFile = join(dir, 'entry.mjs');
    const specialFile = join(dir, 'entry?with#chars.mjs');
    const linkFile = join(dir, 'entry-link.mjs');
    const callerFile = join(dir, 'caller.mjs');
    const scriptBody =
      `import { isMain } from ${JSON.stringify(isMainUrl)};\n` +
      `export const direct = isMain(import.meta.url);\n` +
      `export const withQuery = isMain(import.meta.url + '?q=1');\n` +
      `export const withHash = isMain(import.meta.url + '#h');\n` +
      `console.log(JSON.stringify({ direct, withQuery, withHash }));\n`;
    await writeFile(entryFile, scriptBody);
    await writeFile(specialFile, scriptBody);
    await symlink(entryFile, linkFile);
    await writeFile(callerFile, `import ${JSON.stringify(pathToFileURL(entryFile).href)};\n`);

    const directRun = spawnSync(process.execPath, [entryFile], { encoding: 'utf8', timeout: 15000 });
    assert.equal(directRun.status, 0, `${tag}: direct entry exited 0`);
    assert.deepEqual(JSON.parse(directRun.stdout), { direct: true, withQuery: false, withHash: false }, `${tag}: direct entry isMain=true, query/hash=false`);

    // M2: Benign execArgv flag (--no-warnings) preserves isMain=true!
    const benignFlagRun = spawnSync(process.execPath, ['--no-warnings', entryFile], { encoding: 'utf8', timeout: 15000 });
    assert.equal(benignFlagRun.status, 0, `${tag}: benign --no-warnings entry exited 0 (M2)`);
    assert.deepEqual(JSON.parse(benignFlagRun.stdout), { direct: true, withQuery: false, withHash: false }, `${tag}: benign execArgv flag keeps isMain=true (is-main.mjs:9, M2)`);

    // L3: Literal '?' and '#' in filename remain percent-encoded in pathname so isMain=true while appended ?/# remain false!
    const specialRun = spawnSync(process.execPath, [specialFile], { encoding: 'utf8', timeout: 15000 });
    assert.equal(specialRun.status, 0, `${tag}: special ?/# filename entry exited 0 (L3)`);
    assert.deepEqual(JSON.parse(specialRun.stdout), { direct: true, withQuery: false, withHash: false }, `${tag}: literal ?/# filename reports isMain=true (is-main.mjs:14, L3)`);

    const symlinkRun = spawnSync(process.execPath, [linkFile], { encoding: 'utf8', timeout: 15000 });
    assert.equal(symlinkRun.status, 0, `${tag}: symlink entry exited 0`);
    assert.deepEqual(JSON.parse(symlinkRun.stdout), { direct: true, withQuery: false, withHash: false }, `${tag}: symlink canonicalizes to realpath so isMain=true`);

    const importRun = spawnSync(process.execPath, [callerFile], { encoding: 'utf8', timeout: 15000 });
    assert.equal(importRun.status, 0, `${tag}: imported entry exited 0`);
    assert.deepEqual(JSON.parse(importRun.stdout), { direct: false, withQuery: false, withHash: false }, `${tag}: imported module reports isMain=false`);

    // Eval/print modes with entryFile placed in argv[1] MUST return false!
    const evalSnippet = `import(${JSON.stringify(pathToFileURL(entryFile).href)})`;
    for (const [label, args] of [
      ['-e', ['-e', evalSnippet, entryFile]],
      ['-p', ['-p', evalSnippet, entryFile]],
      ['-pe', ['-pe', evalSnippet, entryFile]],
      ['--eval=', [`--eval=${evalSnippet}`, entryFile]],
      ['--eval', ['--eval', evalSnippet, entryFile]],
      ['--print', ['--print', evalSnippet, entryFile]],
    ]) {
      const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 15000 });
      assert.equal(r.status, 0, `${tag} flag=${label}: eval/print mode exited 0 (${r.stderr})`);
      const firstJsonLine = r.stdout.split('\n').find(line => line.startsWith('{'));
      assert.deepEqual(JSON.parse(firstJsonLine), { direct: false, withQuery: false, withHash: false }, `${tag} flag=${label}: eval/print mode refuses isMain=true`);
    }
  });
});

// ============================================================================
// TEST 6: scripts/lib/chromium-path.mjs
// ============================================================================
test('PBT: resolveChromiumPath P2P_CHROMIUM precedence, /usr/bin/chromium fallback, numeric /opt/pw-browsers sort, and error/missing fallbacks', async t => {
  const seed = 0x10360001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=lib-chromium-path`;

  // Deterministic filesystem-mocked branch verification across ALL resolution paths!
  const mockFs = (existingPaths, dirEntries, throwingDirs = new Set()) => {
    const existsMock = t.mock.method(fs, 'existsSync', p => existingPaths.has(String(p)));
    const readdirMock = t.mock.method(fs, 'readdirSync', p => {
      const key = String(p);
      if (throwingDirs.has(key)) throw new Error('EACCES');
      if (!dirEntries.has(key)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return dirEntries.get(key);
    });
    syncBuiltinESMExports();
    return () => {
      existsMock.mock.restore();
      readdirMock.mock.restore();
      syncBuiltinESMExports();
    };
  };

  // 1 & 2a. M1: P2P_CHROMIUM beats /usr/bin/chromium even when /usr/bin/chromium exists; unset/empty falls through to /usr/bin/chromium!
  {
    const restore = mockFs(
      new Set(['/usr/bin/chromium', '/opt/pw-browsers/chromium-9999/chrome-linux/chrome']),
      new Map([
        ['/opt/pw-browsers', ['chromium-9999']],
        ['/opt/pw-browsers/chromium-9999', ['chrome-linux']],
      ]),
    );
    try {
      for (let i = 0; i < 25; i++) {
        const custom = `/custom/bin/chromium-${randHex(rng, 8)}`;
        assert.equal(resolveChromiumPath({ P2P_CHROMIUM: custom }), custom, `${tag} i=${i}: P2P_CHROMIUM overrides existing /usr/bin/chromium (chromium-path.mjs:11-12, M1)`);
      }
      assert.equal(resolveChromiumPath({}), '/usr/bin/chromium', `${tag}: /usr/bin/chromium wins over bundled browsers`);
      assert.equal(resolveChromiumPath({ P2P_CHROMIUM: '' }), '/usr/bin/chromium', `${tag}: empty P2P_CHROMIUM falls through to /usr/bin/chromium`);
    } finally {
      restore();
    }
  }

  // 2b. Numeric descending sort over /opt/pw-browsers/chromium-<N> (e.g., 1200 > 999, NOT lexicographic '999' > '1200'!),
  // AND M1 unshadowed chrome-linux prefix filter (other-dir/chrome exists before chrome-linux64/chrome in dirEntries and MUST be skipped)!
  for (let trial = 0; trial < 15; trial++) {
    const lowNum = randInt(rng, 200, 999);
    const highNum = randInt(rng, 1000, 2999);
    const brokenHigh = highNum + randInt(rng, 1, 500);
    const unreadableHigh = brokenHigh + randInt(rng, 1, 500);
    const dirList = shuffle(rng, [
      `chromium-${lowNum}`,
      `chromium-${highNum}`,
      `chromium-${brokenHigh}`,
      `chromium-${unreadableHigh}`,
      'chromium_headless_shell-9999',
      'firefox-1400',
      'chromium-abc',
    ]);
    const decoyOtherChrome = `/opt/pw-browsers/chromium-${highNum}/other-dir/chrome`;
    const expectedPath = `/opt/pw-browsers/chromium-${highNum}/chrome-linux64/chrome`;
    const restore = mockFs(
      new Set([
        `/opt/pw-browsers/chromium-${lowNum}/chrome-linux/chrome`,
        decoyOtherChrome,
        expectedPath,
      ]),
      new Map([
        ['/opt/pw-browsers', dirList],
        [`/opt/pw-browsers/chromium-${lowNum}`, ['chrome-linux']],
        [`/opt/pw-browsers/chromium-${highNum}`, ['other-dir', 'chrome-linux64']],
        [`/opt/pw-browsers/chromium-${brokenHigh}`, ['chrome-linux']],
      ]),
      new Set([`/opt/pw-browsers/chromium-${unreadableHigh}`]),
    );
    try {
      assert.equal(resolveChromiumPath({}), expectedPath, `${tag} trial=${trial}: picks highest valid numeric build ${highNum} chrome-linux64/chrome while skipping decoy other-dir/chrome, unreadable ${unreadableHigh}, and binaryless ${brokenHigh} (M1)`);
    } finally {
      restore();
    }
  }

  // 2c. Missing /opt/pw-browsers root or zero matching chrome binaries -> returns undefined!
  {
    const restore = mockFs(new Set(), new Map(), new Set(['/opt/pw-browsers']));
    try {
      assert.equal(resolveChromiumPath({}), undefined, `${tag}: unreadable /opt/pw-browsers returns undefined`);
    } finally {
      restore();
    }
  }
  {
    const restore = mockFs(
      new Set(),
      new Map([
        ['/opt/pw-browsers', ['chromium-1100']],
        ['/opt/pw-browsers/chromium-1100', ['chrome-linux']],
      ]),
    );
    try {
      assert.equal(resolveChromiumPath({}), undefined, `${tag}: bundled dir without chrome executable returns undefined`);
    } finally {
      restore();
    }
  }
});
