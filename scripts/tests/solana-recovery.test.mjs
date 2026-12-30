// Fake RPC only, built from the chain-solana fixtures. No Solana validator runs here and none of this proves on-chain behaviour.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindSolanaTrade } from '../../packages/chain-solana/src/bind.ts';
import { parseLegacyMessage } from '../../packages/chain-solana/src/message.ts';
import { createRecoveryDocument } from '../../packages/chain-solana/src/recovery.ts';
import { BUYER, makeCluster, SELLER } from '../../packages/chain-solana/test/lifecycle-support.mjs';
import { account, ata, bindingOf, CHAIN_TIME, clockBytes, CLOCK, enc, escrowBytes, key, LOADER, makeRegistry, makeTerms, MINT, mintBytes, ok, PROGRAM,
  PROGRAM_DATA, programDataBytes, rentBytes, RENT, SPL_2022_PROGRAM, SPL_PROGRAM, SYSTEM, SYSVAR, tokenBytes, WSOL } from '../../packages/chain-solana/test/support.mjs';

const { inspectSolanaRecovery, planSolanaRecovery, parseSolanaRecoveryBytes, solanaRecoveryFailure } = await import('../recovery/solana-recovery.mjs');
const { runSolanaRecoveryCli } = await import('../recovery/solana-cli.mjs');
const CLI = fileURLToPath(new URL('../recovery/solana-cli.mjs', import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), 'solana-recovery-'));
test.after(() => rm(temporary, { recursive: true, force: true }));

const NO_BYTES = new Uint8Array(0), WALLET_RENT = 128 * 6960;
function world(kind = 'native', o = {}) {
  const terms = makeTerms(kind, { seller: SELLER.address, buyer: BUYER.address, ...o.terms });
  const cluster = makeCluster(terms, o);
  const document = JSON.parse(JSON.stringify(ok(createRecoveryDocument(ok(bindSolanaTrade(makeRegistry(), bindingOf(terms), terms))))));
  return { terms, cluster, document, options: { document, request: input => cluster.rpc.request(input) } };
}
const wallet = (env, pair, lamports, o) => env.cluster.world.accounts.set(pair.address, account(NO_BYTES, SYSTEM, { ...o, lamports }));
/** Sends the finalized and the confirmed reads to different worlds. */
function split(env, confirmed) {
  env.options.request = input => (input.params?.some(value => value?.commitment === 'confirmed') ? confirmed : env).cluster.rpc.request(input);
}
const exitsOf = result => Object.fromEntries(result.exits.map(item => [item.action, item.eligible ? 'yes' : item.reason]));
async function refused(work, code, reason) {
  const failure = await work.then(value => assert.fail(`printed ${value.kind}`), solanaRecoveryFailure);
  assert.equal(failure.code, code, JSON.stringify(failure));
  assert.equal(failure.reason, reason);
  assert.doesNotMatch(JSON.stringify(failure), /SECRET|Base64|instructions/);
  return failure;
}
const plan = (env, action, role = 'seller', more = {}) => planSolanaRecovery({ ...env.options, expectProgram: PROGRAM, action, role, ...more });

test('inspect reports state, amount, expiry and why each exit is open or closed, from finalized chain time', async () => {
  const env = world();
  const result = await inspectSolanaRecovery(env.options);
  assert.equal(result.finalized.decision, 'funded');
  assert.equal(result.finalized.payout, 'not-applicable');
  assert.deepEqual(result.terms.amount, { baseUnits: '500000000', decimal: '0.5', unit: 'SOL' });
  assert.equal(result.terms.expirySeconds, String(CHAIN_TIME + 3600));
  assert.equal(result.originalRecipient, null, 'no recipient is decided while the escrow is funded');
  assert.equal(result.latest.commitment, 'confirmed');
  assert.deepEqual(exitsOf(result), { release: 'yes', refund: 'before-deadline', payout: 'not-terminal' });
  assert.deepEqual(result.warnings, ['program-pinned-by-document-only']);
  // The local clock is years away from the fixture chain time in one of these cases, so it cannot be the source.
  for (const [offset, expected] of [[3299, 'yes'], [3300, 'deadline-margin'], [3599, 'deadline-margin'], [3600, 'deadline-margin']]) {
    env.cluster.time = CHAIN_TIME + offset; env.cluster.sync();
    const exits = exitsOf(await inspectSolanaRecovery(env.options));
    assert.equal(exits.release, expected, String(offset));
    assert.equal(exits.refund, offset < 3600 ? 'before-deadline' : 'yes', String(offset));
  }
});

