import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createSolanaLocalRpc, createSolanaLocalSendRpc } from '../src/solana-localnet/rpc.ts';
import { parseSolanaCommand } from '../src/solana-localnet/validation.ts';
import { MAX_BACKUP_BYTES } from '../../../packages/schemas/index.ts';

test('RPC transport preserves actual genesis and fences allowed methods, replies and disposal', async t => {
  const seen = []; let mode = 'normal';
  const server = createServer(async (request, response) => {
    let text = ''; for await (const chunk of request) text += chunk;
    const value = JSON.parse(text); seen.push(value);
    const reply = { jsonrpc: '2.0', id: mode === 'wrong-id' ? value.id + 1 : value.id, result: 'actual-validator-genesis' };
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const rpc = createSolanaLocalRpc(`http://127.0.0.1:${server.address().port}/`);
  assert.equal(await rpc.request({ method: 'getGenesisHash', params: [] }), 'actual-validator-genesis');
  await assert.rejects(rpc.request({ method: 'requestAirdrop', params: [] }), { message: 'RPC_UNAVAILABLE' });
  await assert.rejects(rpc.request({ method: 'sendTransaction', params: ['AAAA', { encoding: 'base64', skipPreflight: true, maxRetries: 0 }] }), { message: 'RPC_UNAVAILABLE' });
  assert.equal(seen.length, 1);
  mode = 'wrong-id'; await assert.rejects(rpc.request({ method: 'getGenesisHash' }), { message: 'RPC_UNAVAILABLE' });
  rpc.dispose(); await assert.rejects(rpc.request({ method: 'getGenesisHash' }), { message: 'RPC_UNAVAILABLE' }); assert.equal(seen.length, 2);
});
test('dedicated sendTransaction HTTP port makes one non-retrying request and normalizes every error', async t => {
  const seen = []; let mode = 'ok';
  const server = createServer(async (request, response) => {
    let text = ''; for await (const chunk of request) text += chunk;
    const value = JSON.parse(text); seen.push(value);
    if (mode === 'http-503') { response.writeHead(503).end('SECRET upstream 503'); return; }
    if (mode === 'rpc-error') {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        jsonrpc: '2.0', id: value.id, error: { code: -32002, message: 'SECRET rpc error' },
      })); return;
    }
    if (mode === 'wrong-id') {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        jsonrpc: '2.0', id: value.id + 1, result: 'sig',
      })); return;
    }
    if (mode === 'bad-json') { response.writeHead(200).end('not-json'); return; }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      jsonrpc: '2.0', id: value.id, result: '5'.repeat(88),
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const sendRpc = createSolanaLocalSendRpc(`http://127.0.0.1:${server.address().port}/`);
  const validOpts = { encoding: 'base64', skipPreflight: true, maxRetries: 0 };
  assert.equal(await sendRpc.sendTransaction('AAAA', validOpts), '5'.repeat(88));
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { jsonrpc: '2.0', id: 1, method: 'sendTransaction', params: ['AAAA', validOpts] });
  for (const m of ['http-503', 'rpc-error', 'wrong-id', 'bad-json']) {
    mode = m;
    const before = seen.length;
    await assert.rejects(sendRpc.sendTransaction('AAAA', validOpts), error => error.message === 'RPC_UNAVAILABLE');
    assert.equal(seen.length, before + 1, `${m}: single attempt, zero retry loop`);
  }
  const beforeInvalid = seen.length;
  for (const badOpts of [
    { encoding: 'base64', skipPreflight: true, maxRetries: 1 },
    { encoding: 'base64', skipPreflight: false, maxRetries: 0 },
    { encoding: 'base58', skipPreflight: true, maxRetries: 0 },
    { ...validOpts, extra: true },
    Object.defineProperty({ encoding: 'base64', skipPreflight: true }, 'maxRetries', { get: () => 0, enumerable: true }),
  ]) {
    await assert.rejects(sendRpc.sendTransaction('AAAA', badOpts), error => error.message === 'RPC_UNAVAILABLE');
  }
  await assert.rejects(sendRpc.sendTransaction('', validOpts), error => error.message === 'RPC_UNAVAILABLE');
  assert.equal(seen.length, beforeInvalid, 'invalid send options never issue HTTP requests');
  sendRpc.dispose();
  await assert.rejects(sendRpc.sendTransaction('AAAA', validOpts), error => error.message === 'RPC_UNAVAILABLE');
  assert.equal(seen.length, beforeInvalid);
});
test('Worker command parser refuses funding, generic signing, hidden fields and malformed recovery input', () => {
  const id = 'ab'.repeat(32);
  for (const input of [{ type: 'fund', tradeId: id }, { type: 'review.prepare', action: 'fund', tradeId: id },
    { type: 'rpc', method: 'sendTransaction' }, { type: 'wallet.sign', message: 'anything' },
    { type: 'profile.lock', extra: true }, { type: 'recovery.import', text: '{}', role: 'operator' }]) assert.throws(() => parseSolanaCommand(input));
  assert.deepEqual(parseSolanaCommand({ type: 'review.prepare', action: 'release', tradeId: id, fiatReceiptConfirmed: true }),
    { type: 'review.prepare', action: 'release', tradeId: id, fiatReceiptConfirmed: true });
});
test('restore input is bounded before copying and cannot invoke a caller-owned iterator', () => {
  let iterated = 0;
  const bytes = new Uint8Array([1, 2, 3]);
  Object.defineProperty(bytes, Symbol.iterator, { value() { iterated++; throw Error('caller iterator'); } });
  const command = { type: 'backup.restore', bytes, sourcePassphrase: 'source', destinationPassphrase: 'destination' };
  assert.deepEqual(parseSolanaCommand(command).bytes, new Uint8Array([1, 2, 3])); assert.equal(iterated, 0);
  const oversized = new Uint8Array(MAX_BACKUP_BYTES + 1);
  Object.defineProperty(oversized, Symbol.iterator, { value() { iterated++; throw Error('caller iterator'); } });
  assert.throws(() => parseSolanaCommand({ ...command, bytes: oversized })); assert.equal(iterated, 0);
});
