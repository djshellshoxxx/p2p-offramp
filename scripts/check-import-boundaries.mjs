#!/usr/bin/env node
/** Static source-boundary checks. This does not prove runtime isolation or inspect arbitrary bundler transforms. */
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { dirname, extname, isAbsolute, posix as pathPosix, relative, resolve, sep, win32 } from 'node:path';
import { isMain } from './lib/is-main.mjs';
import { OPTIONAL_PACKAGE_NAMES, isOptionalPackagePath } from './lib/optional-packages.mjs';
import { isAllowedPackageEdge } from './lib/package-layers.mjs';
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
  isPropertyAssignment,
  isPropertyDeclaration,
  isPropertySignatureDeclaration,
  isStringLiteral,
  isStringLiteralLikeNode,
  SyntaxKind,
} from 'typescript/unstable/ast';

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'];
const CORE_PACKAGES = new Set(['domain', 'schemas']);
// Explicit narrow facades; other package subpaths remain private. Their imports are
// still traversed and checked like the ordinary index facade.
// The localnet facades (A3) are reachable only from apps/web/src/localnet/**, which other app code may load only through
// a dynamic import (main.tsx's `__P2P_LOCALNET__` branch); no package may import them. The localnet build profile is the
// only build that admits their modules (apps/web/scripts/static-build-plugin.mjs).
const LOCALNET_FACADES = new Set(['packages/wallet/localnet.ts', 'packages/domain/localnet.ts', 'packages/chain-evm/localnet.ts']);
const PERSONALIZATION_FACADES = new Set(['packages/personalization/favorites.ts', 'packages/personalization/templates.ts']);
const PERSONALIZATION_COMPOSITION = 'apps/web/src/runtime/worker-endpoint.ts';
const PUBLIC_SIDE_ENTRIES = new Set(['packages/security/release-context.ts', 'packages/security/update-view.ts', ...PERSONALIZATION_FACADES, ...LOCALNET_FACADES]);
const LOCALNET_APP_ROOT = 'apps/web/src/localnet/';
const SOLANA_LOCALNET_FACADE = 'packages/chain-solana/localnet.ts';
const SOLANA_LOCALNET_APP_ROOT = 'apps/web/src/solana-localnet/';
PUBLIC_SIDE_ENTRIES.add(SOLANA_LOCALNET_FACADE);
const BROWSER_GLOBALS = new Set([
  'window', 'document', 'navigator', 'localStorage', 'sessionStorage', 'indexedDB',
  'Worker', 'SharedWorker', 'WebSocket', 'fetch', 'XMLHttpRequest', 'EventSource',
]);
const PROVIDER_GLOBALS = new Set(['ethereum', 'solana']);
const NODE_BUILTINS = new Set([
  'assert', 'buffer', 'child_process', 'crypto', 'events', 'fs', 'http', 'https', 'module',
  'net', 'os', 'path', 'process', 'stream', 'timers', 'url', 'util', 'worker_threads',
  'zlib', 'test', 'readline', 'vm', 'perf_hooks', 'tty', 'querystring', 'dns', 'tls',
]);
const ADVANCED_PACKAGES = new Set([
  ...OPTIONAL_PACKAGE_NAMES,
  'advanced', 'extensions', 'proof', 'proofs', 'zk', 'zktls', 'reputation',
  'maps', 'map', 'couriers', 'tribunal', 'arbitrator',
]);

