import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalnetWalletDiscovery } from '../localnet.ts';
import { createWalletDiscovery } from '../src/discovery.ts';

const info = { uuid: '00000000-0000-4000-8000-000000000001', name: 'Example', rdns: 'org.example.wallet' };
class Provider {
  calls = [];
  secret = 'private';
  async request(args) { this.calls.push(args); return 'ok'; }
  on(event, listener) { this.calls.push(['add', event, listener]); return this; }
  removeListener(event, listener) { this.calls.push(['remove', event, listener]); return this; }
}
function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const target = new EventTarget();
  let clock = 0;
  const create = () => createLocalnetWalletDiscovery({ target, now: () => clock });
  const discovery = create();
  const announce = provider => target.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { provider, info } }));
  function advance(ms) { clock += ms; t.mock.timers.tick(ms); }
  async function collect(...providers) {
    const pending = discovery.discover();
    providers.forEach(announce);
    advance(3000);
    const result = await pending;
    assert.equal(result.ok, true);
    return result.value;
  }
  return { discovery, create, announce, advance, collect };
}

test('localnet selects one exact provider despite identical claims, without exposing or calling either wallet', async t => {
  assert.equal('select' in createWalletDiscovery(), false);
  const { discovery, collect } = setup(t);
  const first = new Provider(), second = new Provider();
  const choices = await collect(first, first, second);
  assert.equal(choices.length, 2);
  const [a, b] = choices;
  assert.deepEqual(a.info, b.info);
  assert.equal(b.brandTrust, 'unverified');
  assert.deepEqual(Reflect.ownKeys(b), ['handle', 'info', 'brandTrust']);
  assert.deepEqual(Reflect.ownKeys(b.handle), ['id', 'generation', 'purpose']);
  assert.doesNotMatch(JSON.stringify(choices), /request|private|secret|removeListener/);
  assert.equal(discovery.select({ ...b.handle }), null);
  const selected = discovery.select(b.handle);
  assert.ok(Object.isFrozen(selected));
  assert.deepEqual(Reflect.ownKeys(selected), ['request', 'on', 'removeListener']);
  assert.deepEqual(first.calls, []);
  assert.deepEqual(second.calls, []);
  for (const { handle } of choices) {
    assert.equal(discovery.isCurrent(handle), false);
    assert.equal(discovery.select(handle), null);
  }
  discovery.dispose();
  // The client retains the original receiver and can remove its own subscriptions after disposal.
  const listener = () => {}, args = { method: 'eth_chainId' };
  const { request, on, removeListener } = selected;
  second.request = second.on = second.removeListener = () => assert.fail('method was replaced');
  assert.equal(on('disconnect', listener), undefined);
  assert.equal(await request(args), 'ok');
  assert.equal(removeListener('disconnect', listener), undefined);
  assert.deepEqual(second.calls, [['add', 'disconnect', listener], args, ['remove', 'disconnect', listener]]);
  assert.deepEqual(first.calls, []);
});

test('equal handles from different owners, refreshed handles, cancelled rounds and disposal cannot select', async t => {
  const { discovery, create, announce, advance, collect } = setup(t);
  const other = create(), provider = new Provider();
  const foreign = other.discover();
  const [initial] = await collect(provider);
  const twin = (await foreign).value[0];
  assert.deepEqual(initial.handle, twin.handle);
  assert.equal(discovery.select(twin.handle), null);
  assert.equal(other.select(initial.handle), null);
  other.dispose();
  assert.equal(other.select(twin.handle), null);
  const controller = new AbortController();
  const pending = discovery.discover(controller.signal);
  announce(provider);
  advance(2999);
  assert.equal(discovery.select(initial.handle), null);
  controller.abort();
  assert.equal((await pending).error.code, 'CANCELLED');
  const [fresh] = await collect(provider);
  assert.equal(discovery.select(initial.handle), null);
  assert.ok(discovery.select(fresh.handle));
  assert.deepEqual(provider.calls, []);
  discovery.dispose();
});

test('incompatible ports are skipped without reading getters or blocking a valid own-method port', async t => {
  const { discovery, collect } = setup(t);
  let reads = 0;
  const unsafe = ['request', 'on', 'removeListener'].map(key =>
    Object.defineProperty(new Provider(), key, { get() { reads++; throw Error('getter'); } }));
  const throwing = new Proxy({}, { getPrototypeOf() { throw Error('unknown prototype'); } });
  const compatible = { request() {}, on() {}, removeListener() {} };
  const incompatible = [...unsafe, throwing, { request() {} }, { ...compatible, on: null }];
  assert.deepEqual(await collect(...incompatible), []);
  const choices = await collect(...incompatible, compatible);
  assert.equal(choices.length, 1);
  assert.ok(discovery.select(choices[0].handle));
  assert.equal(reads, 0);
  discovery.dispose();
});

test('changed or inaccessible methods retire that choice even when restored', async t => {
  const { discovery, collect } = setup(t);
  for (const key of ['request', 'on', 'removeListener']) {
    const edited = new Provider(), valid = new Provider();
    const [a, b] = await collect(edited, valid);
    edited[key] = () => assert.fail('replacement called');
    assert.equal(discovery.select(a.handle), null);
    delete edited[key];
    assert.equal(discovery.select(a.handle), null);
    assert.equal(discovery.isCurrent(a.handle), false);
    assert.ok(discovery.select(b.handle));
  }
  const { proxy, revoke } = Proxy.revocable(new Provider(), {});
  const [choice] = await collect(proxy);
  revoke();
  assert.equal(discovery.select(choice.handle), null);
  const changed = new Provider();
  const [current] = await collect(changed);
  let reads = 0;
  Object.defineProperty(changed, 'request', { get() { reads++; return Provider.prototype.request; } });
  assert.equal(discovery.select(current.handle), null);
  assert.equal(reads, 0);
  discovery.dispose();
});

test('reentrant provider inspection cannot exceed the collection cap or select twice', async t => {
  const { discovery, collect, announce } = setup(t);
  let inspect = () => announce(new Provider());
  const provider = new Proxy(new Provider(), {
    getOwnPropertyDescriptor(port, key) {
      const callback = inspect;
      inspect = undefined;
      callback?.();
      return Reflect.getOwnPropertyDescriptor(port, key);
    },
  });
  const choices = await collect(...Array.from({ length: 15 }, () => new Provider()), provider);
  assert.equal(choices.length, 16);
  const [a, b] = await collect(provider, new Provider());
  let nested;
  inspect = () => { nested = discovery.select(b.handle); };
  assert.ok(discovery.select(a.handle));
  assert.equal(nested, null);
  assert.equal(discovery.select(b.handle), null);
  const [stale] = await collect(provider);
  let replacement;
  inspect = () => { replacement = collect(provider); };
  assert.equal(discovery.select(stale.handle), null);
  const [last] = await replacement;
  inspect = () => discovery.dispose();
  assert.equal(discovery.select(last.handle), null);
});

test('incompatible announcements still count toward the per-round ceiling', async t => {
  const { discovery, announce } = setup(t);
  const pending = discovery.discover();
  announce(new Provider());
  for (let i = 0; i < 64; i++) announce({});
  assert.equal((await pending).error.code, 'LIMIT_EXCEEDED');
  discovery.dispose();
});
