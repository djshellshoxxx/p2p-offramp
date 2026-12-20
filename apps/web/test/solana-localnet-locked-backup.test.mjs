import assert from 'node:assert/strict';
import test from 'node:test';
import { SolanaRecoveryController } from '../src/solana-localnet/controller.ts';
import { deferred, fixture, PASS, success } from './solana-funding-flow-support.mjs';

const exportCommand = profileId => ({ type: 'backup.exportLocked', profileId, uncheckedAcknowledged: true });
const activity = f => [f.data.writes, f.env.cluster.calls.length, f.env.cluster.sendCalls.length,
  f.env.walletFake.calls.connect, f.env.walletFake.calls.sign.length];

test('locked backup requires one known profile and explicit unchecked consent, and returns only committed ciphertext', async t => {
  const f = await fixture(t), send = command => f.controller.dispatch(command);
  success(await f.save(f.proposal()));
  const expected = success(await send({ type: 'backup.export' })).backupBytes;
  const request = exportCommand(f.id), before = activity(f);
  assert.equal((await send(request)).code, 'UNAUTHORIZED', 'a locked export is refused in an open session');
  success(await send({ type: 'profile.lock' }));
  for (const command of [exportCommand('bad'), { ...request, uncheckedAcknowledged: false },
    { ...request, uncheckedAcknowledged: 1 }, { type: request.type, profileId: f.id }, { ...request, passphrase: PASS }]) {
    assert.equal((await send(command)).code, 'INVALID_INPUT');
  }
  assert.equal((await send(exportCommand('b'.repeat(32)))).code, 'UNAUTHORIZED');
  const result = success(await send(request));
  assert.deepEqual(Object.keys(result).sort(), ['backupAuthentication', 'backupBytes', 'ok', 'snapshot']);
  assert.equal(result.backupAuthentication, 'not-checked'); assert.deepEqual(result.backupBytes, expected);
  assert.equal(result.snapshot.phase, 'locked'); assert.equal(result.snapshot.profileId, null);
  assert.deepEqual(result.snapshot.proposals, []); assert.deepEqual(result.snapshot.trades, []);
  assert.deepEqual(activity(f), before);
});

test('a locked export Worker denies every private path and retires pending bytes on a lock', async t => {
  const f = await fixture(t), before = activity(f), request = exportCommand(f.id);
  const restricted = new SolanaRecoveryController(f.config, f.env.walletFake.wallet, f.env.cluster.rpc, f.env.cluster.sendRpc,
    { store: f.data, exportOnly: true });
  t.after(() => restricted.dispose());
  const send = command => restricted.dispatch(command);
  assert.equal((await send(request)).code, 'UNAUTHORIZED', 'inventory is required');
  success(await send({ type: 'status' }));
  for (const command of [{ type: 'profile.unlock', profileId: f.id, passphrase: PASS },
    { type: 'profile.create', passphrase: PASS }, { type: 'backup.export' }, { type: 'refresh' },
    { type: 'recovery.export', tradeId: 'a'.repeat(64) }, { type: 'wallet.connect', tradeId: 'a'.repeat(64) }]) {
    assert.equal((await send(command)).code, 'WALLET_REQUIRED');
  }
  const entered = deferred(), complete = deferred(), read = f.data.get;
  f.data.get = async id => { entered.resolve(); await complete.promise; return read(id); };
  const pending = send(request); await entered.promise;
  success(await send({ type: 'profile.lock' })); complete.resolve();
  const result = await pending; assert.equal(result.ok, false); assert.equal(result.backupBytes, undefined);
  assert.equal(success(await send(request)).backupAuthentication, 'not-checked');
  assert.deepEqual(activity(f), before);
});
