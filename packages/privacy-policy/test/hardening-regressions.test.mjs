import test from 'node:test';
import assert from 'node:assert/strict';
import { createExtensionRegistry } from '../../extensions/index.ts';
import { makeBroker } from '../../relay/test/support/harness.mjs';
import { createModeController, diffPolicy, parsePolicy } from '../index.ts';
import { snapshotPolicy } from '../src/policy.ts';

const HASH = 'a'.repeat(64);

function validPolicy(overrides = {}) {
  return {
    format: 'p2p-offramp-feature-policy',
    version: 1,
    policyId: 'local-policy-v1',
    revision: 0,
    required: [],
    optional: [],
    disabled: [],
    mode: 'ordinary',
    profileIds: [],
    ...overrides,
  };
}

test('snapshotPolicy, diffPolicy, and requestMode reject -0 revision and protocolVersion consistently with parsePolicy', async () => {
  const jsonBytes = new TextEncoder().encode(
    '{"format":"p2p-offramp-feature-policy","version":1,"policyId":"local-policy-v1","revision":-0,"required":[],"optional":[],"disabled":[],"mode":"ordinary","profileIds":[]}',
  );
  const fromBytes = parsePolicy(jsonBytes);
  assert.equal(fromBytes.ok, false);
  assert.equal(fromBytes.error.code, 'INVALID_INPUT');

  assert.throws(() => snapshotPolicy(validPolicy({ revision: -0 })));
  assert.throws(() =>
    snapshotPolicy(
      validPolicy({
        optional: [{ name: 'cap-a', protocolVersion: -0, schemaHash: HASH }],
      }),
    ),
  );

  const diffNegZero = diffPolicy(validPolicy({ revision: -0 }), validPolicy({ revision: 1 }));
  assert.equal(diffNegZero.ok, false);
  assert.equal(diffNegZero.error.code, 'INVALID_INPUT');

  const { broker } = makeBroker({ mode: 'ordinary' });
  const controller = createModeController({
    broker,
    catalog: [],
    unbrokeredPaths: [],
    createRegistry: (generation, isCurrent) => createExtensionRegistry({ generation, isCurrent }),
  });
  try {
    const modeRes = await controller.requestMode(validPolicy({ revision: -0 }));
    assert.equal(modeRes.ok, false);
    assert.equal(modeRes.error.code, 'INVALID_INPUT');
  } finally {
    await controller.dispose();
    broker.dispose();
  }
});

test('requestMode validates non-undefined consent structure instead of coercing primitives or ignoring malformed objects', async () => {
  const { broker } = makeBroker({ mode: 'ordinary' });
  const controller = createModeController({
    broker,
    catalog: [],
    unbrokeredPaths: [],
    createRegistry: (generation, isCurrent) => createExtensionRegistry({ generation, isCurrent }),
  });
  try {
    let getterReads = 0;
    const malformedConsents = [
      null,
      true,
      false,
      1,
      'yes',
      [],
      {},
      { ordinaryConsent: 'true' },
      { ordinaryConsent: 1 },
      { ordinaryConsent: true, extra: false },
      {
        get ordinaryConsent() {
          getterReads++;
          return true;
        },
      },
    ];

    for (const badConsent of malformedConsents) {
      const res = await controller.requestMode(validPolicy(), badConsent);
      assert.equal(res.ok, false, `malformed consent ${String(badConsent)} must fail closed`);
      assert.equal(res.error.code, 'INVALID_INPUT');
    }
    assert.equal(getterReads, 0, 'consent getter must never execute');

    // Valid undefined and plain boolean ordinaryConsent objects succeed.
    const okUndefined = await controller.requestMode(validPolicy({ revision: 1 }));
    assert.equal(okUndefined.ok, true);
    const okExplicit = await controller.requestMode(validPolicy({ revision: 2 }), { ordinaryConsent: false });
    assert.equal(okExplicit.ok, true);
  } finally {
    await controller.dispose();
    broker.dispose();
  }
});
