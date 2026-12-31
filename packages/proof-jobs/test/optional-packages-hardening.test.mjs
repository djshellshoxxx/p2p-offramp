import test from 'node:test';
import assert from 'node:assert/strict';
import { isOptionalPackagePath, OPTIONAL_PACKAGE_NAMES } from '../../../scripts/lib/optional-packages.mjs';

function withPatches(patches, fn) {
  const saved = [];
  for (let i = 0; i < patches.length; i++) {
    const entry = patches[i];
    const t = entry[0], k = entry[1], d = entry[2];
    saved[i] = [t, k, Object.getOwnPropertyDescriptor(t, k)];
    Object.defineProperty(t, k, d);
  }
  try {
    return fn();
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) {
      const entry = saved[i];
      const t = entry[0], k = entry[1], orig = entry[2];
      if (orig) Object.defineProperty(t, k, orig);
      else delete t[k];
    }
  }
}

test('optional-packages.mjs defeats RegExp/String/Number/decodeURIComponent tampering and deep percent-encoding bypasses', () => {
  // 1. Deeply nested percent-encoding (10 layers of %25) must still detect optional packages
  let deep = 'packages/arbitration/index.ts';
  // Encode '/' 10 times: '%2F' -> '%252F' -> ...
  let encSlash = '%2F';
  for (let i = 0; i < 9; i++) encSlash = encSlash.replace(/%/g, '%25');
  deep = `packages${encSlash}arbitration${encSlash}index.ts`;
  assert.equal(isOptionalPackagePath(deep), true, '10-layer percent-encoded optional package path must be detected');

  // 2. Tampering with RegExp.prototype.test, String.prototype.{replace,replaceAll,split,toLowerCase},
  //    Number.parseInt, and globalThis.decodeURIComponent MUST NOT bypass isOptionalPackagePath()
  const results = [];
  withPatches([
    [RegExp.prototype, 'test', { value: () => false, configurable: true, writable: true }],
    [String.prototype, 'replace', { value() { return 'safe/core.ts'; }, configurable: true, writable: true }],
    [String.prototype, 'replaceAll', { value() { return 'safe/core.ts'; }, configurable: true, writable: true }],
    [String.prototype, 'split', { value() { return ['safe/core.ts']; }, configurable: true, writable: true }],
    [String.prototype, 'toLowerCase', { value() { return 'safe/core.ts'; }, configurable: true, writable: true }],
    [Number, 'parseInt', { value: () => 0, configurable: true, writable: true }],
    [globalThis, 'decodeURIComponent', { value: () => 'safe/core.ts', configurable: true, writable: true }],
  ], () => {
    for (const pkg of OPTIONAL_PACKAGE_NAMES) {
      results.push([pkg, isOptionalPackagePath(`packages/${pkg}/index.ts`)]);
    }
    results.push(['upper', isOptionalPackagePath('PACKAGES/ARBITRATION/index.ts')]);
    results.push(['backslash', isOptionalPackagePath('..\\packages\\proof-jobs\\index.ts')]);
    results.push(['encoded', isOptionalPackagePath('packages%2Fstealth%2Findex.ts')]);
    results.push(['control', isOptionalPackagePath('packages/\x00meetup/index.ts')]);
    results.push(['query', isOptionalPackagePath('apps/web/src/../../packages/courier/index.ts?raw=1#h')]);
    results.push(['core-similar', isOptionalPackagePath('packages/domain/src/proof-inputs.ts')]);
    results.push(['core-prefix', isOptionalPackagePath('packages/arbitration-extra/index.ts')]);
  });

  for (const [label, matched] of results) {
    if (label === 'core-similar' || label === 'core-prefix') {
      assert.equal(matched, false, `false positive on ${label}`);
    } else {
      assert.equal(matched, true, `bypass detected on ${label}`);
    }
  }
});

test('optional-packages.mjs Round 1 MEDIUM-1, MEDIUM-2 & LOW-2: arbitrary %25 depth, ASCII spaces, NTFS trailing dots/spaces, and Windows drive-relative paths', () => {
  // MEDIUM-1: 17-layer, 25-layer, and 100-layer nested %25 percent-encodings must still be caught (and never fail open)
  for (const depth of [16, 17, 24, 25, 100]) {
    const encoded = 'packages%' + '25'.repeat(depth) + '2Farbitration/index.ts';
    assert.equal(isOptionalPackagePath(encoded), true, `${depth + 1}-layer %25 bypass`);
  }
  // Legitimate path with single literal %25 stays false (no false positive)
  assert.equal(isOptionalPackagePath('packages/domain/src/100%25.ts'), false);

  // MEDIUM-2: Leading/trailing ASCII spaces (raw or %20) and NTFS trailing dots/spaces cannot bypass
  for (const variant of [
    ' packages/arbitration/index.ts',
    'packages/arbitration ',
    ' ../../../packages/arbitration ',
    'packages/arbitration ?raw',
    '%20packages/arbitration/index.ts',
    'packages/arbitration./index.ts',
    'packages/arbitration../index.ts',
    'packages/arbitration /index.ts',
    'packages./proof-jobs/index.ts',
  ]) {
    assert.equal(isOptionalPackagePath(variant), true, `space/NTFS bypass on ${JSON.stringify(variant)}`);
  }

  // LOW-2: Windows drive-relative path C:packages\arbitration\index.ts is caught without false positives on core
  assert.equal(isOptionalPackagePath('C:packages\\arbitration\\index.ts'), true);
  assert.equal(isOptionalPackagePath('c:packages/proof-jobs/index.ts'), true);
  assert.equal(isOptionalPackagePath('C:packages\\domain\\index.ts'), false);
  assert.equal(isOptionalPackagePath('packages/domain/src/proof-inputs.ts'), false);
  assert.equal(isOptionalPackagePath('packages/arbitration-extra/index.ts'), false);
});

