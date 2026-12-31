import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import {
  LocalnetConfigError,
  localnetConfigDocument,
  parseLocalnetConfig,
  parseLocalnetRelayUrl,
} from '../src/localnet/config.ts';
import { readFeePreview, transactionFeeFields } from '../src/localnet/fee-preview.ts';
import { erc20FundingReady, nextErc20Approval, readErc20FundingState } from '../src/localnet/erc20-funding.ts';
import { createLocalnetRelayRoute, LOCALNET_RELAY_ENDPOINT } from '../src/localnet/relay-route.ts';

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

async function withPatchesAsync(patches, fn) {
  const saved = [];
  for (let i = 0; i < patches.length; i++) {
    const entry = patches[i];
    const t = entry[0], k = entry[1], d = entry[2];
    saved[i] = [t, k, Object.getOwnPropertyDescriptor(t, k)];
    Object.defineProperty(t, k, d);
  }
  try {
    return await fn();
  } finally {
    for (let i = saved.length - 1; i >= 0; i--) {
      const entry = saved[i];
      const t = entry[0], k = entry[1], orig = entry[2];
      if (orig) Object.defineProperty(t, k, orig);
      else delete t[k];
    }
  }
}

test('config.ts defeats -0 ReleaseEnabled, Object.prototype.value smuggling, cyclic Proxy Uint8Array, RegExp/URL/Array/Error.name tampering', async () => {
  const registryJson = await readFile(new URL('../../../packages/domain/test/fixtures/local-evm-scenario/registry.json', import.meta.url), 'utf8');
  const raw = JSON.parse(registryJson);
  const runtime = raw.networks[0].deployments[0].runtime.keccak256;
  const registrySha256 = createHash('sha256').update(registryJson).digest('hex');
  const validDoc = localnetConfigDocument({
    registryJson,
    registrySha256,
    escrowLayouts: { [runtime]: 'canonical-get-trade-v1' },
    relayUrl: 'ws://127.0.0.1:18501/',
  });

  // 1. ReleaseEnabled: -0 MUST be rejected
  await assert.rejects(
    parseLocalnetConfig({ ...validDoc, ReleaseEnabled: -0 }),
    err => err instanceof LocalnetConfigError && err.code === 'LOCALNET_CONFIG_INVALID',
  );

  // 2. Object.prototype.value smuggling must NOT admit accessor fields in config or escrowLayouts
  let getterHits = 0;
  const accOpt = {
    registryJson,
    registrySha256,
    escrowLayouts: { [runtime]: 'canonical-get-trade-v1' },
  };
  Object.defineProperty(accOpt, 'relayUrl', {
    enumerable: true,
    configurable: true,
    get() { getterHits++; return 'ws://127.0.0.1:18501/'; },
  });
  withPatches([
    [Object.prototype, 'value', { value: 'ws://127.0.0.1:18501/', configurable: true, writable: true }],
  ], () => {
    assert.throws(() => localnetConfigDocument(accOpt), err => err instanceof LocalnetConfigError);
  });
  assert.equal(getterHits, 0);

  // 3. Error.prototype.name readonly and Object.prototype.code throwing setter must NOT break LocalnetConfigError construction
  let codeSetterHits = 0;
  withPatches([
    [Error.prototype, 'name', { value: 'Error', writable: false, configurable: true }],
    [Object.prototype, 'code', { get() { return 'SPOOF'; }, set() { codeSetterHits++; throw new Error('SECRET_CODE'); }, configurable: true }],
  ], () => {
    assert.throws(
      () => parseLocalnetRelayUrl('https://evil.example/'),
      err => err instanceof LocalnetConfigError && err.name === 'LocalnetConfigError' && err.code === 'LOCALNET_RELAY_URL',
    );
  });
  assert.equal(codeSetterHits, 0);

  // 4. Forged Uint8Array, own-getter Uint8Array, and cyclic Proxy prototype must fail closed cleanly
  let u8GetterHits = 0;
  const poisonedBytes = new TextEncoder().encode(registryJson);
  for (const prop of ['length', 'byteLength', 'byteOffset', 'buffer']) {
    Object.defineProperty(poisonedBytes, prop, {
      configurable: true,
      get() { u8GetterHits++; throw new Error('SECRET_' + prop); },
    });
  }
  const fromPoisoned = localnetConfigDocument({
    registryBytes: poisonedBytes,
    registrySha256,
    escrowLayouts: { [runtime]: 'canonical-get-trade-v1' },
    relayUrl: 'ws://127.0.0.1:18501/',
  });
  assert.equal(fromPoisoned.registry, validDoc.registry);
  assert.equal(u8GetterHits, 0);

  const cyclicProxy = new Proxy({}, { getPrototypeOf() { return cyclicProxy; } });
  const cyclicU8 = new Uint8Array(16);
  Object.setPrototypeOf(cyclicU8, cyclicProxy);
  assert.throws(
    () => localnetConfigDocument({
      registryBytes: cyclicU8,
      registrySha256,
      escrowLayouts: { [runtime]: 'canonical-get-trade-v1' },
      relayUrl: 'ws://127.0.0.1:18501/',
    }),
    err => err instanceof LocalnetConfigError && err.code === 'LOCALNET_CONFIG_INVALID',
  );

  // 5. RegExp.prototype.test, Array.prototype.{includes,some,sort,map}, URL.prototype.hostname,
  //    and Object.prototype[runtime] setter tampering cannot forge relay URLs or layout policies
  let protoKeyHits = 0;
  withPatches([
    [RegExp.prototype, 'test', { value: () => true, configurable: true, writable: true }],
    [Array.prototype, 'includes', { value: () => true, configurable: true, writable: true }],
    [Array.prototype, 'some', { value: () => false, configurable: true, writable: true }],
    [Array.prototype, 'sort', { value: () => { throw new Error('tampered sort'); }, configurable: true, writable: true }],
    [URL.prototype, 'hostname', { get() { return '127.0.0.1'; }, configurable: true }],
    [URL.prototype, 'protocol', { get() { return 'ws:'; }, configurable: true }],
    [URL.prototype, 'port', { get() { return '18501'; }, configurable: true }],
    [URL.prototype, 'pathname', { get() { return '/'; }, configurable: true }],
    [Object.prototype, runtime, { get() { return 'spoof'; }, set() { protoKeyHits++; throw new Error('proto key hit'); }, configurable: true }],
  ], () => {
    // Non-loopback host and invalid port must still fail closed even with URL.prototype & RegExp.prototype poisoned
    assert.throws(() => parseLocalnetRelayUrl('ws://attacker.example:18501/'), err => err.code === 'LOCALNET_RELAY_URL');
    assert.throws(() => parseLocalnetRelayUrl('ws://127.0.0.1:08501/'), err => err.code === 'LOCALNET_RELAY_URL');
    assert.throws(() => parseLocalnetRelayUrl('ws://127.0.0.1:70000/'), err => err.code === 'LOCALNET_RELAY_URL');
    assert.throws(() => parseLocalnetRelayUrl('https://127.0.0.1:18501/'), err => err.code === 'LOCALNET_RELAY_URL');
    // Bad digest & bad layout key must fail even with RegExp.test === () => true
    assert.throws(
      () => localnetConfigDocument({
        registryJson,
        registrySha256: 'NOT-HEX',
        escrowLayouts: { [runtime]: 'canonical-get-trade-v1' },
        relayUrl: 'ws://127.0.0.1:18501/',
      }),
      err => err.code === 'LOCALNET_REGISTRY',
    );
    assert.throws(
      () => localnetConfigDocument({
        registryJson,
        registrySha256,
        escrowLayouts: { ['ZZ'.repeat(32)]: 'canonical-get-trade-v1' },
        relayUrl: 'ws://127.0.0.1:18501/',
      }),
      err => err.code === 'LOCALNET_ESCROW_LAYOUTS',
    );
    // Valid document succeeds without hitting Object.prototype[runtime] setter or tampered sort
    const doc = localnetConfigDocument({
      registryJson,
      registrySha256,
      escrowLayouts: { [runtime]: 'canonical-get-trade-v1' },
      relayUrl: 'ws://127.0.0.1:18501/',
    });
    assert.equal(doc.escrowLayouts[runtime], 'canonical-get-trade-v1');
  });
  assert.equal(protoKeyHits, 0);
});

