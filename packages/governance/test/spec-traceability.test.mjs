/**
 * C12-6 drift test for docs/engineering/spec-traceability.json, inert data that nothing reads at runtime. Row ids and
 * spec paths come from the DEVELOPMENT_ROADMAP.md table, listed files must exist and be linked by an import or a path
 * reference, and unreachedSource and localOnlySource are recomputed from the page entry script. status and residual are
 * judgements; the test only bounds them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync, transformWithOxc } from 'vite';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DOCUMENT = 'docs/engineering/spec-traceability.json';
const SOURCE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_FILE = /\.test\.mjs$/;
const STATUSES = ['implemented', 'partial', 'missing', 'out-of-scope'];
// 'implemented' and 'out-of-scope' close a spec; using either needs a reviewed change to this list.
const ASSIGNABLE = ['partial', 'missing'];
const LOCAL_APP = /^apps\/web\/src\/(?:solana-)?localnet\//;
const CLAIMS = /\b(?:approved|audited|certified|accepted|production[- ]ready|release[- ]ready|fully implemented|independently reviewed|passed review)\b/i;
const rel = path => relative(ROOT, path).split(sep).join('/');

const roadmap = [...readFileSync(resolve(ROOT, 'DEVELOPMENT_ROADMAP.md'), 'utf8')
  .matchAll(/^\| (G\d\d) \| \d+ \| \[([^\]]+)\]\(([^)]+)\) \|/gm)].map(([, id, label, link]) => ({ id, label, link }));

const cache = new Map();
async function imports(path) {
  if (!cache.has(path)) {
    const out = [];
    const visit = node => {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== 'object') return;
      let value;
      if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ImportExpression'].includes(node.type)) value = node.source?.value;
      else if (node.type === 'NewExpression' && node.callee.name === 'URL' && node.arguments[1]?.object?.type === 'MetaProperty') value = node.arguments[0]?.value;
      if (typeof value === 'string' && value.startsWith('.')) {
        const base = resolve(dirname(path), value.split(/[?#]/)[0]);
        const found = [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, `${base}.tsx`].find(file => SOURCE.test(file) && existsSync(file) && statSync(file).isFile());
        if (found) out.push(found);
      }
      for (const child of Object.values(node)) if (child && typeof child === 'object') visit(child);
    };
    const code = (await transformWithOxc(readFileSync(path, 'utf8'), path)).code;
    visit(parseSync(`${path}.js`, code).program);
    cache.set(path, out);
  }
  return cache.get(path);
}
async function closure(entry, follow = () => true) {
  const files = new Set(), queue = [entry];
  while (queue.length) {
    const path = queue.pop();
    if (files.has(path) || !follow(path)) continue;
    files.add(path);
    if (SOURCE.test(path)) queue.push(...await imports(path));
  }
  return files;
}

/** Everything a runtime import from the page's one entry script can load, lazy imports and Workers included. */
const reach = new Set([...await closure(resolve(ROOT, 'apps/web/src/main.tsx'))].map(rel));
/** The same without entering a local profile directory: a reached source missing here is wired in local profiles only. */
const sharedReach = new Set([...await closure(resolve(ROOT, 'apps/web/src/main.tsx'), path => !LOCAL_APP.test(rel(path)))].map(rel));

const isFile = path => typeof path === 'string' && !path.startsWith('/') && !path.split('/').includes('..') && existsSync(resolve(ROOT, path)) && statSync(resolve(ROOT, path)).isFile();
const list = value => Array.isArray(value) && value.every(item => typeof item === 'string') && JSON.stringify(value) === JSON.stringify([...new Set(value)].sort());

