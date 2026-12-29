/**
 * C12-4 drift test. docs/engineering/capability-declaration.json is inert, descriptive data: nothing reads it at runtime
 * and it never feeds capabilitiesHash, signed terms or G14 negotiation. Every field is recomputed here from the source
 * tree. After a source change has been reviewed, regenerate and review the diff:
 *   CAPABILITY_DECLARATION_OUT=docs/engineering/capability-declaration.json \
 *     node --import ./scripts/test-support/register-tsx.mjs --test packages/governance/test/capability-declaration.test.mjs
 * A run with the variable set writes the file and then fails the comparison on purpose.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseSync, transformWithOxc } from 'vite';
import { assertModuleAdmitted, LOCALNET_WEBSOCKET_MODULE } from '../../../apps/web/scripts/static-build-plugin.mjs';
import { inspectApplicationSource } from '../../../apps/web/scripts/artifact-policy.mjs';
import { OPTIONAL_PACKAGE_NAMES } from '../../../scripts/lib/optional-packages.mjs';
import { isAllowedPackageEdge } from '../../../scripts/lib/package-layers.mjs';
import { RELEASE_ENABLED } from '../../domain/localnet.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DECLARATION = 'docs/engineering/capability-declaration.json';
const SOURCE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const NOT_SOURCE_DIRS = new Set(['test', 'tests', 'fixtures', 'node_modules', 'out', 'cache', 'artifacts', 'dist']);

const PROFILES = Object.freeze({
  default: { deliveries: ['meta', 'header'], localnet: false, solanaLocalnet: false },
  demo: { deliveries: ['demo', 'pages-demo'], localnet: false, solanaLocalnet: false },
  testnet: { deliveries: ['testnet'], localnet: false, solanaLocalnet: false },
  localnet: { deliveries: ['localnet'], localnet: true, solanaLocalnet: false },
  'solana-localnet': { deliveries: ['solana-localnet'], localnet: false, solanaLocalnet: true },
});

// Evidence tokens. A flag is the sorted list of those found; an empty list is "none found", not proof of absence.
const NETWORK_APIS = new Set(['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource', 'RTCPeerConnection', 'sendBeacon']);
const RPC_METHOD = /^(?:eth_(?!sign)[A-Za-z0-9_]+|get(?:AccountInfo|MultipleAccounts|SignatureStatuses|SignaturesForAddress|BlockHeight|Block|BlockTime|LatestBlockhash|GenesisHash|Slot|Balance|Transaction|MinimumBalanceForRentExemption|FeeForMessage|FirstAvailableBlock)|sendTransaction|simulateTransaction|isBlockhashValid)$/;
const SIGNING = new Set(['sign', 'signSchnorr', 'signEvent', 'signNostrEvent', 'signMessage', 'signTypedData', 'signTerms', 'signPeerAcceptance',
  'signIntent', 'signWithWallet', 'signTransaction', 'signAllTransactions', 'signAndSendTransaction', 'solana:signTransaction',
  'eth_sendTransaction', 'eth_sendRawTransaction', 'eth_signTypedData_v4', 'personal_sign']);
const STORAGE_APIS = new Set(['indexedDB', 'localStorage', 'sessionStorage', 'caches', 'getDirectory']);
const STORAGE_PORT = /(?:vault|store|journal)$/i;
const STORAGE_PORT_METHODS = new Set(['create', 'unlock', 'read', 'readPersisted', 'list', 'commit', 'put', 'write', 'add', 'compareAndSwap']);

const HEADER = Object.freeze({
  format: 'p2p-offramp/capability-declaration/v1',
  notice: 'Inert description of the source tree. Nothing reads it at runtime. It grants nothing, is not a G16 capability, never feeds capabilitiesHash or G14 negotiation, and is not a release, review or approval record.',
  definitions: {
    classification: 'optional = named in scripts/lib/optional-packages.mjs (excluded from every build); core = every other packages/ directory. core does not mean wired or released.',
    economicAuthority: 'Always false: nothing in this file confers authority over funds.',
    entrypoints: 'Source files at the package root. exports = sorted runtime export names (types are not listed).',
    admittedBy: 'Build profiles whose module admission and source token policy accept the entrypoint and its whole runtime import graph. Admission is permission only: it does not mean the profile bundles it. workerOnly lists profiles that accept it only in a Worker graph.',
    sourceAdmittedBy: 'Every non-test source file, with the build profiles whose module admission accepts that path by itself (dependencies and source tokens not considered); name:worker = in a Worker graph only; empty = no profile. A widened gate shows here even while a dependency still refuses the graph.',
    importedByApp: 'apps/web/src groups (app, demo, testnet, localnet, solana-localnet) whose runtime imports, starting from the page entry script, reach it. Empty = unwired. Reachability does not show that a feature is enabled or complete.',
    internalDeps: 'Other packages/ directories imported (types included) by non-test source. This is what exists, so a new edge needs review here; the allowed-edge policy belongs to the boundary checker.',
    flags: 'Tokens found in the package\'s own non-test source (internalDeps are not followed). network: browser network APIs and RPC method names passed to an injected port. signing: signing operation names. storage: browser storage APIs and vault, store or journal port calls. Empty = none found, not a proof of absence.',
    ownerDecisions: 'Derived from the package DECISIONS.json when present: BLOCKED_* values and approval fields that are false.',
  },
});

const rel = path => relative(ROOT, path).split(sep).join('/');
const sorted = values => [...new Set(values)].sort();

function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) return NOT_SOURCE_DIRS.has(entry.name) ? [] : sourceFiles(path);
    return SOURCE.test(entry.name) && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}
function walk(node, visit, parent) {
  if (Array.isArray(node)) { for (const item of node) walk(item, visit, parent); return; }
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'string') visit(node, parent);
  for (const value of Object.values(node)) if (value && typeof value === 'object') walk(value, visit, node);
}
function program(path, code) {
  const parsed = parseSync(path, code);
  assert.equal(parsed.errors.length, 0, `parse ${rel(path)}`);
  return parsed.program;
}
function specifiers(ast) {
  const out = [];
  walk(ast, node => {
    let value;
    if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ImportExpression', 'TSImportType'].includes(node.type)) value = node.source?.value;
    // `new URL('./x.worker.ts', import.meta.url)` is a module edge; directory and data URLs are not.
    else if (node.type === 'NewExpression' && node.callee.name === 'URL' && node.arguments[1]?.object?.type === 'MetaProperty' && SOURCE.test(node.arguments[0]?.value ?? '')) value = node.arguments[0].value;
    if (typeof value === 'string') out.push(value);
  });
  return out;
}
/** `typed` keeps type imports; `runtime` and `code` are the type-erased module a bundler would see. */
const modules = new Map();
async function load(path) {
  if (!modules.has(path)) {
    const text = readFileSync(path, 'utf8');
    const code = (await transformWithOxc(text, path)).code;
    const ast = program(`${path}.js`, code);
    modules.set(path, { text, ast, runtime: specifiers(ast), typed: specifiers(program(path, text)) });
  }
  return modules.get(path);
}
function resolveSpecifier(importer, specifier) {
  if (!specifier.startsWith('.')) {
    if (isBuiltin(specifier)) return { external: specifier };
    const parts = specifier.split('/');
    return { external: `node_modules/${parts.slice(0, specifier.startsWith('@') ? 2 : 1).join('/')}/index.js` };
  }
  const base = resolve(dirname(importer), specifier.split(/[?#]/)[0]);
  const found = [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, `${base}.tsx`, resolve(base, 'index.ts')].find(candidate => existsSync(candidate) && statSync(candidate).isFile());
  assert.ok(found, `unresolved ${specifier} from ${rel(importer)}`);
  return { path: found };
}
/** Runtime import closure. `follow(path)` = false stops at that module without including it. */
async function closure(entries, follow = () => true) {
  const files = new Set(), external = new Set(), queue = [...entries];
  while (queue.length) {
    const path = queue.pop();
    if (files.has(path) || !follow(path)) continue;
    files.add(path);
    if (!SOURCE.test(path)) continue;
    for (const specifier of (await load(path)).runtime) {
      const target = resolveSpecifier(path, specifier);
      if (target.external) external.add(target.external); else queue.push(target.path);
    }
  }
  return { files, external };
}

const APP = resolve(ROOT, 'apps/web/src');
const APP_GROUPS = ['demo', 'testnet', 'localnet', 'solana-localnet'];
const appGroup = path => {
  const name = relative(APP, path).split(sep)[0];
  return APP_GROUPS.includes(name) ? name : 'app';
};
/** Which apps/web/src groups reach each file, starting at the page's one entry script (lazy imports and Workers included). */
async function appReach() {
  const entry = resolve(APP, 'main.tsx'), reach = new Map();
  assert.match(readFileSync(resolve(ROOT, 'apps/web/index.html'), 'utf8'), /<script type="module" src="\.\/src\/main\.tsx">/);
  const wired = (await closure([entry])).files;
  for (const group of ['app', ...APP_GROUPS]) {
    // Shared shell modules are followed from any group; another group's directory never is.
    const follow = path => !path.startsWith(APP + sep) || [group, 'app'].includes(appGroup(path));
    const seeds = group === 'app' ? [entry] : [...wired].filter(path => path.startsWith(APP + sep) && appGroup(path) === group);
    for (const file of (await closure(seeds, follow)).files) {
      if (!reach.has(file)) reach.set(file, new Set());
      reach.get(file).add(group);
    }
  }
  return reach;
}

function refused(error) {
  if (/^(?:NON_CORE_MODULE|UNREVIEWED_DEPENDENCY|SOURCE_POLICY|QR_DECODER_MODULE)/.test(error.message)) return false;
  throw error;
}
/** The gate's decision on one path alone, so a refused dependency cannot hide a widened admission of the file itself. */
function pathProfiles(path) {
  const accepts = (profile, worker) => {
    try { assertModuleAdmitted(path, PROFILES[profile].localnet, PROFILES[profile].solanaLocalnet, worker); return true; }
    catch (error) { return refused(error); }
  };
  return Object.keys(PROFILES).flatMap(profile => accepts(profile, false) ? [profile] : accepts(profile, true) ? [`${profile}:worker`] : []).join(' ');
}
function admits(graph, profile, worker) {
  const { localnet, solanaLocalnet } = PROFILES[profile];
  try {
    for (const name of graph.external) assertModuleAdmitted(name, localnet, solanaLocalnet, worker);
    for (const file of graph.files) {
      const path = rel(file);
      assertModuleAdmitted(path, localnet, solanaLocalnet, worker);
      inspectApplicationSource(path, modules.get(file).text, {
        allowWebSocketConstructor: localnet && path === LOCALNET_WEBSOCKET_MODULE,
        allowFetch: solanaLocalnet && worker && path === 'apps/web/src/solana-localnet/rpc.ts',
      });
    }
    return true;
  } catch (error) {
    return refused(error);
  }
}

async function flags(files) {
  const network = [], signing = [], storage = [];
  for (const file of files) {
    walk((await load(file)).ast, node => {
      const token = node.type === 'Identifier' ? node.name : node.type === 'Literal' && typeof node.value === 'string' ? node.value : null;
      if (token !== null) {
        if (NETWORK_APIS.has(token) || RPC_METHOD.test(token)) network.push(token);
        if (SIGNING.has(token)) signing.push(token);
        if (STORAGE_APIS.has(token)) storage.push(token);
      }
      if (node.type === 'MemberExpression' && STORAGE_PORT_METHODS.has(node.property.name)) {
        const owner = node.object.type === 'MemberExpression' ? node.object.property.name : node.object.name;
        if (STORAGE_PORT.test(owner ?? '')) storage.push(`port:${node.property.name}`);
      }
    });
  }
  return { network: sorted(network), signing: sorted(signing), storage: sorted(storage) };
}

function ownerDecisions(path) {
  const found = [];
  const visit = (value, key) => {
    if (typeof value === 'string' && /^BLOCKED(?:_[A-Z]+)*$/.test(value)) found.push(value);
    else if (value === false && /Approved$/.test(key)) found.push(`${key}=false`);
    else if (value && typeof value === 'object') for (const [name, child] of Object.entries(value)) visit(child, name);
  };
  visit(JSON.parse(readFileSync(path, 'utf8')), '');
  return sorted(found);
}

async function derive() {
  const reach = await appReach();
  const reachedBy = files => sorted(files.flatMap(file => [...reach.get(file) ?? []]));
  const packages = [];
  for (const name of readdirSync(resolve(ROOT, 'packages'), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()) {
    const dir = resolve(ROOT, 'packages', name), files = sourceFiles(dir), entrypoints = {}, internalDeps = [];
    for (const file of files) {
      for (const specifier of (await load(file)).typed) {
        const target = resolveSpecifier(file, specifier).path;
        const other = target && /^packages\/([^/]+)\//.exec(rel(target))?.[1];
        if (other && other !== name) internalDeps.push(other);
      }
    }
    for (const file of files.filter(path => dirname(path) === dir).sort()) {
      const graph = await closure([file]), admittedBy = [], workerOnly = [];
      for (const profile of Object.keys(PROFILES)) {
        if (admits(graph, profile, false)) admittedBy.push(profile);
        else if (admits(graph, profile, true)) { admittedBy.push(profile); workerOnly.push(profile); }
      }
      entrypoints[rel(file)] = { exports: Object.keys(await import(pathToFileURL(file).href)).sort(), admittedBy, workerOnly, importedByApp: reachedBy([file]) };
    }
    const decisions = resolve(dir, 'DECISIONS.json');
    packages.push({
      name,
      classification: OPTIONAL_PACKAGE_NAMES.includes(name) ? 'optional' : 'core',
      economicAuthority: false,
      importedByApp: reachedBy(files),
      internalDeps: sorted(internalDeps),
      flags: await flags(files),
      ownerDecisions: existsSync(decisions) ? ownerDecisions(decisions) : [],
      entrypoints,
      sourceAdmittedBy: Object.fromEntries(files.map(rel).sort().map(path => [path, pathProfiles(path)])),
    });
  }
  return {
    ...HEADER,
    releaseEnabled: RELEASE_ENABLED,
    profiles: Object.fromEntries(Object.entries(PROFILES).map(([name, profile]) => [name, profile.deliveries])),
    packages,
  };
}

/** Paths that differ, so a failure says what was added, removed or widened. */
function differences(declared, derived, at = '') {
  if (Object.is(declared, derived)) return [];
  if (Array.isArray(declared) && Array.isArray(derived)) {
    if ([...declared, ...derived].every(item => item && typeof item === 'object' && typeof item.name === 'string')) {
      const byName = rows => Object.fromEntries(rows.map(row => [row.name, row]));
      const repeated = new Set(declared.map(row => row.name)).size !== declared.length;
      return [...repeated ? [`${at}: duplicate row`] : [], ...differences(byName(declared), byName(derived), at)];
    }
    if (JSON.stringify(declared) === JSON.stringify(derived)) return [];
    const added = derived.filter(item => !declared.includes(item)), removed = declared.filter(item => !derived.includes(item));
    return [`${at}: source adds ${JSON.stringify(added)}, source lacks ${JSON.stringify(removed)}${added.length || removed.length ? '' : ' (order or repetition differs)'}`];
  }
  if (declared && derived && typeof declared === 'object' && typeof derived === 'object') {
    return [...new Set([...Object.keys(declared), ...Object.keys(derived)])].flatMap(key => {
      const path = at ? `${at}.${key}` : key;
      if (!Object.hasOwn(declared, key)) return [`${path}: not declared`];
      if (!Object.hasOwn(derived, key)) return [`${path}: declared but not in source`];
      return differences(declared[key], derived[key], path);
    });
  }
  return [`${at}: declared ${JSON.stringify(declared)}, source ${JSON.stringify(derived)}`];
}

const derived = await derive();
if (process.env.CAPABILITY_DECLARATION_OUT) writeFileSync(resolve(ROOT, process.env.CAPABILITY_DECLARATION_OUT), `${JSON.stringify(derived, null, 2)}\n`);
const declared = () => JSON.parse(readFileSync(resolve(ROOT, DECLARATION), 'utf8'));
const row = (document, name) => document.packages.find(item => item.name === name);
const outsideLayers = document => document.packages.flatMap(item => item.internalDeps.filter(to => !isAllowedPackageEdge(item.name, to)).map(to => `${item.name} -> ${to}`));

test('the declaration matches the source tree; a difference needs review and an updated declaration', () => {
  // With the variable set the file was just rewritten from source, so comparing it proves nothing.
  assert.ok(!process.env.CAPABILITY_DECLARATION_OUT, 'regenerated: review the diff, then run again without CAPABILITY_DECLARATION_OUT');
  assert.deepEqual(differences(declared(), derived), []);
});

test('every packages/ directory has exactly one row, and no row grants economic authority', () => {
  const document = declared();
  const directories = readdirSync(resolve(ROOT, 'packages'), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  assert.deepEqual(document.packages.map(item => item.name), directories);
  assert.ok(document.packages.every(item => item.economicAuthority === false));
  assert.equal(document.releaseEnabled, 0);
});

// internalDeps records what exists; the boundary checker's table says what may exist. The rows also cover package-root
// files other than index and the listed side entries, which the checker does not scan.
test('every declared internal dependency is an edge the package layer table allows', () => {
  assert.deepEqual(outsideLayers(declared()), []);
  const document = structuredClone(declared());
  row(document, 'schemas').internalDeps.push('wallet');
  row(document, 'wallet').internalDeps.push('relay');
  assert.deepEqual(outsideLayers(document), ['schemas -> wallet', 'wallet -> relay']);
});

test('the declared build profiles cover every delivery that build.mjs accepts', () => {
  const list = /if \(!\[([^\]]+)\]\.includes\(delivery\)\) throw new Error\('UNSUPPORTED_BUILD_PROFILE'\)/.exec(readFileSync(resolve(ROOT, 'apps/web/scripts/build.mjs'), 'utf8'));
  assert.ok(list, 'build.mjs delivery list not found');
  assert.deepEqual(sorted(list[1].match(/[a-z-]+/g)), sorted(Object.values(declared().profiles).flat()));
});

// Independent expectations, so a mistake in the derivation above cannot silently rewrite the boundary.
test('localnet, worker-only and optional facades keep their expected admission', () => {
  const document = declared();
  const admission = (name, file) => row(document, name).entrypoints[`packages/${name}/${file}`];
  for (const name of ['wallet', 'domain', 'chain-evm']) assert.deepEqual(admission(name, 'localnet.ts').admittedBy, ['localnet'], name);
  assert.deepEqual(admission('chain-solana', 'localnet.ts').admittedBy, ['solana-localnet']);
  for (const file of ['favorites.ts', 'templates.ts']) {
    assert.deepEqual(admission('personalization', file).admittedBy, admission('personalization', file).workerOnly, file);
    assert.ok(admission('personalization', file).admittedBy.includes('default'), file);
  }
  assert.deepEqual(admission('personalization', 'index.ts').admittedBy, []);
  for (const name of OPTIONAL_PACKAGE_NAMES) {
    assert.deepEqual(admission(name, 'index.ts').admittedBy, [], name);
    assert.deepEqual(row(document, name).importedByApp, [], name);
  }
  for (const name of ['chain-evm', 'relay', 'exchange']) assert.deepEqual(row(document, name).importedByApp, ['localnet'], name);
  assert.deepEqual(row(document, 'chain-solana').importedByApp, ['solana-localnet']);
  const pathAdmissions = name => sorted(Object.values(row(document, name).sourceAdmittedBy));
  for (const name of ['chain-evm', 'relay', 'exchange']) assert.deepEqual(pathAdmissions(name), ['localnet'], name);
  assert.deepEqual(pathAdmissions('chain-solana'), ['solana-localnet']);
  for (const name of OPTIONAL_PACKAGE_NAMES) assert.deepEqual(pathAdmissions(name), [''], name);
});

test('wallet/localnet exposes and imports nothing from the test-only evm-execution module', async () => {
  const executionNames = Object.keys(await import('../../wallet/src/evm-execution.ts'));
  assert.ok(executionNames.length > 0);
  const facade = row(declared(), 'wallet').entrypoints['packages/wallet/localnet.ts'];
  assert.deepEqual(facade.exports.filter(name => executionNames.includes(name)), []);
  const graph = await closure([resolve(ROOT, 'packages/wallet/localnet.ts')]);
  assert.ok(![...graph.files].some(file => rel(file) === 'packages/wallet/src/evm-execution.ts'));
});

test('a tampered declaration is reported at the tampered path', () => {
  const facade = 'packages/wallet/localnet.ts';
  const cases = [
    ['added export', document => row(document, 'wallet').entrypoints[facade].exports.push('sendNow'), /packages\.wallet\.entrypoints\.packages\/wallet\/localnet\.ts\.exports:.*sendNow/],
    ['removed export', document => row(document, 'wallet').entrypoints[facade].exports.pop(), /wallet.*\.exports: source adds \[".+"\]/],
    ['widened admission', document => row(document, 'wallet').entrypoints[facade].admittedBy.unshift('default'), /wallet.*\.admittedBy:.*default/],
    ['widened source admission', document => { row(document, 'exchange').sourceAdmittedBy['packages/exchange/src/exchange.ts'] = 'default localnet'; }, /exchange\.sourceAdmittedBy\..*exchange\.ts: declared "default localnet", source "localnet"/],
    ['missing entrypoint', document => delete row(document, 'wallet').entrypoints[facade], /wallet.*localnet\.ts: not declared/],
    ['new internal edge', document => row(document, 'schemas').internalDeps.push('wallet'), /packages\.schemas\.internalDeps:.*wallet/],
    ['cleared signing flag', document => { row(document, 'wallet').flags.signing = []; }, /packages\.wallet\.flags\.signing:/],
    ['claimed authority', document => { row(document, 'arbitration').economicAuthority = true; }, /packages\.arbitration\.economicAuthority:/],
    ['missing package', document => { document.packages = document.packages.filter(item => item.name !== 'qr'); }, /packages\.qr: not declared/],
    ['extra package', document => document.packages.push({ ...row(document, 'qr'), name: 'zz-none' }), /packages\.zz-none: declared but not in source/],
    ['duplicate row', document => document.packages.push(row(document, 'qr')), /packages: duplicate row/],
    ['release switched on', document => { document.releaseEnabled = 1; }, /releaseEnabled:/],
  ];
  for (const [label, tamper, expected] of cases) {
    const document = structuredClone(derived);
    tamper(document);
    assert.match(differences(document, derived).join('\n'), expected, label);
  }
});

test('the declaration stays inert: no product source or build script refers to it', () => {
  const roots = ['packages', 'apps/web/src', 'apps/web/scripts', 'scripts'];
  const readers = roots.flatMap(root => sourceFiles(resolve(ROOT, root))).filter(file => readFileSync(file, 'utf8').includes('capability-declaration'));
  assert.deepEqual(readers.map(rel), []);
});
