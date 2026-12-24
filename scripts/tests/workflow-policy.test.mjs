// CI rules for .github/workflows, enforced without any dependency.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const workflow = (name) => parseYaml(read(`.github/workflows/${name}`));

// The YAML subset the workflows use. Anything outside it throws, so no construct can hide from a rule.
function parseYaml(source) {
  const lines = source.split(/\r?\n/);
  let at = 0;
  const fail = (why) => { throw new Error(`UNSUPPORTED_YAML line ${at + 1}: ${why}`); };
  const peek = () => {
    while (at < lines.length && /^\s*(#.*)?$/.test(lines[at])) at++;
    if (at >= lines.length) return null;
    const [, space, text] = /^( *)(.*)$/.exec(lines[at]);
    if (text.startsWith('\t')) fail('tab indentation');
    return { indent: space.length, text };
  };
  const uncomment = (value) => {
    const quoted = /^('(?:[^']|'')*'|"[^"]*")(\s+#.*)?\s*$/.exec(value);
    return quoted ? quoted[1] : value.replace(/(^|\s)#.*$/, '').trim();
  };
  const scalar = (value) => {
    if (value.startsWith("'")) return (/^'((?:[^']|'')*)'$/.exec(value) ?? fail('quoted scalar'))[1].replaceAll("''", "'");
    if (value.startsWith('"')) return (/^"([^"\\]*)"$/.exec(value) ?? fail('quoted scalar'))[1];
    if (value.startsWith('[')) {
      const inner = (/^\[([^[\]{}]*)\]$/.exec(value) ?? fail('flow sequence'))[1];
      return inner.split(',').map((item) => item.trim()).filter(Boolean).map(scalar);
    }
    if (/^[&*!{}<>|%@`?]/.test(value) || /: |:$/.test(value)) fail('unsupported syntax');
    if (value === 'true' || value === 'false') return value === 'true';
    return /^\d+$/.test(value) ? Number(value) : value;
  };
  const literal = (indent, chomp) => {
    const body = [];
    for (let inner = 0; at < lines.length; at++) {
      const line = lines[at], width = line.length - line.trimStart().length;
      if (line.trim() === '') { body.push(''); continue; }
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

test('the Solana job releases finished gate output between the two real-time gates', () => {
  const steps = workflow('solana-escrow.yml').jobs.program.steps;
  const find = (pattern) => steps.findIndex((step) => pattern.test(step.run ?? ''));
  const client = find(/client-run\.mjs/), release = find(/^rm -rf /m), browser = find(/npm run test:solana:browser/);
  assert.ok(client >= 0 && release > client && browser > release, `client ${client}, release ${release}, browser ${browser}`);
  assert.match(steps[client].env.SOLANA_LOCALNET_DIR, /\/contracts\/solana\/target\/client-localnet$/);
  assert.deepEqual(steps[release].run.trim().split('\n'), [
    'df -h "$GITHUB_WORKSPACE" /tmp',
    'rm -rf contracts/solana/target/client-localnet contracts/solana/target/debug',
    'df -h "$GITHUB_WORKSPACE" /tmp',
  ]);
  assert.deepEqual(Object.keys(steps[release]).sort(), ['name', 'run']);
});