test('only read methods are used and the budget holds', async () => {
  const env = world('native', { world: { escrow: { state: 1 } } });
  await plan(env, 'payout', 'buyer');
  const methods = env.cluster.calls.map(call => call.method);
  assert.deepEqual([...new Set(methods)].sort(), ['getBlock', 'getGenesisHash', 'getLatestBlockhash', 'getMultipleAccounts']);
  assert.ok(methods.length <= 20, String(methods.length));
  assert.equal(env.cluster.sendCalls.length, 0);
});

test('a decision is never a payout, and lamports alone never prove one', async () => {
  for (const [state, decision, recipient] of [[1, 'released', BUYER], [2, 'refunded', SELLER]]) {
    const env = world('native', { world: { escrow: { state } } });
    // The recipient is already rich: that says nothing about this escrow.
    wallet(env, recipient, 9_000_000_000);
    let result = await inspectSolanaRecovery(env.options);
    assert.equal(result.finalized.decision, decision);
    assert.equal(result.finalized.payout, 'pending');
    assert.equal(result.originalRecipient.address, recipient.address);
    assert.deepEqual(exitsOf(result), { release: 'not-funded', refund: 'not-funded', payout: 'yes' });
    env.cluster.setEscrow({ state, paid: 1 });
    result = await inspectSolanaRecovery(env.options);
    assert.equal(result.finalized.payout, 'complete');
    assert.equal(exitsOf(result).payout, 'paid-out');
    await refused(plan(env, 'payout'), 'CONFLICT', 'paid-out');
    // The principal has gone but the escrow says unpaid: contradictory, not "paid".
    env.cluster.setEscrow({ state }, 2_436_000);
    await refused(inspectSolanaRecovery(env.options), 'INTEGRITY_FAILURE');
  }
});

test('plans are unsigned, decoded from their own bytes and bound to the stored recipient', async () => {
  const env = world(), release = await plan(env, 'release');
  const message = parseLegacyMessage(new Uint8Array(Buffer.from(release.unsigned.messageBase64, 'base64')));
  const wire = Buffer.from(release.unsigned.transactionBase64, 'base64');
  assert.equal(message.accountKeys[0], SELLER.address);
  assert.equal(wire[0], 1);
  assert.ok(wire.subarray(1, 65).every(byte => byte === 0), 'the signature slot is empty');
  assert.deepEqual(release.effect, { paysOut: false, decision: 'released', laterPayoutRole: 'buyer', laterPayoutAddress: BUYER.address });
  assert.deepEqual(release.decoded.instructions.map(item => item.name), ['release']);
  assert.deepEqual(release.decoded.instructions[0].accounts.map(item => item.label), ['seller', 'escrow']);
  assert.equal(release.decoded.recentBlockhash, release.expires.blockhash);
  assert.equal(BigInt(release.expires.lastValidBlockHeight) - BigInt(release.expires.observedBlockHeight), 150n);
  env.cluster.time = CHAIN_TIME + 3600; env.cluster.sync();
  assert.deepEqual((await plan(env, 'refund')).decoded.requiredSigners, [SELLER.address]);
  for (const [state, recipient] of [[1, BUYER], [2, SELLER]]) for (const role of ['seller', 'buyer']) {
    const done = world('native', { world: { escrow: { state } } });
    // A caller-supplied recipient is not an option and changes nothing.
    const payout = await plan(done, 'payout', role, { recipient: key('attacker') });
    assert.equal(payout.effect.recipient.address, recipient.address);
    assert.equal(payout.decoded.feePayer, role === 'seller' ? SELLER.address : BUYER.address);
    assert.deepEqual(payout.decoded.instructions.at(-1).accounts.map(item => item.address), [done.document.escrow.address, recipient.address]);
    assert.doesNotMatch(JSON.stringify(payout), new RegExp(key('attacker')));
  }
});

