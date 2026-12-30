import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_REVISION } from '../../schemas/index.ts';
import { createEncryptedComparisonStore } from '../index.ts';
import { REF, CONTEXT, SPEND, setup, val, fail } from './fixtures/helpers.mjs';

const binding = s => ({
  profileId: REF,
  context: CONTEXT,
  viewingPublicKeyHex: s.view.viewingPublicKeyHex,
  spendingPublicKeyHex: SPEND,
});

test('createEncryptedComparisonStore rejects malformed, accessor-trapped, Proxy, and prototype-Proxy vaults with INVALID_INPUT and zero accessor reads', async t => {
  const s = await setup(t);
  let accessorReads = 0;

  const getterVault = {
    captureSession: s.vault.captureSession.bind(s.vault),
    list: s.vault.list.bind(s.vault),
    get commit() {
      accessorReads++;
      throw new Error('secret error https://private.invalid');
    },
  };

  let flipReads = 0;
  const flipVault = {
    captureSession: s.vault.captureSession.bind(s.vault),
    list: s.vault.list.bind(s.vault),
    get commit() {
      flipReads++;
      return flipReads === 1 ? s.vault.commit.bind(s.vault) : null;
    },
  };

  const { proxy: revokedVault, revoke } = Proxy.revocable(
    {
      captureSession: s.vault.captureSession.bind(s.vault),
      commit: s.vault.commit.bind(s.vault),
      list: s.vault.list.bind(s.vault),
    },
    {},
  );
  revoke();

  const proxyVault = new Proxy(
    {
      captureSession: s.vault.captureSession.bind(s.vault),
      commit: s.vault.commit.bind(s.vault),
      list: s.vault.list.bind(s.vault),
    },
    {},
  );
  const protoProxyVault = Object.create(proxyVault);

  const arrayVault = Object.assign([], {
    captureSession: s.vault.captureSession.bind(s.vault),
    commit: s.vault.commit.bind(s.vault),
    list: s.vault.list.bind(s.vault),
  });

  let bindReads = 0;
  const poisonedCapture = Object.defineProperty(
    (...args) => s.vault.captureSession(...args),
    'bind',
    {
      get() {
        bindReads++;
        throw new Error('secret bind trap');
      },
    },
  );
  const bindAccessorVault = {
    captureSession: poisonedCapture,
    commit: null,
    list: s.vault.list.bind(s.vault),
  };

  let proxyApplyHits = 0;
  const proxyMethodVault = {
    captureSession: new Proxy(s.vault.captureSession.bind(s.vault), {
      apply(target, thisArg, argArray) {
        proxyApplyHits++;
        return Reflect.apply(target, thisArg, argArray);
      },
    }),
    commit: s.vault.commit.bind(s.vault),
    list: s.vault.list.bind(s.vault),
  };

  for (const badVault of [
    null,
    undefined,
    42,
    arrayVault,
    getterVault,
    flipVault,
    revokedVault,
    proxyVault,
    protoProxyVault,
    bindAccessorVault,
    proxyMethodVault,
  ]) {
    const res = createEncryptedComparisonStore({
      ...binding(s),
      vault: badVault,
      session: s.session,
      isCurrent: () => true,
    });
    fail(res, 'INVALID_INPUT');
    assert.doesNotMatch(JSON.stringify(res), /secret error|secret bind trap|private\.invalid/);
  }

  assert.equal(accessorReads, 0, 'accessor getters on vault must not execute');
  assert.equal(flipReads, 0, 'flaky getters on vault must not execute');
  assert.equal(bindReads, 0, 'own bind accessors on vault methods must not execute');
  assert.equal(proxyApplyHits, 0, 'Proxy-wrapped vault methods must be rejected before invocation');

  // Genuine EncryptedVaultService instance (prototype methods) and own-data overrides remain accepted.
  const store = val(
    createEncryptedComparisonStore({
      ...binding(s),
      vault: s.vault,
      session: s.session,
      isCurrent: () => true,
    }),
  );
  store.close();
});

test('createEncryptedComparisonStore validates session shape before calling vault.captureSession and rejects -0 revision with INVALID_INPUT', async t => {
  const s = await setup(t);
  let captureCalls = 0;
  const origCapture = s.vault.captureSession.bind(s.vault);
  s.vault.captureSession = (...args) => {
    captureCalls++;
    return origCapture(...args);
  };

  let getterReads = 0;
  const badSessions = [
    null,
    undefined,
    [],
    { ...s.session, revision: -0 },
    { ...s.session, revision: -1 },
    { ...s.session, revision: 1.5 },
    { ...s.session, revision: MAX_REVISION + 1 },
    { ...s.session, sessionId: 'not-32-bytes' },
    { ...s.session, profileId: s.session.profileId.toUpperCase() },
    { ...s.session, profileId: 'abcd' },
    { ...s.session, extra: 1 },
    {
      sessionId: s.session.sessionId,
      profileId: s.session.profileId,
      get revision() {
        getterReads++;
        return 0;
      },
    },
  ];

  for (const badSession of badSessions) {
    const res = createEncryptedComparisonStore({
      ...binding(s),
      vault: s.vault,
      session: badSession,
      isCurrent: () => true,
    });
    fail(res, 'INVALID_INPUT');
  }

  assert.equal(getterReads, 0, 'session getters must not execute');
  assert.equal(captureCalls, 0, 'malformed sessions must not invoke vault.captureSession');
});
