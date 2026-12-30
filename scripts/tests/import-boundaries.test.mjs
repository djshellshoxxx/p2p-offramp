import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import * as importBoundaries from '../check-import-boundaries.mjs';
const { inspectImportBoundaries } = importBoundaries;

async function put(root, path, contents) {
  const target = join(root, path);
  await mkdir(join(target, '..'), { recursive: true });
  await writeFile(target, contents);
}

test('G07 import boundaries use the TypeScript AST and report fixture violations without false positives', async () => {
  const root = await mkdtemp(join(tmpdir(), 'p2p-import-boundaries-'));
  try {
    await put(root, 'tsconfig.json', JSON.stringify({
      compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true, allowImportingTsExtensions: true },
      include: ['packages/*/src/**/*', 'apps/web/src/**/*'],
    }));
    await put(root, 'packages/schemas/index.ts', "export * from './src/internal.ts';\n");
    await put(root, 'packages/schemas/src/internal.ts', 'export const value = 1;\n');
    await put(root, 'packages/domain/index.ts', "export * from './src/safe.ts'; export * from './src/advanced.ts';\n");
    await put(root, 'packages/domain/src/safe-dependency.ts', 'export const local = 1;\n');
    await put(root, 'packages/domain/src/safe.ts', `
      import { local } from './safe-dependency.ts';
      import { value } from '../../schemas/index.ts';
      // These words in a comment are not references: window document navigator fetch.
      const note = 'localStorage WebSocket indexedDB';
      export const safe = [local, value, note, { document: 'field-name' }, new TextEncoder(), crypto.subtle];
    `);
    await put(root, 'packages/domain/src/dom.ts', 'export const title = document.title;\n');
    await put(root, 'packages/schemas/src/dom-globals.ts', `
      export const browserApis = [window, document, navigator, localStorage, sessionStorage, indexedDB,
        Worker, SharedWorker, WebSocket, fetch, XMLHttpRequest, EventSource];
    `);
    await put(root, 'packages/domain/src/provider.ts', 'export const provider = globalThis["ethereum"];\n');
    await put(root, 'packages/domain/src/node.ts', "import fs from 'node:fs'; export { fs };\n");
    await put(root, 'packages/domain/src/sdk.ts', "import React from 'react'; export { React };\n");
    await put(root, 'packages/domain/src/private.ts', "import { value } from '../../schemas/src/internal.ts'; export { value };\n");
    await put(root, 'packages/domain/src/escape.ts', "import '../../../../outside.ts';\n");
    await put(root, 'packages/domain/src/dynamic.ts', 'export const load = (name: string) => import(name);\n');
    await put(root, 'packages/storage/index.ts', "export * from './src/store.ts';\n");
    await put(root, 'packages/storage/src/store.ts', 'export const store = 1;\n');
    await put(root, 'packages/extensions/index.ts', "export * from './src/feature.ts';\n");
    await put(root, 'packages/extensions/src/feature.ts', 'export const feature = true;\n');
    await put(root, 'packages/domain/src/advanced.ts', "import { feature } from '../../extensions/index.ts'; export { feature };\n");
    await put(root, 'packages/server/index.ts', "export * from './src/handler.ts';\n");
    await put(root, 'packages/server/src/handler.ts', 'export const handler = true;\n');
    await put(root, 'apps/web/src/main.ts', `
      import '../ui.ts';
      import '../../../packages/domain/index.ts';
      import '../../../packages/storage/src/store.ts';
      import '../../../packages/server/index.ts';
      import 'https://example.invalid/chunk.js';
      import '@fixture/domain/src/private.ts';
    `);
    await put(root, 'apps/web/src/ui.ts', 'export const ui = true;\n');

    const result = await inspectImportBoundaries(root);
    const codes = new Set(result.findings.map(finding => finding.code));
    assert.equal(result.graphChecked, true);
    assert.ok(result.graphModules >= 2);
    assert.ok(codes.has('CORE_BROWSER_GLOBAL'));
    assert.ok(codes.has('CORE_PROVIDER_GLOBAL'));
    assert.ok(codes.has('CORE_NODE_IMPORT'));
    assert.ok(codes.has('CORE_EXTERNAL_IMPORT'));
    assert.ok(codes.has('CROSS_PACKAGE_PRIVATE_IMPORT'));
    assert.ok(codes.has('APP_PACKAGE_PRIVATE_IMPORT'));
    assert.ok(codes.has('EXTERNAL_URL_IMPORT'));
    assert.ok(codes.has('IMPORT_PATH_ESCAPE'));
    assert.ok(codes.has('NON_LITERAL_IMPORT'));
    assert.ok(codes.has('CORE_GRAPH_FORBIDDEN_MODULE'));
    assert.ok(result.findings.some(finding => finding.code === 'CORE_GRAPH_FORBIDDEN_MODULE' && finding.detail === 'packages/extensions/index.ts'),
      'the graph follows app imports through package facades to transitive advanced modules');
    assert.equal(result.findings.some(finding => finding.file.endsWith('/packages/domain/src/safe.ts')), false,
      'comments, strings, same-package imports, TextEncoder and Web Crypto are allowed');
    const blockedGlobals = new Set(result.findings.filter(finding => finding.code === 'CORE_BROWSER_GLOBAL').map(finding => finding.detail));
    for (const name of ['window', 'document', 'navigator', 'localStorage', 'sessionStorage', 'indexedDB', 'Worker', 'SharedWorker', 'WebSocket', 'fetch', 'XMLHttpRequest', 'EventSource']) {
      assert.ok(blockedGlobals.has(name), `${name} is treated as browser-specific`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('G07 permits only the explicit read-only release side entry and follows its dependencies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'p2p-import-release-context-'));
  try {
    await put(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true, allowImportingTsExtensions: true }, include: ['packages/**/*', 'apps/web/src/**/*'] }));
    await put(root, 'packages/security/release-context.ts', "export { context } from './src/release-proof.ts';\n");
    await put(root, 'packages/security/src/release-proof.ts', 'export const context = true;\n');
    await put(root, 'packages/other/release-context.ts', 'export const context = true;\n');
    await put(root, 'apps/web/src/main.ts', "import '../../../packages/security/release-context.ts'; import '../../../packages/security/src/release-proof.ts'; import '../../../packages/security/other-context.ts'; import '../../../packages/other/release-context.ts';\n");
    let result = await inspectImportBoundaries(root);
    const privateImports = result.findings.filter(finding => finding.code === 'APP_PACKAGE_PRIVATE_IMPORT');
    assert.equal(privateImports.length, 3, 'private/similar-named entries remain rejected');
    assert.equal(privateImports.some(finding => finding.detail === '../../../packages/security/release-context.ts'), false);
    await put(root, 'packages/proofs/index.ts', 'export const proof = true;\n');
    await put(root, 'packages/security/src/release-proof.ts', "export * from '../../proofs/index.ts';\n");
    result = await inspectImportBoundaries(root);
    assert.ok(result.findings.some(finding => finding.code === 'CORE_GRAPH_FORBIDDEN_MODULE' && finding.detail === 'packages/proofs/index.ts'), 'side-entry dependencies remain checked');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('update view types have a narrow facade while updater construction remains a private package path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'p2p-import-update-view-'));
  try {
    await put(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true, allowImportingTsExtensions: true }, include: ['packages/**/*', 'apps/web/src/**/*'] }));
    await put(root, 'packages/security/src/release-update.ts', 'export interface AssetUpdateController { cancel(): void; }\nexport function createAssetUpdateController() {}\n');
    await put(root, 'packages/security/update-view.ts', "export type { AssetUpdateController } from './src/release-update.ts';\n");
    await put(root, 'apps/web/src/main.ts', "import type { AssetUpdateController } from '../../../packages/security/update-view.ts';\n");
    assert.equal((await inspectImportBoundaries(root)).findings.length, 0);
    await put(root, 'apps/web/src/main.ts', "import type { AssetUpdateController } from '../../../packages/security/update-view.ts';\nimport { createAssetUpdateController } from '../../../packages/security/src/release-update.ts';\n");
    const findings = (await inspectImportBoundaries(root)).findings.filter(finding => finding.code === 'APP_PACKAGE_PRIVATE_IMPORT');
    assert.equal(findings.length, 1); assert.equal(findings[0].detail, '../../../packages/security/src/release-update.ts');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('favorites facade belongs only to the native vault endpoint; document, QR, barrel and private imports fail closed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'p2p-import-favorites-'));
  try {
    await put(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true, allowImportingTsExtensions: true }, include: ['packages/**/*', 'apps/web/src/**/*'] }));
    await put(root, 'packages/personalization/favorites.ts', "export * from './src/favorites.ts';\n");
    await put(root, 'packages/personalization/src/favorites.ts', 'export const favorites = true;\n');
    await put(root, 'packages/personalization/index.ts', "export * from './src/favorites.ts';\n");
    await put(root, 'apps/web/src/runtime/worker-endpoint.ts', "import '../../../../packages/personalization/favorites.ts';\n");
    await put(root, 'apps/web/src/main.ts', 'export const document = true;\n');
    let result = await inspectImportBoundaries(root); assert.deepEqual(result.findings, []);
    await put(root, 'apps/web/src/main.ts', "import '../../../packages/personalization/favorites.ts'; import '../../../packages/personalization/index.ts'; import '../../../packages/personalization/src/favorites.ts';\n");
    await put(root, 'apps/web/src/qr/decode.worker.ts', "import '../../../../packages/personalization/favorites.ts';\n");
    await put(root, 'packages/other/src/consumer.ts', "import '../../personalization/favorites.ts';\n");
    result = await inspectImportBoundaries(root);
    assert.equal(result.findings.filter(finding => finding.code === 'PERSONALIZATION_OUTSIDE_VAULT_WORKER').length, 5);
    assert.ok(result.findings.some(finding => finding.code === 'APP_PACKAGE_PRIVATE_IMPORT'));
    assert.equal(result.findings.some(finding => finding.file.endsWith('/runtime/worker-endpoint.ts')), false);
    await put(root, 'packages/proof-jobs/index.ts', 'export const optional = true;\n');
    await put(root, 'packages/personalization/src/favorites.ts', "export * from '../../proof-jobs/index.ts';\n");
    result = await inspectImportBoundaries(root);
    assert.ok(result.findings.some(finding => finding.code === 'CORE_GRAPH_FORBIDDEN_MODULE' && finding.detail === 'packages/proof-jobs/index.ts'), 'favorites never exempt transitive optional modules');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('templates facade belongs only to the native vault endpoint; document, QR, barrel and private imports fail closed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'p2p-import-templates-'));
  try {
    await put(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true, allowImportingTsExtensions: true }, include: ['packages/**/*', 'apps/web/src/**/*'] }));
    await put(root, 'packages/personalization/templates.ts', "export * from './src/trade-draft-store.ts';\n");
    await put(root, 'packages/personalization/src/trade-draft-store.ts', 'export const templates = true;\n');
    await put(root, 'packages/personalization/index.ts', "export * from './src/trade-draft-store.ts';\n");
    await put(root, 'apps/web/src/runtime/worker-endpoint.ts', "import '../../../../packages/personalization/templates.ts';\n");
    await put(root, 'apps/web/src/main.ts', 'export const document = true;\n');
    let result = await inspectImportBoundaries(root); assert.deepEqual(result.findings, []);
    await put(root, 'apps/web/src/main.ts', "import '../../../packages/personalization/templates.ts'; import '../../../packages/personalization/index.ts'; import '../../../packages/personalization/src/trade-draft-store.ts';\n");
    await put(root, 'apps/web/src/qr/decode.worker.ts', "import '../../../../packages/personalization/templates.ts';\n");
    await put(root, 'packages/other/src/consumer.ts', "import '../../personalization/templates.ts';\n");
    result = await inspectImportBoundaries(root);
    assert.equal(result.findings.filter(finding => finding.code === 'PERSONALIZATION_OUTSIDE_VAULT_WORKER').length, 5);
    assert.ok(result.findings.some(finding => finding.code === 'APP_PACKAGE_PRIVATE_IMPORT'));
    assert.equal(result.findings.some(finding => finding.file.endsWith('/runtime/worker-endpoint.ts')), false);
    await put(root, 'packages/proof-jobs/index.ts', 'export const optional = true;\n');
    await put(root, 'packages/personalization/src/trade-draft-store.ts', "export * from '../../proof-jobs/index.ts';\n");
    result = await inspectImportBoundaries(root);
    assert.ok(result.findings.some(finding => finding.code === 'CORE_GRAPH_FORBIDDEN_MODULE' && finding.detail === 'packages/proof-jobs/index.ts'), 'templates never exempt transitive optional modules');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('G07 permits only the existing release side entry and excludes parked optional dependencies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'p2p-import-acceptance-context-'));
  try {
    await put(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['packages/**/*', 'apps/web/src/**/*'] }));
    await put(root, 'packages/security/release-context.ts', "export * from './src/native-reader.ts';\n");
    await put(root, 'packages/security/src/native-reader.ts', 'export const reader = true;\n');
    await put(root, 'packages/security/not-approved.ts', 'export const hidden = true;\n');
    await put(root, 'apps/web/src/main.ts', "import '../../../packages/security/release-context.ts'; import '../../../packages/security/not-approved.ts';\n");
    let result = await inspectImportBoundaries(root);
    const privateImports = result.findings.filter(finding => finding.code === 'APP_PACKAGE_PRIVATE_IMPORT');
    assert.equal(privateImports.length, 1);
    assert.equal(privateImports[0].detail, '../../../packages/security/not-approved.ts');
    await put(root, 'packages/meetup/index.ts', "export const optional = true;\n");
    await put(root, 'packages/security/src/native-reader.ts', "export * from '../../meetup/index.ts';\n");
    result = await inspectImportBoundaries(root);
    assert.ok(result.findings.some(finding => finding.code === 'CORE_GRAPH_FORBIDDEN_MODULE' && finding.detail === 'packages/meetup/index.ts'), 'approved side entry cannot pull optional location code into the core graph');
    await put(root, 'packages/privacy-policy/index.ts', 'export const optional = true;\n');
    await put(root, 'packages/security/src/native-reader.ts', "export * from '../../privacy-policy/index.ts';\n");
    result = await inspectImportBoundaries(root);
    assert.ok(result.findings.some(finding => finding.code === 'CORE_GRAPH_FORBIDDEN_MODULE' && finding.detail === 'packages/privacy-policy/index.ts'), 'compound optional package names stay excluded');
    for (const name of ['privacy-controls', 'proof-jobs', 'liquidity', 'proof-inputs', 'courier', 'arbitration', 'stealth']) {
      await put(root, `packages/${name}/index.ts`, 'export const optional = true;\n');
      await put(root, 'packages/security/src/native-reader.ts', `export * from '../../${name}/index.ts';\n`);
      result = await inspectImportBoundaries(root);
      assert.ok(result.findings.some(finding => finding.code === 'CORE_GRAPH_FORBIDDEN_MODULE' && finding.detail === `packages/${name}/index.ts`), name + ' remains outside the default core graph');
    }
    await put(root, 'packages/domain/index.ts', "export * from './src/privacy.ts';\n");
    await put(root, 'packages/domain/src/privacy.ts', 'export const corePrivacy = true;\n');
    await put(root, 'packages/security/src/native-reader.ts', "export * from '../../domain/index.ts';\n");
    result = await inspectImportBoundaries(root);
    assert.ok(!result.findings.some(finding => finding.code === 'CORE_GRAPH_FORBIDDEN_MODULE'), 'core privacy helpers remain available');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('G07 reports missing application graph entry instead of claiming it was checked', async () => {
  const root = await mkdtemp(join(tmpdir(), 'p2p-import-no-entry-'));
  try {
    await mkdir(join(root, 'packages'));
    await put(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true } }));
    await put(root, 'apps/web/src/component.ts', 'export const component = 1;\n');
    const result = await inspectImportBoundaries(root);
    assert.equal(result.graphChecked, false);
    assert.ok(result.findings.some(finding => finding.code === 'CORE_GRAPH_NOT_CHECKED'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('G07 refuses missing or unreadable expected roots instead of passing a partial inventory', async () => {
  for (const missing of ['packages', 'apps/web/src', 'packages-is-file']) {
    const root = await mkdtemp(join(tmpdir(), 'p2p-import-incomplete-'));
    try {
      await put(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['packages/**/*', 'apps/web/src/**/*'] }));
      await mkdir(join(root, 'packages'));
      await put(root, 'packages/domain/index.ts', 'export const domain = true;\n');
      await put(root, 'apps/web/src/main.ts', 'export const app = true;\n');
      const unavailable = missing === 'packages-is-file' ? 'packages' : missing;
      await rm(join(root, unavailable), { recursive: true });
      if (missing === 'packages-is-file') await writeFile(join(root, 'packages'), 'not a directory');
      const result = await inspectImportBoundaries(root);
      assert.equal(result.graphChecked, false, missing + ' cannot qualify a partial graph');
      assert.ok(result.findings.some(finding => finding.code === 'SOURCE_ENUMERATION_FAILED' && finding.file === join(root, unavailable)), missing + ' must report its unavailable source root');
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('G07 refuses source-directory symlinks instead of silently omitting their subtree', async () => {
  for (const link of ['packages', 'packages/linked', 'apps/web/src/linked']) {
    const root = await mkdtemp(join(tmpdir(), 'p2p-import-linked-'));
    try {
      await put(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['packages/**/*', 'apps/web/src/**/*'] }));
      await mkdir(join(root, 'packages'));
      await put(root, 'apps/web/src/main.ts', 'export const app = true;\n');
      await put(root, 'link-target/src/local.ts', 'export const local = true;\n');
      if (link === 'packages') await rm(join(root, 'packages'), { recursive: true });
      await symlink(join(root, 'link-target'), join(root, link), 'dir');
      const result = await inspectImportBoundaries(root);
      assert.equal(result.graphChecked, false, link + ' cannot silently reduce coverage');
      assert.ok(result.findings.some(finding => finding.code === 'SOURCE_ENUMERATION_FAILED' && finding.file === join(root, link)), link + ' must report the omitted source subtree');
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('G07 accepts an explicitly empty packages root with a complete application inventory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'p2p-import-empty-packages-'));
  try {
    await mkdir(join(root, 'packages'));
    await put(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true }, include: ['packages/**/*', 'apps/web/src/**/*'] }));
    await put(root, 'apps/web/src/main.ts', 'export const app = true;\n');
    const result = await inspectImportBoundaries(root);
    assert.equal(result.graphChecked, true);
    assert.deepEqual(result.findings, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('G07 follows literal dynamic imports into the entry graph and still rejects non-literal ones', async () => {
  const root = await mkdtemp(join(tmpdir(), 'p2p-import-dynamic-'));
  try {
    await put(root, 'tsconfig.json', JSON.stringify({
      compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true, allowImportingTsExtensions: true },
      include: ['packages/*/src/**/*', 'apps/web/src/**/*'],
    }));
    await put(root, 'packages/proofs/index.ts', 'export const proof = true;\n');
    await put(root, 'apps/web/src/lazy.ts', "export const lazy = () => import('../../../packages/proofs/index.ts');\n");
    await put(root, 'apps/web/src/demo.ts', 'export const demo = 1;\n');
    await put(root, 'apps/web/src/main.ts', "export const load = () => import('./demo.ts'); export const other = () => import('./lazy.ts');\n");
    await put(root, 'apps/web/src/computed.ts', 'export const load = (name: string) => import(name);\n');
    const result = await inspectImportBoundaries(root);
    assert.ok(result.findings.some(finding => finding.code === 'CORE_GRAPH_FORBIDDEN_MODULE' && finding.detail === 'packages/proofs/index.ts'),
      'a forbidden module reached only through literal dynamic imports is reported');
    assert.equal(result.findings.some(finding => finding.code === 'NON_LITERAL_IMPORT' && finding.file.endsWith('/apps/web/src/main.ts')), false,
      'literal dynamic imports are resolvable, not NON_LITERAL');
    assert.ok(result.findings.some(finding => finding.code === 'NON_LITERAL_IMPORT' && finding.file.endsWith('/apps/web/src/computed.ts')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Area review of the consolidation candidate (2bc0f62, MEDIUM-2): a `.js` specifier for a `.ts` source was not followed,
// so a forbidden module behind `import './helper.js'` passed with "visited 1 module".
test('G07 follows JavaScript-extension specifiers into their TypeScript sources', async () => {
  for (const [specifier, file] of [['./helper.js', 'helper.ts'], ['./view.jsx', 'view.tsx'], ['./worker.mjs', 'worker.mts'], ['./legacy.cjs', 'legacy.cts']]) {
    const root = await mkdtemp(join(tmpdir(), 'p2p-import-jsext-'));
    try {
      await put(root, 'tsconfig.json', JSON.stringify({
        compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true, allowImportingTsExtensions: true, jsx: 'preserve' },
        include: ['packages/*/src/**/*', 'apps/web/src/**/*'],
      }));
      await put(root, 'packages/proofs/index.ts', 'export const proof = true;\n');
      await put(root, `apps/web/src/${file}`, "export { proof } from '../../../packages/proofs/index.ts';\n");
      await put(root, 'apps/web/src/main.ts', `export * from '${specifier}';\n`);
      const result = await inspectImportBoundaries(root);
      assert.ok(result.findings.some(finding => finding.code === 'CORE_GRAPH_FORBIDDEN_MODULE' && finding.detail === 'packages/proofs/index.ts'),
        `forbidden module behind ${specifier} is reported: ${JSON.stringify(result.findings)}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

// A3 localnet facades: public side entries reachable only from apps/web/src/localnet/**, and only lazily from outside it.
test('G07 localnet facades are side entries reachable only from the localnet app subtree', async () => {
  const root = await mkdtemp(join(tmpdir(), 'p2p-import-localnet-'));
  try {
    await put(root, 'tsconfig.json', JSON.stringify({
      compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true, allowImportingTsExtensions: true, jsx: 'preserve' },
      include: ['packages/**/*', 'apps/web/src/**/*'],
    }));
    await put(root, 'packages/wallet/localnet.ts', "export { adapter } from './src/evm-adapter.ts';\n");
    await put(root, 'packages/wallet/src/evm-adapter.ts', 'export const adapter = true;\n');
    await put(root, 'packages/domain/localnet.ts', "export { lifecycle } from './src/tx-lifecycle.ts';\n");
    await put(root, 'packages/domain/src/tx-lifecycle.ts', 'export const lifecycle = true;\n');
    await put(root, 'packages/chain-evm/localnet.ts', "export { reader } from './src/reader.ts';\n");
    await put(root, 'packages/chain-evm/src/reader.ts', 'export const reader = true;\n');
    await put(root, 'packages/messaging/localnet.ts', 'export const notApproved = true;\n');
    await put(root, 'apps/web/src/localnet/LocalnetRoot.tsx', [
      "import { adapter } from '../../../../packages/wallet/localnet.ts';",
      "import { lifecycle } from '../../../../packages/domain/localnet.ts';",
      "import { reader } from '../../../../packages/chain-evm/localnet.ts';",
      "import { local } from './config.ts';",
      'export const LocalnetRoot = () => [adapter, lifecycle, reader, local];', ''].join('\n'));
    await put(root, 'apps/web/src/localnet/config.ts', 'export const local = 1;\n');
    await put(root, 'apps/web/src/main.tsx', "export const load = () => import('./localnet/LocalnetRoot.tsx');\n");
    let result = await inspectImportBoundaries(root);
    assert.deepEqual(result.findings, [], 'facades from the localnet subtree and a lazy localnet import from main are permitted');
    assert.equal(result.graphChecked, true);

    await put(root, 'apps/web/src/ui.ts', "import { adapter } from '../../../packages/wallet/localnet.ts'; export const ui = adapter;\n");
    await put(root, 'apps/web/src/eager.ts', "import { LocalnetRoot } from './localnet/LocalnetRoot.tsx'; export const eager = LocalnetRoot;\n");
    await put(root, 'apps/web/src/typed.ts', "import type { local } from './localnet/config.ts'; export type Local = typeof local;\n");
    await put(root, 'apps/web/src/localnet/other.ts', "import '../../../../packages/messaging/localnet.ts';\n");
    await put(root, 'packages/exchange/index.ts', "export * from './src/exchange.ts';\n");
    await put(root, 'packages/exchange/src/exchange.ts', "import { reader } from '../../chain-evm/localnet.ts'; export const exchange = reader;\n");
    await put(root, 'packages/domain/src/uses-facade.ts', "import { adapter } from '../../wallet/localnet.ts'; export const leaked = adapter;\n");
    await put(root, 'packages/chain-evm/src/bad.ts', "import React from 'react'; export { React };\n");
    await put(root, 'packages/domain/src/core-react.ts', "import React from 'react'; export { React };\n");
    result = await inspectImportBoundaries(root);
    const has = (code, file, detail) => result.findings.some(finding => finding.code === code && finding.file.endsWith(file) && (detail === undefined || finding.detail === detail));
    assert.ok(has('APP_LOCALNET_FACADE_OUTSIDE_LOCALNET', '/apps/web/src/ui.ts'), JSON.stringify(result.findings));
    assert.ok(has('APP_LOCALNET_STATIC_IMPORT', '/apps/web/src/eager.ts'));
    assert.ok(has('APP_LOCALNET_STATIC_IMPORT', '/apps/web/src/typed.ts'));
    assert.ok(has('APP_PACKAGE_PRIVATE_IMPORT', '/apps/web/src/localnet/other.ts', '../../../../packages/messaging/localnet.ts'), 'only the three approved localnet facades are public');
    assert.ok(has('PACKAGE_IMPORT_LOCALNET_FACADE', '/packages/exchange/src/exchange.ts'));
    assert.ok(has('PACKAGE_IMPORT_LOCALNET_FACADE', '/packages/domain/src/uses-facade.ts'));
    assert.ok(has('CORE_EXTERNAL_IMPORT', '/packages/domain/src/core-react.ts'));
    assert.equal(has('CORE_EXTERNAL_IMPORT', '/packages/chain-evm/src/bad.ts'), false, 'chain-evm is not a core package');
    assert.equal(result.findings.some(finding => finding.file.endsWith('/apps/web/src/main.tsx')), false);
    assert.equal(result.findings.some(finding => finding.file.endsWith('/apps/web/src/localnet/LocalnetRoot.tsx')), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('G07 a localnet facade is classified under its own package, so the domain facade keeps core-package rules', async () => {
  const root = await mkdtemp(join(tmpdir(), 'p2p-import-localnet-core-'));
  try {
    await put(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true, allowImportingTsExtensions: true }, include: ['packages/**/*', 'apps/web/src/**/*'] }));
    await put(root, 'packages/domain/localnet.ts', "import fs from 'node:fs'; export { fs };\nexport const title = document.title;\n");
    await put(root, 'apps/web/src/main.ts', 'export const app = true;\n');
    const result = await inspectImportBoundaries(root);
    assert.ok(result.findings.some(finding => finding.code === 'CORE_NODE_IMPORT' && finding.file.endsWith('/packages/domain/localnet.ts')), JSON.stringify(result.findings));
    assert.ok(result.findings.some(finding => finding.code === 'CORE_BROWSER_GLOBAL' && finding.file.endsWith('/packages/domain/localnet.ts')));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('G07 the repository passes with the localnet facades registered', async () => {
  const result = await inspectImportBoundaries(resolve(import.meta.dirname, '../..'));
  assert.deepEqual(result.findings, []);
  assert.equal(result.graphChecked, true);
});

test('G07 blocks all 9 optional packages across query/hash suffixes, import.meta.glob, backslashes, encodings, workers and symlinks', async () => {
  const optionalPackages = ['proof-inputs', 'liquidity', 'arbitration', 'privacy-policy', 'proof-jobs', 'privacy-controls', 'courier', 'meetup', 'stealth'];
  // 1. Vite query/hash suffix on intermediate module must not truncate entry graph walk or leave optional index facades permitted.
  {
    const root = await mkdtemp(join(tmpdir(), 'p2p-import-opt-query-'));
    try {
      await put(root, 'tsconfig.json', JSON.stringify({
        compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true, allowImportingTsExtensions: true },
        include: ['packages/**/*', 'apps/web/src/**/*'],
      }));
      await put(root, 'packages/stealth/index.ts', 'export const stealth = true;\n');
      await put(root, 'apps/web/src/helper.ts', "import '../../../packages/stealth/index.ts';\nexport const helper = true;\n");
      for (const suffix of ['?worker', '?raw', '?url', '#fragment']) {
        await put(root, 'apps/web/src/main.ts', `import './helper.ts${suffix}';\n`);
        const result = await inspectImportBoundaries(root);
        assert.ok(result.findings.some(f => f.code === 'CORE_GRAPH_FORBIDDEN_MODULE' && f.detail === 'packages/stealth/index.ts'),
          `query/hash suffix ${suffix} must not hide optional package behind helper.ts: ${JSON.stringify(result.findings)}`);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  }

  // 2. Unreferenced app/worker file and Worker(new URL(..., import.meta.url)) cannot import an optional package facade.
  {
    const root = await mkdtemp(join(tmpdir(), 'p2p-import-opt-worker-'));
    try {
      await put(root, 'tsconfig.json', JSON.stringify({
        compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true, allowImportingTsExtensions: true },
        include: ['packages/**/*', 'apps/web/src/**/*'],
      }));
      await put(root, 'packages/stealth/index.ts', 'export const stealth = true;\n');
      await put(root, 'apps/web/src/main.ts', "export const w = new Worker(new URL('./bg.worker.ts', import.meta.url));\n");
      await put(root, 'apps/web/src/bg.worker.ts', "import '../../../packages/stealth/index.ts';\n");
      await put(root, 'apps/web/src/unreferenced.ts', "import '../../../packages/stealth/index.ts';\n");
      const result = await inspectImportBoundaries(root);
      assert.ok(result.findings.some(f => f.code === 'CORE_GRAPH_FORBIDDEN_MODULE' && f.detail === 'packages/stealth/index.ts'),
        `Worker URL entry must be traversed in graph walk: ${JSON.stringify(result.findings)}`);
      assert.ok(result.findings.some(f => f.code === 'APP_PACKAGE_PRIVATE_IMPORT' && f.file.endsWith('/apps/web/src/unreferenced.ts')),
        `Unreferenced app file importing optional index must fail closed: ${JSON.stringify(result.findings)}`);
    } finally { await rm(root, { recursive: true, force: true }); }
  }

  // 3. import.meta.glob, dynamic import(), export * from, require(), ImportTypeNode, backslashes, encodings, nested subpaths, bare specifiers and prototype names.
  for (const name of optionalPackages) {
    const root = await mkdtemp(join(tmpdir(), `p2p-import-opt-${name}-`));
    try {
      await put(root, 'tsconfig.json', JSON.stringify({
        compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true, allowImportingTsExtensions: true },
        include: ['packages/**/*', 'apps/web/src/**/*'],
      }));
      await put(root, `packages/${name}/index.ts`, 'export type T = number; export const optional = true;\n');
      await put(root, `packages/${name}/nested/deep/file.ts`, 'export const nested = true;\n');
      await put(root, `packages/${name}/__proto__.ts`, 'export const proto = true;\n');
      await put(root, `packages/${name}/constructor.ts`, 'export const ctor = true;\n');
      const vectors = [
        `export * from '../../../packages/${name}/index.ts';`,
        `export const d = () => import('../../../packages/${name}/index.ts');`,
        `export const r = require('../../../packages/${name}/index.ts');`,
        `export type T = import('../../../packages/${name}/index.ts').T;`,
        `export const g1 = import.meta.glob('../../../packages/${name}/*.ts');`,
        `export const g2 = import.meta['glob'](['../../../packages/${name}/index.ts']);`,
        `import '..\\\\..\\\\..\\\\packages\\\\${name}\\\\index.ts';`,
        `import '../../../packages/%${name.charCodeAt(0).toString(16)}${name.slice(1)}/index.ts';`,
        `import '../../../packages/${name}?raw';`,
        `import '../../../packages/${name}#foo';`,
        `import '../../../packages/${name}/nested/deep/file.ts';`,
        `import '../../../Packages/${name.toUpperCase()}/index.ts';`,
        `import 'packages/${name}/index.ts';`,
        `import '../../../packages/${name}/__proto__.ts';`,
        `import '../../../packages/${name}/constructor.ts';`,
      ];
      await put(root, 'apps/web/src/main.ts', vectors.join('\n') + '\n');
      const combined = await inspectImportBoundaries(root);
      for (let idx = 0; idx < vectors.length; idx++) {
        assert.ok(combined.findings.some(f => f.line === idx + 1 && ['CORE_GRAPH_FORBIDDEN_MODULE', 'APP_PACKAGE_PRIVATE_IMPORT', 'NON_LITERAL_IMPORT', 'IMPORT_PATH_ESCAPE'].includes(f.code)),
          `missing finding on line ${idx + 1} for ${name} (${vectors[idx]}): ${JSON.stringify(combined.findings)}`);
      }
      if (name === 'stealth') {
        for (const stmt of vectors) {
          await put(root, 'apps/web/src/main.ts', stmt + '\n');
          const result = await inspectImportBoundaries(root);
          assert.ok(result.findings.some(f => ['CORE_GRAPH_FORBIDDEN_MODULE', 'APP_PACKAGE_PRIVATE_IMPORT', 'NON_LITERAL_IMPORT', 'IMPORT_PATH_ESCAPE'].includes(f.code)),
            `isolated vector failed (${stmt}): ${JSON.stringify(result.findings)}`);
        }
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  }

  // 4. Non-src directory/file symlinks inside packages/* must fail closed instead of hiding optional imports.
  for (const kind of ['dir', 'file']) {
    const root = await mkdtemp(join(tmpdir(), `p2p-import-opt-symlink-${kind}-`));
    try {
      await put(root, 'tsconfig.json', JSON.stringify({
        compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true, allowImportingTsExtensions: true },
        include: ['packages/**/*', 'apps/web/src/**/*'],
      }));
      await put(root, 'packages/stealth/index.ts', 'export const stealth = true;\n');
      await put(root, 'packages/domain/index.ts', kind === 'dir' ? "export * from './nested/index.ts';\n" : "export * from './sneaky.ts';\n");
      await put(root, 'apps/web/src/main.ts', "import '../../../packages/domain/index.ts';\n");
      if (kind === 'dir') await symlink(join(root, 'packages/stealth'), join(root, 'packages/domain/nested'), 'dir');
      else await symlink(join(root, 'packages/stealth/index.ts'), join(root, 'packages/domain/sneaky.ts'));
      const result = await inspectImportBoundaries(root);
      assert.ok(result.findings.length > 0, `symlink (${kind}) must not pass import boundaries`);
      assert.equal(result.graphChecked, false);
      assert.ok(result.findings.some(f => f.code === 'SOURCE_ENUMERATION_FAILED'));
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('G07 blocks split new URL(..., import.meta.url), window.Worker, CSS @import/url(), ImportEqualsDeclaration, node:* in app, and resolves Windows drive paths', async () => {
  // Findings 1, 2, 3, 5 in AST & CSS scan
  const root = await mkdtemp(join(tmpdir(), 'p2p-import-findings-'));
  try {
    await put(root, 'tsconfig.json', JSON.stringify({
      compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true, allowImportingTsExtensions: true },
      include: ['packages/**/*', 'apps/web/src/**/*'],
    }));
    await put(root, 'packages/stealth/index.ts', 'export const stealth = true;\n');
    await put(root, 'packages/stealth/w.ts', 'export const w = true;\n');
    await put(root, 'packages/stealth/style.css', '.leak { color: red; }\n');
    await put(root, 'apps/web/src/styles.css', '@import "../../../packages/stealth/style.css";\nbody { background: url("../../../packages/stealth/icon.svg"); }\n');
    await put(root, 'apps/web/src/main.ts', [
      "const u1 = new URL('../../../packages/stealth/w.ts', import.meta.url);",
      'export const w1 = new window.Worker(u1);',
      'export const w2 = new globalThis.Worker(getUrl());',
      'export const w3 = new self.SharedWorker(u1);',
      "export const u2 = new URL('../../../packages/stealth/index.ts', import.meta.url).href;",
      "import eq = require('../../../packages/stealth/index.ts');",
      "import { createRequire } from 'node:module';",
      "import fs from 'fs/promises';",
      'export { eq, createRequire, fs };',
    ].join('\n') + '\n');
    const result = await inspectImportBoundaries(root);
    const onLine = (line, code) => result.findings.some(f => f.line === line && f.code === code);
    assert.ok(onLine(1, 'CORE_GRAPH_FORBIDDEN_MODULE'), `split new URL must trigger CORE_GRAPH_FORBIDDEN_MODULE: ${JSON.stringify(result.findings)}`);
    assert.ok(onLine(2, 'NON_LITERAL_IMPORT'), `new window.Worker(u1) must trigger NON_LITERAL_IMPORT: ${JSON.stringify(result.findings)}`);
    assert.ok(onLine(3, 'NON_LITERAL_IMPORT'), `new globalThis.Worker(call) must trigger NON_LITERAL_IMPORT: ${JSON.stringify(result.findings)}`);
    assert.ok(onLine(4, 'NON_LITERAL_IMPORT'), `new self.SharedWorker(u1) must trigger NON_LITERAL_IMPORT: ${JSON.stringify(result.findings)}`);
    assert.ok(onLine(5, 'CORE_GRAPH_FORBIDDEN_MODULE'), `standalone new URL(...).href must trigger CORE_GRAPH_FORBIDDEN_MODULE: ${JSON.stringify(result.findings)}`);
    assert.ok(onLine(6, 'CORE_GRAPH_FORBIDDEN_MODULE'), `import eq = require(...) must trigger CORE_GRAPH_FORBIDDEN_MODULE: ${JSON.stringify(result.findings)}`);
    assert.ok(onLine(7, 'CORE_NODE_IMPORT'), `node:module in app must trigger CORE_NODE_IMPORT: ${JSON.stringify(result.findings)}`);
    assert.ok(onLine(8, 'CORE_NODE_IMPORT'), `fs/promises in app must trigger CORE_NODE_IMPORT: ${JSON.stringify(result.findings)}`);
    assert.ok(result.findings.some(f => f.file.endsWith('/apps/web/src/styles.css') && f.line === 1 && f.code === 'CORE_GRAPH_FORBIDDEN_MODULE'),
      `CSS @import optional package must fail closed: ${JSON.stringify(result.findings)}`);
    assert.ok(result.findings.some(f => f.file.endsWith('/apps/web/src/styles.css') && f.line === 2 && f.code === 'CORE_GRAPH_FORBIDDEN_MODULE'),
      `CSS url() optional package must fail closed: ${JSON.stringify(result.findings)}`);
  } finally { await rm(root, { recursive: true, force: true }); }

  // Finding 4: Windows drive-letter resolution inside resolveLocalModule
  assert.equal(typeof importBoundaries.resolveLocalModule, 'function', 'resolveLocalModule must be exported for cross-platform verification');
  const winRoot = 'C:\\repo';
  const winImporter = 'C:\\repo\\apps\\web\\src\\main.ts';
  const winHelper = 'C:/repo/apps/web/src/helper.ts';
  const set = new Set([winHelper]);
  const sameDriveHelper = importBoundaries.resolveLocalModule(winRoot, winImporter, './helper.ts', set);
  assert.equal(sameDriveHelper.escaped, undefined, `matching Windows drive must not falsely escape: ${JSON.stringify(sameDriveHelper)}`);
  assert.equal(sameDriveHelper.path, winHelper);
  const sameDriveStealth = importBoundaries.resolveLocalModule(winRoot, winImporter, '..\\..\\..\\packages\\stealth\\index.ts', set);
  assert.equal(sameDriveStealth.escaped, undefined);
  assert.equal(sameDriveStealth.path, 'C:/repo/packages/stealth/index.ts');
  const crossDrive = importBoundaries.resolveLocalModule(winRoot, winImporter, 'D:\\outside\\evil.ts', set);
  assert.equal(crossDrive.escaped, true, 'cross-drive Windows path must escape');
  const outsideDrive = importBoundaries.resolveLocalModule(winRoot, winImporter, '..\\..\\..\\..\\outside.ts', set);
  assert.equal(outsideDrive.escaped, true, 'traversal above Windows drive root must escape');

  // Backslash sourceSet compatibility matching real Windows (sep === '\\') collectSources/astByPath keys
  const winBackslashSet = new Set([
    'C:\\repo\\apps\\web\\src\\helper.ts',
    'C:\\repo\\apps\\web\\src\\dir.v1\\sub\\index.ts',
  ]);
  const backslashHelper = importBoundaries.resolveLocalModule(winRoot, winImporter, './helper.js', winBackslashSet, { pathSep: '\\' });
  assert.equal(backslashHelper.escaped, undefined, `backslash sourceSet helper must resolve: ${JSON.stringify(backslashHelper)}`);
  assert.equal(backslashHelper.path, 'C:\\repo\\apps\\web\\src\\helper.ts');
  const backslashDir = importBoundaries.resolveLocalModule(winRoot, winImporter, './dir.v1/sub', winBackslashSet, { pathSep: '\\' });
  assert.equal(backslashDir.escaped, undefined, `backslash sourceSet index must resolve: ${JSON.stringify(backslashDir)}`);
  assert.equal(backslashDir.path, 'C:\\repo\\apps\\web\\src\\dir.v1\\sub\\index.ts');
  const backslashCrossDrive = importBoundaries.resolveLocalModule(winRoot, winImporter, 'D:\\outside\\evil.ts', winBackslashSet, { pathSep: '\\' });
  assert.equal(backslashCrossDrive.escaped, true);
  const backslashOutside = importBoundaries.resolveLocalModule(winRoot, winImporter, '..\\..\\..\\..\\outside.ts', winBackslashSet, { pathSep: '\\' });
  assert.equal(backslashOutside.escaped, true);
});

async function layerFixture(files) {
  const root = await mkdtemp(join(tmpdir(), 'p2p-import-layers-'));
  await put(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', noEmit: true, allowImportingTsExtensions: true }, include: ['packages/**/*', 'apps/web/src/**/*'] }));
  await put(root, 'apps/web/src/main.ts', 'export const main = true;\n');
  for (const [path, contents] of Object.entries(files)) await put(root, path, contents);
  return root;
}
const facades = (...names) => Object.fromEntries(names.map(name => [`packages/${name}/index.ts`, 'export const value = 1; export type Value = number;\n']));
const layerFindings = async root => (await inspectImportBoundaries(root)).findings.map(finding => `${finding.code} ${finding.detail}`);

test('upward and undeclared cross-package edges are layer violations even through public facades', async () => {
  for (const [from, to] of [['schemas', 'storage'], ['domain', 'relay'], ['chain-evm', 'wallet']]) {
    const root = await layerFixture({ ...facades(to), [`packages/${from}/src/edge.ts`]: `import { value } from '../../${to}/index.ts'; export { value };\n` });
    try { assert.deepEqual(await layerFindings(root), [`PACKAGE_LAYER_VIOLATION ${from} -> ${to}`]); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('every import form, side entry and unlisted package is held to the layer table', async () => {
  const root = await layerFixture({
    ...facades('schemas', 'domain', 'storage', 'newpkg'),
    'packages/schemas/src/type-only.ts': "import type { Value } from '../../domain/index.ts'; export type Alias = Value;\n",
    'packages/schemas/src/type-query.ts': "export type Lazy = import('../../storage/index.ts').Value;\n",
    'packages/domain/src/reexport.ts': "export * from '../../storage/index.ts';\n",
    'packages/domain/src/dynamic.ts': "export const load = () => import('../../storage/index.ts');\n",
    'packages/wallet/localnet.ts': "export * from '../storage/index.ts';\n",
    'packages/newpkg/src/edge.ts': "export * from '../../schemas/index.ts';\n",
    'packages/constructor/src/edge.ts': "export * from '../../schemas/index.ts';\n",
    'packages/storage/src/edge.ts': "export * from '../../newpkg/index.ts';\n",
  });
  try {
    const result = await inspectImportBoundaries(root);
    assert.deepEqual(result.findings.map(finding => finding.code).filter(code => code !== 'PACKAGE_LAYER_VIOLATION'), []);
    assert.deepEqual(result.findings.map(finding => finding.detail).sort(), ['constructor -> schemas', 'domain -> storage', 'domain -> storage',
      'newpkg -> schemas', 'schemas -> domain', 'schemas -> storage', 'storage -> newpkg', 'wallet -> storage']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('declared edges, same-package imports and the existing messaging identity cycle stay permitted', async () => {
  const edge = (...targets) => targets.map((target, index) => `export { value as v${index} } from '../../${target}/index.ts';`).join('\n');
  const root = await layerFixture({
    ...facades('schemas', 'domain', 'identity', 'nostr-crypto', 'messaging'),
    'packages/chain-evm/src/edge.ts': edge('domain', 'schemas'),
    'packages/domain/src/edge.ts': edge('schemas'),
    'packages/domain/src/local.ts': "export { value } from '../index.ts';\n",
    'packages/identity/src/edge.ts': edge('messaging', 'nostr-crypto', 'schemas'),
    'packages/nostr-crypto/src/edge.ts': edge('domain', 'identity', 'schemas'),
    'packages/messaging/src/edge.ts': edge('domain', 'nostr-crypto', 'schemas'),
  });
  try { assert.deepEqual(await layerFindings(root), []); }
  finally { await rm(root, { recursive: true, force: true }); }
});

test('the layer table has one row per package and keeps the lowest layers closed', async () => {
  const { PACKAGE_LAYERS } = await import('../lib/package-layers.mjs');
  const entries = await readdir(resolve(import.meta.dirname, '../../packages'), { withFileTypes: true });
  assert.deepEqual(Object.keys(PACKAGE_LAYERS).sort(), entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort());
  assert.deepEqual([PACKAGE_LAYERS.schemas, PACKAGE_LAYERS.domain, PACKAGE_LAYERS['chain-evm'], PACKAGE_LAYERS['chain-solana']],
    [[], ['schemas'], ['domain', 'schemas'], ['domain', 'schemas']]);
  for (const [name, allowed] of Object.entries(PACKAGE_LAYERS)) {
    assert.ok(Object.isFrozen(allowed), name);
    assert.ok(allowed.every(target => Object.hasOwn(PACKAGE_LAYERS, target) && target !== name), name);
  }
});

test('FU-24-1: every non-test source under packages/<name>/ is held to the layer table', async () => {
  const edge = "export * from '../../storage/index.ts';\n", deep = "export * from '../../../storage/index.ts';\n";
  const root = await layerFixture({
    ...facades('schemas', 'storage'),
    'packages/schemas/extra.ts': "export * from '../storage/index.ts';\n",
    'packages/schemas/worker/job.worker.ts': edge,
    'packages/schemas/scripts/tool.mjs': edge,
    'packages/schemas/lib/deep/util.cjs': "require('../../../storage/index.ts');\n",
    'packages/schemas/worker/test/inner.ts': deep,
    'packages/schemas/worker/core.ts': 'export const leak = window.name;\n',
    // Tests and installed dependencies are not production sources.
    'packages/schemas/test/a.test.mjs': edge,
    'packages/schemas/tests/b.mjs': edge,
    'packages/schemas/c.test.ts': "export * from '../storage/index.ts';\n",
    'packages/schemas/node_modules/dep/index.js': "require('../../../storage/index.ts');\n",
  });
  await mkdir(join(root, 'packages/schemas/node_modules/.bin'), { recursive: true });
  await symlink(join(root, 'packages/schemas/node_modules/dep/index.js'), join(root, 'packages/schemas/node_modules/.bin/dep'));
  try {
    const result = await inspectImportBoundaries(root);
    assert.deepEqual(result.findings.map(finding => `${relative(root, finding.file).split(sep).join('/')} ${finding.code}`).sort(), [
      'packages/schemas/extra.ts PACKAGE_LAYER_VIOLATION',
      'packages/schemas/lib/deep/util.cjs PACKAGE_LAYER_VIOLATION',
      'packages/schemas/scripts/tool.mjs PACKAGE_LAYER_VIOLATION',
      'packages/schemas/worker/core.ts CORE_BROWSER_GLOBAL',
      'packages/schemas/worker/job.worker.ts PACKAGE_LAYER_VIOLATION',
      'packages/schemas/worker/test/inner.ts PACKAGE_LAYER_VIOLATION',
    ]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('FU-24-1: a script may name its own package directory by URL, and no other directory', async () => {
  const url = target => `export const at = new URL('${target}', import.meta.url);\n`;
  const root = await layerFixture({
    ...facades('schemas', 'storage'),
    'packages/schemas/scripts/own.mjs': url('../'),
    'packages/schemas/scripts/other.mjs': url('../../storage/'),
    'packages/schemas/scripts/repo.mjs': url('../../../'),
    'packages/schemas/scripts/all.mjs': url('../../'),
  });
  try {
    const result = await inspectImportBoundaries(root);
    assert.deepEqual([...new Set(result.findings.map(finding => relative(root, finding.file).split(sep).join('/')))].sort(),
      ['packages/schemas/scripts/all.mjs', 'packages/schemas/scripts/other.mjs', 'packages/schemas/scripts/repo.mjs']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('FU-24-1: the node_modules skip covers only a real install directory that package sources never reach by path', async () => {
  const root = await layerFixture({
    ...facades('schemas', 'storage'),
    'packages/storage/lib/loader.mjs': "export * from '../node_modules/hidden/index.js';\n",
    'packages/storage/node_modules/hidden/index.js': "export * from '../../../schemas/src/private.ts';\n",
  });
  try {
    const reached = await inspectImportBoundaries(root);
    assert.deepEqual(reached.findings.map(finding => `${relative(root, finding.file).split(sep).join('/')} ${finding.code}`),
      ['packages/storage/lib/loader.mjs PACKAGE_IMPORT_OUTSIDE_BOUNDARY']);
    // The ignore rule `node_modules/` matches directories only, so a link of that name can be tracked.
    await symlink(join(root, 'packages/storage'), join(root, 'packages/schemas/node_modules'), 'dir');
    const linked = await inspectImportBoundaries(root);
    assert.deepEqual(linked.findings.map(finding => `${relative(root, finding.file).split(sep).join('/')} ${finding.code}`),
      ['packages/schemas/node_modules SOURCE_ENUMERATION_FAILED']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('FU-24-1: no tracked path is under a node_modules directory, where the boundary check does not look', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: resolve(import.meta.dirname, '../..'), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
  assert.ok(tracked.includes('scripts/check-import-boundaries.mjs'));
  assert.deepEqual(tracked.filter(path => path.split('/').includes('node_modules')), []);
});