test('closed exits, wrong roles and bad arguments print no message', async () => {
  const env = world();
  await refused(plan(env, 'refund'), 'CONFLICT', 'before-deadline');
  await refused(plan(env, 'payout'), 'CONFLICT', 'not-terminal');
  await refused(plan(env, 'release', 'buyer'), 'UNAUTHORIZED', 'seller-only');
  await refused(plan(env, 'sweep'), 'INVALID_INPUT');
  await refused(plan(env, 'payout', 'seller', { maxRentTopUpLamports: '-1' }), 'INVALID_INPUT');
  env.cluster.time = CHAIN_TIME + 3400; env.cluster.sync();
  await refused(plan(env, 'release'), 'CONFLICT', 'deadline-margin');
  const absent = world('native', { absent: true });
  assert.equal((await inspectSolanaRecovery(absent.options)).finalized.decision, 'absent');
  await refused(plan(absent, 'release'), 'CONFLICT', 'not-funded');
});

test('a native recipient that cannot be credited is refused with the exact reason', async () => {
  const small = { terms: { amountBaseUnits: '500000' }, world: { escrow: { state: 1 } } };
  const env = world('native', small);
  const block = await refused(plan(env, 'payout'), 'CONFLICT', 'recipient-rent-shortfall');
  assert.equal(block.recipient, BUYER.address);
  assert.equal(block.shortfallLamports, String(WALLET_RENT - 500_000));
  const seen = (await inspectSolanaRecovery(env.options)).exits.at(-1);
  assert.equal(seen.eligible, false);
  assert.equal(seen.recipientBlock.reason, 'recipient-rent-shortfall');
  wallet(env, BUYER, 10_000_000, { executable: true });
  await refused(plan(env, 'payout'), 'CONFLICT', 'recipient-executable');
  wallet(env, BUYER, WALLET_RENT);
  assert.equal((await plan(env, 'payout')).effect.recipient.address, BUYER.address);
  // The counterparty's account is never needed for this payout.
  env.cluster.world.accounts.set(SELLER.address, { ...account(NO_BYTES, SYSTEM), space: 7 });
  assert.equal((await plan(env, 'payout', 'buyer')).kind, 'plan');
});

test('an escrow rent shortfall needs an explicit top-up limit', async () => {
  const env = world('native', { world: { escrow: { state: 1 } } });
  env.cluster.setEscrow({ state: 1 }, 500_000_000 + 2_436_000 - 1000);
  const exit = (await inspectSolanaRecovery(env.options)).exits.at(-1);
  assert.equal(exit.reason, 'rent-shortfall');
  assert.equal(exit.escrowRentShortfallLamports, '1000');
  await refused(plan(env, 'payout'), 'LIMIT_EXCEEDED', 'escrow-rent-top-up-needed');
  await refused(plan(env, 'payout', 'buyer', { maxRentTopUpLamports: '999' }), 'LIMIT_EXCEEDED', 'escrow-rent-top-up-needed');
  const payout = await plan(env, 'payout', 'buyer', { maxRentTopUpLamports: '1000' });
  assert.equal(payout.effect.escrowRentTopUpLamports, '1000');
  assert.deepEqual(payout.decoded.instructions.map(item => item.name), ['escrow-rent-top-up', 'payout']);
  env.cluster.world.accounts.set(RENT, account(rentBytes(6960, '000000000000f83f'), SYSVAR));
  await refused(plan(env, 'payout'), 'CONFLICT', 'rent-unknown');
});

test('SPL exits use the canonical token account; frozen and foreign destinations are refused', async () => {
  const env = world('spl', { world: { escrow: { state: 1 } } }), destination = ata(BUYER.address, MINT);
  const payout = await plan(env, 'payout', 'seller');
  assert.deepEqual(payout.effect.amount, { baseUnits: '25000000', decimal: '25', unit: MINT });
  assert.equal(payout.effect.recipient.destination, destination);
  assert.deepEqual(payout.decoded.instructions.map(item => item.name), ['create-token-account-if-missing', 'payout']);
  assert.equal(payout.decoded.instructions.at(-1).accounts[3].address, destination);
  const put = data => env.cluster.world.accounts.set(destination, data);
  put(account(tokenBytes({ owner: BUYER.address, state: 2 }), SPL_PROGRAM));
  await refused(plan(env, 'payout'), 'CONFLICT', 'destination-frozen');
  put(account(tokenBytes({ owner: key('thief') }), SPL_PROGRAM));
  await refused(plan(env, 'payout'), 'CONFLICT', 'destination-wrong-owner');
  put(account(tokenBytes({ owner: BUYER.address }), SPL_2022_PROGRAM));
  await refused(plan(env, 'payout'), 'CONFLICT', 'destination-not-spl-token');
  const frozen = world('spl', { world: { escrow: { state: 1 }, vault: { state: 2 } } });
  await refused(plan(frozen, 'payout'), 'CONFLICT', 'vault-frozen');
  // The document's decimals must match the mint, or every displayed amount would be wrong.
  const decimals = world('spl');
  decimals.cluster.world.accounts.set(MINT, account(mintBytes({ decimals: 9 }), SPL_PROGRAM));
  await refused(inspectSolanaRecovery(decimals.options), 'INTEGRITY_FAILURE');
});

