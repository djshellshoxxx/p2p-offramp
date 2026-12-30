import test from 'node:test';
import assert from 'node:assert/strict';
import { createSolanaWalletBridge } from '../src/solana-localnet/wallet-bridge.ts';

const transaction = Buffer.from(new Uint8Array(100).fill(7)).toString('base64');
const account = { address: 'wallet-role', publicKey: new Uint8Array(32).fill(4), chains: ['solana:localnet'], features: ['solana:signTransaction'] };
function fixture(now = () => 1000, mono = () => 5000) {
  let listener, signs = 0, settle;
  const wallet = { accounts: [account], features: {
    'standard:connect': { version: '1.0.0', async connect() { return { accounts: wallet.accounts }; } },
    'standard:events': { version: '1.0.0', on(_event, fn) { listener = fn; return () => { listener = undefined; }; } },
    'solana:signTransaction': { version: '1.0.0', supportedTransactionVersions: ['legacy'], async signTransaction(input) {
      signs++; await new Promise(resolve => { settle = resolve; }); return [{ signedTransaction: input.transaction }];
    } },
    'solana:signAndSendTransaction': { signAndSendTransaction() { assert.fail('sign and send must never be reached'); } },
  } };
  let invalidations = 0;
  const bridge = createSolanaWalletBridge(wallet, () => { invalidations++; }, now, mono);
  const request = { method: 'signTransaction', account: account.address, chain: 'solana:localnet', transaction };
  const review = { id: 'review', expiresAtMs: 1500, monotonicExpiresAtMs: 5500, walletRequest: request };
  return { bridge, wallet, request, review, change() { listener?.({ accounts: [] }); }, settle() { settle(); }, get signs() { return signs; }, get invalidations() { return invalidations; } };
}
const connect = async f => { f.bridge.beginConnect(); return f.bridge.request({ method: 'connect' }); };
test('wallet connect and sign-only prompts require explicit one-shot document capabilities', async () => {
  const f = fixture();
  await assert.rejects(f.bridge.request({ method: 'connect' }));
  assert.equal((await connect(f)).accounts[0].address, account.address);
  await assert.rejects(f.bridge.request(f.request));
  f.bridge.beginReview(f.review);
  const result = f.bridge.request(f.request); await Promise.resolve();
  assert.equal(f.signs, 1); f.settle(); await result;
  await assert.rejects(f.bridge.request(f.request));
  f.bridge.dispose();
});
test('exact transaction, chain and account substitutions never prompt a wallet', async () => {
  for (const changes of [{ transaction: Buffer.from(new Uint8Array(100).fill(8)).toString('base64') }, { account: 'other' }, { chain: 'solana:devnet' }, { method: 'signAndSendTransaction' }]) {
    const f = fixture(); await connect(f); f.bridge.beginReview(f.review);
    await assert.rejects(f.bridge.request({ ...f.request, ...changes })); assert.equal(f.signs, 0); f.bridge.dispose();
  }
});
test('cancel and account changes retain the physical prompt slot until settlement and discard the result', async () => {
  const f = fixture(); await connect(f); f.bridge.beginReview(f.review);
  const result = f.bridge.request(f.request); await Promise.resolve();
  f.bridge.revoke();
  assert.throws(() => f.bridge.beginReview(f.review));
  assert.throws(() => f.bridge.beginConnect());
  f.change(); assert.equal(f.invalidations, 1);
  f.settle(); await assert.rejects(result); assert.equal(f.signs, 1); f.bridge.dispose();
});
test('changed account identity without an event is detected before prompt dispatch', async () => {
  const f = fixture(); await connect(f); f.bridge.beginReview(f.review);
  f.wallet.accounts = [{ ...account, publicKey: new Uint8Array(32).fill(9) }];
  await assert.rejects(f.bridge.request(f.request)); assert.equal(f.signs, 0); f.bridge.dispose();
});
test('expired reviews and wallets without change events fail closed', () => {
  const f = fixture(); assert.throws(() => f.bridge.beginReview({ ...f.review, expiresAtMs: 1000 })); f.bridge.dispose();
  const g = fixture(); g.bridge.dispose(); delete g.wallet.features['standard:events'];
  assert.throws(() => createSolanaWalletBridge(g.wallet, () => {}));
});
test('wallet byte views are bounded before copy and custom iterators never execute', async () => {
  const f = fixture(); let iterated = 0;
  const key = new Uint8Array(32).fill(4);
  Object.defineProperty(key, Symbol.iterator, { value() { iterated++; throw Error('external iterator'); } });
  f.wallet.accounts = [{ ...account, publicKey: key }];
  await connect(f); assert.equal(iterated, 0); f.bridge.dispose();
  const g = fixture(); const oversized = new Uint8Array(1233);
  Object.defineProperty(oversized, Symbol.iterator, { value() { iterated++; throw Error('external iterator'); } });
  g.wallet.accounts = [{ ...account, publicKey: oversized }];
  await assert.rejects(connect(g)); assert.equal(iterated, 0); g.bridge.dispose();
});

