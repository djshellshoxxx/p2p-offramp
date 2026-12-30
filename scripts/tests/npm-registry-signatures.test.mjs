/** Offline adversarial tests. Generated keys are synthetic, never npm trust evidence. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const script = fileURLToPath(new URL('../check-npm-registry-signatures.mjs', import.meta.url));
const names = ['@noble/hashes', '@noble/curves'];
const version = '2.4.0';
const part = value => {
  const bytes = Buffer.from(value), size = Buffer.alloc(4);
  size.writeUInt32BE(bytes.length);
  return Buffer.concat([size, bytes]);
};

function fixture() {
  const pairs = Array.from({ length: 2 }, () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' }));
  const keys = pairs.map(({ publicKey }) => {
    const jwk = publicKey.export({ format: 'jwk' });
    const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
    const wire = Buffer.concat([part('ecdsa-sha2-nistp256'), part('nistp256'), part(point)]);
    return {
      keyid: `SHA256:${createHash('sha256').update(wire).digest('base64').replace(/=+$/, '')}`,
      key: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
      keytype: 'ecdsa-sha2-nistp256', scheme: 'ecdsa-sha2-nistp256', expires: null,
    };
  });
  const packages = names.map(name => {
    const integrity = `sha512-${createHash('sha512').update(`synthetic:${name}`).digest('base64')}`;
    return { name, version, integrity, signatures: [{
      keyid: keys[0].keyid,
      sig: sign('sha256', Buffer.from(`${name}@${version}:${integrity}`), pairs[0].privateKey).toString('base64'),
    }] };
  });
  const lock = { lockfileVersion: 3, packages: Object.fromEntries(packages.map(entry => [
    `node_modules/${entry.name}`, { version: entry.version, integrity: entry.integrity },
  ])) };
  return { keys, packages, lock };
}

function run(mutate = () => {}) {
  const data = fixture();
  mutate(data);
  const dir = mkdtempSync(join(tmpdir(), 'p2p-registry-evidence-'));
  try {
    mkdirSync(join(dir, 'docs', 'evidence'), { recursive: true });
    writeFileSync(join(dir, 'docs/evidence/npm-registry-keys-20261026.json'), JSON.stringify({ keys: data.keys }));
    writeFileSync(join(dir, 'docs/evidence/npm-signed-package-metadata-20261026.json'), JSON.stringify(data.packages));
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(data.lock));
    const result = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.error, undefined, 'checker must execute, not fail at process startup');
    assert.equal(result.signal, null, 'checker must finish, not time out');
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function refuses(mutate, reason) {
  const result = run(mutate);
  assert.notEqual(result.status, 0, `invalid evidence was accepted: ${result.stdout}`);
  assert.equal(result.stdout.trim(), '', 'a rejected inventory must not emit a success report');
  if (reason) assert.match(result.stderr, reason);
}

test('admits the exact synthetic provider set and retains the scoped tamper controls', () => {
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.observedDate, '2026-10-26');
  assert.deepEqual(report.results.map(row => row.package), names);
  assert.match(report.scope, /does NOT sign gitHead or approve package safety/);
  for (const row of report.results) {
    assert.equal(row.registrySignatureVerified, true);
    assert.equal(row.tamperedMessageRejected, true);
    assert.equal(row.tamperedSignatureRejected, true);
    assert.equal(row.wrongKeyRejected, true);
  }
});

test('accepts the exact provider set in reverse order', () => {
  const result = run(data => data.packages.reverse());
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).results.map(row => row.package), [...names].reverse());
});

for (const name of names) {
  test(`refuses duplicate ${name} evidence instead of counting it twice`, () => {
    refuses(data => {
      const entry = data.packages.find(value => value.name === name);
      data.packages = [entry, entry];
    }, /Duplicate evidence package/);
  });
}

test('refuses a missing provider', () => refuses(data => data.packages.pop(), /Missing provider evidence/));
test('refuses an empty inventory', () => refuses(data => { data.packages = []; }, /Missing provider evidence/));
test('refuses an unexpected provider', () => refuses(data => { data.packages[0].name = 'unexpected'; }, /Unexpected evidence package/));

for (const [label, expiry] of [
  ['unparseable', 'not-a-date'], ['missing', undefined], ['numeric', 4070908800000],
  ['array', ['2099-01-01T00:00:00.000Z']], ['object', {}],
]) {
  test(`refuses ${label} key expiry rather than coercing it or comparing NaN`, () => {
    refuses(data => { data.keys[0].expires = expiry; }, /Invalid recorded key expiry/);
  });
}

test('retains historical observation-date semantics for a later expiration', () => {
  const result = run(data => { data.keys[0].expires = '2026-10-27T00:00:00.000Z'; });
  assert.equal(result.status, 0, result.stderr);
});

test('refuses a key expired at the recorded observation date', () => {
  refuses(data => { data.keys[0].expires = '2026-10-26T00:00:00.000Z'; }, /Recorded key expired/);
});

test('refuses lockfile version mismatch even when integrity matches', () => {
  refuses(data => { data.lock.packages['node_modules/@noble/hashes'].version = '9.9.9'; }, /Lock differs from signed package/);
});

test('refuses lockfile integrity mismatch', () => {
  refuses(data => { data.lock.packages['node_modules/@noble/curves'].integrity = 'sha512-wrong'; });
});

test('refuses a missing lockfile entry', () => {
  refuses(data => { delete data.lock.packages['node_modules/@noble/hashes']; });
});

test('refuses a corrupted signature', () => {
  refuses(data => {
    const signature = data.packages[0].signatures[0];
    const bytes = Buffer.from(signature.sig, 'base64');
    bytes[bytes.length - 1] ^= 1;
    signature.sig = bytes.toString('base64');
  }, /Registry signature failed/);
});

test('hardening: refuses non-canonical base64, DER trailing bytes, undefined/non-SRI integrity, duplicate keyid, single-key set, and non-strict ISO expiry', () => {
  // 1. Whitespace or junk characters in base64 signature or public key (Buffer.from('base64') silently strips them)
  refuses(data => {
    data.packages[0].signatures[0].sig = ` ${data.packages[0].signatures[0].sig}\n`;
  });
  refuses(data => {
    data.packages[0].signatures[0].sig = `${data.packages[0].signatures[0].sig}!`;
  });
  refuses(data => {
    data.keys[0].key = ` ${data.keys[0].key} `;
  });
  refuses(data => {
    data.keys[1].key = ` ${data.keys[1].key} `;
  });

  // 2. Trailing garbage bytes appended to DER ECDSA signature or DER SPKI key
  refuses(data => {
    const sigBytes = Buffer.from(data.packages[0].signatures[0].sig, 'base64');
    data.packages[0].signatures[0].sig = Buffer.concat([sigBytes, Buffer.from([0x00])]).toString('base64');
  });
  refuses(data => {
    const keyBytes = Buffer.from(data.keys[0].key, 'base64');
    data.keys[0].key = Buffer.concat([keyBytes, Buffer.from([0x00])]).toString('base64');
  });

  // 3. Both metadata and lockfile missing integrity (previously signed "name@2.4.0:undefined"!) or non-sha512 SRI
  refuses(data => {
    const pairs = Array.from({ length: 2 }, () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' }));
    data.keys = pairs.map(({ publicKey }) => {
      const jwk = publicKey.export({ format: 'jwk' });
      const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
      const wire = Buffer.concat([part('ecdsa-sha2-nistp256'), part('nistp256'), part(point)]);
      return {
        keyid: `SHA256:${createHash('sha256').update(wire).digest('base64').replace(/=+$/, '')}`,
        key: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
        keytype: 'ecdsa-sha2-nistp256', scheme: 'ecdsa-sha2-nistp256', expires: null,
      };
    });
    delete data.packages[0].integrity;
    delete data.lock.packages[`node_modules/${data.packages[0].name}`].integrity;
    data.packages[0].signatures = [{
      keyid: data.keys[0].keyid,
      sig: sign('sha256', Buffer.from(`${data.packages[0].name}@${version}:undefined`), pairs[0].privateKey).toString('base64'),
    }];
    data.packages[1].signatures = [{
      keyid: data.keys[0].keyid,
      sig: sign('sha256', Buffer.from(`${data.packages[1].name}@${version}:${data.packages[1].integrity}`), pairs[0].privateKey).toString('base64'),
    }];
  });
  refuses(data => {
    data.packages[0].integrity = 'sha256-not-sha512';
    data.lock.packages[`node_modules/${data.packages[0].name}`].integrity = 'sha256-not-sha512';
  });

  // 4. Ambiguous / non-UTC / calendar-overflow expiry dates
  for (const badExpiry of ['2099', 'Oct 27, 2026', '2026-10-27T00:00:00+02:00', '2026-10-27T00:00:00', '2026-02-31T00:00:00.000Z']) {
    refuses(data => { data.keys[0].expires = badExpiry; }, /Invalid recorded key expiry/);
  }

  // 5. Duplicate keyid, missing second key, mismatched other keyid, hybrid SPKI, non-canonical base64 padding bits, non-minimal DER, and non-array signatures
  refuses(data => {
    data.keys.push({ ...data.keys[0] });
  }, /Duplicate recorded key/);
  refuses(data => {
    data.keys = [data.keys[0]];
  }, /Invalid recorded key inventory/);
  refuses(data => {
    data.keys[1].keyid = 'SHA256:forgedOtherKeyIdThatDoesNotMatchSpki0000000';
  }, /Registry key ID mismatch/);
  refuses(data => {
    // Hybrid point SPKI prefix (0x06/0x07 instead of 0x04) must be refused per RFC 5480 §2.2
    const spki = Buffer.from(data.keys[0].key, 'base64');
    assert.equal(spki[26], 0x04);
    spki[26] = (spki[spki.length - 1] & 1) ? 0x07 : 0x06;
    data.keys[0].key = spki.toString('base64');
  }, /Non-canonical SPKI registry key/);
  refuses(data => {
    // Non-canonical base64 trailing padding bits on 64-byte SHA-512 SRI (86th char low 4 bits must be 0)
    const intB64 = data.packages[0].integrity.slice(7);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const flippedChar = alphabet[alphabet.indexOf(intB64[85]) ^ 1];
    const badSri = `sha512-${intB64.slice(0, 85)}${flippedChar}==`;
    data.packages[0].integrity = badSri;
    data.lock.packages[`node_modules/${data.packages[0].name}`].integrity = badSri;
  }, /Non-canonical base64 encoding/);
  refuses(data => {
    // Non-minimal DER integer (leading 0x00 when high bit of next byte is 0)
    const nonMinDer = Buffer.from([0x30, 0x07, 0x02, 0x02, 0x00, 0x01, 0x02, 0x01, 0x01]);
    data.packages[0].signatures[0].sig = nonMinDer.toString('base64');
  }, /Registry signature failed/);
  refuses(data => {
    data.packages[0].signatures = { length: 1, 0: data.packages[0].signatures[0] };
  }, /Unexpected signature set/);
  refuses(data => {
    data.lock.lockfileVersion = 2;
  }, /Invalid package-lock\.json/);
});

test('hardening: refuses symlinks, UTF-8 BOM, duplicate JSON keys (including unicode-escaped), and unexpected CLI arguments', async () => {
  const { symlinkSync } = await import('node:fs');
  const data = fixture();
  const dir = mkdtempSync(join(tmpdir(), 'p2p-registry-adv-'));
  const outside = mkdtempSync(join(tmpdir(), 'p2p-registry-out-'));
  try {
    mkdirSync(join(dir, 'docs', 'evidence'), { recursive: true });
    const keysFile = join(dir, 'docs/evidence/npm-registry-keys-20261026.json');
    const metaFile = join(dir, 'docs/evidence/npm-signed-package-metadata-20261026.json');
    const lockFile = join(dir, 'package-lock.json');
    const keysJson = JSON.stringify({ keys: data.keys });
    const metaJson = JSON.stringify(data.packages);
    const lockJson = JSON.stringify(data.lock);
    const writeAll = () => {
      rmSync(keysFile, { force: true });
      rmSync(metaFile, { force: true });
      rmSync(lockFile, { force: true });
      writeFileSync(keysFile, keysJson);
      writeFileSync(metaFile, metaJson);
      writeFileSync(lockFile, lockJson);
    };
    const runRaw = (args = []) => spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8', timeout: 10_000 });
    const expectRefused = (res, pattern) => {
      assert.notEqual(res.status, 0);
      assert.equal(res.stdout.trim(), '');
      assert.match(res.stderr, pattern);
    };

    // 1. Unexpected CLI args refused
    writeAll();
    expectRefused(runRaw(['--unexpected']), /Unexpected arguments/);

    // 2. UTF-8 BOM refused
    writeAll();
    writeFileSync(keysFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(keysJson)]));
    expectRefused(runRaw(), /Unexpected JSON token/);

    // 3. Duplicate JSON key (literal and unicode-escaped) refused
    writeAll();
    writeFileSync(keysFile, `{"keys":[],"keys":${JSON.stringify(data.keys)}}`);
    expectRefused(runRaw(), /Duplicate JSON key/);

    writeAll();
    writeFileSync(keysFile, `{"keys":[],"\\u006beys":${JSON.stringify(data.keys)}}`);
    expectRefused(runRaw(), /Duplicate JSON key/);

    // 4. Symlinked evidence file refused
    writeAll();
    const outsideKeys = join(outside, 'keys.json');
    writeFileSync(outsideKeys, keysJson);
    rmSync(keysFile);
    symlinkSync(outsideKeys, keysFile);
    expectRefused(runRaw(), /Unsafe or oversized file/);

    // 5. Symlinked package-lock.json refused
    writeAll();
    const outsideLock = join(outside, 'package-lock.json');
    writeFileSync(outsideLock, lockJson);
    rmSync(lockFile);
    symlinkSync(outsideLock, lockFile);
    expectRefused(runRaw(), /Unsafe or oversized file/);

    // 6. Symlinked docs/evidence directory refused
    writeAll();
    const outsideEvDir = join(outside, 'evdir');
    mkdirSync(outsideEvDir, { recursive: true });
    writeFileSync(join(outsideEvDir, 'npm-registry-keys-20261026.json'), keysJson);
    writeFileSync(join(outsideEvDir, 'npm-signed-package-metadata-20261026.json'), metaJson);
    rmSync(join(dir, 'docs', 'evidence'), { recursive: true, force: true });
    symlinkSync(outsideEvDir, join(dir, 'docs', 'evidence'));
    expectRefused(runRaw(), /Unsafe directory component/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