test('Token-2022 and wrapped SOL documents are refused before any read', async () => {
  for (const change of [{ tokenProgram: SPL_2022_PROGRAM }, { mint: WSOL }]) {
    const { encodeSolanaTerms } = await import('../../packages/domain/index.ts');
    const env = world('spl'), document = structuredClone(env.document);
    Object.assign(document.terms, change);
    document.asset.mint = document.terms.mint;
    const bytes = encodeSolanaTerms(document.terms), { createHash } = await import('node:crypto');
    document.termsBytesBase64 = Buffer.from(bytes).toString('base64');
    document.termsHash = createHash('sha256').update(bytes).digest('hex');
    await refused(inspectSolanaRecovery({ ...env.options, document }), 'UNSUPPORTED_PROVIDER');
    assert.equal(env.cluster.calls.length, 0);
  }
});

test('a document that disagrees with itself, its pins or its bounds is refused before any read', async () => {
  const cases = [
    [d => { d.escrow.address = key('evil'); }, 'INTEGRITY_FAILURE'], [d => { d.escrow.bump ^= 1; }, 'INTEGRITY_FAILURE'],
    [d => { d.network.genesisHash = key('other'); }, 'INTEGRITY_FAILURE'], [d => { d.network.programId = key('other'); }, 'INTEGRITY_FAILURE'],
    [d => { d.terms.amountBaseUnits = '1'; }, 'INTEGRITY_FAILURE'], [d => { d.roles.buyer = key('thief'); }, 'INTEGRITY_FAILURE'],
    [d => { d.asset.decimals = 6; }, 'INTEGRITY_FAILURE'], [d => { d.network.programDataSha256 = 'xyz'; }, 'INVALID_INPUT'],
    [d => { d.recipient = key('thief'); }, 'INVALID_INPUT'], [d => { d.format = 'p2p-offramp/solana-spl-escrow-recovery/v1'; }, 'UNSUPPORTED_VERSION'],
    [d => { d.network.environment = 'mainnet'; }, 'UNSUPPORTED_PROVIDER', 'mainnet'],
  ];
  for (const [change, code, reason] of cases) {
    const env = world();
    change(env.document);
    await refused(plan(env, 'release'), code, reason);
    assert.equal(env.cluster.calls.length, 0);
  }
  const parse = async text => parseSolanaRecoveryBytes(enc.encode(text)), good = JSON.stringify(world().document);
  assert.equal((await parse(good)).termsHash.length, 64);
  await refused(parse(good.replace('{"format"', '{"__proto__":{"polluted":1},"format"')), 'INVALID_INPUT');
  await refused(parse(good.replace('{"format"', '{"format":"x","format"')), 'INVALID_INPUT');
  await refused(parse(' '.repeat(16_385)), 'LIMIT_EXCEEDED');
  await refused(parse('null'), 'INVALID_INPUT');
  assert.equal({}.polluted, undefined);
  const env = world();
  await refused(plan(env, 'release', 'seller', { expectProgram: key('known-program') }), 'ASSET_MISMATCH', 'program-not-expected');
  assert.deepEqual((await plan(env, 'release', 'seller', { expectProgram: PROGRAM })).warnings, []);
});

