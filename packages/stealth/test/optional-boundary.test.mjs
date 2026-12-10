import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { API } from 'typescript/unstable/sync';
import {
  isArrayLiteralExpression,
  isCallExpression,
  isElementAccessExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportExpression,
  isImportTypeNode,
  isLiteralTypeNode,
  isMetaProperty,
  isNewExpression,
  isPropertyAccessExpression,
  isStringLiteralLikeNode,
  SyntaxKind,
} from 'typescript/unstable/ast';
import { OPTIONAL_PACKAGE_NAMES, isOptionalPackagePath } from '../../../scripts/lib/optional-packages.mjs';

// Optional-package boundary (D7): nothing outside packages/stealth may import it, and
// no tsconfig or bundler config may include it. Removing the directory must leave core intact.
const PKG = 'stealth';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const pkgDir = resolve(root, 'packages', PKG);
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 64 << 20 }).toString('utf8').split('\0').filter(Boolean);
const outside = (file) => !file.startsWith(`packages/${PKG}/`);
const codeFiles = tracked.filter((file) => outside(file) && /\.(?:[cm]?[jt]sx?)$/.test(file));
const cssFiles = tracked.filter((file) => outside(file) && /\.css$/i.test(file));
const configFiles = tracked.filter((file) => outside(file) && /(?:^|\/)(?:tsconfig[^/]*\.json|vite\.config\.[cm]?[jt]s|vitest\.config\.[cm]?[jt]s)$/.test(file));
const pattern = new RegExp(`(^|[\\\\/])packages[\\\\/]${PKG}([\\\\/]|$)`);