function posix(value) { return value.split(sep).join('/'); }
function within(root, path, pathSep = sep) {
  const pathApi = pathSep === '\\' ? win32 : { relative, isAbsolute };
  const rel = pathApi.relative(root, path);
  return rel === '' || (!rel.startsWith(`..${pathSep}`) && rel !== '..' && !pathApi.isAbsolute(rel));
}
function sourceKind(path) {
  if (PUBLIC_SIDE_ENTRIES.has(posix(path))) return { kind: 'package', name: posix(path).split('/')[1], facade: true };
  const parts = posix(path).split('/');
  const packageIndex = parts.indexOf('packages');
  if (packageIndex >= 0 && parts[packageIndex + 2] === 'src') return { kind: 'package', name: parts[packageIndex + 1], facade: false };
  if (packageIndex >= 0 && packageIndex + 2 === parts.length - 1 && /^index\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs)$/.test(parts[packageIndex + 2])) {
    return { kind: 'package', name: parts[packageIndex + 1], facade: true };
  }
  if (parts.includes('apps') && parts.includes('web') && parts.includes('src')) return { kind: 'app' };
  // Every other source of a package (root modules, worker/, scripts/) is production code of that package too.
  if (packageIndex === 0 && parts.length > 2 && !isPackageTestSource(parts)) return { kind: 'package', name: parts[1], facade: false };
  return undefined;
}
/** `parts` is packages/<name>/...: the package's own test directory and test files by name are not production sources. */
function isPackageTestSource(parts) {
  return parts[2] === 'test' || parts[2] === 'tests' || /\.(?:test|spec)\.[^.]+$/.test(parts.at(-1));
}
async function collectSources(root) {
  const output = [], cssPaths = [], findings = [];
  const unavailable = path => findings.push({ file: path, line: 1, code: 'SOURCE_ENUMERATION_FAILED', detail: 'production directory or source link cannot be verified' });
  async function walk(dir) {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { unavailable(dir); return; }
    for (const entry of entries) {
      const path = resolve(dir, entry.name);
      // Installed dependencies (packages/<name>/node_modules, with its .bin links) are not this repository's sources. A link
      // of that name is refused below, because the ignore rule covers only a directory.
      if (entry.isDirectory() && entry.name === 'node_modules' && /^packages\/[^/]+\/node_modules$/.test(posix(relative(root, path)))) continue;
      if (entry.isSymbolicLink()) {
        unavailable(path);
      } else if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) {
        const rel = relative(root, path);
        if (extname(entry.name) === '.css') cssPaths.push(path);
        else if (SOURCE_EXTENSIONS.includes(extname(entry.name)) && sourceKind(rel)) output.push(path);
      }
    }
  }
  for (const dir of [resolve(root, 'packages'), resolve(root, 'apps/web/src')]) {
    try {
      if (!(await lstat(dir)).isDirectory()) { unavailable(dir); continue; }
    } catch { unavailable(dir); continue; }
    await walk(dir);
  }
  output.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  cssPaths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  findings.sort((a, b) => a.file.localeCompare(b.file));
  return { paths: output, cssPaths, findings };
}
function addFinding(findings, file, node, code, detail = '') {
  let line = 1;
  try { line = file.text.slice(0, node.getStart()).split('\n').length; } catch { /* generated AST nodes use line 1 */ }
  findings.push({ file: file.fileName, line, code, detail });
}
function bareSpecifier(value) {
  return !value.startsWith('.') && !value.startsWith('/') && !/^[a-zA-Z]:(?:$|[\\/])/.test(value);
}
function isNodeBuiltin(value) {
  const normalized = value.startsWith('node:') ? value.slice(5) : value;
  const base = normalized.split('/')[0];
  return value.startsWith('node:') || NODE_BUILTINS.has(normalized) || NODE_BUILTINS.has(base);
}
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
function moduleSpecifiers(sourceFile) {
  const imports = [];
  function walk(node) {
    if (isImportDeclaration(node) || isExportDeclaration(node)) {
      if (node.moduleSpecifier) {
        const text = stringLiteralText(node.moduleSpecifier);
        if (text !== undefined) imports.push({ node: node.moduleSpecifier, value: text });
        else imports.push({ node: node.moduleSpecifier, value: undefined });
      }
    } else if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference)) {
      const expr = node.moduleReference.expression;
      const text = stringLiteralText(expr);
      if (text !== undefined) imports.push({ node: expr, value: text });
      else imports.push({ node, value: undefined });
    } else if (isCallExpression(node) && isImportExpression(node.expression)) {
      // TypeScript 7 represents `import(x)` as a call whose callee is the `import` keyword.
      const argument = node.arguments[0];
      const text = stringLiteralText(argument);
      if (text !== undefined) imports.push({ node: argument, value: text, dynamic: true });
      else imports.push({ node, value: undefined });
    } else if (isImportTypeNode(node)) {
      const arg = node.argument;
      const text = isLiteralTypeNode(arg) ? stringLiteralText(arg.literal) : stringLiteralText(arg);
      if (text !== undefined) imports.push({ node: arg, value: text });
      else imports.push({ node, value: undefined });
    } else if (isCallExpression(node) && (
      (isIdentifier(node.expression) && node.expression.text === 'require') ||
      (isPropertyAccessExpression(node.expression) && isIdentifier(node.expression.expression) && node.expression.expression.text === 'require' && node.expression.name.text === 'resolve') ||
      (isElementAccessExpression(node.expression) && isIdentifier(node.expression.expression) && node.expression.expression.text === 'require' && stringLiteralText(node.expression.argumentExpression) === 'resolve')
    )) {
      const argument = node.arguments[0];
      const text = stringLiteralText(argument);
      if (text !== undefined) imports.push({ node: argument, value: text });
      else imports.push({ node, value: undefined });
    } else if (isCallExpression(node) && (
      (isPropertyAccessExpression(node.expression) && isImportMeta(node.expression.expression)) ||
      (isElementAccessExpression(node.expression) && isImportMeta(node.expression.expression))
    )) {
      // Vite macros such as import.meta.glob(...) / import.meta['glob'](...) must never bypass static boundaries.
      imports.push({ node, value: undefined });
      const arg0 = node.arguments[0];
      const patternNodes = arg0 && isArrayLiteralExpression(arg0) ? arg0.elements : arg0 ? [arg0] : [];
      for (const item of patternNodes) {
        const pattern = stringLiteralText(item);
        if (pattern !== undefined) imports.push({ node: item, value: pattern, globPattern: true });
      }
      for (const arg of node.arguments) walk(arg);
      return;
    } else if ((isPropertyAccessExpression(node) && isImportMeta(node.expression) && node.name.text !== 'url') ||
               (isElementAccessExpression(node) && isImportMeta(node.expression) && stringLiteralText(node.argumentExpression) !== 'url')) {
      imports.push({ node, value: undefined });
    } else if (isImportMetaUrlNewExpression(node)) {
      const urlText = stringLiteralText(node.arguments?.[0]);
      if (urlText !== undefined) imports.push({ node: node.arguments[0], value: urlText, dynamic: true, url: true });
      else imports.push({ node, value: undefined });
    } else if (isNewExpression(node) && (isContainerMember(node.expression, 'Worker') || isContainerMember(node.expression, 'SharedWorker'))) {
      const arg0 = node.arguments?.[0];
      const directText = stringLiteralText(arg0);
      if (directText !== undefined) {
        imports.push({ node: arg0, value: directText, dynamic: true });
      } else if (!isImportMetaUrlNewExpression(arg0)) {
        imports.push({ node, value: undefined });
      }
    }
    node.forEachChild(child => { walk(child); });
  }
  walk(sourceFile);
  return imports;
}
const SIBLING_EXTENSIONS = new Map([
  ['.js', ['.ts', '.tsx']],
  ['.jsx', ['.tsx']],
  ['.mjs', ['.mts']],
  ['.cjs', ['.cts']],
]);
function decodePercentIterations(value) {
  let current = value;
  for (let i = 0; i < 8; i++) {
    let next;
    try { next = decodeURIComponent(current); }
    catch { next = current.replace(/%[0-9a-fA-F]{2}/g, hex => String.fromCharCode(Number.parseInt(hex.slice(1), 16))); }
    if (next === current) break;
    current = next;
  }
  return current;
}
function cleanSpecifier(specifier) {
  const noControl = specifier.replace(/[\u0000-\u001f\u007f]/g, '');
  const decoded = decodePercentIterations(noControl).replace(/[\u0000-\u001f\u007f]/g, '');
  return decoded.replaceAll('\\', '/').split(/[?#]/)[0];
}
function hasUnsafeSpecifierSyntax(specifier) {
  return /[\u0000-\u001f\u007f\\?#]/.test(specifier) || /%[0-9a-fA-F]{2}/.test(specifier);
}
function splitDrivePrefix(posixPath) {
  const match = /^([A-Za-z]:)(\/.*)$/.exec(posixPath);
  if (match) return { drive: match[1].toUpperCase(), path: match[2] };
  return { drive: '', path: posixPath };
}
export function resolveLocalModule(root, importer, specifier, sourceSet, { pathSep = sep } = {}) {
  if (!specifier) return { external: true };
  const cleaned = cleanSpecifier(specifier);
  if (/^[a-zA-Z]:(?:$|[^/])/.test(cleaned)) return { escaped: true, path: cleaned, cleaned };
  const local = cleaned.startsWith('.') || cleaned.startsWith('/') || /^[a-zA-Z]:\//.test(cleaned);
  if (!local) return { external: true, cleaned };
  const rootSplit = splitDrivePrefix(root.replaceAll('\\', '/'));
  const importerSplit = splitDrivePrefix(importer.replaceAll('\\', '/'));
  if (importerSplit.drive !== rootSplit.drive) return { escaped: true, path: cleaned, cleaned };
  const rootPosix = pathPosix.normalize(rootSplit.path);
  const importerDirPosix = pathPosix.normalize(pathPosix.dirname(importerSplit.path));
  let rawPathPosix;
  if (/^[a-zA-Z]:\//.test(cleaned)) {
    const targetSplit = splitDrivePrefix(cleaned);
    if (targetSplit.drive !== rootSplit.drive) return { escaped: true, path: cleaned, cleaned };
    rawPathPosix = pathPosix.normalize(targetSplit.path);
  } else if (cleaned.startsWith('/')) {
    if (rootSplit.drive) return { escaped: true, path: cleaned, cleaned };
    rawPathPosix = pathPosix.normalize(cleaned);
  } else {
    rawPathPosix = pathPosix.resolve(importerDirPosix, cleaned);
  }
  const relFromRoot = pathPosix.relative(rootPosix, rawPathPosix);
  if (relFromRoot !== '' && (relFromRoot === '..' || relFromRoot.startsWith('../') || pathPosix.isAbsolute(relFromRoot))) {
    return { escaped: true, path: `${rootSplit.drive}${rawPathPosix}`, cleaned };
  }
  const resolveFn = pathSep === '\\' ? win32.resolve : resolve;
  const extnameFn = pathSep === '\\' ? win32.extname : extname;
  const useOsResolve = pathSep === '\\' || !rootSplit.drive;
  const raw = useOsResolve
    ? resolveFn(root, ...relFromRoot.split('/').filter(Boolean))
    : `${rootSplit.drive}${rawPathPosix}`;
  if (useOsResolve && !within(root, raw, pathSep)) return { escaped: true, path: raw, cleaned };
  // Bundlers and NodeNext resolve a JavaScript-extension specifier to its TypeScript source, so `./x.js` must be
  // followed into `x.ts` (and `.jsx`/`.mjs`/`.cjs` into `.tsx`/`.mts`/`.cts`); otherwise the graph walk would stop there.
  const ext = extnameFn(raw), base = raw.slice(0, raw.length - ext.length);
  const typescriptSiblings = SIBLING_EXTENSIONS.get(ext) ?? [];
  const joinIndex = extension => (useOsResolve ? resolveFn(raw, `index${extension}`) : `${raw}/index${extension}`);
  const candidates = ext
    ? [raw, ...typescriptSiblings.map(extension => base + extension)]
    : [...SOURCE_EXTENSIONS.map(extension => raw + extension), ...SOURCE_EXTENSIONS.map(joinIndex)];
  return { path: candidates.find(candidate => sourceSet.has(candidate)) ?? raw, cleaned };
}
function packageForPath(root, path) {
  const rel = posix(relative(root, path));
  const match = /^packages\/([^/]+)\//.exec(rel);
  return match?.[1];
}
function isPublicPackageFacade(root, path) {
  const rel = posix(relative(root, path));
  if (isOptionalPackagePath(rel)) return false;
  return PUBLIC_SIDE_ENTRIES.has(rel) || /^packages\/[^/]+\/index\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs)$/.test(rel);
}
function isAppSource(root, path) {
  return /^apps\/web\/src(?:\/|$)/.test(posix(relative(root, path)));
}
function isAdvancedOrServerPath(root, path) {
  const rel = posix(relative(root, path));
  const parts = rel.toLowerCase().split('/').flatMap(part => part.split(/[-_]/));
  const packageName = packageForPath(root, path)?.toLowerCase();
  return isOptionalPackagePath(rel)
    || (packageName !== undefined && ADVANCED_PACKAGES.has(packageName))
    || parts.some(part => part === 'server' || part === 'servers' || ADVANCED_PACKAGES.has(part));
}
function checkGlobalReferences(root, file, source, findings) {
  const kind = sourceKind(relative(root, file.fileName));
  if (kind?.kind !== 'package' || !CORE_PACKAGES.has(kind.name)) return;
  function walk(node) {
    if (isIdentifier(node) && BROWSER_GLOBALS.has(node.text)) {
      const parent = node.parent;
      const isPropertyName = parent && ((isPropertyAccessExpression(parent) && parent.name === node)
        || ((isPropertyAssignment(parent) || isPropertyDeclaration(parent) || isPropertySignatureDeclaration(parent)) && parent.name === node));
      if (!isPropertyName) addFinding(findings, file, node, 'CORE_BROWSER_GLOBAL', node.text);
    }
    if (isIdentifier(node) && PROVIDER_GLOBALS.has(node.text)) {
      const parent = node.parent;
      const isPropertyName = parent && ((isPropertyAccessExpression(parent) && parent.name === node)
        || ((isPropertyAssignment(parent) || isPropertyDeclaration(parent) || isPropertySignatureDeclaration(parent)) && parent.name === node));
      if (!isPropertyName) addFinding(findings, file, node, 'CORE_PROVIDER_GLOBAL', node.text);
    }
    if (isPropertyAccessExpression(node) && node.expression && isIdentifier(node.expression) && node.expression.text === 'globalThis' && BROWSER_GLOBALS.has(node.name.text)) {
      addFinding(findings, file, node.name, 'CORE_BROWSER_GLOBAL', `globalThis.${node.name.text}`);
    }
    if (isPropertyAccessExpression(node) && node.expression && isIdentifier(node.expression) && node.expression.text === 'globalThis' && PROVIDER_GLOBALS.has(node.name.text)) {
      addFinding(findings, file, node.name, 'CORE_PROVIDER_GLOBAL', `globalThis.${node.name.text}`);
    }
    if (isElementAccessExpression(node) && node.expression && isIdentifier(node.expression) && node.expression.text === 'globalThis' && node.argumentExpression && isStringLiteral(node.argumentExpression) && BROWSER_GLOBALS.has(node.argumentExpression.text)) {
      addFinding(findings, file, node.argumentExpression, 'CORE_BROWSER_GLOBAL', `globalThis[${node.argumentExpression.text}]`);
    }
    if (isElementAccessExpression(node) && node.expression && isIdentifier(node.expression) && node.expression.text === 'globalThis' && node.argumentExpression && isStringLiteral(node.argumentExpression) && PROVIDER_GLOBALS.has(node.argumentExpression.text)) {
      addFinding(findings, file, node.argumentExpression, 'CORE_PROVIDER_GLOBAL', `globalThis[${node.argumentExpression.text}]`);
    }
    node.forEachChild(child => { walk(child); });
  }
  walk(source);
}

async function readVerifiedText(path) {
  const before = await lstat(path, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile()) return null;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size) return null;
    return await handle.readFile({ encoding: 'utf8' });
  } finally {
    await handle.close();
  }
}