test('a plan needs a program ID from outside the document, even when the document and the chain agree', async t => {
  // The chain confirms everything this document says, which is also what a forged document for a harmful program looks like.
  const env = world();
  for (const [action, role] of [['release', 'seller'], ['refund', 'seller'], ['payout', 'buyer']]) {
    await refused(plan(env, action, role, { expectProgram: undefined }), 'INVALID_INPUT', 'expect-program-required');
  }
  await refused(plan(env, 'release', 'seller', { expectProgram: null }), 'INVALID_INPUT');
  await refused(plan(env, 'release', 'seller', { expectProgram: 'not-a-key' }), 'INVALID_INPUT');
  assert.equal(env.cluster.calls.length, 0, 'refused before any read');
  const base = ['--document', await save(env.document), '--rpc', await rpcServer(t, env)];
  await refused(runSolanaRecoveryCli(['plan', 'release', ...base, '--role', 'seller']), 'INVALID_INPUT', 'expect-program-required');
  await refused(runSolanaRecoveryCli(['plan', 'release', ...base, '--role', 'seller', '--expect-program', key('trusted')]), 'ASSET_MISMATCH', 'program-not-expected');
  assert.equal(env.cluster.calls.length, 0);
  const seen = await runSolanaRecoveryCli(['inspect', ...base]);
  assert.deepEqual(seen.warnings, ['program-pinned-by-document-only'], 'inspect stays available and says that nothing pinned the program');
});

test('a hostile or wrong endpoint never yields a plan', async () => {
  const escrow = env => env.cluster.escrow.address, set = (env, address, value) => env.cluster.world.accounts.set(address, value);
  const lamports = 502_436_000, cases = {
    genesis: [env => { env.cluster.world.genesis = key('wrong'); }, 'WRONG_CHAIN'],
    'program image': [env => set(env, PROGRAM_DATA, account(programDataBytes({ elf: enc.encode('\x7fELF other') }), LOADER))],
    'upgradeable program': [env => set(env, PROGRAM_DATA, account(programDataBytes({ option: 1 }), LOADER))],
    'wrong owner': [env => set(env, escrow(env), account(escrowBytes(env.terms), key('other-program'), { lamports }))],
    discriminator: [env => { const bytes = escrowBytes(env.terms); bytes[0] ^= 1; set(env, escrow(env), account(bytes, PROGRAM, { lamports })); }],
    truncated: [env => set(env, escrow(env), account(escrowBytes(env.terms).slice(0, 221), PROGRAM, { lamports }))],
    'swapped buyer': [env => set(env, escrow(env), account(escrowBytes(env.terms, { buyer: key('thief') }), PROGRAM, { lamports }))],
    'other trade': [env => set(env, escrow(env), account(escrowBytes(env.terms, { termsHash: 'ab'.repeat(32) }), PROGRAM, { lamports })), 'CONFLICT'],
    'clock slot': [env => set(env, CLOCK, account(clockBytes(399), SYSVAR))],
    'short reply': [env => { env.cluster.handle = ({ method }) => method === 'getMultipleAccounts' ? { context: { slot: 400 }, value: [] } : undefined; }],
    'moving block': [env => { let n = 0; env.cluster.handle = ({ method }) => method === 'getBlock' ? { blockhash: key(`b${n++}`), blockHeight: 200, parentSlot: 399 } : undefined; }],
    polluted: [env => { env.cluster.handle = ({ method }) => method === 'getMultipleAccounts' ? JSON.parse('{"__proto__":{"context":{"slot":400},"value":[]}}') : undefined; }],
    'old blockhash': [env => { env.cluster.handle = ({ method }) => method === 'getLatestBlockhash'
      ? { context: { slot: 390 }, value: { blockhash: key('block-390'), lastValidBlockHeight: 340 } } : undefined; }],
    'stretched blockhash': [env => { env.cluster.handle = ({ method }, c) => method === 'getLatestBlockhash'
      ? { context: { slot: c.slot }, value: { blockhash: c.hashOf(c.slot), lastValidBlockHeight: c.height + 9999 } } : undefined; }],
    offline: [env => { env.cluster.handle = () => { throw Error('SECRET provider text'); }; }, 'UNAVAILABLE'],
  };
  for (const [name, [change, code = 'INTEGRITY_FAILURE']] of Object.entries(cases)) {
    const env = world();
    change(env);
    await assert.doesNotReject(refused(plan(env, 'release'), code), name);
  }
  assert.equal({}.context, undefined);
});

