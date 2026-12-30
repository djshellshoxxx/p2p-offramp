import test from 'node:test';
import assert from 'node:assert/strict';
import { OPTIONAL_PACKAGE_NAMES, isOptionalPackagePath } from '../lib/optional-packages.mjs';

const EXPECTED_D7 = [
  'arbitration',
  'courier',
  'liquidity',
  'meetup',
  'privacy-controls',
  'privacy-policy',
  'proof-inputs',
  'proof-jobs',
  'stealth',
];

const CORE_PACKAGES = [
  'chain-evm',
  'chain-solana',
  'claims',
  'diagnostics',
  'domain',
  'escrow-evm',
  'exchange',
  'extensions',
  'governance',
  'identity',
  'messaging',
  'nostr-crypto',
  'personalization',
  'qr',
  'relay',
  'schemas',
  'security',
  'storage',
  'transport',
  'wallet',
];

function percentEncodeN(value, rounds) {
  let out = value;
  for (let i = 0; i < rounds; i++) {
    out = Array.from(out, ch => `%${ch.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');
  }
  return out;
}

test('OPTIONAL_PACKAGE_NAMES pins the exact frozen 9-package D7 set', () => {
  assert.equal(Object.isFrozen(OPTIONAL_PACKAGE_NAMES), true);
  assert.deepEqual([...OPTIONAL_PACKAGE_NAMES].sort(), EXPECTED_D7);
});

test('isOptionalPackagePath detects all 9 D7 packages across traversal, multi-round encoding, backslashes, control chars, and URL suffixes', () => {
  for (const pkg of OPTIONAL_PACKAGE_NAMES) {
    assert.equal(isOptionalPackagePath(`packages/${pkg}`), true, pkg);
    assert.equal(isOptionalPackagePath(`packages/${pkg}/index.ts`), true, pkg);
    assert.equal(isOptionalPackagePath(`/workspace/repo/packages/${pkg}/src/mod.ts`), true, pkg);
    assert.equal(isOptionalPackagePath(`..\\packages\\${pkg}\\src\\mod.ts`), true, pkg);
    assert.equal(isOptionalPackagePath(`PACKAGES/${pkg.toUpperCase()}/INDEX.TS`), true, pkg);
    assert.equal(isOptionalPackagePath(`packages/${pkg}?import&v=1#chunk`), true, pkg);
    assert.equal(isOptionalPackagePath(`packages/domain/../../packages/${pkg}/index.ts`), true, pkg);
    assert.equal(isOptionalPackagePath(`pack\u0000ages/\u001f${pkg}\u007f/index.ts`), true, pkg);
    // Malformed UTF-8/percent token mixed with encoded path still decodes hex pairs safely.
    assert.equal(isOptionalPackagePath(`%ZZ/packages%2f${pkg}%2findex.ts`), true, pkg);

    for (let rounds = 1; rounds <= 5; rounds++) {
      const encodedPkg = percentEncodeN(`packages/${pkg}/index.ts`, rounds);
      assert.equal(isOptionalPackagePath(encodedPkg), true, `${pkg} rounds=${rounds}`);
    }
  }
});

test('isOptionalPackagePath rejects non-strings, empty strings, all 20 core packages, and prefix/suffix lookalikes', () => {
  for (const nonPath of ['', null, undefined, 0, false, {}, ['packages/stealth/index.ts']]) {
    assert.equal(isOptionalPackagePath(nonPath), false);
  }

  for (const core of CORE_PACKAGES) {
    assert.equal(isOptionalPackagePath(`packages/${core}`), false, core);
    assert.equal(isOptionalPackagePath(`packages/${core}/index.ts`), false, core);
    assert.equal(isOptionalPackagePath(`/repo/packages/${core}/src/privacy-controls.ts`), false, `${core} leaf file named like optional pkg`);
  }

  for (const pkg of OPTIONAL_PACKAGE_NAMES) {
    assert.equal(isOptionalPackagePath(`packages/${pkg}-core/index.ts`), false);
    assert.equal(isOptionalPackagePath(`packages/non-${pkg}/index.ts`), false);
    assert.equal(isOptionalPackagePath(`%ZZpackages/${pkg}/index.ts`), false);
    assert.equal(isOptionalPackagePath(`apps/web/src/${pkg}/index.ts`), false);
  }
});