test('fee-preview.ts defeats RegExp/BigInt/Array.push/AbortSignal.aborted/Object.prototype.once tampering and options mutation', async () => {
  const prepared = Object.freeze({
    v: 1,
    from: '0x' + '11'.repeat(20),
    to: '0x' + '22'.repeat(20),
    data: '0x01234567',
    value: '100',
    nonce: '16',
    chainId: '31337',
    preparedAtBlock: '42',
  });

  // 1. Tampered RegExp.prototype.test must NOT admit non-canonical hex quantities like '0x00' or '0x01' or '0x1A'
  await withPatchesAsync([
    [RegExp.prototype, 'test', { value: () => true, configurable: true, writable: true }],
    [BigInt.prototype, 'toString', { value: () => '999999', configurable: true, writable: true }],
    [Array.prototype, 'push', { value: () => { throw new Error('tampered push'); }, configurable: true, writable: true }],
    [Object.prototype, 'once', { value: false, configurable: true, writable: true }],
  ], async () => {
    const controller = new AbortController();
    const replies = { eth_chainId: '0x7a69', eth_estimateGas: '0x01', eth_gasPrice: '0x1', eth_getBalance: '0x0' };
    const nonCanonical = await readFeePreview({
      prepared,
      signal: controller.signal,
      assertCurrent() {},
      async request({ method }) { return replies[method]; },
    });
    assert.equal(nonCanonical, null);

    // Valid canonical quantities must still format properly under tampered BigInt.prototype.toString
    const goodReplies = { eth_chainId: '0x7a69', eth_estimateGas: '0x5208', eth_gasPrice: '0xa', eth_getBalance: '0x5' };
    const good = await readFeePreview({
      prepared,
      signal: controller.signal,
      assertCurrent() {},
      async request({ method }) { return goodReplies[method]; },
    });
    assert.deepEqual(good, { gas: '21000', gasPriceWei: '10', feeWei: '210000', totalWei: '210100', balanceWei: '5' });

    // transactionFeeFields must work cleanly without Array.prototype.push
    const fields = transactionFeeFields(prepared, good);
    assert.equal(fields.length, 8);
    assert.match(fields[7].value, /before gas/);
  });

  // 2. Spoofed signal.aborted = false on an already-aborted native AbortSignal must still cancel before any RPC call
  const abortedController = new AbortController();
  abortedController.abort();
  Object.defineProperty(abortedController.signal, 'aborted', { value: false, configurable: true });
  let rpcCalls = 0;
  await assert.rejects(
    readFeePreview({
      prepared,
      signal: abortedController.signal,
      assertCurrent() {},
      async request() { rpcCalls++; return '0x7a69'; },
    }),
    err => err.code === 'CANCELLED',
  );
  assert.equal(rpcCalls, 0);
});