test('a newer unfinalized state blocks planning and is only a warning in inspect', async () => {
  const env = world(), newer = world('native', { world: { escrow: { state: 1 } } });
  newer.cluster.advance(20);
  split(env, newer);
  const seen = await inspectSolanaRecovery(env.options);
  assert.equal(seen.finalized.decision, 'funded');
  assert.equal(seen.latest.decision, 'released');
  assert.equal(seen.originalRecipient, null, 'an unfinalized release decides nothing');
  assert.ok(seen.warnings.includes('newer-unfinalized-state'));
  await refused(plan(env, 'release'), 'CONFLICT', 'newer-unfinalized-state');
  // Going backwards is a contradiction: older slot, undone decision, vanished escrow.
  const older = world(); older.cluster.advance(-20);
  split(env, older);
  await refused(inspectSolanaRecovery(env.options), 'INTEGRITY_FAILURE');
  const done = world('native', { world: { escrow: { state: 1 } } }), undone = world(); undone.cluster.advance(20);
  split(done, undone);
  await refused(inspectSolanaRecovery(done.options), 'INTEGRITY_FAILURE');
  const gone = world('native', { absent: true }); gone.cluster.advance(20);
  split(env, gone);
  await refused(inspectSolanaRecovery(env.options), 'INTEGRITY_FAILURE');
  // An endpoint without a confirmed answer must not close a finalized exit.
  split(env, { cluster: { rpc: { request: async () => { throw Error('SECRET'); } } } });
  const result = await plan(env, 'release');
  assert.equal(result.latest, null);
  assert.ok(result.warnings.includes('latest-state-unavailable'));
});

test('cancellation is reported as cancellation', async () => {
  const env = world(), controller = new AbortController();
  controller.abort();
  await refused(inspectSolanaRecovery({ ...env.options, signal: controller.signal }), 'CANCELLED');
  const late = new AbortController();
  env.options.request = () => { late.abort(); return new Promise(() => {}); };
  await refused(inspectSolanaRecovery({ ...env.options, signal: late.signal }), 'CANCELLED');
});

