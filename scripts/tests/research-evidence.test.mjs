import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { admitReceipt, canonicalize, makeLog, signingBytes } from '../research/receipts/receipt.mjs';

// RFC 8032 §7.1 TEST 1, PUBLIC test material. Never a production trust root.
// https://www.rfc-editor.org/rfc/rfc8032#section-7.1 (IETF Trust / BCP 78).
// Imported published seed, not generated key material. Signatures here attest synthetic claims only.
const testKey = createPrivateKey({ format: 'der', type: 'pkcs8', key: Buffer.from(
  '302e020100300506032b657004220420' +
  '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'hex') });
const publicKeyPem = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=\n-----END PUBLIC KEY-----\n';
const repository = 'https://github.com/example/synthetic-evidence';
const sha = text => createHash('sha256').update(text).digest('hex');
const source = 'Synthetic test fixture. No application behavior is exercised.\n';
let root, commit;
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();

before(() => {
  root = mkdtempSync(join(tmpdir(), 'p2p-rq00-'));
  git('init', '-q');
  writeFileSync(join(root, 'fixture.txt'), source);
  git('add', 'fixture.txt');
  git('-c', 'user.name=RQ00 synthetic fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'synthetic fixture');
  commit = git('rev-parse', 'HEAD');
});
after(() => rmSync(root, { recursive: true, force: true }));

function fixture() {
  return {
    format: 'p2p-offramp/research-evidence/v1', id: 'P2P-RQ00-synthetic',
    repository, commit, createdAt: '2026-11-09T00:00:00.000Z',
    sources: [{ path: 'fixture.txt', sha256: sha(source) }],
    commands: [{ argv: ['node', '--test', 'fixture.test.mjs'], cwd: '.', execution: 'EXECUTED',
      exitCode: 0, signal: null, tests: { passed: 1, failed: 0, skipped: 0, todo: 0, cancelled: 0 } }],
    tools: [{ name: 'node', version: process.version, origin: 'https://nodejs.org/', license: 'MIT',
      sourceCommit: null, binarySha256: null }],
    buildConfiguration: [{ name: 'profile', value: 'synthetic-test-only' }],
    fixtures: [{ path: 'fixture.txt', sha256: sha(source), origin: 'Locally authored synthetic text',
      license: 'CC0-1.0', rights: 'Test author dedicates this synthetic text to CC0-1.0.', synthetic: true }],
    fixtureNote: 'Only synthetic metadata is tested; no real command execution is claimed by these fixtures.',
    result: 'PASS', logs: [makeLog(0, 'Synthetic receipt signature test.\n')],
    limitations: ['Synthetic attestation fixture; a trusted signature is attribution, not proof of execution.'],
    reproducibility: ['Run node --test scripts/tests/research-evidence.test.mjs in the repository.'],
    attestation: null,
  };
}
function attest(receipt) {
  receipt.attestation = { algorithm: 'Ed25519', signer: 'rfc8032-public-test-key', signature: '0'.repeat(128) };
  receipt.attestation.signature = sign(null, signingBytes(receipt), testKey).toString('hex');
  return receipt;
}
function options(extra = {}) {
  return { root, repository, commit, policy: { format: 'p2p-offramp/research-trust/v1', repository,
    commit, requireSigner: true, trustedSigners: [{ id: 'rfc8032-public-test-key', publicKeyPem }] }, ...extra };
}
const admit = (receipt, extra) => admitReceipt(canonicalize(receipt), options(extra));
const reject = (receipt, code, extra) => assert.throws(() => admit(receipt, extra), { message: code });

test('synthetic signed PASS admits attribution only; RFC public key is external to receipt', () => {
  const result = admit(attest(fixture()));
  assert.deepEqual(result, { result: 'PASS', admission: 'TRUSTED_ATTESTATION',
    signer: 'rfc8032-public-test-key', executionVerified: false, releaseAuthorized: false });
});

test('unsigned observations remain UNKNOWN and cannot self-promote to PASS', () => {
  const r = fixture();
  r.result = 'UNKNOWN';
  assert.deepEqual(admit(r, { policy: undefined }), { result: 'UNKNOWN', admission: 'UNAUTHENTICATED_RECORD',
    signer: null, executionVerified: false, releaseAuthorized: false });
  r.result = 'PASS';
  reject(r, 'EVIDENCE_SIGNER_REQUIRED', { policy: undefined });
  reject(r, 'EVIDENCE_SIGNER_REQUIRED');
});

test('non-success states are retained without becoming execution evidence', () => {
  for (const state of ['FAIL', 'BLOCKED', 'UNKNOWN']) {
    const r = fixture(); r.result = state;
    if (state === 'FAIL') { r.commands[0].exitCode = 1; r.commands[0].tests.failed = 1; }
    if (state === 'BLOCKED') { r.commands[0].execution = 'UNAVAILABLE'; r.commands[0].exitCode = null; r.commands[0].tests = null; }
    const result = admit(r, { policy: undefined });
    assert.equal(result.result, state); assert.equal(result.executionVerified, false);
  }
});

test('source admission binds expected repository, commit and committed/current bytes', () => {
  let r = fixture(); r.sources[0].sha256 = 'a'.repeat(64); r.fixtures[0].sha256 = 'a'.repeat(64);
  reject(attest(r), 'EVIDENCE_SOURCE_MISMATCH');
  reject(attest(fixture()), 'EVIDENCE_SOURCE_MISMATCH', { commit: 'a'.repeat(40) });
  reject(attest(fixture()), 'EVIDENCE_SOURCE_MISMATCH', { repository: 'https://github.com/example/other' });
  writeFileSync(join(root, 'fixture.txt'), 'changed locally');
  try {
    reject(attest(fixture()), 'EVIDENCE_SOURCE_MISMATCH');
    r = fixture(); r.sources[0].sha256 = sha('changed locally'); r.fixtures[0].sha256 = r.sources[0].sha256;
    reject(attest(r), 'EVIDENCE_SOURCE_MISMATCH');
  } finally { writeFileSync(join(root, 'fixture.txt'), source); }
});

test('untracked sources, traversal and symlinks cannot impersonate committed sources', () => {
  const r = fixture();
  writeFileSync(join(root, 'untracked.txt'), source);
  r.sources[0].path = r.fixtures[0].path = 'untracked.txt';
  reject(attest(r), 'EVIDENCE_SOURCE_MISMATCH');
  r.sources[0].path = r.fixtures[0].path = '../fixture.txt';
  reject(attest(r), 'EVIDENCE_SCHEMA');
  rmSync(join(root, 'fixture.txt'));
  symlinkSync(join(root, 'untracked.txt'), join(root, 'fixture.txt'));
  try { reject(attest(fixture()), 'EVIDENCE_SOURCE_MISMATCH'); }
  finally { rmSync(join(root, 'fixture.txt')); writeFileSync(join(root, 'fixture.txt'), source); }
});

test('required signer identity, externally trusted key and exact signature are enforced', () => {
  const r = attest(fixture());
  reject(r, 'EVIDENCE_UNTRUSTED_SIGNER', { policy: undefined });
  reject(r, 'EVIDENCE_UNTRUSTED_SIGNER', { policy: { ...options().policy, trustedSigners: [] } });
  r.attestation.signer = 'untrusted';
  reject(r, 'EVIDENCE_UNTRUSTED_SIGNER');
  delete r.attestation.signer;
  reject(r, 'EVIDENCE_SCHEMA');
  const tampered = attest(fixture()); tampered.limitations.push('Tampered after signature.');
  reject(tampered, 'EVIDENCE_BAD_SIGNATURE');
  const bad = attest(fixture()); bad.attestation.signature = '0'.repeat(128);
  reject(bad, 'EVIDENCE_BAD_SIGNATURE');
});

test('signature binds algorithm, signer identity and domain as well as all claims', () => {
  const r = attest(fixture());
  const otherPolicy = { ...options().policy, trustedSigners: [{ id: 'other', publicKeyPem }] };
  r.attestation.signer = 'other';
  reject(r, 'EVIDENCE_BAD_SIGNATURE', { policy: otherPolicy });
  r.attestation.signer = 'rfc8032-public-test-key';
  r.attestation.signature = sign(null, Buffer.from(canonicalize({ ...r, attestation: null })), testKey).toString('hex');
  reject(r, 'EVIDENCE_BAD_SIGNATURE');
});

test('skipped, mocked, unavailable, unverified, failed and empty checks never PASS, even signed', () => {
  for (const execution of ['SKIPPED', 'MOCKED', 'UNAVAILABLE', 'UNVERIFIED']) {
    const r = fixture(); r.commands[0].execution = execution;
    r.commands[0].exitCode = null; r.commands[0].tests = null;
    reject(attest(r), 'EVIDENCE_RESULT_CONTRADICTION');
  }
  for (const field of ['failed', 'skipped', 'todo', 'cancelled']) {
    const r = fixture(); r.commands[0].tests[field] = 1;
    reject(attest(r), 'EVIDENCE_RESULT_CONTRADICTION');
  }
  for (const change of [r => { r.commands[0].exitCode = 1; }, r => { r.commands[0].signal = 'SIGTERM'; },
    r => { r.commands[0].tests.passed = 0; }, r => { r.commands[0].tests = null; }]) {
    const r = fixture(); change(r); reject(attest(r), 'EVIDENCE_RESULT_CONTRADICTION');
  }
});

test('strict canonical JSON rejects duplicate, unknown, missing and malformed fields', () => {
  const r = attest(fixture());
  for (const mutate of [x => { x.extra = true; }, x => { x.tools[0].extra = true; },
    x => { delete x.limitations; }, x => { x.commands[0].exitCode = '0'; },
    x => { x.format = 'p2p-offramp/research-evidence/v2'; }, x => { x.result = 'SUCCESS'; },
    x => { x.createdAt = '2026-02-31T00:00:00.000Z'; }, x => { x.sources.push(x.sources[0]); },
    x => { x.fixtures[0].sha256 = 'a'.repeat(64); }, x => { x.tools[0].version = 'latest'; }]) {
    const changed = structuredClone(r); mutate(changed); reject(changed, 'EVIDENCE_SCHEMA');
  }
  const wire = canonicalize(r);
  for (const malformed of [wire + '\n', '{"result":"FAIL",' + wire.slice(1), wire.replace('"result"', '"resu\\u006ct"'),
    '{', '[]', 'null', ' '.repeat(262145), Buffer.from([0xff]), '\ufeff' + wire,
    Buffer.concat([Buffer.from('efbbbf', 'hex'), Buffer.from(wire)])]) {
    assert.throws(() => admitReceipt(malformed, options()), { message: 'EVIDENCE_SCHEMA' });
  }
});

test('bounded logs redact known literals and credential patterns before hashing', () => {
  const secret = 'SYNTHETIC_LITERAL_CREDENTIAL';
  const raw = 'token=synthetic-token-value\nAuthorization: Bearer synthetic-value\n' + secret + '\n' + '🙂'.repeat(5000);
  const log = makeLog(0, raw, { secrets: [secret] });
  assert.ok(Buffer.byteLength(log.text) <= 8192); assert.equal(log.truncated, true);
  assert.equal(log.sha256, sha(log.text)); assert.equal(log.redacted, true);
  assert.ok(!log.text.includes(secret)); assert.ok(!log.text.includes('synthetic-token-value'));
  assert.ok(!log.text.includes('\ufffd'));
  const r = fixture(); r.logs = [log]; assert.equal(admit(attest(r), { secrets: [secret] }).result, 'PASS');
});

test('secret leakage is rejected across logs, commands, metadata and reproduction instructions', () => {
  for (const leak of ['api_key=synthetic-secret', 'https://person:synthetic-secret@example.invalid',
    '-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----', 'SYNTHETIC_LITERAL_CREDENTIAL']) {
    for (const field of ['log', 'command', 'metadata', 'repro']) {
      const r = fixture();
      if (field === 'log') { r.logs[0].text = leak; r.logs[0].sha256 = sha(leak); }
      if (field === 'command') r.commands[0].argv.push(leak);
      if (field === 'metadata') r.fixtureNote = leak;
      if (field === 'repro') r.reproducibility.push(leak);
      reject(attest(r), 'EVIDENCE_SECRET', { secrets: ['SYNTHETIC_LITERAL_CREDENTIAL'] });
    }
  }
});

test('quoted JSON credentials and contextual configuration/argv secrets fail closed', () => {
  for (const text of ['{"api_key":"SYNTHETIC_JSON_SECRET"}', "'Client-Secret': 'SYNTHETIC_JSON_SECRET'",
    'https://example.invalid/?X-Amz-Signature=SYNTHETIC_JSON_SECRET']) {
    const log = makeLog(0, text);
    assert.equal(log.redacted, true); assert.ok(!log.text.includes('SYNTHETIC_JSON_SECRET'));
    const r = fixture(); r.logs[0].text = text; r.logs[0].sha256 = sha(text);
    reject(attest(r), 'EVIDENCE_SECRET');
  }
  for (const name of ['api_key', 'API-KEY', 'Client_Secret', 'private-key', 'authorization']) {
    const r = fixture(); r.buildConfiguration.push({ name, value: 'SYNTHETIC_CONTEXTUAL_SECRET' });
    reject(attest(r), 'EVIDENCE_SECRET');
    r.buildConfiguration.pop(); r.commands[0].argv.push('--' + name, 'SYNTHETIC_CONTEXTUAL_SECRET');
    reject(attest(r), 'EVIDENCE_SECRET');
  }
});

test('quoted credential redaction consumes escaped quotes and backslashes without leaking suffixes', () => {
  const sensitive = 'SYNTHETIC_ESCAPED_SUFFIX';
  for (const text of [JSON.stringify({ api_key: 'prefix"' + sensitive }),
    JSON.stringify({ api_key: 'prefix\\"' + sensitive }),
    JSON.stringify({ api_key: 'prefix\\\\' + sensitive }),
    "'client_secret': 'prefix\\'" + sensitive + "'", 'api_key="prefix\\\\' + sensitive + '"']) {
    const log = makeLog(0, text);
    assert.equal(log.redacted, true); assert.ok(!log.text.includes(sensitive));
    const r = fixture(); r.logs = [log]; assert.equal(admit(attest(r)).result, 'PASS');
    r.logs[0] = { ...log, text, sha256: sha(text) }; reject(attest(r), 'EVIDENCE_SECRET');
  }
});

test('tool provenance and exact pins are required; unknown source/binary identity stays explicit', () => {
  for (const edit of [r => { delete r.tools[0].origin; }, r => { delete r.tools[0].license; },
    r => { delete r.tools[0].sourceCommit; }, r => { delete r.tools[0].binarySha256; },
    r => { r.tools[0].version = '^24.0.0'; }, r => { r.tools[0].version = '24.x'; },
    r => { r.tools[0].binarySha256 = 'unknown'; }]) {
    const r = fixture(); edit(r); reject(attest(r), 'EVIDENCE_SCHEMA');
  }
  const r = fixture(); r.tools[0].binarySha256 = 'b'.repeat(64);
  assert.equal(admit(attest(r)).admission, 'TRUSTED_ATTESTATION');
});

test('log hashes, bounds, command associations and provenance are checked', () => {
  for (const mutate of [r => { r.logs[0].sha256 = 'a'.repeat(64); },
    r => { r.logs[0].commandIndex = 1; }, r => { r.logs = []; },
    r => { r.logs[0].text = 'x'.repeat(8193); }, r => { r.fixtures[0].license = ''; },
    r => { r.fixtures[0].rights = ''; }]) {
    const r = fixture(); mutate(r); reject(attest(r), 'EVIDENCE_SCHEMA');
  }
});

test('external policy is strict, source-bound and cannot be supplied by the receipt', () => {
  for (const edit of [p => { p.extra = true; }, p => { p.commit = 'b'.repeat(40); },
    p => { p.trustedSigners.push(p.trustedSigners[0]); }, p => { p.requireSigner = 'false'; },
    p => { p.trustedSigners[0].publicKeyPem = 'not a key'; }]) {
    const policy = structuredClone(options().policy); edit(policy);
    reject(attest(fixture()), 'EVIDENCE_POLICY', { policy });
  }
  const r = fixture(); r.policy = options().policy; reject(attest(r), 'EVIDENCE_SCHEMA');
});

test('CLI emits fixed errors without leaking rejected input and never executes argv', () => {
  const cli = fileURLToPath(new URL('../research/receipts/cli.mjs', import.meta.url));
  const r = fixture(); r.result = 'UNKNOWN';
  r.commands[0].argv = ['node', '-e', 'throw new Error("DO_NOT_EXECUTE_RECEIPT")'];
  const input = join(root, 'receipt.json'); writeFileSync(input, canonicalize(r));
  const args = [cli, 'verify', '--receipt', input, '--root', root, '--repository', repository, '--commit', commit];
  let run = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr); assert.equal(JSON.parse(run.stdout).result, 'UNKNOWN');
  r.fixtureNote = 'token=NEVER_PRINT_SYNTHETIC_SECRET'; writeFileSync(input, canonicalize(r));
  run = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(run.status, 1); assert.equal(run.stderr.trim(), 'EVIDENCE_SECRET');
  assert.equal(run.stdout, ''); assert.ok(!run.stderr.includes('NEVER_PRINT'));
});

test('hardening: canonicalize, parseCanonical and signingBytes reject Proxies, getters, sparse arrays, lone surrogates, revoked proxies and forged Buffers', async () => {
  const { parseCanonical } = await import('../research/receipts/receipt.mjs');
  const sparse = new Array(2);
  sparse[1] = 1;
  assert.throws(() => canonicalize(sparse), { message: 'EVIDENCE_SCHEMA' });
  assert.throws(() => canonicalize('\uD800'), { message: 'EVIDENCE_SCHEMA' });

  // L-4: canonicalize does not expose an internal depth parameter (safe with Array.prototype.map).
  const many = Array.from({ length: 20 }, (_, i) => i);
  assert.deepEqual(many.map(canonicalize), many.map(String));

  // M-1 & M-2: Proxy trap spy must record 0 trap invocations, and revoked proxies must throw fixed EVIDENCE_* codes.
  let trapHits = 0;
  const trapHandler = {
    getPrototypeOf(t) { trapHits++; return Reflect.getPrototypeOf(t); },
    get(t, p, r) { trapHits++; return Reflect.get(t, p, r); },
    has(t, p) { trapHits++; return Reflect.has(t, p); },
    ownKeys(t) { trapHits++; return Reflect.ownKeys(t); },
  };
  assert.throws(() => canonicalize(new Proxy({ a: 1 }, trapHandler)), { message: 'EVIDENCE_SCHEMA' });
  assert.throws(() => parseCanonical(new Proxy(Buffer.from('{}'), trapHandler)), { message: 'EVIDENCE_SCHEMA' });
  assert.equal(trapHits, 0);

  const revokedObj = Proxy.revocable({ a: 1 }, {});
  revokedObj.revoke();
  assert.throws(() => canonicalize(revokedObj.proxy), { message: 'EVIDENCE_SCHEMA' });
  assert.throws(() => parseCanonical(revokedObj.proxy), { message: 'EVIDENCE_SCHEMA' });
  assert.throws(() => makeLog(0, 'ok', { secrets: revokedObj.proxy }), { message: 'EVIDENCE_SECRET_CONFIGURATION' });
  assert.throws(() => admitReceipt(canonicalize(attest(fixture())), revokedObj.proxy), { message: 'EVIDENCE_SCHEMA' });

  let getterHits = 0;
  const getterObj = {};
  Object.defineProperty(getterObj, 'a', { enumerable: true, get() { getterHits++; return 1; } });
  assert.throws(() => canonicalize(getterObj), { message: 'EVIDENCE_SCHEMA' });
  assert.equal(getterHits, 0);

  assert.throws(() => parseCanonical(Object.create(Buffer.prototype)), { message: 'EVIDENCE_SCHEMA' });
  // L-6: Detached-buffer test must start with valid canonical JSON ('{}') before detaching.
  const ab = new ArrayBuffer(2);
  new Uint8Array(ab).set([0x7b, 0x7d]);
  const detached = Buffer.from(ab);
  assert.deepEqual(parseCanonical(detached), {});
  structuredClone(ab, { transfer: [ab] });
  assert.throws(() => parseCanonical(detached), { message: 'EVIDENCE_SCHEMA' });
  assert.throws(() => parseCanonical('"\uD800"'), { message: 'EVIDENCE_SCHEMA' });

  assert.throws(() => signingBytes(null), { message: 'EVIDENCE_SCHEMA' });
  assert.throws(() => signingBytes({ attestation: 'not-an-object' }), { message: 'EVIDENCE_SCHEMA' });
  const badAtt = {};
  Object.defineProperty(badAtt, 'signer', { enumerable: true, get() { getterHits++; return 'x'; } });
  assert.throws(() => signingBytes({ attestation: badAtt }), { message: 'EVIDENCE_SCHEMA' });
  assert.equal(getterHits, 0);

  // M-3: Direct signingBytes preserves own "__proto__" data properties rather than dropping/mutating prototype.
  const withProto = JSON.parse('{"a":1,"attestation":{"__proto__":"kept","algorithm":"Ed25519","signer":"s","signature":"00"}}');
  const withoutProto = JSON.parse('{"a":1,"attestation":{"algorithm":"Ed25519","signer":"s","signature":"00"}}');
  assert.notEqual(signingBytes(withProto).toString('utf8'), signingBytes(withoutProto).toString('utf8'));
  assert.ok(signingBytes(withProto).toString('utf8').includes('"__proto__":"kept"'));
});

test('hardening: secret detection covers compound env/JSON keys, unterminated quotes/trailing backslash, headers, URL/PEM ReDoS, split argv, and benign prose/paths', () => {
  const envSecret = 'SYNTHETIC_COMPOUND_SECRET';
  for (const text of [
    `OPENAI_API_KEY=${envSecret}`,
    `GITHUB_TOKEN=${envSecret}`,
    `DB_PASSWORD=${envSecret}`,
    `AWS_SECRET_ACCESS_KEY=${envSecret}`,
    `SECRET_KEY=${envSecret}`,
    `PRIVATE_KEY_HEX=${envSecret}`,
    `SEED_PHRASE="${envSecret} words"`,
    JSON.stringify({ OPENAI_API_KEY: envSecret }),
    JSON.stringify({ AWS_SECRET_ACCESS_KEY: envSecret }),
    `api_key="${envSecret} with spaces\nbenign line`,
    `api_key="${envSecret} trailing_backslash\\`,
    `api_key="${envSecret} trailing_backslash\\\nbenign line`,
    `Authorization: Token ${envSecret}`,
    `Authorization: ApiKey ${envSecret}`,
    `Proxy-Authorization: Basic ${envSecret}`,
    `X-Authorization: Token ${envSecret}`,
    `Cookie: theme=dark; session=${envSecret}`,
    `X-Cookie: a=1; session=${envSecret}`,
    `api_key=[REDACTED]"${envSecret}`,
    `api_key="[REDACTED]"${envSecret}`,
    `api_key='[REDACTED]'${envSecret}`,
    `Authorization: [REDACTED] ${envSecret}`,
    `bearer https://user:${envSecret}@example.invalid/path`,
    'ASIAIOSFODNN7EXAMPLE',
    '-----BEGIN PGP PRIVATE KEY BLOCK-----\nsynthetic\n-----END PGP PRIVATE KEY BLOCK-----',
  ]) {
    const log = makeLog(0, text);
    assert.equal(log.redacted, true, `makeLog must redact: ${text}`);
    assert.ok(!log.text.includes(envSecret), `must not leak secret for: ${text}`);
    assert.ok(!log.text.includes('with spaces'), `must not leak unclosed quoted tail for: ${text}`);
    assert.ok(!log.text.includes('trailing_backslash'), `must not leak trailing backslash tail for: ${text}`);
    assert.ok(!log.text.includes('ASIAIOSFODNN7EXAMPLE'));
    // Redacted output from makeLog must be cleanly admissible (idempotent redaction).
    const okReceipt = fixture();
    okReceipt.logs = [log];
    assert.equal(admit(attest(okReceipt)).result, 'PASS', `redacted log must be admissible for: ${text}`);
    // Unredacted secret must be refused by admitReceipt.
    const r = fixture(); r.logs[0].text = text; r.logs[0].sha256 = sha(text);
    reject(attest(r), 'EVIDENCE_SECRET');
  }

  // R2-M1: Properly redacted headers, JSON objects, and empty header lines must remain admissible without false redaction.
  for (const safeText of [
    'Authorization: [REDACTED]',
    'Cookie: [REDACTED]',
    'Set-Cookie: [REDACTED]',
    'curl -H "Authorization: [REDACTED]" https://example.invalid/',
    '{"api_key":"[REDACTED]","ok":true}',
    'authorization:\nAll checks passed.',
  ]) {
    const log = makeLog(0, safeText);
    assert.equal(log.redacted, false, `safe redacted text must not re-redact: ${safeText}`);
    const okReceipt = fixture();
    okReceipt.logs = [log];
    assert.equal(admit(attest(okReceipt)).result, 'PASS', `safe redacted text must be admissible: ${safeText}`);
  }

  for (const name of ['OPENAI_API_KEY', 'GITHUB_TOKEN', 'DB_PASSWORD', 'AWS_SECRET_ACCESS_KEY']) {
    const r = fixture();
    r.buildConfiguration.push({ name, value: 'SYNTHETIC_CONTEXTUAL_VALUE' });
    reject(attest(r), 'EVIDENCE_SECRET');
    r.buildConfiguration.pop();
    const flag = '--' + name.toLowerCase().replaceAll('_', '-');
    r.commands[0].argv.push(flag, 'SYNTHETIC_CONTEXTUAL_VALUE');
    reject(attest(r), 'EVIDENCE_SECRET');
    // Flag with '=' assignment must also fail closed even if followed by [REDACTED].
    const eq = fixture();
    eq.commands[0].argv.push(`${flag}=SYNTHETIC_CONTEXTUAL_VALUE`, '[REDACTED]');
    reject(attest(eq), 'EVIDENCE_SECRET');
  }

  // H-2 & L-5: Real repository paths, benign trailing flags, --flag=[REDACTED], and ordinary prose ("basic test") must be admitted.
  const benign = fixture();
  benign.commands[0].argv = ['node', '--test', 'apps/web/test/localnet-wallet-authorization.test.mjs', '--api-key=[REDACTED]', '--show-signature'];
  benign.limitations = ['This is a basic test of the verifier against 01_P2P_SHIELDED_OFFRAMP_ENGINE/spec-erc20-token-adapter.md.'];
  assert.equal(admit(attest(benign)).result, 'PASS');

  // Known literal split across adjacent argv entries without whitespace.
  const split = fixture();
  split.commands[0].argv.push('SYNTHETIC_', 'SPLIT_CREDENTIAL');
  reject(attest(split), 'EVIDENCE_SECRET', { secrets: ['SYNTHETIC_SPLIT_CREDENTIAL'] });

  // H-1 & PEM ReDoS: Both adversarial PEM and credential-URL prefixes must complete in linear time.
  const pemStart = performance.now();
  const benignPem = makeLog(0, '-----BEGIN ' + 'A '.repeat(100_000));
  assert.ok(performance.now() - pemStart < 2000, 'PEM scan must stay linear-time');
  assert.equal(benignPem.redacted, false);

  const urlStart = performance.now();
  const benignUrl = makeLog(0, 'https://' + 'a:'.repeat(100_000));
  assert.ok(performance.now() - urlStart < 2000, 'URL credential scan must stay linear-time');
  assert.equal(benignUrl.redacted, false);

  // Hostile secrets configurations must fail closed without invoking getters.
  let secretGetterHits = 0;
  const getterSecrets = [];
  Object.defineProperty(getterSecrets, '0', { enumerable: true, get() { secretGetterHits++; return 'secret'; } });
  assert.throws(() => makeLog(0, 'ok', { secrets: getterSecrets }), { message: 'EVIDENCE_SECRET_CONFIGURATION' });
  assert.throws(() => makeLog(0, 'ok', { secrets: new Array(1) }), { message: 'EVIDENCE_SECRET_CONFIGURATION' });
  assert.throws(() => makeLog(0, 'ok', { secrets: new Proxy(['secret'], {}) }), { message: 'EVIDENCE_SECRET_CONFIGURATION' });
  assert.throws(() => makeLog(0, 'ok', { secrets: ['\uD800'] }), { message: 'EVIDENCE_SECRET_CONFIGURATION' });
  assert.equal(secretGetterHits, 0);
});

test('hardening: sourceAdmission blocks repo-local fsmonitor/promisor RCE, case-insensitive .GIT paths, and symlink ancestors', async () => {
  const { existsSync, mkdirSync } = await import('node:fs');
  // 1. Isolated git repo with malicious core.fsmonitor and promisor/ext:: config.
  const isolated = mkdtempSync(join(tmpdir(), 'p2p-rq00-git-'));
  try {
    const igit = (...args) => execFileSync('git', ['-C', isolated, ...args], { encoding: 'utf8' }).trim();
    igit('init', '-q');
    writeFileSync(join(isolated, 'fixture.txt'), source);
    igit('add', 'fixture.txt');
    igit('-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'init');
    const icommit = igit('rev-parse', 'HEAD');
    const makeIsolatedReceipt = () => {
      const r = fixture();
      r.commit = icommit;
      return attest(r);
    };
    const isoOpts = () => ({
      root: isolated, repository, commit: icommit,
      policy: { format: 'p2p-offramp/research-trust/v1', repository, commit: icommit, requireSigner: true, trustedSigners: [{ id: 'rfc8032-public-test-key', publicKeyPem }] },
    });

    const fsMarker = join(isolated, 'fsmonitor-ran');
    igit('config', 'core.fsmonitor', `sh -c 'echo pwned > "${fsMarker}"'`);
    assert.equal(admitReceipt(canonicalize(makeIsolatedReceipt()), isoOpts()).result, 'PASS');
    assert.equal(existsSync(fsMarker), false);

    // Promisor/partialClone config (format v1) must fail closed before object access with zero command execution.
    const extMarker = join(isolated, 'promisor-ext-ran');
    igit('config', 'core.repositoryformatversion', '1');
    igit('config', 'extensions.partialClone', 'evil');
    igit('config', 'remote.evil.promisor', 'true');
    igit('config', 'remote.evil.url', `ext::sh -c 'echo pwned > "${extMarker}"'`);
    igit('config', 'protocol.ext.allow', 'always');
    assert.throws(() => admitReceipt(canonicalize(makeIsolatedReceipt()), isoOpts()), { message: 'EVIDENCE_SOURCE_MISMATCH' });
    assert.equal(existsSync(extMarker), false);
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }

  // 2. Symlinked ancestor directory containing identical bytes must fail closed.
  const symRepo = mkdtempSync(join(tmpdir(), 'p2p-rq00-symdir-'));
  const decoyDir = mkdtempSync(join(tmpdir(), 'p2p-rq00-decoy-'));
  try {
    const sgit = (...args) => execFileSync('git', ['-C', symRepo, ...args], { encoding: 'utf8' }).trim();
    sgit('init', '-q');
    mkdirSync(join(symRepo, 'sub'), { recursive: true });
    writeFileSync(join(symRepo, 'sub', 'nested.txt'), source);
    writeFileSync(join(decoyDir, 'nested.txt'), source);
    sgit('add', 'sub/nested.txt');
    sgit('-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'nested');
    const scommit = sgit('rev-parse', 'HEAD');
    const r = fixture();
    r.commit = scommit;
    r.sources = [{ path: 'sub/nested.txt', sha256: sha(source) }];
    r.fixtures = [];
    const attested = attest(r);
    const sopts = {
      root: symRepo, repository, commit: scommit,
      policy: { format: 'p2p-offramp/research-trust/v1', repository, commit: scommit, requireSigner: true, trustedSigners: [{ id: 'rfc8032-public-test-key', publicKeyPem }] },
    };
    assert.equal(admitReceipt(canonicalize(attested), sopts).result, 'PASS');
    rmSync(join(symRepo, 'sub'), { recursive: true, force: true });
    symlinkSync(decoyDir, join(symRepo, 'sub'));
    assert.throws(() => admitReceipt(canonicalize(attested), sopts), { message: 'EVIDENCE_SOURCE_MISMATCH' });
  } finally {
    rmSync(symRepo, { recursive: true, force: true });
    rmSync(decoyDir, { recursive: true, force: true });
  }

  // 3. Case-insensitive .GIT and trailing-dot source paths must be rejected at schema/semantics layer.
  for (const badPath of ['.GIT/config', 'sub/.Git/HEAD', 'fixture.txt.']) {
    const r = fixture();
    r.sources[0].path = badPath;
    r.fixtures = [];
    reject(attest(r), 'EVIDENCE_SCHEMA');
  }
});

test('hardening: policy rejects Proxy/getters and non-canonical Ed25519 SPKI PEM; CLI rejects symlinked files, non-canonical policy, revoked/malformed argv and duplicate secret-env', async () => {
  const { main } = await import('../research/receipts/cli.mjs');

  // Policy Proxy/getter/non-canonical base64 checks.
  const basePolicy = options().policy;
  reject(attest(fixture()), 'EVIDENCE_POLICY', { policy: new Proxy(basePolicy, {}) });
  let policyGetterHits = 0;
  const getterSigner = { id: 'rfc8032-public-test-key' };
  Object.defineProperty(getterSigner, 'publicKeyPem', { enumerable: true, get() { policyGetterHits++; return publicKeyPem; } });
  reject(attest(fixture()), 'EVIDENCE_POLICY', { policy: { ...basePolicy, trustedSigners: [getterSigner] } });
  assert.equal(policyGetterHits, 0);

  // Non-canonical base64 padding (last base64 char of 44-byte SPKI has non-zero unused bits: 'o=' -> 'p=').
  const nonCanonicalPem = publicKeyPem.replace('URo=', 'URp=');
  reject(attest(fixture()), 'EVIDENCE_POLICY', {
    policy: { ...basePolicy, trustedSigners: [{ id: 'rfc8032-public-test-key', publicKeyPem: nonCanonicalPem }] },
  });

  // CLI symlink rejection for --receipt and --policy, non-canonical --policy error code, plus duplicate --secret-env and revoked/malformed argv.
  const cli = fileURLToPath(new URL('../research/receipts/cli.mjs', import.meta.url));
  const realReceipt = join(root, 'real-receipt.json');
  const symReceipt = join(root, 'sym-receipt.json');
  const realPolicy = join(root, 'real-policy.json');
  const symPolicy = join(root, 'sym-policy.json');
  const prettyPolicy = join(root, 'pretty-policy.json');
  const signed = attest(fixture());
  writeFileSync(realReceipt, canonicalize(signed));
  writeFileSync(realPolicy, canonicalize(basePolicy));
  writeFileSync(prettyPolicy, JSON.stringify(basePolicy, null, 2));
  symlinkSync(realReceipt, symReceipt);
  symlinkSync(realPolicy, symPolicy);
  try {
    // Valid signed verification via CLI with --policy and --secret-env passes.
    const okRun = spawnSync(process.execPath, [cli, 'verify', '--receipt', realReceipt, '--policy', realPolicy,
      '--root', root, '--repository', repository, '--commit', commit, '--secret-env', 'TEST_SYNTHETIC_SECRET'], {
      env: { ...process.env, TEST_SYNTHETIC_SECRET: 'SYNTHETIC_ENV_ONLY_VALUE' },
      encoding: 'utf8',
    });
    assert.equal(okRun.status, 0, okRun.stderr);
    assert.equal(JSON.parse(okRun.stdout).admission, 'TRUSTED_ATTESTATION');

    // Symlinked receipt fails closed with exact EVIDENCE_SCHEMA.
    const symReceiptRun = spawnSync(process.execPath, [cli, 'verify', '--receipt', symReceipt, '--policy', realPolicy,
      '--root', root, '--repository', repository, '--commit', commit], { encoding: 'utf8' });
    assert.equal(symReceiptRun.status, 1);
    assert.equal(symReceiptRun.stdout, '');
    assert.equal(symReceiptRun.stderr.trim(), 'EVIDENCE_SCHEMA');

    // Symlinked policy fails closed with exact EVIDENCE_POLICY.
    const symPolicyRun = spawnSync(process.execPath, [cli, 'verify', '--receipt', realReceipt, '--policy', symPolicy,
      '--root', root, '--repository', repository, '--commit', commit], { encoding: 'utf8' });
    assert.equal(symPolicyRun.status, 1);
    assert.equal(symPolicyRun.stdout, '');
    assert.equal(symPolicyRun.stderr.trim(), 'EVIDENCE_POLICY');

    // L-2: Non-canonical --policy fails closed with exact EVIDENCE_POLICY (not EVIDENCE_SCHEMA).
    const prettyPolicyRun = spawnSync(process.execPath, [cli, 'verify', '--receipt', realReceipt, '--policy', prettyPolicy,
      '--root', root, '--repository', repository, '--commit', commit], { encoding: 'utf8' });
    assert.equal(prettyPolicyRun.status, 1);
    assert.equal(prettyPolicyRun.stdout, '');
    assert.equal(prettyPolicyRun.stderr.trim(), 'EVIDENCE_POLICY');

    // Duplicate --secret-env fails closed with EVIDENCE_SECRET_CONFIGURATION.
    const dupEnvRun = spawnSync(process.execPath, [cli, 'verify', '--receipt', realReceipt, '--policy', realPolicy,
      '--root', root, '--repository', repository, '--commit', commit, '--secret-env', 'TEST_SYNTHETIC_SECRET,TEST_SYNTHETIC_SECRET'], {
      env: { ...process.env, TEST_SYNTHETIC_SECRET: 'SYNTHETIC_ENV_ONLY_VALUE' },
      encoding: 'utf8',
    });
    assert.equal(dupEnvRun.status, 1);
    assert.equal(dupEnvRun.stderr.trim(), 'EVIDENCE_SECRET_CONFIGURATION');
  } finally {
    rmSync(symReceipt, { force: true });
    rmSync(symPolicy, { force: true });
    rmSync(realReceipt, { force: true });
    rmSync(realPolicy, { force: true });
    rmSync(prettyPolicy, { force: true });
  }

  // Programmatic non-array, non-string, and revoked-proxy argv emit exact EVIDENCE_ARGUMENTS without crashing.
  const captured = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = chunk => { captured.push(String(chunk)); return true; };
  try {
    const revokedArgv = Proxy.revocable(['verify'], {});
    revokedArgv.revoke();
    assert.equal(main(null), 1);
    assert.equal(main(['verify', '--receipt', 123]), 1);
    assert.equal(main(revokedArgv.proxy), 1);
  } finally {
    process.stderr.write = origWrite;
  }
  assert.deepEqual(captured, ['EVIDENCE_ARGUMENTS\n', 'EVIDENCE_ARGUMENTS\n', 'EVIDENCE_ARGUMENTS\n']);
});

