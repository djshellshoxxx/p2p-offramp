// CI rules for .github/workflows, enforced without any dependency.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const workflow = (name) => parseYaml(read(`.github/workflows/${name}`));

// The YAML subset the workflows use. Anything outside it throws, so no construct can hide from a rule.
// Reject control chars (except LF/CR/HT) and all Unicode whitespace/format chars so JS regexes cannot
// disagree with YAML on indentation, blank lines, comments or token boundaries (e.g. U+00A0 NBSP).
const FORBIDDEN_YAML_CHAR = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u00a0\u1680\u2000-\u200f\u2028-\u202f\u205f\u2060\u3000\ufeff]/;
const trimAsciiSpaces = (s) => s.replace(/^ +| +$/g, '');

function parseYaml(source) {
  if (FORBIDDEN_YAML_CHAR.test(source)) throw new Error('UNSUPPORTED_YAML: forbidden whitespace or control character');
  if (/\r(?!\n)/.test(source)) throw new Error('UNSUPPORTED_YAML: bare carriage return');
  const lines = source.split(/\r?\n/);
  let at = 0;
  const fail = (why) => { throw new Error(`UNSUPPORTED_YAML line ${at + 1}: ${why}`); };
  const peek = () => {
    while (at < lines.length && /^ *(?:#.*)?$/.test(lines[at])) at++;
    if (at >= lines.length) return null;
    const [, space, text] = /^( *)(.*)$/.exec(lines[at]);
    if (text.startsWith('\t')) fail('tab indentation');
    return { indent: space.length, text };
  };
  const uncomment = (value) => {
    const quoted = /^('(?:[^']|'')*'|"[^"]*")([ ]+#.*)? *$/.exec(value);
    if (quoted) return quoted[1];
    if (value.includes('\t')) fail('tab character');
    return trimAsciiSpaces(value.replace(/(^| +)#.*$/, ''));
  };
  const scalar = (value) => {
    if (value.includes('\t')) fail('tab character');
    if (value.startsWith("'")) return (/^'((?:[^']|'')*)'$/.exec(value) ?? fail('quoted scalar'))[1].replaceAll("''", "'");
    if (value.startsWith('"')) return (/^"([^"\\]*)"$/.exec(value) ?? fail('quoted scalar'))[1];
    if (value.startsWith('[')) {
      const inner = (/^\[([^[\]{}]*)\]$/.exec(value) ?? fail('flow sequence'))[1];
      return inner.split(',').map(trimAsciiSpaces).filter(Boolean).map(scalar);
    }
    if (/^[&*!{}<>|%@`?]/.test(value) || /: |:$/.test(value)) fail('unsupported syntax');
    if (value === 'true' || value === 'false') return value === 'true';
    return /^\d+$/.test(value) ? Number(value) : value;
  };
  const literal = (indent, chomp) => {
    const body = [];
    for (let inner = 0; at < lines.length; at++) {
      const line = lines[at];
      if (/^ *$/.test(line)) { body.push(''); continue; }
      const [, leading, rest] = /^( *)(.*)$/.exec(line);
      if (rest.startsWith('\t') && leading.length <= indent) fail('tab indentation');
      const width = leading.length;
      if (width <= indent) break;
      inner ||= width;
      if (width < inner) fail('block scalar indentation');
      body.push(line.slice(inner));
    }
    while (body.at(-1) === '') body.pop();
    return body.join('\n') + (chomp === '|' ? '\n' : '');
  };
  const block = (indent) => {
    const sequence = peek().text.startsWith('- ');
    const out = sequence ? [] : {};
    let line;
    while ((line = peek()) && line.indent === indent) {
      if (sequence) {
        const rest = (/^- +(.*)$/.exec(line.text) ?? fail('sequence item'))[1];
        if (/^[A-Za-z0-9_.-]+:( |$)/.test(rest)) {
          const column = indent + line.text.length - rest.length;
          lines[at] = ' '.repeat(column) + rest;
          out.push(block(column));
        } else { out.push(scalar(uncomment(rest))); at++; }
        continue;
      }
      const [, key, rest = ''] = /^([A-Za-z0-9_.-]+):(?: +(.*))?$/.exec(line.text) ?? fail('mapping entry');
      if (key === '__proto__') fail('reserved key');
      if (Object.hasOwn(out, key)) fail(`duplicate key ${key}`);
      const value = uncomment(rest);
      at++;
      if (value === '|' || value === '|-') out[key] = literal(indent, value);
      else if (value !== '') out[key] = scalar(value);
      else {
        const next = peek();
        out[key] = next && next.indent > indent ? block(next.indent) : null;
      }
    }
    if (line && line.indent > indent) fail('indentation');
    return out;
  };
  const document = block(0);
  if (peek()) fail('trailing content');
  return document;
}

const RUNNER = 'ubuntu-26.04';
const NODE = '24.19.0';
const TRIGGERS = ['push', 'pull_request', 'schedule', 'workflow_dispatch'];
const FIRST_PARTY = /^actions\/[\w.-]+(\/[\w./-]+)?@[0-9a-f]{40}$/;
const DOCS_CHECK = /check:(docs|governance|specs)|spec_audit\.py/;
const MANUAL_MAIN = "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'";
// The only job allowed to hold write scopes. It may not be reachable from a push or a pull request.
const WRITE_JOBS = { 'openai-agents.yml/publish': ['contents', 'pull-requests'] };
// Owner directive: no workflow may be able to publish a site. No file or job is exempt.
const PUBLICATION_SCOPES = ['pages', 'id-token'];
const PUBLICATION_ACTION = /^actions\/(deploy-pages|upload-pages-artifact|configure-pages)[@/]/i;
const requestsPublication = (permissions) => permissions === 'write-all' || PUBLICATION_SCOPES.some((scope) => permissions?.[scope] === 'write');
// The one way a job may obtain a browser: the runner's own Chrome, failing the step when it is absent.
const CHROME_STEP = `p=/opt/google/chrome/chrome
test -x "$p" || { echo "::error::Preinstalled Google Chrome is missing at $p"; exit 1; }
"$p" --version
echo "chrome-path=$p" >> "$GITHUB_OUTPUT"
`;

function violations(file, doc) {
  const found = [];
  const report = (code, where = '') => found.push(where ? `${code} ${where}` : code);
  const triggers = typeof doc.on === 'string' ? { [doc.on]: null } : Array.isArray(doc.on) ? Object.fromEntries(doc.on.map((name) => [name, null])) : doc.on ?? {};
  const names = Object.keys(triggers);
  const manualOnly = names.length === 1 && names[0] === 'workflow_dispatch';
  for (const name of names) {
    if (!TRIGGERS.includes(name)) report('UNREVIEWED_TRIGGER', name);
    if (triggers[name]?.['paths-ignore']) report('PATHS_IGNORE', name);
  }
  if (JSON.stringify(doc.permissions) !== '{"contents":"read"}') report('TOP_PERMISSIONS');
  if (requestsPublication(doc.permissions)) report('PUBLICATION');
  let publishes = false;
  for (const [id, job] of Object.entries(doc.jobs)) {
    const timeout = job['timeout-minutes'];
    if (!Number.isInteger(timeout) || timeout < 1 || timeout >= 360) report('TIMEOUT', id);
    if (job['runs-on'] !== RUNNER) report('RUNNER', id);
    if ('continue-on-error' in job) report('CONTINUE_ON_ERROR', id);
    if ('uses' in job && !FIRST_PARTY.test(job.uses)) report('ACTION', id);
    if (requestsPublication(job.permissions) || PUBLICATION_ACTION.test(job.uses ?? '')) report('PUBLICATION', id);
    if ('permissions' in job) {
      const scopes = typeof job.permissions === 'object' && job.permissions ? Object.entries(job.permissions) : [['*', job.permissions]];
      const writes = scopes.filter(([, level]) => level !== 'read' && level !== 'none').map(([scope]) => scope);
      if (writes.length) {
        publishes = true;
        const allowed = WRITE_JOBS[`${file}/${id}`] ?? [];
        if (!writes.every((scope) => allowed.includes(scope))) report('WRITE_PERMISSION', id);
        if (!manualOnly && job.if !== MANUAL_MAIN) report('WRITE_NOT_MANUAL', id);
      }
    }
    const earlier = new Map();
    for (const [index, step] of (job.steps ?? []).entries()) {
      const where = `${id}/${index}`;
      if ('continue-on-error' in step) report('CONTINUE_ON_ERROR', where);
      const uses = step.uses ?? '';
      if ('uses' in step && !FIRST_PARTY.test(uses)) report('ACTION', where);
      if (PUBLICATION_ACTION.test(uses)) report('PUBLICATION', where);
      if (uses.startsWith('actions/checkout@') && step.with?.['persist-credentials'] !== false) report('CHECKOUT_CREDENTIALS', where);
      if (uses.startsWith('actions/setup-node@') && step.with?.['node-version'] !== NODE) report('NODE_PIN', where);
      if (uses.startsWith('actions/cache') && /(^|\/)(target|node_modules|dist[\w-]*)(\/|$)/m.test(step.with?.path ?? '')) report('CACHED_BUILD_TREE', where);
      for (const value of Object.values(step.env ?? {})) {
        for (const [, source] of String(value).matchAll(/steps\.([\w-]+)\.outputs/g)) if (!earlier.has(source)) report('MISSING_STEP_OUTPUT', where);
      }
      const browser = step.env?.P2P_CHROMIUM;
      if (browser !== undefined) {
        const source = earlier.get(/^\$\{\{ steps\.([\w-]+)\.outputs\.chrome-path \}\}$/.exec(browser)?.[1]);
        if (!source || 'if' in source || source.run !== CHROME_STEP) report('CHROME_NOT_CHECKED', where);
      }
      if (step.id) earlier.set(step.id, step);
      if (DOCS_CHECK.test(step.run ?? '') && names.some((name) => triggers[name]?.paths)) report('FILTERED_DOCS_CHECK', where);
    }
  }
  const concurrency = doc.concurrency;
  // A publication is never cancelled half way; every other push or pull request run yields to a newer one.
  if (publishes) { if (concurrency?.['cancel-in-progress'] !== false) report('PUBLISH_CANCELLABLE'); }
  else if (names.includes('push') || names.includes('pull_request')) {
    if (concurrency?.['cancel-in-progress'] !== true || !concurrency.group?.includes('${{ github.ref }}')) report('CANCEL_IN_PROGRESS');
  }
  return found;
}

const VALID = `name: Fixture
on:
  push:
    branches: [main]
  pull_request:
permissions:
  contents: read
concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  gate:
    runs-on: ubuntu-26.04
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # pinned
        with:
          persist-credentials: false
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020
        with:
          node-version: '24.19.0'
          cache: npm
      - uses: actions/cache/restore@0057852bfaa89a56745cba8c7296529d2fc39830
        with:
          path: |
            ~/.cargo/registry/cache
      - name: Use the preinstalled runner Chrome
        id: chrome
        run: |
${CHROME_STEP.trimEnd().replace(/^/gm, '          ')}
      - run: npm run test:browser
        env:
          P2P_CHROMIUM: \${{ steps.chrome.outputs.chrome-path }}
      - run: npm run check:docs
`;

const changed = (from, to) => {
  assert.ok(VALID.includes(from), `fixture lacks ${from}`);
  return parseYaml(VALID.replace(from, () => to));
};
const codes = (doc, file = 'fixture.yml') => [...new Set(violations(file, doc).map((entry) => entry.split(' ')[0]))];

test('the compliant fixture passes every rule', () => {
  assert.deepEqual(violations('fixture.yml', parseYaml(VALID)), []);
});

test('each rule rejects a workflow that breaks only that rule', () => {
  const cases = [
    ['TIMEOUT', '    timeout-minutes: 10\n', ''],
    ['TIMEOUT', 'timeout-minutes: 10', 'timeout-minutes: 360'],
    ['RUNNER', 'runs-on: ubuntu-26.04', 'runs-on: ubuntu-latest'],
    ['ACTION', 'actions/checkout@11d5960a326750d5838078e36cf38b85af677262', 'actions/checkout@v4'],
    ['ACTION', 'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020', 'browser-actions/setup-chrome@c785b87e244131f27c9f19c1a33e2ead956ab7ce'],
    ['ACTION', 'actions/checkout@11d5960a326750d5838078e36cf38b85af677262', './local-action'],
    ['TOP_PERMISSIONS', 'permissions:\n  contents: read\n', ''],
    ['TOP_PERMISSIONS', '  contents: read\n', '  contents: write\n'],
    ['TOP_PERMISSIONS', '  contents: read\n', '  contents: read\n  packages: read\n'],
    ['CHECKOUT_CREDENTIALS', 'persist-credentials: false', 'persist-credentials: true'],
    ['CHECKOUT_CREDENTIALS', '        with:\n          persist-credentials: false\n', ''],
    ['CHECKOUT_CREDENTIALS', 'persist-credentials: false', "persist-credentials: 'false'"],
    ['CANCEL_IN_PROGRESS', 'cancel-in-progress: true', 'cancel-in-progress: false'],
    ['CANCEL_IN_PROGRESS', '-${{ github.ref }}', ''],
    ['CONTINUE_ON_ERROR', '    timeout-minutes: 10\n', '    timeout-minutes: 10\n    continue-on-error: true\n'],
    ['CONTINUE_ON_ERROR', '      - run: npm run check:docs\n', '      - run: npm run check:docs\n        continue-on-error: false\n'],
    ['NODE_PIN', "node-version: '24.19.0'", "node-version: '24'"],
    ['CACHED_BUILD_TREE', '~/.cargo/registry/cache', 'contracts/solana/target'],
    ['CHROME_NOT_CHECKED', 'test -x "$p" ||', 'true ||'],
    ['CHROME_NOT_CHECKED', '        id: chrome\n', "        id: chrome\n        if: github.event_name == 'push'\n"],
    ['MISSING_STEP_OUTPUT', '      - run: npm run check:docs\n', '      - run: npm run check:docs\n        env:\n          X: ${{ steps.absent.outputs.path }}\n'],
    ['WRITE_PERMISSION', '    timeout-minutes: 10\n', '    timeout-minutes: 10\n    permissions:\n      contents: write\n'],
    ['UNREVIEWED_TRIGGER', '  pull_request:\n', '  pull_request:\n  pull_request_target:\n'],
    ['PATHS_IGNORE', '  pull_request:\n', "  pull_request:\n    paths-ignore:\n      - 'docs/**'\n"],
    ['FILTERED_DOCS_CHECK', '  pull_request:\n', "  pull_request:\n    paths:\n      - 'apps/**'\n"],
  ];
  for (const [code, from, to] of cases) assert.ok(codes(changed(from, to)).includes(code), `${code} for ${JSON.stringify(to || from)}`);
});

test('write scopes stay limited to the named manual publication jobs', () => {
  const job = (condition) => changed('    timeout-minutes: 10\n', `    timeout-minutes: 10\n${condition}    permissions:\n      contents: write\n`);
  assert.deepEqual(codes(job(''), 'openai-agents.yml'), ['WRITE_PERMISSION', 'WRITE_NOT_MANUAL', 'PUBLISH_CANCELLABLE']);
  const publish = (condition, cancel) => parseYaml(VALID.replace('  gate:\n', '  publish:\n').replace('cancel-in-progress: true', `cancel-in-progress: ${cancel}`)
    .replace('    timeout-minutes: 10\n', () => `    timeout-minutes: 10\n${condition}    permissions:\n      contents: write\n`));
  const manual = `    if: ${MANUAL_MAIN}\n`;
  assert.deepEqual(violations('openai-agents.yml', publish(manual, false)), []);
  assert.deepEqual(codes(publish(manual, true), 'openai-agents.yml'), ['PUBLISH_CANCELLABLE']);
  assert.deepEqual(codes(publish('', false), 'openai-agents.yml'), ['WRITE_NOT_MANUAL']);
  assert.deepEqual(codes(publish("    if: github.ref == 'refs/heads/main'\n", false), 'openai-agents.yml'), ['WRITE_NOT_MANUAL']);
});

test('no workflow may request a publication scope or use a Pages action, manual runs included', () => {
  const permit = (scopes) => ['    timeout-minutes: 10\n', `    timeout-minutes: 10\n    if: ${MANUAL_MAIN}\n    permissions:${scopes}\n`];
  const action = (name) => ['      - run: npm run check:docs\n', `      - run: npm run check:docs\n      - uses: ${name}@983d7736d9b0ae728b81ab479565c72886d7745b\n`];
  const cases = [
    permit('\n      pages: write'),
    permit('\n      id-token: write'),
    permit(' write-all'),
    ['  contents: read\n', '  contents: read\n  pages: write\n'],
    ['  contents: read\n', '  contents: read\n  id-token: write\n'],
    ['permissions:\n  contents: read\n', 'permissions: write-all\n'],
    action('actions/deploy-pages'),
    action('actions/upload-pages-artifact'),
    action('actions/configure-pages'),
    action('Actions/Deploy-Pages'),
    ['      - run: npm run check:docs\n', "      - run: npm run check:docs\n      - uses: 'actions/deploy-pages@v4'\n"],
    ['  gate:\n', '  call:\n    uses: actions/deploy-pages/.github/workflows/x.yml@983d7736d9b0ae728b81ab479565c72886d7745b\n    runs-on: ubuntu-26.04\n    timeout-minutes: 10\n  gate:\n'],
  ];
  // Every file name is refused, the previous Pages workflow and the one write-capable workflow included.
  for (const file of ['fixture.yml', 'pages-demo.yml', 'openai-agents.yml'])
    for (const [from, to] of cases) assert.ok(codes(changed(from, to), file).includes('PUBLICATION'), `${file}: ${JSON.stringify(to)}`);
  for (const [from, to] of [permit('\n      pages: read'), permit('\n      id-token: none'), permit(' read-all'), action('actions/upload-artifact')])
    assert.ok(!codes(changed(from, to)).includes('PUBLICATION'), JSON.stringify(to));
});

test('the Pages workflow only checks, on pull requests and on demand', () => {
  const doc = workflow('pages-demo.yml');
  assert.ok('pull_request' in doc.on && 'workflow_dispatch' in doc.on);
  assert.deepEqual(Object.keys(doc.jobs), ['pages-demo-checks']);
  const job = doc.jobs['pages-demo-checks'];
  assert.ok(!('if' in job) && !('needs' in job) && !('environment' in job) && !('permissions' in job));
  assert.ok(job.steps.every((step) => !('if' in step)), 'no check may be conditional');
  const commands = job.steps.map((step) => step.run ?? '').join('\n');
  for (const command of [
    'npm run check:boundaries',
    'npm run test:build-policy',
    'npm run build:pages-demo',
    'npm run test:pages-demo:browser -- --artifact apps/web/dist-pages-demo',
    'node scripts/verify-web-artifact.mjs --pages-demo apps/web/dist-pages-demo "$RUNNER_TEMP/pages-demo-evidence.json"',
  ]) assert.ok(commands.split('\n').includes(command), command);
});

test('YAML outside the understood subset is refused rather than read loosely', () => {
  for (const source of [
    'jobs: &shared\n  a: 1', 'jobs: { a: 1 }', 'a: 1\na: 2', 'a:\n\tb: 1', 'a: one\n  two', 'a: >\n  folded',
    '"a": 1', 'a:\n- b', '---\na: 1', 'a: "x\\n"', 'jobs:\n  __proto__:\n    a: 1',
    // Unicode whitespace & control-char parser-differential mutations (e.g. NBSP hiding commands in run blocks)
    'a:\n\u00a0\u00a0b: 1', 'run: |\n  echo ok\n\u00a0\u00a0docker build fallback', '\ufeffname: x',
    'a: 1\u00a0# comment', 'a: 1\u2028b: 2', 'a: 1\u2029b: 2', 'a: 1\x0bb: 2', 'a: 1\x0cb: 2',
    'a: 1\rb: 2', 'a: 1\t# tab before comment', 'a: [1,\t2]', 'a: 1\u200b',
  ])
    assert.throws(() => parseYaml(source), /UNSUPPORTED_YAML/, JSON.stringify(source));
});

const workflows = readdirSync(new URL('.github/workflows/', root)).filter((name) => /\.ya?ml$/.test(name));

test('every committed workflow satisfies the CI rules and has unique name and concurrency group', () => {
  assert.ok(workflows.includes('vault-foundation.yml') && workflows.includes('devcontainer.yml'), 'workflows not found');
  const parsed = workflows.map((name) => [name, workflow(name)]);
  assert.deepEqual(parsed.flatMap(([name, doc]) => violations(name, doc).map((entry) => `${name}: ${entry}`)), []);
  const seenNames = new Map(), seenGroups = new Map();
  for (const [file, doc] of parsed) {
    assert.equal(typeof doc.name, 'string', `${file}: workflow name must be a string`);
    assert.ok(doc.name.trim().length > 0, `${file}: workflow name must be non-empty`);
    assert.ok(!seenNames.has(doc.name), `duplicate workflow name ${JSON.stringify(doc.name)} in ${file} and ${seenNames.get(doc.name)}`);
    seenNames.set(doc.name, file);
    const group = doc.concurrency?.group;
    if (typeof group === 'string' && !group.includes('${{ github.workflow }}')) {
      assert.ok(!seenGroups.has(group), `duplicate literal concurrency group ${JSON.stringify(group)} in ${file} and ${seenGroups.get(group)}`);
      seenGroups.set(group, file);
    }
  }
});

test('the container build cannot be skipped and still report success', () => {
  const doc = workflow('devcontainer.yml'), job = doc.jobs.devcontainer;
  assert.deepEqual(doc.on.push, { branches: ['main'] });
  assert.ok(!('if' in job) && !('needs' in job));
  const build = job.steps.find((step) => /^docker build /.test(step.run ?? ''));
  assert.ok(build && !('if' in build), 'the image build step must run unconditionally');
  // A build that swallows its own failure, or a qualification step that is switched off, would still report success.
  assert.equal(build.run, 'docker build --progress=plain -f .devcontainer/Dockerfile -t p2p-offramp-lab:ci .devcontainer');
  assert.ok(doc.on.pull_request && 'workflow_dispatch' in doc.on, 'pull requests and manual runs must still build the container');
  const conditional = job.steps.filter((step) => 'if' in step).map((step) => [step.name, step.if]);
  assert.deepEqual(conditional, [
    ['Emit bounded foundation lab failure summary', "failure() && steps.lab-run.outputs.work_dir != ''"],
    ['Clean up isolated lab workspace', "always() && steps.lab-run.outputs.work_dir != ''"],
  ], 'only the failure summary and the cleanup may be conditional');
  assert.deepEqual(job.steps.map((step) => step.name), [
    'Checkout repository', 'Build devcontainer image', 'Verify non-root container environment and pinned toolchain',
    'Run foundation lab inside devcontainer', 'Verify generated foundation lab evidence',
    'Emit bounded foundation lab failure summary', 'Clean up isolated lab workspace',
  ]);
});

// The assertions above name the intent. They cannot list every way to switch a step off (a swallowed exit status, a
// replaced body, another shell, a default, a narrowed trigger), so the whole parsed workflow is pinned as well: triggers
// with their filters, defaults, permissions, concurrency and every key of every step. A reviewed change to
// devcontainer.yml updates this digest in the same commit, which makes the change visible to the reviewer of this test.
const canonical = (value) => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value;
const digest = (value) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const QUALIFICATION_WORKFLOW_SHA256 = 'aec3b6d2499e964f45168b9a3e980f1444f2f3995409876be604560356cef132';

test('the container qualification workflow is pinned as a whole', () => {
  const doc = workflow('devcontainer.yml'), job = doc.jobs.devcontainer;
  assert.deepEqual(Object.keys(doc).sort(), ['concurrency', 'jobs', 'name', 'on', 'permissions'], 'no workflow-level defaults or env');
  assert.deepEqual(Object.keys(doc.jobs), ['devcontainer'], 'one job');
  assert.deepEqual(Object.keys(doc.on.pull_request), ['paths'], 'pull requests are filtered by path only, never by branch or activity type');
  assert.ok(!('defaults' in job) && !('continue-on-error' in job) && !('strategy' in job));
  for (const step of job.steps) assert.ok(!('shell' in step) && !('continue-on-error' in step), `${step.name}: no shell override and no tolerated failure`);
  assert.equal(digest(doc), QUALIFICATION_WORKFLOW_SHA256,
    'devcontainer.yml changed: check that no trigger, default, shell or step body weakens the qualification, then update the pin');
});

test('the digest ignores key order and comments but not content', () => {
  const base = parseYaml('a:\n  b: 1\n  c: [x, y]\nd: one');
  assert.equal(digest(parseYaml('# note\nd: one\na:\n  c: [x, y]\n  b: 1')), digest(base));
  for (const other of ['a:\n  b: 1\n  c: [y, x]\nd: one', 'a:\n  b: 2\n  c: [x, y]\nd: one', 'a:\n  b: 1\n  c: [x, y]\nd: one\ne: 1', 'a:\n  b: 1\n  c: [x, y]\nd: "one "'])
    assert.notEqual(digest(parseYaml(other)), digest(base), JSON.stringify(other));
});

test('the pinned Node release is the devcontainer release', () => {
  assert.ok(read('scripts/lab/recipe.mjs').includes(`export const NODE_VERSION = 'v${NODE}';`));
});

test('the documentation job runs this policy unconditionally', () => {
  assert.equal(JSON.parse(read('package.json')).scripts['test:workflow-policy'], 'node --test scripts/tests/workflow-policy.test.mjs');
  const job = workflow('vault-foundation.yml').jobs['docs-tooling'];
  assert.ok(!('if' in job));
  assert.ok(job.steps.some((step) => step.run === 'npm run test:workflow-policy' && !('if' in step)));
});

// The Solana gate is three jobs around one program build, plus a `program` job that reports for all of them.
const SOLANA_PARTS = ['program-build', 'program-client', 'program-browser'];
// Every gate, the job that owns it and a pattern for its command. Each must run exactly once in the whole workflow.
const SOLANA_GATES = [
  ['program-build', /node contracts\/solana\/vectors\/derive\.mjs --check\nnode --test contracts\/solana\/vectors\/derive\.test\.mjs/],
  ['program-build', /^cargo fmt --check$/],
  ['program-build', /^cargo build-sbf --manifest-path programs\/basic-escrow\/Cargo\.toml --features localnet --arch v3 -- --locked$/],
  ['program-client', /^node --import \.\/scripts\/test-support\/register-tsx\.mjs contracts\/solana\/localnet\/client-run\.mjs$/],
  ['program-browser', /^cargo clippy --locked --features localnet --all-targets -- -D warnings$/],
  ['program-browser', /^cargo test --locked --features localnet$/],
  ['program-browser', /anchor idl build [^\n]*\ndiff -u idl\/basic_escrow\.json/],
  ['program-browser', /^npm run test:solana:browser$/],
];
const PROGRAM_SO = 'contracts/solana/target/deploy/basic_escrow.so';

function checkSolanaWorkflow(doc) {
  assert.deepEqual(Object.keys(doc.jobs).sort(), [...SOLANA_PARTS, 'program'].sort());
  assert.ok(!('defaults' in doc));
  const steps = (id) => doc.jobs[id].steps;
  const index = (id, pattern) => steps(id).findIndex((step) => pattern.test((step.run ?? '').trim()));
  for (const [owner, pattern] of SOLANA_GATES) {
    const hits = SOLANA_PARTS.flatMap((id) => steps(id).filter((step) => pattern.test((step.run ?? '').trim())).map((step) => [id, step]));
    assert.deepEqual(hits.map(([id]) => id), [owner], `gate ${pattern} runs exactly once, in ${owner}`);
    assert.ok(!('if' in hits[0][1]) && !('shell' in hits[0][1]), `gate ${pattern} cannot be switched off`);
  }
  for (const id of SOLANA_PARTS) {
    const job = doc.jobs[id];
    assert.ok(!('if' in job) && !('defaults' in job) && !('strategy' in job) && !('permissions' in job) && !('name' in job), id);
    assert.deepEqual(job.needs ?? [], id === 'program-build' ? [] : ['program-build'], `${id} needs`);
    const conditional = job.steps.filter((step) => 'if' in step).map((step) => step.name);
    assert.deepEqual(conditional, id === 'program-browser' ? ['Save dependency cache (push to main only)'] : [], `${id} conditional steps`);
  }
  // One build: its hash is taken in the build job, and each consumer checks the download before using it.
  const build = doc.jobs['program-build'];
  const hash = index('program-build', /sha256sum contracts\/solana\/target\/deploy\/basic_escrow\.so/);
  assert.ok(hash > index('program-build', /^cargo build-sbf/) && steps('program-build')[hash].id === 'program-hash');
  assert.deepEqual(build.outputs, { sha256: '${{ steps.program-hash.outputs.sha256 }}' });
  const upload = steps('program-build').findIndex((step) => /^actions\/upload-artifact@/.test(step.uses ?? ''));
  assert.ok(upload > hash);
  assert.deepEqual(steps('program-build')[upload].with, { name: 'basic-escrow-program', path: PROGRAM_SO, 'if-no-files-found': 'error', overwrite: true, 'retention-days': 1 });
  for (const [id, firstUse] of [['program-client', /client-run\.mjs/], ['program-browser', /^cargo clippy/]]) {
    const download = steps(id).findIndex((step) => /^actions\/download-artifact@/.test(step.uses ?? ''));
    const verify = index(id, /basic_escrow\.so" \| sha256sum -c$/);
    assert.ok(download >= 0 && verify === download + 1 && index(id, firstUse) > verify, `${id}: download ${download}, verify ${verify}`);
    assert.deepEqual(steps(id)[download].with, { name: 'basic-escrow-program', path: 'contracts/solana/target/deploy' });
    assert.deepEqual(steps(id)[verify].env, { PROGRAM_SHA256: '${{ needs.program-build.outputs.sha256 }}' });
    assert.equal(steps(id)[verify].run, `echo "$PROGRAM_SHA256  ${PROGRAM_SO}" | sha256sum -c`);
    assert.equal(index(id, /cargo build-sbf/), -1, `${id} does not rebuild the shared program`);
  }
  // Every part installs the same pinned tools.
  const install = SOLANA_PARTS.map((id) => steps(id).find((step) => step.name === 'Install pinned Agave and Anchor CLI'));
  assert.ok(install[0].run.includes('sha256sum -c'));
  for (const step of install) assert.deepEqual(step, install[0]);
  // The required check keeps its name, always runs, and succeeds only when every part did.
  const report = doc.jobs.program;
  assert.deepEqual(Object.keys(report).sort(), ['if', 'needs', 'runs-on', 'steps', 'timeout-minutes']);
  assert.equal(report.if, '${{ always() }}');
  assert.deepEqual(report.needs, SOLANA_PARTS);
  assert.equal(report.steps.length, 1);
  assert.deepEqual(Object.keys(report.steps[0]).sort(), ['env', 'name', 'run']);
  const names = report.needs.map((id) => `${id.toUpperCase().replaceAll('-', '_')}_RESULT`);
  assert.deepEqual(report.steps[0].env, Object.fromEntries(report.needs.map((id, at) => [names[at], `\${{ needs.${id}.result }}`])));
  assert.deepEqual(report.steps[0].run.trim().split('\n'), names.map((name) => `test "$${name}" = success`));
}

test('the Solana gate shares one verified program build and `program` fails unless every part succeeded', () => {
  checkSolanaWorkflow(workflow('solana-escrow.yml'));
  const mutations = [
    (jobs) => { delete jobs.program.if; },
    (jobs) => { jobs.program.needs.pop(); },
    (jobs) => { jobs.program.steps[0].run = 'true\n'; },
    (jobs) => { jobs['program-client'].if = "github.event_name == 'push'"; },
    (jobs) => { jobs['program-browser'].steps.at(-2).if = "github.event_name == 'push'"; },
    (jobs) => { jobs['program-client'].steps.pop(); },
    (jobs) => { jobs['program-build'].steps.push(structuredClone(jobs['program-client'].steps.at(-1))); },
    (jobs) => { jobs['program-client'].steps = jobs['program-client'].steps.filter((step) => !/sha256sum -c"?$/.test(step.run ?? '')); },
  ];
  for (const [at, mutate] of mutations.entries()) {
    const doc = workflow('solana-escrow.yml');
    mutate(doc.jobs);
    assert.throws(() => checkSolanaWorkflow(doc), assert.AssertionError, `mutation ${at}`);
  }
});

test('the Solana browser job releases finished gate output before the real-time browser gate', () => {
  const steps = workflow('solana-escrow.yml').jobs['program-browser'].steps;
  const find = (pattern) => steps.findIndex((step) => pattern.test(step.run ?? ''));
  const tests = find(/cargo test/), release = find(/^rm -rf /m), browser = find(/npm run test:solana:browser/);
  assert.ok(tests >= 0 && release > tests && browser > release, `tests ${tests}, release ${release}, browser ${browser}`);
  const client = workflow('solana-escrow.yml').jobs['program-client'].steps.find((step) => /client-run\.mjs/.test(step.run ?? ''));
  assert.match(client.env.SOLANA_LOCALNET_DIR, /\/contracts\/solana\/target\/client-localnet$/);
  assert.deepEqual(steps[release].run.trim().split('\n'), [
    'df -h "$GITHUB_WORKSPACE" /tmp',
    'rm -rf contracts/solana/target/client-localnet contracts/solana/target/debug',
    'df -h "$GITHUB_WORKSPACE" /tmp',
  ]);
  assert.deepEqual(Object.keys(steps[release]).sort(), ['name', 'run']);
});

test('the local trade job runs the two-party, two-tab and narrow-viewport journeys unconditionally, once', () => {
  const job = workflow('evm-escrow.yml').jobs['local-trade'];
  const runs = job.steps.filter((step) => step.run === 'npm run test:localnet:journeys:browser');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].if, undefined);
  assert.equal(runs[0]['continue-on-error'], undefined);
  const script = JSON.parse(read('package.json')).scripts['test:localnet:journeys:browser'];
  assert.deepEqual(script.split(' && '), ['two-party-complete-journey', 'two-tab-localnet-recovery', 'trading-narrow-viewport']
    .map((name) => `node scripts/test-${name}-browser.mjs`));
});

test('the local trade job runs the nonconforming-token harness unconditionally, once', () => {
  const job = workflow('evm-escrow.yml').jobs['local-trade'];
  const runs = job.steps.filter((step) => step.run === 'npm run test:localnet:erc20:nonconforming');
  assert.equal(runs.length, 1);
  assert.deepEqual(Object.keys(runs[0]), ['run']);
  assert.ok(!('if' in job) && !('needs' in job));
  assert.equal(JSON.parse(read('package.json')).scripts['test:localnet:erc20:nonconforming'],
    'node --import ./scripts/test-support/register-tsx.mjs scripts/test-localnet-erc20-nonconforming.mjs');
});