async function serve(t, handle) {
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => handle(chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}, response));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}/`;
}
const rpcServer = (t, env) => serve(t, async ({ id, method, params }, response) => {
  const result = await env.cluster.rpc.request({ method, params });
  response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
});
let files = 0;
async function save(value) {
  const path = join(temporary, `${files++}.json`);
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
  return path;
}
function run(executable, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [executable, ...args], { env: { PATH: process.env.PATH }, cwd: temporary });
    let out = '', err = '';
    child.stdout.on('data', data => { out += data; }); child.stderr.on('data', data => { err += data; });
    child.on('error', reject); child.on('close', status => resolve({ status, out, err }));
  });
}

test('the command runs without the app or a loader and exits nonzero on refusal', async t => {
  const env = world(), rpc = await rpcServer(t, env), document = await save(env.document), pin = ['--expect-program', PROGRAM];
  const good = await run(CLI, ['plan', 'release', '--document', document, '--rpc', rpc, '--role', 'seller', ...pin]);
  assert.equal(good.status, 0, good.out + good.err);
  assert.equal(JSON.parse(good.out).value.effect.decision, 'released');
  const bad = await run(CLI, ['plan', 'refund', '--document', document, '--rpc', rpc, '--role', 'seller', ...pin]);
  assert.equal(bad.status, 1);
  assert.deepEqual(JSON.parse(bad.out), { ok: false, error: { code: 'CONFLICT', reason: 'before-deadline' } });
  const help = await run(CLI, ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.out, /never signs or sends/);
});

test('endpoint policy: no default, no insecure remote, no credentials, no redirect, bounded replies', async t => {
  const env = world(), document = await save(env.document), inspect = rpc => runSolanaRecoveryCli(['inspect', '--document', document, '--rpc', rpc]);
  await refused(runSolanaRecoveryCli(['inspect', '--document', document]), 'INVALID_INPUT');
  for (const url of ['http://192.0.2.1:8899/', 'http://127.0.0.1@example.invalid/', 'https://user:SECRET@example.invalid/', 'ws://127.0.0.1/', 'devnet']) {
    await refused(inspect(url), 'INVALID_INPUT', 'rpc-url');
  }
  const target = await rpcServer(t, env);
  await refused(inspect(await serve(t, (_, response) => { response.writeHead(307, { location: target }).end(); })), 'UNAVAILABLE');
  assert.equal(env.cluster.calls.length, 0, 'the redirect was not followed');
  await refused(inspect(await serve(t, (_, response) => { response.end('x'.repeat(4 * 1024 * 1024 + 1)); })), 'UNAVAILABLE');
  await refused(inspect(await serve(t, (_, response) => { response.end('not json'); })), 'UNAVAILABLE');
  await refused(inspect('http://127.0.0.1:1/'), 'UNAVAILABLE');
});

test('command arguments and files are strict', async t => {
  const env = world(), document = await save(env.document), rpc = await rpcServer(t, env), base = ['--document', document, '--rpc', rpc], pin = ['--expect-program', PROGRAM];
  for (const args of [[], ['inspect'], ['send', ...base], ['inspect', ...base, '--role', 'seller'], ['plan', ...base, ...pin, '--role', 'seller'],
    ['plan', 'release', ...base, ...pin], ['plan', 'release', 'refund', ...base, ...pin, '--role', 'seller'], ['inspect', ...base, '--rpc', rpc],
    ['plan', 'payout', ...base, ...pin, '--role', 'seller', '--recipient', key('thief')], ['inspect', ...base, '--item', '0'],
    ['inspect', ...base, '--expect-program='], ['plan', 'release', ...base, ...pin, '--role', 'seller', '--max-rent-top-up-lamports', '1'],
    ['inspect', ...base, '--help'], ['inspect', '--document', join(temporary, 'missing'), '--rpc', rpc], ['inspect', '--document', temporary, '--rpc', rpc]]) {
    await refused(runSolanaRecoveryCli(args), 'INVALID_INPUT');
  }
  const link = join(temporary, 'link.json');
  await symlink(document, link);
  await refused(runSolanaRecoveryCli(['inspect', '--document', link, '--rpc', rpc]), 'INVALID_INPUT');
  await refused(runSolanaRecoveryCli(['inspect', '--document', await save(' '.repeat(16_385)), '--rpc', rpc]), 'LIMIT_EXCEEDED');
  assert.equal(env.cluster.calls.length, 0);
});

test('an app journal reference is only a cross-check and a warning', async t => {
  const env = world(), rpc = await rpcServer(t, env), document = await save(env.document);
  const item = { recordId: 'a'.repeat(32), intentId: Buffer.alloc(32, 1).toString('base64url'), binding: bindingOf(env.terms), account: SELLER.address,
    action: 'release', storedState: 'sent', chainReference: '1'.repeat(64), nonce: null };
  const inspect = async change => {
    const reference = await save({ format: 'p2p-offramp/offline-recovery-references/v1', authority: 'unverified-offline-reference', localSnapshotRevision: 1,
      items: [{ ...item, ...change }] });
    return runSolanaRecoveryCli(['inspect', '--document', document, '--rpc', rpc, '--reference', reference, '--item', '0']);
  };
  for (const [change, unresolved] of [[{}, true], [{ storedState: 'cancelled' }, true], [{ storedState: 'pending' }, true], [{ storedState: 'finalized' }, false]]) {
    const result = await inspect(change);
    assert.equal(result.journalHint.unresolved, unresolved, JSON.stringify(change));
    assert.equal(result.warnings.includes('earlier-transaction-unresolved'), unresolved);
    assert.equal(result.finalized.decision, 'funded', 'a stored label never becomes chain state');
  }
  await refused(inspect({ binding: { ...item.binding, tradeId: 'ab'.repeat(32) } }), 'CONFLICT', 'reference-mismatch');
  await refused(inspect({ binding: { ...item.binding, networkId: 'other' } }), 'WRONG_CHAIN', 'reference-mismatch');
});

test('the portable package runs from an empty directory', async t => {
  const { buildSolanaRecoveryPackage } = await import('../recovery/build-solana.mjs');
  const env = world(), rpc = await rpcServer(t, env), directory = join(temporary, 'package');
  const built = await buildSolanaRecoveryPackage(directory);
  assert.deepEqual(built.files.map(file => file.path), ['README.md', 'solana-cli.mjs']);
  const result = await run(join(directory, 'solana-cli.mjs'), ['inspect', '--document', await save(env.document), '--rpc', rpc]);
  assert.equal(result.status, 0, result.out + result.err);
  assert.equal(JSON.parse(result.out).value.finalized.decision, 'funded');
  await assert.rejects(buildSolanaRecoveryPackage(directory), 'an existing directory is never replaced');
  const source = await readFile(join(directory, 'solana-cli.mjs'), 'utf8');
  assert.doesNotMatch(source, /__P2P_|from ["']\.\.?\//);
});