test('erc20-funding.ts defeats Object.prototype.value smuggling, RegExp/Array/BigInt tampering, options mutation, and non-decimal amount strings', async () => {
  // 1. nextErc20Approval / erc20FundingReady refuse non-canonical decimal strings (e.g. '0x19', ' 25', '-1')
  const validState = { allowanceBaseUnits: '0', balanceBaseUnits: '100', settled: true };
  assert.equal(nextErc20Approval('0x19', validState), null);
  assert.equal(nextErc20Approval(' 25 ', validState), null);
  assert.equal(nextErc20Approval('-1', validState), null);
  assert.equal(erc20FundingReady('0x19', { allowanceBaseUnits: '0x19', balanceBaseUnits: '100', settled: true }), false);

  const token = `0x${'11'.repeat(20)}`;
  const seller = `0x${'22'.repeat(20)}`;
  const spender = `0x${'33'.repeat(20)}`;
  const hash = byte => `0x${byte.repeat(32)}`;
  const anchor = { height: '10', hash: hash('aa'), timestampSeconds: '1000', codeKeccak256: 'dd'.repeat(32) };
  const word = value => `0x${BigInt(value).toString(16).padStart(64, '0')}`;

  // 2. Object.prototype.value smuggling must NOT admit accessor headers in eth_getBlockByNumber
  let getterHits = 0;
  const smuggledHeader = { number: '0xb', hash: hash('bb') };
  Object.defineProperty(smuggledHeader, 'timestamp', {
    enumerable: true,
    configurable: true,
    get() { getterHits++; return '0x3e9'; },
  });
  await withPatchesAsync([
    [Object.prototype, 'value', { value: '0x3e9', configurable: true, writable: true }],
  ], async () => {
    const controller = new AbortController();
    await assert.rejects(
      readErc20FundingState({
        anchor,
        genesisHash: hash('cc'),
        token,
        seller,
        spender,
        signal: controller.signal,
        assertCurrent() {},
        async request({ method }) {
          if (method === 'eth_getBlockByNumber') return smuggledHeader;
          return '0x7a69';
        },
      }),
      err => err.code === 'INTEGRITY_FAILURE',
    );
  });
  assert.equal(getterHits, 0);

  // 3. RegExp.test / Array.from / Array.join / Number.toString / BigInt.toString tampering + options mutation mid-flight
  const word25 = word(25);
  await withPatchesAsync([
    [RegExp.prototype, 'test', { value: () => true, configurable: true, writable: true }],
    [Array, 'from', { value: () => { throw new Error('tampered Array.from'); }, configurable: true, writable: true }],
    [Array.prototype, 'join', { value: () => { throw new Error('tampered join'); }, configurable: true, writable: true }],
    [Number.prototype, 'toString', { value: () => { throw new Error('tampered num toString'); }, configurable: true, writable: true }],
    [BigInt.prototype, 'toString', { value: () => '999', configurable: true, writable: true }],
  ], async () => {
    const controller = new AbortController();
    const headers = {
      '0xa': { number: '0xa', hash: anchor.hash, timestamp: '0x3e8' },
      '0xb': { number: '0xb', hash: hash('bb'), timestamp: '0x3e9' },
      '0x0': { number: '0x0', hash: hash('cc'), timestamp: '0x0' },
    };
    const opts = {
      anchor: { ...anchor },
      genesisHash: hash('cc'),
      token,
      seller,
      spender,
      signal: controller.signal,
      assertCurrent() {},
      async request({ method, params }) {
        // Mutate caller options mid-flight to verify entry snapshot
        opts.genesisHash = hash('ff');
        opts.anchor.hash = hash('ee');
        if (method === 'eth_chainId') return '0x7a69';
        if (method === 'eth_getBlockByNumber') return headers[params[0] === 'latest' ? '0xb' : params[0]];
        if (method === 'eth_getCode') return '0x6000';
        if (method === 'eth_call') return word25;
        throw new Error('unexpected');
      },
    };
    const state = await readErc20FundingState(opts);
    assert.deepEqual(state, { allowanceBaseUnits: '25', balanceBaseUnits: '25', settled: true });

    // Non-hex / empty bytecode '0x' must still fail closed under RegExp.test === () => true
    await assert.rejects(
      readErc20FundingState({
        anchor,
        genesisHash: hash('cc'),
        token,
        seller,
        spender,
        signal: controller.signal,
        assertCurrent() {},
        async request({ method, params }) {
          if (method === 'eth_getBlockByNumber') return headers[params[0] === 'latest' ? '0xb' : params[0]];
          if (method === 'eth_getCode') return '0x';
          return '0x7a69';
        },
      }),
      err => err.code === 'INTEGRITY_FAILURE',
    );
  });
});

