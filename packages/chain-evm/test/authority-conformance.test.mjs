/**
 * EvmChainReader.readValidated as the read port of createTradeAuthority. The escrow expectation is closed over by the
 * composition. Only the EIP-1193 responses are simulated; the reader and authority are the production ones.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { createTradeAuthority, DISPLAY_MAX_AGE_MS } from '../../domain/src/authority.ts';
import { EvmChainReader } from '../localnet.ts';

const hx = digit => '0x' + digit.repeat(64);
const seller = '0x' + '11'.repeat(20), buyer = '0x' + '22'.repeat(20), contract = '0x' + '33'.repeat(20), zero = '0x' + '00'.repeat(20);
const binding = { chain: 'evm', networkId: 'local', deploymentId: 'escrow', tradeId: '55'.repeat(32) };
const code = '0x60006000', codehash = Buffer.from(keccak_256(Buffer.from(code.slice(2), 'hex'))).toString('hex');
const expected = { seller, buyer, asset: zero, amountBaseUnits: '1000', expirySeconds: '2000' };
const genesis = { number: '0x0', hash: hx('a'), timestamp: '0x1' };
const block = (height, digit = 'b') => ({ number: '0x' + height.toString(16), hash: hx(digit), timestamp: '0x64' });
const word = value => BigInt(value).toString(16).padStart(64, '0');
const funded = '0x' + [seller, buyer, zero, '1000', '2000', 1].map(word).join('');
const absent = '0x' + '0'.repeat(384);
const OBSERVED_AT = 1000;

function setup(t) {
  const chain = { finalized: block(10), escrow: funded, code, chainId: '0x7a69', intercept: null, calls: [] };
  const rpc = { async request(input) {
    chain.calls.push(input);
    const intercepted = await chain.intercept?.(input);
    if (intercepted !== undefined) return intercepted;
    switch (input.method) {
      case 'eth_chainId': return chain.chainId;
      case 'eth_getBlockByNumber': return input.params[0] === '0x0' ? genesis : chain.finalized;
      case 'eth_getCode': return chain.code;
      case 'eth_call': return chain.escrow;
      default: throw new Error('unexpected method');
    }
  } };
  const network = { id: 'local', chain: 'evm', chainIdentity: '31337', genesisHash: genesis.hash, finality: { kind: 'evm-finalized-tag' },
    assets: [{ id: 'native', kind: 'native', address: null }] };
  const deployment = { id: 'escrow', address: contract, runtime: { kind: 'evm-code', keccak256: codehash, upgradeable: false }, supportedAssetIds: ['native'] };
  const registry = { network: id => id === 'local' ? network : null, deployment: (_network, id) => id === 'escrow' ? deployment : null };
  const evm = new EvmChainReader({ rpc, registry, now: () => OBSERVED_AT });
  const authorities = [];
  const compose = (bound = binding) => {
    const authority = createTradeAuthority({ binding: bound, generation: 0, walletGeneration: 0,
      readValidated: (requested, request) => evm.readValidated(requested, request, expected) });
    authorities.push(authority); return authority;
  };
  t.after(() => { for (const authority of authorities) authority.dispose(); evm.dispose(); });
  return { chain, compose };
}
const refused = (result, code) => {
  assert.equal(result.ok, false, JSON.stringify(result)); assert.equal(result.error.code, code);
  assert.doesNotMatch(JSON.stringify(result), /SECRET|rpc\.invalid/);
};
const view = authority => authority.readView(OBSERVED_AT);
const down = () => { throw new Error('SECRET https://rpc.invalid'); };

test('a validated finalized read becomes fresh chain truth, ages to stale and never enables preparation', async t => {
  const { compose } = setup(t), authority = compose();
  const result = await authority.refresh(binding);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(view(authority).chain.state, 'funded'); assert.equal(view(authority).chain.finality, 'finalized');
  assert.equal(view(authority).chainHealth, 'fresh'); assert.equal(authority.economicPreparationAllowed(), false);
  assert.equal(authority.readView(OBSERVED_AT + DISPLAY_MAX_AGE_MS).chainHealth, 'stale');
  assert.equal(authority.readView(OBSERVED_AT - 1).chainHealth, 'stale', 'a clock behind the observation is not fresh');
});

test('wrong deployment, chain or runtime produce no chain observation', async t => {
  const unknown = setup(t), foreign = { ...binding, deploymentId: 'other' }, other = unknown.compose(foreign);
  refused(await other.refresh(foreign), 'UNSUPPORTED_PROVIDER');
  assert.equal(view(other).chain, null); assert.equal(view(other).chainHealth, 'unavailable');
  assert.equal(unknown.chain.calls.length, 0);

  const bound = unknown.compose();
  refused(await bound.refresh(foreign), 'WRONG_CHAIN');
  assert.equal(unknown.chain.calls.length, 0, 'a binding other than the composed one never reaches the reader');

  for (const [change, expectedCode, health] of [[{ chainId: '0x1' }, 'WRONG_CHAIN', 'unavailable'], [{ code: '0x6000' }, 'INTEGRITY_FAILURE', 'reorged']]) {
    const { chain, compose } = setup(t), authority = compose(); Object.assign(chain, change);
    refused(await authority.refresh(binding), expectedCode);
    assert.equal(view(authority).chain, null); assert.equal(view(authority).chainHealth, health);
  }
});

test('an unreachable RPC is unavailable and a previous observation is no longer reported fresh', async t => {
  const { chain, compose } = setup(t), authority = compose();
  chain.intercept = down;
  refused(await authority.refresh(binding), 'UNAVAILABLE');
  assert.equal(view(authority).chain, null); assert.equal(view(authority).chainHealth, 'unavailable');
  chain.intercept = null;
  assert.equal((await authority.refresh(binding)).ok, true);
  chain.intercept = input => input.method === 'eth_call' ? down() : undefined;
  refused(await authority.refresh(binding), 'UNAVAILABLE');
  assert.equal(view(authority).chain.state, 'funded'); assert.equal(view(authority).chainHealth, 'unavailable');
});

for (const [name, change] of [
  ['an older finalized height', chain => { chain.finalized = block(9, 'c'); }],
  ['another hash at the same height', chain => { chain.finalized = block(10, 'c'); }],
  ['a funded escrow reading absent later', chain => { chain.finalized = block(11, 'c'); chain.escrow = absent; }],
]) test(`${name} is a conflict, not a replacement`, async t => {
  const { chain, compose } = setup(t), authority = compose();
  assert.equal((await authority.refresh(binding)).ok, true);
  const before = view(authority).chain;
  change(chain);
  refused(await authority.refresh(binding), 'INTEGRITY_FAILURE');
  assert.equal(view(authority).chain, before); assert.equal(view(authority).chainHealth, 'reorged');
  assert.equal(authority.readConflict().previous, before);
  chain.intercept = down;
  refused(await authority.refresh(binding), 'UNAVAILABLE');
  assert.equal(view(authority).chainHealth, 'reorged', 'a failed read does not clear the conflict');
});

test('an anchor that changes between the state read and its recheck yields no observation', async t => {
  const { chain, compose } = setup(t), authority = compose();
  chain.intercept = input => input.method === 'eth_getBlockByNumber' && input.params[0] === '0xa' ? block(10, 'c') : undefined;
  refused(await authority.refresh(binding), 'INTEGRITY_FAILURE');
  assert.equal(view(authority).chain, null); assert.equal(view(authority).chainHealth, 'reorged');
});

test('abort and invalidation cancel the read, reach the provider signal and discard the late response', async t => {
  const { chain, compose } = setup(t), authority = compose();
  const aborted = new AbortController(); aborted.abort();
  refused(await authority.refresh(binding, aborted.signal), 'CANCELLED');
  assert.equal(chain.calls.length, 0);

  for (const cancel of [controller => controller.abort(), () => authority.invalidate(binding)]) {
    let release, signal;
    chain.calls.length = 0;
    chain.intercept = input => input.method === 'eth_chainId' ? new Promise(resolve => { release = resolve; signal = input.signal; }) : undefined;
    const controller = new AbortController(), reading = authority.refresh(binding, controller.signal);
    await new Promise(resolve => setImmediate(resolve));
    cancel(controller);
    refused(await reading, 'CANCELLED');
    assert.equal(signal.aborted, true);
    release('0x7a69'); await new Promise(resolve => setImmediate(resolve));
    assert.equal(chain.calls.length, 1, 'no follow-up read after cancellation');
    assert.equal(view(authority).chain, null); assert.equal(view(authority).chainHealth, 'loading');
  }
});