test('a wallet reply arriving at the signing deadline is discarded and cannot re-use the grant', async t => {
  let time = 1000;
  const f = fixture(() => time);
  t.after(() => f.bridge.dispose());
  await connect(f); f.bridge.beginReview(f.review);
  const pending = f.bridge.request(f.request);
  assert.equal(f.signs, 1);
  time = f.review.expiresAtMs;
  f.settle(); await assert.rejects(pending, /WALLET_UNAUTHORIZED/);
  time = 1000;
  await assert.rejects(f.bridge.request(f.request));
  f.bridge.beginReview(f.review)();
});

test('provider accessors cannot extend a review during account validation', async t => {
  let time = 1000;
  const f = fixture(() => time);
  t.after(() => f.bridge.dispose());
  await connect(f); f.bridge.beginReview(f.review);
  Object.defineProperty(f.wallet, 'accounts', { get() { time = 1500; return [account]; } });
  const result = f.bridge.request(f.request);
  if (f.signs) f.settle();
  await assert.rejects(result, /WALLET_UNAUTHORIZED/);
  assert.equal(f.signs, 0);
});

test('a stalled or rolled-back wall clock cannot extend the original Worker signing budget', async t => {
  let wall = 1000, mono = 5499;
  const f = fixture(() => wall, () => mono);
  t.after(() => f.bridge.dispose());
  await connect(f);
  for (const deadline of [undefined, NaN, Infinity, mono]) {
    assert.throws(() => f.bridge.beginReview({ ...f.review, monotonicExpiresAtMs: deadline }));
  }
  f.bridge.beginReview(f.review);
  const held = f.bridge.request(f.request);
  assert.equal(f.signs, 1);
  wall = 900; mono = 5500; f.settle();
  await assert.rejects(held, /WALLET_UNAUTHORIZED/);
  assert.throws(() => f.bridge.beginReview(f.review));
});

test('a shorter wall budget also bounds monotonic signing time', async t => {
  let wall = 1499, mono = 5000;
  const f = fixture(() => wall, () => mono);
  t.after(() => f.bridge.dispose());
  await connect(f); f.bridge.beginReview(f.review);
  mono++; wall = 1000;
  const result = f.bridge.request(f.request);
  if (f.signs) f.settle();
  await assert.rejects(result, /WALLET_UNAUTHORIZED/);
  assert.equal(f.signs, 0);
});