function stringLiteralText(node) {
  return node && isStringLiteralLikeNode(node) ? node.text : undefined;
}
function isImportMeta(node) {
  return Boolean(node && isMetaProperty(node) && node.keywordToken === SyntaxKind.ImportKeyword);
}
const GLOBAL_CONTAINER_NAMES = new Set(['window', 'globalThis', 'self']);
function isContainerMember(expr, targetName) {
  if (!expr) return false;
  if (isIdentifier(expr) && expr.text === targetName) return true;
  if (isPropertyAccessExpression(expr) && isIdentifier(expr.expression) && GLOBAL_CONTAINER_NAMES.has(expr.expression.text) && expr.name.text === targetName) return true;
  if (isElementAccessExpression(expr) && isIdentifier(expr.expression) && GLOBAL_CONTAINER_NAMES.has(expr.expression.text) && stringLiteralText(expr.argumentExpression) === targetName) return true;
  return false;
}
function isImportMetaUrl(node) {
  return Boolean(node && isPropertyAccessExpression(node) && isImportMeta(node.expression) && node.name.text === 'url');
}
function isImportMetaUrlNewExpression(node) {
  return Boolean(node && isNewExpression(node) && isContainerMember(node.expression, 'URL') && isImportMetaUrl(node.arguments?.[1]));
}
function astSpecifiers(sourceFile) {
  const imports = [];
  function walk(node) {
    if (isImportDeclaration(node) || isExportDeclaration(node)) {
      if (node.moduleSpecifier) {
        const text = stringLiteralText(node.moduleSpecifier);
        if (text !== undefined) imports.push(text);
      }
    } else if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference)) {
      const text = stringLiteralText(node.moduleReference.expression);
      if (text !== undefined) imports.push(text);
    } else if (isCallExpression(node) && isImportExpression(node.expression)) {
      const text = stringLiteralText(node.arguments[0]);
      if (text !== undefined) imports.push(text);
    } else if (isImportTypeNode(node)) {
      const arg = node.argument;
      const text = isLiteralTypeNode(arg) ? stringLiteralText(arg.literal) : stringLiteralText(arg);
      if (text !== undefined) imports.push(text);
    } else if (isCallExpression(node) && (
      (isIdentifier(node.expression) && node.expression.text === 'require') ||
      (isPropertyAccessExpression(node.expression) && isIdentifier(node.expression.expression) && node.expression.expression.text === 'require' && node.expression.name.text === 'resolve') ||
      (isElementAccessExpression(node.expression) && isIdentifier(node.expression.expression) && node.expression.expression.text === 'require' && stringLiteralText(node.expression.argumentExpression) === 'resolve')
    )) {
      const text = stringLiteralText(node.arguments[0]);
      if (text !== undefined) imports.push(text);
    } else if (isCallExpression(node) && (
      (isPropertyAccessExpression(node.expression) && isImportMeta(node.expression.expression)) ||
      (isElementAccessExpression(node.expression) && isImportMeta(node.expression.expression))
    )) {
      const arg0 = node.arguments[0];
      const patternNodes = arg0 && isArrayLiteralExpression(arg0) ? arg0.elements : arg0 ? [arg0] : [];
      for (const item of patternNodes) {
        const text = stringLiteralText(item);
        if (text !== undefined) imports.push(text);
      }
    } else if (isImportMetaUrlNewExpression(node)) {
      const text = stringLiteralText(node.arguments?.[0]);
      if (text !== undefined) imports.push(text);
    } else if (isNewExpression(node) && (isContainerMember(node.expression, 'Worker') || isContainerMember(node.expression, 'SharedWorker'))) {
      const text = stringLiteralText(node.arguments?.[0]);
      if (text !== undefined) imports.push(text);
    }
    node.forEachChild((child) => { walk(child); });
  }
  walk(sourceFile);
  return imports;
}
function cssSpecifiers(source) {
  const found = [];
  for (const match of source.matchAll(/@import\s+(?:url\s*\(\s*)?(?:"([^"]*)"|'([^']*)'|([^\s;)]+))/gi)) {
    const target = match[1] ?? match[2] ?? match[3] ?? '';
    if (target) found.push(target);
  }
  for (const match of source.matchAll(/url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) {
    const target = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (target) found.push(target);
  }
  return found;
}
function extractSpecifiersFromSnippet(source, extension = '.ts') {
  const dir = mkdtempSync(join(tmpdir(), `p2p-opt-${PKG}-`));
  const file = join(dir, `probe${extension}`);
  try {
    writeFileSync(file, source);
    const api = new API({ cwd: dir });
    try {
      const snapshot = api.updateSnapshot({ openFiles: [file] });
      const parsed = snapshot.getProjects().map((p) => p.program.getSourceFile(file)).find(Boolean);
      assert.ok(parsed, 'AST parse failed for probe');
      return astSpecifiers(parsed);
    } finally {
      api.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
export function resolvesIntoPackage(file, specifier, base = root, dir = pkgDir) {
  const clean = specifier.replaceAll('\\', '/').split(/[?#]/)[0];
  if (clean.startsWith('.')) {
    const target = resolve(base, dirname(file), clean);
    const rel = relative(dir, target);
    return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..');
  }
  return pattern.test(clean) || clean === `@p2p/${PKG}` || clean.startsWith(`@p2p/${PKG}/`);
}

test(`no tracked source outside packages/${PKG} imports it`, () => {
  assert.ok(codeFiles.length > 100, 'scan must cover the repository');
  const fullPaths = codeFiles.map((file) => resolve(root, file));
  const api = new API({ cwd: root });
  const hits = [];
  try {
    const snapshot = api.updateSnapshot({ openProjects: ['tsconfig.json'], openFiles: fullPaths });
    const projects = snapshot.getProjects();
    for (let i = 0; i < codeFiles.length; i++) {
      const file = codeFiles[i];
      const full = fullPaths[i];
      const parsed = projects.map((p) => p.program.getSourceFile(full)).find(Boolean);
      assert.ok(parsed, `AST unavailable for ${file}`);
      for (const specifier of astSpecifiers(parsed)) {
        if (resolvesIntoPackage(file, specifier)) hits.push(`${file} -> ${specifier}`);
      }
    }
  } finally {
    api.close();
  }
  for (const file of cssFiles) {
    for (const specifier of cssSpecifiers(readFileSync(resolve(root, file), 'utf8'))) {
      if (resolvesIntoPackage(file, specifier)) hits.push(`${file} -> ${specifier}`);
    }
  }
  assert.deepEqual(hits, []);
});

test(`no tsconfig or bundler config includes packages/${PKG}`, () => {
  assert.ok(configFiles.length > 0);
  const hits = configFiles.filter((file) => pattern.test(readFileSync(resolve(root, file), 'utf8').replaceAll('\\\\', '/')));
  assert.deepEqual(hits, []);
});

test('the resolver detects relative, aliased and dynamic probes', () => {
  assert.equal(resolvesIntoPackage('apps/web/src/x.ts', `../../../packages/${PKG}/index.ts`), true);
  assert.equal(resolvesIntoPackage('apps/web/src/x.ts', `..\\..\\..\\packages\\${PKG}\\index.ts?raw`), true);
  assert.equal(resolvesIntoPackage('packages/schemas/src/x.ts', `../../${PKG}/index.ts`), true);
  assert.equal(resolvesIntoPackage('scripts/x.mjs', `packages/${PKG}/src/a.ts`), true);
  assert.equal(resolvesIntoPackage('scripts/x.mjs', `@p2p/${PKG}`), true);
  assert.equal(resolvesIntoPackage('packages/schemas/src/x.ts', './other.ts'), false);
  assert.deepEqual(
    extractSpecifiersFromSnippet(`const css = '@import "../../../packages/${PKG}/style.css";'; const m = await import('../packages/${PKG}/index.ts'); require("../packages/${PKG}");`),
    [`../packages/${PKG}/index.ts`, `../packages/${PKG}`],
  );
});

test('the import-boundary checker classifies the package as advanced', () => {
  assert.ok(OPTIONAL_PACKAGE_NAMES.includes(PKG), `${PKG} missing from OPTIONAL_PACKAGE_NAMES`);
  assert.equal(isOptionalPackagePath(`packages/${PKG}/index.ts`), true);
  const source = readFileSync(resolve(root, 'scripts/check-import-boundaries.mjs'), 'utf8');
  assert.match(source, /import\s*\{[^}]*\bOPTIONAL_PACKAGE_NAMES\b[^}]*\}\s*from\s*['"]\.\/lib\/optional-packages\.mjs['"]/);
  assert.match(source, /import\s*\{[^}]*\bisOptionalPackagePath\b[^}]*\}\s*from\s*['"]\.\/lib\/optional-packages\.mjs['"]/);
  const block = /const ADVANCED_PACKAGES = new Set\(\[([\s\S]*?)\]\)/.exec(source);
  assert.ok(block, 'ADVANCED_PACKAGES literal not found');
  assert.ok(
    /\.\.\.OPTIONAL_PACKAGE_NAMES\b/.test(block[1]) ||
    [...block[1].matchAll(/'([^']+)'/g)].some((entry) => entry[1] === PKG),
    `${PKG} missing from ADVANCED_PACKAGES`,
  );
});