function scanCssImports(root, cssPath, cssText, sourceSet, findings) {
  const appCss = isAppSource(root, cssPath);
  const lineAt = index => cssText.slice(0, index).split('\n').length;
  const flaggedLines = new Set();
  const checkTarget = (target, line) => {
    if (!target) return;
    flaggedLines.add(line);
    if (/^(?:https?|file|data|blob):/i.test(target)) {
      findings.push({ file: cssPath, line, code: 'EXTERNAL_URL_IMPORT', detail: target });
      return;
    }
    const resolved = resolveLocalModule(root, cssPath, target, sourceSet);
    if (resolved.escaped) {
      findings.push({ file: cssPath, line, code: 'IMPORT_PATH_ESCAPE', detail: target });
    } else if (isOptionalPackagePath(target) || isOptionalPackagePath(resolved.cleaned ?? '') ||
        (resolved.path && isAdvancedOrServerPath(root, resolved.path))) {
      const detail = resolved.path && !resolved.external ? posix(relative(root, resolved.path)) : (resolved.cleaned ?? target);
      findings.push({ file: cssPath, line, code: 'CORE_GRAPH_FORBIDDEN_MODULE', detail });
    } else {
      findings.push({ file: cssPath, line, code: appCss ? 'APP_IMPORT_OUTSIDE_BOUNDARY' : 'PACKAGE_IMPORT_OUTSIDE_BOUNDARY', detail: target });
    }
  };
  for (const match of cssText.matchAll(/@import\s+(?:url\s*\(\s*)?(?:"([^"]*)"|'([^']*)'|([^\s;)]+))/gi)) {
    checkTarget(match[1] ?? match[2] ?? match[3] ?? '', lineAt(match.index));
  }
  for (const match of cssText.matchAll(/url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) {
    checkTarget((match[1] ?? match[2] ?? match[3] ?? '').trim(), lineAt(match.index));
  }
  const lines = cssText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = i + 1;
    if (!flaggedLines.has(line) && /@(?:import\b|\\)|url\s*\(/i.test(lines[i])) {
      findings.push({ file: cssPath, line, code: appCss ? 'APP_IMPORT_OUTSIDE_BOUNDARY' : 'PACKAGE_IMPORT_OUTSIDE_BOUNDARY', detail: lines[i].trim() });
    }
  }
}

/**
 * Inspect the production source tree with the TypeScript 7 AST. Findings are structural checks,
 * not data-flow analysis, a complete bundler graph, or proof of runtime isolation.
 */
export async function inspectImportBoundaries(rootDir = process.cwd()) {
  const root = await realpath(resolve(rootDir));
  const collected = await collectSources(root), paths = collected.paths, cssPaths = collected.cssPaths;
  if (collected.findings.length) return { findings: collected.findings, sourceCount: paths.length, graphChecked: false, graphModules: 0 };
  const findings = [];
  if (paths.length === 0) return { findings: [{ file: root, line: 1, code: 'NO_PRODUCTION_SOURCES', detail: '' }], sourceCount: 0, graphChecked: false };
  const sourceSet = new Set(paths);
  for (const cssPath of cssPaths) {
    const cssText = await readVerifiedText(cssPath);
    if (cssText === null) {
      findings.push({ file: cssPath, line: 1, code: 'SOURCE_ENUMERATION_FAILED', detail: 'production css file cannot be verified' });
      continue;
    }
    scanCssImports(root, cssPath, cssText, sourceSet, findings);
  }
  const api = new API({ cwd: root });
  try {
    const snapshot = api.updateSnapshot({ openProjects: ['tsconfig.json'], openFiles: paths });
    const projects = snapshot.getProjects();
    const astByPath = new Map();
    for (const path of paths) {
      let parsed;
      for (const project of projects) {
        parsed = project.program.getSourceFile(path);
        if (parsed) break;
      }
      if (!parsed) {
        findings.push({ file: path, line: 1, code: 'AST_PARSE_UNAVAILABLE', detail: '' });
        continue;
      }
      astByPath.set(path, parsed);
      const kind = sourceKind(relative(root, path));
      for (const imported of moduleSpecifiers(parsed)) {
        if (imported.value === undefined) {
          addFinding(findings, parsed, imported.node, 'NON_LITERAL_IMPORT', 'cannot resolve statically');
          continue;
        }
        if (kind?.kind === 'package' && CORE_PACKAGES.has(kind.name) && bareSpecifier(imported.value)) {
          addFinding(findings, parsed, imported.node, isNodeBuiltin(imported.value) ? 'CORE_NODE_IMPORT' : 'CORE_EXTERNAL_IMPORT', imported.value);
        } else if (kind?.kind === 'app' && bareSpecifier(imported.value) && isNodeBuiltin(imported.value)) {
          addFinding(findings, parsed, imported.node, 'CORE_NODE_IMPORT', imported.value);
        }
        if (/^(?:https?|file|data|blob):/i.test(imported.value)) {
          addFinding(findings, parsed, imported.node, 'EXTERNAL_URL_IMPORT', imported.value);
        }
        const resolved = resolveLocalModule(root, path, imported.value, sourceSet);
        if (!resolved.escaped && !imported.globPattern && hasUnsafeSpecifierSyntax(imported.value)) {
          addFinding(findings, parsed, imported.node, 'IMPORT_PATH_ESCAPE', imported.value);
        }
        if (resolved.escaped) {
          addFinding(findings, parsed, imported.node, 'IMPORT_PATH_ESCAPE', imported.value);
          continue;
        }
        const importerRel = posix(relative(root, path));
        if (resolved.external) {
          if (!isOptionalPackagePath(importerRel) && (isOptionalPackagePath(imported.value) || isOptionalPackagePath(resolved.cleaned ?? ''))) {
            addFinding(findings, parsed, imported.node, kind?.kind === 'app' ? 'APP_PACKAGE_PRIVATE_IMPORT' : 'CROSS_PACKAGE_PRIVATE_IMPORT', imported.value);
          } else if (/(?:^|\/)src(?:\/|$)/.test(imported.value)) {
            addFinding(findings, parsed, imported.node, kind?.kind === 'app' ? 'APP_PACKAGE_PRIVATE_IMPORT' : 'CROSS_PACKAGE_PRIVATE_IMPORT', imported.value);
          }
          continue;
        }
        const targetPackage = packageForPath(root, resolved.path);
        const targetRel = posix(relative(root, resolved.path));
        if ((kind?.kind === 'app' && targetPackage === 'personalization' &&
            (!PERSONALIZATION_FACADES.has(targetRel) || importerRel !== PERSONALIZATION_COMPOSITION)) ||
            (kind?.kind === 'package' && kind.name !== 'personalization' && PERSONALIZATION_FACADES.has(targetRel))) {
          addFinding(findings, parsed, imported.node, 'PERSONALIZATION_OUTSIDE_VAULT_WORKER', imported.value);
        }
        if (LOCALNET_FACADES.has(targetRel)) {
          if (kind?.kind === 'package') addFinding(findings, parsed, imported.node, 'PACKAGE_IMPORT_LOCALNET_FACADE', imported.value);
          else if (kind?.kind === 'app' && !importerRel.startsWith(LOCALNET_APP_ROOT)) addFinding(findings, parsed, imported.node, 'APP_LOCALNET_FACADE_OUTSIDE_LOCALNET', imported.value);
        }
        if (kind?.kind === 'app' && targetRel.startsWith(LOCALNET_APP_ROOT) && !importerRel.startsWith(LOCALNET_APP_ROOT) && imported.dynamic !== true) {
          addFinding(findings, parsed, imported.node, 'APP_LOCALNET_STATIC_IMPORT', imported.value);
        }
        if (targetRel === SOLANA_LOCALNET_FACADE) {
          if (kind?.kind === 'package') addFinding(findings, parsed, imported.node, 'PACKAGE_IMPORT_LOCALNET_FACADE', imported.value);
          else if (kind?.kind === 'app' && !importerRel.startsWith(SOLANA_LOCALNET_APP_ROOT)) addFinding(findings, parsed, imported.node, 'APP_LOCALNET_FACADE_OUTSIDE_LOCALNET', imported.value);
        }
        if (kind?.kind === 'app' && targetRel.startsWith(SOLANA_LOCALNET_APP_ROOT) && !importerRel.startsWith(SOLANA_LOCALNET_APP_ROOT) && imported.dynamic !== true) {
          addFinding(findings, parsed, imported.node, 'APP_LOCALNET_STATIC_IMPORT', imported.value);
        }
        if (kind?.kind === 'app') {
          if (targetPackage && !isPublicPackageFacade(root, resolved.path)) {
            addFinding(findings, parsed, imported.node, 'APP_PACKAGE_PRIVATE_IMPORT', imported.value);
          } else if (within(root, resolved.path) && !targetPackage && !isAppSource(root, resolved.path)) {
            addFinding(findings, parsed, imported.node, 'APP_IMPORT_OUTSIDE_BOUNDARY', imported.value);
          }
        } else if (kind?.kind === 'package') {
          // `new URL('../', import.meta.url)` in a package script names the package's own directory, not a module elsewhere.
          if (imported.dynamic === true && targetRel.replace(/\/$/, '') === `packages/${kind.name}`) continue;
          // The walk above does not read packages/<name>/node_modules, so no source may load a module from it by path.
          // A URL may still name an installed file that is not a module, such as the pinned anvil binary.
          if (targetRel.split('/').includes('node_modules') && !(imported.url === true && !SOURCE_EXTENSIONS.includes(extname(targetRel)))) {
            addFinding(findings, parsed, imported.node, 'PACKAGE_IMPORT_OUTSIDE_BOUNDARY', imported.value);
            continue;
          }
          // Independent of the facade rule below: a public facade does not make an edge allowed.
          if (targetPackage && targetPackage !== kind.name && !isAllowedPackageEdge(kind.name, targetPackage)) {
            addFinding(findings, parsed, imported.node, 'PACKAGE_LAYER_VIOLATION', `${kind.name} -> ${targetPackage}`);
          }
          if (targetPackage && targetPackage !== kind.name && !isPublicPackageFacade(root, resolved.path)) {
            addFinding(findings, parsed, imported.node, 'CROSS_PACKAGE_PRIVATE_IMPORT', imported.value);
          } else if (within(root, resolved.path) && !targetPackage && !isAppSource(root, resolved.path)) {
            addFinding(findings, parsed, imported.node, 'PACKAGE_IMPORT_OUTSIDE_BOUNDARY', imported.value);
          } else if (isAppSource(root, resolved.path)) {
            addFinding(findings, parsed, imported.node, 'PACKAGE_IMPORT_APP_SOURCE', imported.value);
          }
        }
      }
      checkGlobalReferences(root, parsed, parsed, findings);
    }

    // Follow the statically resolvable app entry graph. If the app has no known entry file yet,
    // report that graph verification is unavailable instead of inferring it from all source files.
    const entries = paths.filter(path => {
      if (sourceKind(relative(root, path))?.kind !== 'app') return false;
      return /(?:^|\/)(?:main|index)\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs)$/.test(posix(path));
    });
    const graphChecked = entries.length > 0;
    if (!graphChecked) findings.push({ file: resolve(root, 'apps/web/src'), line: 1, code: 'CORE_GRAPH_NOT_CHECKED', detail: 'no main/index source entry found' });
    const visited = new Set();
    function visit(path) {
      if (visited.has(path)) return;
      visited.add(path);
      const source = astByPath.get(path);
      if (!source) return;
      for (const imported of moduleSpecifiers(source)) {
        if (imported.value === undefined) continue;
        const resolved = resolveLocalModule(root, path, imported.value, sourceSet);
        if (resolved.external && (isOptionalPackagePath(imported.value) || isOptionalPackagePath(resolved.cleaned ?? ''))) {
          addFinding(findings, source, imported.node, 'CORE_GRAPH_FORBIDDEN_MODULE', resolved.cleaned ?? imported.value);
        }
        if (resolved.path && !resolved.external && !resolved.escaped && isAdvancedOrServerPath(root, resolved.path)) {
          addFinding(findings, source, imported.node, 'CORE_GRAPH_FORBIDDEN_MODULE', posix(relative(root, resolved.path)));
        }
        if (resolved.path && !resolved.external && !resolved.escaped && astByPath.has(resolved.path)) visit(resolved.path);
      }
    }
    for (const entry of entries) visit(entry);
    return {
      findings: findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.code.localeCompare(b.code) || a.detail.localeCompare(b.detail)),
      sourceCount: paths.length,
      graphChecked,
      graphModules: graphChecked ? visited.size : 0,
    };
  } finally {
    api.close();
  }
}

if (isMain(import.meta.url)) {
  const root = resolve(process.argv[2] ?? process.cwd());
  const result = await inspectImportBoundaries(root);
  for (const finding of result.findings) {
    console.log(`${posix(relative(root, finding.file))}:${finding.line} ${finding.code}${finding.detail ? ` ${finding.detail}` : ''}`);
  }
  if (result.findings.length) {
    console.error(`Import boundary check found ${result.findings.length} finding(s) across ${result.sourceCount} production source files; core entry graph ${result.graphChecked ? `visited ${result.graphModules} module(s)` : 'not checked'}.`);
    process.exitCode = 1;
  } else {
    console.log(`PASS: ${result.sourceCount} production source files; core entry graph visited ${result.graphModules} module(s). Static boundary checks do not prove runtime isolation or complete the bundler graph.`);
  }
}