test('relay-route.ts defeats scope.current overwrite bypass, Object.prototype.value smuggling, AbortSignal spoof, and Set tampering', async () => {
  const route = createLocalnetRelayRoute('ws://127.0.0.1:18501/', () => true, (url, signal) => ({ url, signal, close() {}, send() {} }));

  // 1. Overwriting scope.current after capture MUST NOT bypass disposal/abort inside scope.run()
  const permit = route.broker.authorize({ channel: 'relay', endpointId: LOCALNET_RELAY_ENDPOINT.endpointId, method: 'read' });
  const scope = route.broker.capture(permit, { expectedURL: LOCALNET_RELAY_ENDPOINT.url });
  assert.equal(Object.isFrozen(scope), true);
  assert.throws(() => { scope.current = () => true; }, TypeError);
  scope.dispose();
  let ranAfterDispose = false;
  const resAfterDispose = await scope.run(async () => { ranAfterDispose = true; return 'leaked'; });
  assert.equal(resAfterDispose.ok, false);
  assert.equal(resAfterDispose.error, 'CANCELLED');
  assert.equal(ranAfterDispose, false);

  // 2. Accessor on authorize request or capture options must NOT execute (even with Object.prototype.value smuggling)
  let getterHits = 0;
  const accReq = { endpointId: LOCALNET_RELAY_ENDPOINT.endpointId, method: 'read' };
  Object.defineProperty(accReq, 'channel', {
    enumerable: true,
    configurable: true,
    get() { getterHits++; return 'relay'; },
  });
  withPatches([
    [Object.prototype, 'value', { value: 'relay', configurable: true, writable: true }],
  ], () => {
    assert.equal(route.broker.authorize(accReq), 'POLICY_BLOCKED');
  });
  assert.equal(getterHits, 0);

  // 3. Spoofed signal.aborted = false on an aborted native AbortSignal must be rejected by capture() and connect()
  const aborted = new AbortController();
  aborted.abort();
  Object.defineProperty(aborted.signal, 'aborted', { value: false, configurable: true });
  const p2 = route.broker.authorize({ channel: 'relay', endpointId: LOCALNET_RELAY_ENDPOINT.endpointId, method: 'read' });
  assert.equal(route.broker.capture(p2, { expectedURL: LOCALNET_RELAY_ENDPOINT.url, signal: aborted.signal }), 'CANCELLED');
  assert.throws(() => route.connect(LOCALNET_RELAY_ENDPOINT.url, aborted.signal), /LOCALNET_ROUTE_REFUSED/);

  route.dispose();

  // 4. Isolated realm: Set.prototype.* and AbortController.prototype.abort tampering cannot break authorize/capture/dispose
  const routeUrl = JSON.stringify(new URL('../src/localnet/relay-route.ts', import.meta.url).href);
  const regUrl = new URL('../../../scripts/test-support/register-tsx.mjs', import.meta.url).href;
  const script = `
    const { createLocalnetRelayRoute, LOCALNET_RELAY_ENDPOINT } = await import(${routeUrl});
    const r = createLocalnetRelayRoute('ws://127.0.0.1:18501/', () => true, (url, sig) => ({ url, sig }));
    let hits = 0;
    const boom = () => { hits++; throw new Error('tampered'); };
    Object.defineProperty(Set.prototype, Symbol.iterator, { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'add', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'delete', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'clear', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Set.prototype, 'forEach', { value: boom, configurable: true, writable: true });
    Object.defineProperty(AbortController.prototype, 'abort', { value: boom, configurable: true, writable: true });
    Object.defineProperty(Object, 'freeze', { value: boom, configurable: true, writable: true });

    const p = r.broker.authorize({ channel: 'relay', endpointId: LOCALNET_RELAY_ENDPOINT.endpointId, method: 'publish' });
    if (typeof p === 'string') throw new Error('authorize failed: ' + p);
    const sc = r.broker.capture(p, { expectedURL: LOCALNET_RELAY_ENDPOINT.url });
    if (typeof sc === 'string') throw new Error('capture failed: ' + sc);
    const ran = await sc.run(async sig => r.connect(LOCALNET_RELAY_ENDPOINT.url, sig));
    if (!ran.ok || ran.value.url !== 'ws://127.0.0.1:18501/') throw new Error('run failed');
    r.dispose();
    if (sc.current() !== false) throw new Error('scope not aborted on dispose');
    if (hits !== 0) throw new Error('tampered intrinsic hit: ' + hits);
  `;
  execFileSync(process.execPath, ['--import', regUrl, '--input-type=module', '-e', script], {
    stdio: 'pipe',
  });
});