async function findings(document) {
  const out = [], rows = document.rows;
  const ids = rows.map(row => row.id), expected = roadmap.map(row => row.id);
  if (JSON.stringify(ids) !== JSON.stringify(expected)) {
    out.push(`ids: missing [${expected.filter(id => !ids.includes(id))}], unknown [${ids.filter(id => !expected.includes(id))}], or out of order`);
  }
  for (const row of rows) {
    const bad = detail => out.push(`${row.id}: ${detail}`);
    if (Object.keys(row).join() !== 'id,specPath,status,source,tests,unreachedSource,localOnlySource,residual') bad('fields');
    const spec = roadmap.find(item => item.id === row.id);
    if (spec && row.specPath !== spec.link) bad(`specPath differs from the roadmap: ${spec.link}`);
    if (!isFile(row.specPath)) bad(`spec file not found: ${row.specPath}`);
    if (!STATUSES.includes(row.status)) bad(`status ${row.status}`);
    else if (!ASSIGNABLE.includes(row.status)) bad(`status ${row.status} needs a reviewed change to this test`);
    if (typeof row.residual !== 'string' || !row.residual.trim()) bad('residual note required');
    else if (CLAIMS.test(row.residual)) bad(`residual makes an approval or review claim: ${CLAIMS.exec(row.residual)[0]}`);
    if (!list(row.source) || !list(row.tests)) { bad('source and tests must be sorted unique path lists'); continue; }
    const claimed = row.status === 'implemented' || row.status === 'partial';
    if (claimed && (!row.source.length || !row.tests.length)) bad('a claimed row needs source and tests');
    if (!claimed && (row.source.length || row.tests.length)) bad(`a ${row.status} row lists no source or tests`);
    for (const path of row.source) if (!isFile(path) || TEST_FILE.test(path) || /(?:^|\/)tests?\//.test(path)) bad(`source file not found or is a test: ${path}`);
    for (const path of row.tests) if (!isFile(path) || !TEST_FILE.test(path)) bad(`test file not found or not a test: ${path}`);
    const sources = row.source.filter(isFile), reached = new Set();
    for (const path of row.tests.filter(isFile)) {
      const files = new Set([...await closure(resolve(ROOT, path))].map(rel)), text = readFileSync(resolve(ROOT, path), 'utf8');
      const linked = sources.filter(source => files.has(source) || text.includes(source));
      if (!linked.length) bad(`test does not import or name any listed source: ${path}`);
      for (const source of linked) reached.add(source);
    }
    for (const source of sources) if (!reached.has(source)) bad(`no listed test imports or names ${source}`);
    const unreached = sources.filter(source => !reach.has(source));
    if (JSON.stringify(row.unreachedSource) !== JSON.stringify(unreached)) bad(`unreachedSource is ${JSON.stringify(unreached)} in source`);
    const localOnly = sources.filter(source => reach.has(source) && !sharedReach.has(source));
    if (JSON.stringify(row.localOnlySource) !== JSON.stringify(localOnly)) bad(`localOnlySource is ${JSON.stringify(localOnly)} in source`);
    if (localOnly.length && localOnly.length === sources.length - unreached.length && !/\blocal profiles? only\b/i.test(row.residual)) {
      bad('every wired source is local only; the residual must say "local profiles only"');
    }
  }
  return out;
}

const read = () => JSON.parse(readFileSync(resolve(ROOT, DOCUMENT), 'utf8'));

test('the roadmap table parses to G01 through G34 with matching link text', () => {
  assert.deepEqual(roadmap.map(row => row.id), Array.from({ length: 34 }, (_, index) => `G${String(index + 1).padStart(2, '0')}`));
  for (const row of roadmap) assert.equal(row.label, row.link, row.id);
});

test('every row resolves to its spec and, where claimed, to linked code and tests', async () => {
  const document = read();
  assert.equal(document.format, 'p2p-offramp/spec-traceability/v1');
  assert.equal(document.releaseEnabled, 0);
  assert.deepEqual(await findings(document), []);
});

test('missing, renamed, unlinked or overstated rows are reported', async () => {
  const at = (document, id) => document.rows.find(row => row.id === id);
  const cases = [
    ['dropped row', document => document.rows.splice(4, 1), /ids: missing \[G05\]/],
    ['extra row', document => document.rows.push({ ...at(document, 'G34'), id: 'G35' }), /ids: .*unknown \[G35\]/],
    ['renamed spec', document => { at(document, 'G02').specPath = at(document, 'G02').specPath.replace('.md', '-v2.md'); }, /G02: specPath differs[\s\S]*G02: spec file not found/],
    ['renamed source', document => { at(document, 'G02').source[0] = 'packages/storage/src/gone.ts'; }, /G02: source file not found.*gone\.ts/],
    ['missing test file', document => { at(document, 'G02').tests[0] = 'packages/storage/test/gone.test.mjs'; }, /G02: test file not found.*gone\.test\.mjs/],
    ['path escape', document => { at(document, 'G02').source = ['../secrets.ts']; }, /G02: source file not found/],
    ['unrelated test', document => { at(document, 'G02').tests = ['packages/qr/test/base45.test.mjs']; }, /G02: test does not import or name any listed source[\s\S]*G02: no listed test/],
    ['claim without tests', document => { at(document, 'G02').tests = []; }, /G02: a claimed row needs source and tests/],
    ['missing row with code', document => { at(document, 'G02').status = 'missing'; }, /G02: a missing row lists no source or tests/],
    ['unknown status', document => { at(document, 'G02').status = 'done'; }, /G02: status done/],
    ['review claim', document => { at(document, 'G02').residual = 'Independently reviewed and approved.'; }, /G02: residual makes/],
    ['hidden local wiring', document => { at(document, 'G19').localOnlySource = []; }, /G19: localOnlySource is \["packages\/exchange/],
    ['unstated local wiring', document => { at(document, 'G20').residual = 'No delivery state.'; }, /G20: every wired source is local only/],
    ['promotion', document => { at(document, 'G02').status = 'implemented'; }, /G02: status implemented needs a reviewed change/],
    ['exclusion', document => Object.assign(at(document, 'G29'), { status: 'out-of-scope', source: [], tests: [], unreachedSource: [], localOnlySource: [] }), /G29: status out-of-scope needs a reviewed change/],
    ['claimed wiring', document => { at(document, 'G14').unreachedSource = []; }, /G14: unreachedSource is \["packages\/extensions/],
  ];
  for (const [label, tamper, expected] of cases) {
    const document = read();
    tamper(document);
    assert.match((await findings(document)).join('\n'), expected, label);
  }
});

test('the map stays inert: no product source or build script refers to it', () => {
  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (['test', 'tests', 'node_modules', 'out', 'cache', 'dist'].includes(entry.name)) return [];
    const path = resolve(dir, entry.name);
    return entry.isDirectory() ? walk(path) : SOURCE.test(entry.name) ? [path] : [];
  });
  const readers = ['packages', 'apps/web/src', 'apps/web/scripts', 'scripts'].flatMap(root => walk(resolve(ROOT, root)))
    .filter(file => readFileSync(file, 'utf8').includes('spec-traceability'));
  assert.deepEqual(readers.map(rel), []);
});