class PrototypeWalletAccount {
  #address; #publicKey; #chains; #features;
  constructor({ address, publicKey, chains, features }) {
    this.#address = address;
    this.#publicKey = new Uint8Array(publicKey);
    this.#chains = Object.freeze([...chains]);
    this.#features = Object.freeze([...features]);
  }
  get address() { return this.#address; }
  get publicKey() { return this.#publicKey; }
  get chains() { return this.#chains; }
  get features() { return this.#features; }
}

test('Wallet Standard accounts using private fields and prototype getters work for connect and signTransaction', async t => {
  const protoAccount = new PrototypeWalletAccount(account);
  assert.equal(Object.getOwnPropertyDescriptor(protoAccount, 'address'), undefined, 'fields live on the prototype');
  let signedInput = null;
  const f = fixture();
  t.after(() => f.bridge.dispose());
  f.wallet.accounts = [protoAccount];
  const originalSign = f.wallet.features['solana:signTransaction'].signTransaction;
  f.wallet.features['solana:signTransaction'].signTransaction = async input => {
    signedInput = input;
    return originalSign(input);
  };
  const connected = await connect(f);
  assert.equal(connected.accounts.length, 1);
  assert.equal(connected.accounts[0].address, account.address);
  assert.deepEqual(connected.accounts[0].publicKey, account.publicKey);
  assert.deepEqual(connected.accounts[0].chains, account.chains);
  assert.deepEqual(connected.accounts[0].features, account.features);
  // Output crossing to the Worker must still be plain own data properties.
  for (const key of ['address', 'publicKey', 'chains', 'features']) {
    assert.ok('value' in Object.getOwnPropertyDescriptor(connected.accounts[0], key), `copied ${key} is an own data property`);
  }
  f.bridge.beginReview(f.review);
  const signing = f.bridge.request(f.request);
  await Promise.resolve();
  assert.equal(f.signs, 1);
  assert.equal(signedInput.account, protoAccount, 'signTransaction receives the original ReadonlyWalletAccount instance');
  f.settle();
  const signed = await signing;
  assert.equal(signed.signedTransaction, transaction);
});

test('throwing prototype getters on wallet accounts fail closed with WALLET_UNAUTHORIZED on connect and signTransaction', async t => {
  for (const field of ['address', 'publicKey', 'chains', 'features']) {
    class ThrowingAccount extends PrototypeWalletAccount {
      get [field]() { throw Error(`getter boom: ${field}`); }
    }
    const f = fixture();
    t.after(() => f.bridge.dispose());
    f.wallet.accounts = [new ThrowingAccount(account)];
    await assert.rejects(connect(f), /^Error: WALLET_UNAUTHORIZED$/, `connect throwing ${field}`);
  }
  // A getter that succeeds on connect and starts throwing before signTransaction must fail closed before prompting.
  let explode = false;
  class FlakyAccount extends PrototypeWalletAccount {
    get features() {
      if (explode) throw Error('late getter failure');
      return super.features;
    }
  }
  const g = fixture();
  t.after(() => g.bridge.dispose());
  g.wallet.accounts = [new FlakyAccount(account)];
  await connect(g);
  explode = true;
  g.bridge.beginReview(g.review);
  await assert.rejects(g.bridge.request(g.request), /^Error: WALLET_UNAUTHORIZED$/);
  assert.equal(g.signs, 0);
});

test('prototype getters are read once per validation and invalid getter values still fail closed', async t => {
  let addressReads = 0;
  class SingleReadAccount extends PrototypeWalletAccount {
    get address() { addressReads++; return super.address; }
  }
  const f = fixture();
  t.after(() => f.bridge.dispose());
  f.wallet.accounts = [new SingleReadAccount(account)];
  await connect(f);
  assert.equal(addressReads, 2, 'connect reads account getters once on connect result and once during live-list validation');
  f.bridge.beginReview(f.review);
  const pendingSign = f.bridge.request(f.request);
  await Promise.resolve();
  assert.equal(addressReads, 3, 'signTransaction reads account getters once pre-prompt without redundant rereads');
  f.settle();
  await pendingSign;
  assert.equal(addressReads, 4, 'signTransaction reads account getters once post-prompt without redundant rereads');
  // Mutating publicKey returned by prototype getter after connect is detected on signTransaction.
  let currentKey = new Uint8Array(32).fill(4);
  class MutatingAccount extends PrototypeWalletAccount {
    get publicKey() { return currentKey; }
  }
  const g = fixture();
  t.after(() => g.bridge.dispose());
  g.wallet.accounts = [new MutatingAccount(account)];
  await connect(g);
  currentKey = new Uint8Array(32).fill(9);
  g.bridge.beginReview(g.review);
  await assert.rejects(g.bridge.request(g.request), /^Error: WALLET_UNAUTHORIZED$/);
  assert.equal(g.signs, 0);
  // Invalid values returned from prototype getters still fail validation.
  for (const invalid of [
    { ...account, address: '' },
    { ...account, address: 'a'.repeat(65) },
    { ...account, publicKey: new Uint8Array(31).fill(4) },
    { ...account, chains: Array.from({ length: 17 }, () => 'solana:localnet') },
    { ...account, features: [123] },
  ]) {
    const h = fixture();
    t.after(() => h.bridge.dispose());
    h.wallet.accounts = [new PrototypeWalletAccount(invalid)];
    await assert.rejects(connect(h), /^Error: WALLET_UNAUTHORIZED$/);
  }
});

