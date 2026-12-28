import { acknowledgeAndConnect } from '../../../scripts/lib/solana-localnet-manual-risk.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { transformWithOxc } from 'vite';
import { createSolanaRecoveryClient } from '../src/solana-localnet/client.ts';
import { SolanaRecoveryController } from '../src/solana-localnet/controller.ts';
import { parseSolanaLocalnetConfig, solanaLocalnetConfigDocument } from '../src/solana-localnet/config.ts';
import { configOption } from './solana-localnet-support.mjs';
import { setupClient } from '../../../packages/chain-solana/test/lifecycle-support.mjs';
import { account, RENT, rentBytes, SYSVAR } from '../../../packages/chain-solana/test/support.mjs';
import { createRecoveryDocument } from '../../../packages/chain-solana/src/recovery.ts';
import { openEnvelope, disposeMaterial } from '../../../packages/storage/src/vault-crypto.ts';
import { VaultStorageError } from '../../../packages/storage/src/idb-vault-store.ts';
import { readSolanaVaultRecords } from '../../../scripts/lib/solana-localnet-send-evidence.mjs';

const PASS = 'synthetic Solana payout readiness race test passphrase';
const success = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result; };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

function memoryStore() {
  const rows = new Map();
  return {
    rows,
    async get(id) { return structuredClone(rows.get(id)); },
    async add(row, options) { options?.assertCurrent?.(); assert.equal(rows.has(row.profileId), false); rows.set(row.profileId, structuredClone(row)); },
    async compareAndSwap(before, after, options) {
      options?.assertCurrent?.();
      if (JSON.stringify(rows.get(before.profileId)) !== JSON.stringify(before)) throw new VaultStorageError('CONFLICT');
      rows.set(after.profileId, structuredClone(after));
    },
    async addWithSource(source, next, options) { assert.deepEqual(rows.get(source.profileId), source); await this.add(next, options); },
    async listProfileIds() { return { profileIds: [...rows.keys()].sort(), truncated: false }; },
    subscribeInvalidation() { return () => {}; },
  };
}

async function setupRaceController(t, options = {}) {
  const env = setupClient();
  const data = memoryStore();
  const option = configOption(network => {
    network.genesisHash = network.chainIdentity = env.terms.genesisHash;
    network.deployments[0].artifactSha256 = env.trade.deployment.artifactSha256;
    network.deployments[0].runtime.programDataSha256 = env.trade.deployment.runtime.programDataSha256;
  });
  const config = await parseSolanaLocalnetConfig(solanaLocalnetConfigDocument(option));
  let now = options.now ?? 1_000_000;
  const controller = new SolanaRecoveryController(config, env.walletFake.wallet, env.cluster.rpc, env.cluster.sendRpc, {
    store: data,
    now: () => now,
  });
  t.after(() => { controller.dispose(); env.client.dispose(); });
  const profileId = success(await controller.dispatch({ type: 'profile.create', passphrase: PASS })).snapshot.profileId;
  const receipt = createRecoveryDocument(env.trade);
  assert.equal(receipt.ok, true);
  const document = receipt.value;
  const readVault = async (id = profileId, passphrase = PASS) => {
    const opened = await openEnvelope(data.rows.get(id), passphrase, crypto);
    try { return readSolanaVaultRecords(opened.snapshot); } finally { disposeMaterial(opened.material); }
  };
  success(await controller.dispatch({ type: 'recovery.import', text: JSON.stringify(document), role: options.role ?? 'seller' }));
  success(await acknowledgeAndConnect(controller, { tradeId: document.termsHash }));
  return {
    env, data, config, controller, profileId, document, readVault,
    advanceNow(ms) { now += ms; },
  };
}

async function submitAction(f, action) {
  const prep = success(await f.controller.dispatch({
    type: 'review.prepare',
    tradeId: f.document.termsHash,
    action,
    ...(action === 'release' ? { fiatReceiptConfirmed: true } : {}),
  }));
  const confirmed = success(await f.controller.dispatch({ type: 'review.confirm', reviewId: prep.snapshot.review.id }));
  const signature = f.env.cluster.lastSentSignature();
  return { confirmed, signature };
}

for (const [label, action, escrowState, expectedState] of [
  ['refund (#294)', 'refund', 2, 'refunded'],
  ['release (#283)', 'release', 1, 'released'],
]) {
  test(`${label}: finalized slot advancing at any RPC boundary during settled polling must not expose settled state with disabled payout`, async t => {
    for (let advanceAfterCall = 1; advanceAfterCall <= 10; advanceAfterCall++) {
      await t.test(`advanceAfterCall=${advanceAfterCall}`, async subT => {
        const sub = await setupRaceController(subT);
        if (action === 'refund') {
          sub.env.cluster.advance(1, Number(sub.env.terms.escrowExpirySeconds) - sub.env.cluster.time + 10);
          success(await sub.controller.dispatch({ type: 'refresh' }));
        }
        const { signature } = await submitAction(sub, action);
        const sendsAfterSubmit = sub.env.cluster.sent.length;
        const signsAfterSubmit = sub.env.walletFake.calls.sign.length;

        sub.env.cluster.advance(2);
        const landSlot = sub.env.cluster.slot;
        sub.env.cluster.land(signature, { level: 'confirmed', slot: landSlot });

        let rpcCount = 0;
        let finalizedOnChain = false;
        sub.env.cluster.handle = (input, cluster) => {
          rpcCount++;
          if (!finalizedOnChain && rpcCount === advanceAfterCall) {
            finalizedOnChain = true;
            // Answer the in-flight call with pre-finality state, then advance finalized root immediately after.
            let reply;
            if (input.method === 'getGenesisHash') reply = cluster.world.genesis;
            else if (input.method === 'getSignatureStatuses') {
              reply = {
                context: { slot: cluster.slot },
                value: input.params[0].map(sig => structuredClone(cluster.statuses.get(sig) ?? null)),
              };
            } else if (input.method === 'getMultipleAccounts') {
              reply = {
                context: { apiVersion: '4.1.2', slot: cluster.world.slot },
                value: input.params[0].map(addr => cluster.world.accounts.has(addr) ? structuredClone(cluster.world.accounts.get(addr)) : null),
              };
            } else if (input.method === 'getBlockHeight') reply = cluster.height;
            else if (input.method === 'getBlock') {
              const slot = input.params[0];
              reply = { blockhash: cluster.hashOf(slot), blockHeight: cluster.heightOf(slot), parentSlot: slot - 1 };
            }
            cluster.setEscrow({ state: escrowState });
            cluster.land(signature, { level: 'finalized', slot: landSlot });
            cluster.advance(1);
            return reply;
          }
        };

        // Emulate scripts/test-solana-localnet-browser.mjs settled(): poll refresh() until data-chain-state === expectedState && paidOut === false.
        let trade;
        for (let poll = 0; poll < 3; poll++) {
          const refreshed = success(await sub.controller.dispatch({ type: 'refresh' }));
          trade = refreshed.snapshot.trades[0];
          if (trade.state === expectedState && trade.paidOut === false) break;
        }
        assert.equal(trade.state, expectedState);
        assert.equal(trade.paidOut, false);
        const intent = trade.intents.find(entry => entry.action === action);
        assert.equal(intent.state, 'finalized', `advanceAfterCall=${advanceAfterCall}: expected ${action} intent finalized, got ${intent.state}`);
        assert.equal(trade.canPayout, true, `advanceAfterCall=${advanceAfterCall}: settled state with unpaid principal must admit payout review immediately`);
        assert.equal(sub.env.cluster.sent.length, sendsAfterSubmit, 'refresh must never auto-send');
        assert.equal(sub.env.walletFake.calls.sign.length, signsAfterSubmit, 'refresh must never auto-sign');

        const payoutReview = success(await sub.controller.dispatch({
          type: 'review.prepare',
          tradeId: sub.document.termsHash,
          action: 'payout',
        }));
        assert.equal(payoutReview.snapshot.review.action, 'payout');
        assert.equal(sub.env.cluster.sent.length, sendsAfterSubmit);
      });
    }
  });
}

for (const offset of [0, 1]) test('reconciliation supersedes an older escrow projection even when its successful ' +
  'status slot differs from the pre-reconcile read by ' + offset, async t => {
  const f = await setupRaceController(t);
  const { signature } = await submitAction(f, 'release');
  const sendsAfterSubmit = f.env.cluster.sent.length;

  f.env.cluster.advance(1);
  const landSlot = f.env.cluster.slot;
  let injected = false;
  f.env.cluster.handle = (input, cluster) => {
    if (input.method === 'getMultipleAccounts' && !injected) {
      injected = true;
      // Return funded world for this read, then finalize release before reconcile checks status.
      const reply = {
        context: { apiVersion: '4.1.2', slot: cluster.world.slot },
        value: input.params[0].map(addr => cluster.world.accounts.has(addr) ? structuredClone(cluster.world.accounts.get(addr)) : null),
      };
      cluster.advance(1);
      cluster.setEscrow({ state: 1 });
      cluster.land(signature, { level: 'finalized', slot: landSlot + offset });
      cluster.advance(1);
      return reply;
    }
  };

  const refreshed = success(await f.controller.dispatch({ type: 'refresh' }));
  const trade = refreshed.snapshot.trades[0];
  assert.equal(trade.intents.find(entry => entry.action === 'release').state, 'finalized');
  assert.equal(trade.state, 'released', 'snapshot must not lag behind newly finalized intent');
  assert.equal(trade.paidOut, false);
  assert.equal(trade.canRelease, false);
  assert.equal(trade.canPayout, true);
  assert.equal(f.env.cluster.sent.length, sendsAfterSubmit);
});

test('unknown send outcome finalizing between recover and read (unlock & wallet.connect) reconciles without clearing sendMarkedAt', async t => {
  for (const trigger of ['unlock', 'wallet.connect']) {
    await t.test(trigger, async subT => {
      const f = await setupRaceController(subT);
      f.env.cluster.advance(1, Number(f.env.terms.escrowExpirySeconds) - f.env.cluster.time + 10);
      success(await f.controller.dispatch({ type: 'refresh' }));
      f.env.cluster.sendBehavior = () => { throw Error('withheld send ack'); };
      await submitAction(f, 'refund');
      f.env.cluster.sendBehavior = undefined;
      const sendsAfterSubmit = f.env.cluster.sent.length;
      assert.equal(f.controller.snapshot().trades[0].intents[0].state, 'unknown');
      const markerBefore = (await f.readVault()).intents[0].sendMarkedAt;
      assert.notEqual(markerBefore, null);
      const signature = f.env.cluster.lastSentSignature();

      if (trigger === 'unlock') {
        success(await f.controller.dispatch({ type: 'profile.lock' }));
      }
      f.env.cluster.advance(2);
      const landSlot = f.env.cluster.slot;
      f.env.cluster.land(signature, { level: 'confirmed', slot: landSlot });
      let injected = false;
      f.env.cluster.handle = (input, cluster) => {
        if (input.method === 'getSignatureStatuses' && !injected) {
          injected = true;
          const reply = {
            context: { slot: cluster.slot },
            value: input.params[0].map(sig => structuredClone(cluster.statuses.get(sig) ?? null)),
          };
          cluster.setEscrow({ state: 2 });
          cluster.land(signature, { level: 'finalized', slot: landSlot });
          cluster.advance(1);
          return reply;
        }
      };

      const result = trigger === 'unlock'
        ? success(await f.controller.dispatch({ type: 'profile.unlock', profileId: f.profileId, passphrase: PASS }))
        : success(await acknowledgeAndConnect(f.controller, { tradeId: f.document.termsHash }));
      const trade = result.snapshot.trades[0];
      assert.equal(trade.state, 'refunded');
      assert.equal(trade.paidOut, false);
      assert.equal(trade.intents[0].state, 'finalized', `${trigger} recover must not leave unknown intent when state is refunded`);
      assert.equal((await f.readVault()).intents[0].sendMarkedAt, markerBefore, 'sendMarkedAt must never be cleared');
      if (trigger === 'wallet.connect') {
        assert.equal(trade.canPayout, true);
      } else {
        const connected = success(await acknowledgeAndConnect(f.controller, { tradeId: f.document.termsHash }));
        assert.equal(connected.snapshot.trades[0].canPayout, true);
      }
      assert.equal(f.env.cluster.sent.length, sendsAfterSubmit);
    });
  }
});

test('payout finalization advancing between read and reconcile updates paidOut=true consistently', async t => {
  const f = await setupRaceController(t);
  f.env.cluster.setEscrow({ state: 1 });
  success(await f.controller.dispatch({ type: 'refresh' }));
  assert.equal(f.controller.snapshot().trades[0].canPayout, true);
  const { signature } = await submitAction(f, 'payout');
  f.env.cluster.advance(1);
  let injected = false;
  f.env.cluster.handle = (input, cluster) => {
    if (input.method === 'getMultipleAccounts' && !injected) {
      injected = true;
      const reply = {
        context: { apiVersion: '4.1.2', slot: cluster.world.slot },
        value: input.params[0].map(addr => cluster.world.accounts.has(addr) ? structuredClone(cluster.world.accounts.get(addr)) : null),
      };
      cluster.advance(1);
      cluster.setEscrow({ state: 1, paid: 1 });
      cluster.land(signature, { level: 'finalized', slot: cluster.slot });
      cluster.advance(1);
      return reply;
    }
  };
  const refreshed = success(await f.controller.dispatch({ type: 'refresh' }));
  const trade = refreshed.snapshot.trades[0];
  assert.equal(trade.state, 'released');
  assert.equal(trade.paidOut, true);
  assert.equal(trade.intents.find(entry => entry.action === 'payout').state, 'finalized');
  assert.equal(trade.canPayout, false);
});

test('fail-closed: settled escrow on-chain NEVER enables canPayout while own intent is genuinely open/unfinalized', async t => {
  const f = await setupRaceController(t);
  f.env.cluster.advance(1, Number(f.env.terms.escrowExpirySeconds) - f.env.cluster.time + 10);
  success(await f.controller.dispatch({ type: 'refresh' }));
  await submitAction(f, 'refund');
  const sendsAfterSubmit = f.env.cluster.sent.length;

  // External actor refunded the escrow on-chain, while THIS profile's refund tx is still genuinely open (no status, unexpired).
  f.env.cluster.advance(2);
  f.env.cluster.setEscrow({ state: 2 });
  const refreshed = success(await f.controller.dispatch({ type: 'refresh' }));
  const trade = refreshed.snapshot.trades[0];
  assert.equal(trade.state, 'refunded');
  assert.equal(trade.paidOut, false);
  assert.equal(trade.intents[0].state, 'sent');
  assert.equal(trade.canPayout, false, 'pending own intent must keep payout disabled until terminal');

  // Once own intent expires and becomes definitively dropped, payout becomes eligible.
  f.env.cluster.advance(200);
  const afterDrop = success(await f.controller.dispatch({ type: 'refresh' }));
  assert.equal(afterDrop.snapshot.trades[0].intents[0].state, 'dropped');
  assert.equal(afterDrop.snapshot.trades[0].canPayout, true);
  assert.equal(f.env.cluster.sent.length, sendsAfterSubmit);

  // Separate check: bypassing UI to prepare payout while own refund intent is still sent fails closed with CONFLICT.
  const f2 = await setupRaceController(t);
  f2.env.cluster.advance(1, Number(f2.env.terms.escrowExpirySeconds) - f2.env.cluster.time + 10);
  success(await f2.controller.dispatch({ type: 'refresh' }));
  await submitAction(f2, 'refund');
  f2.env.cluster.advance(2);
  f2.env.cluster.setEscrow({ state: 2 });
  success(await f2.controller.dispatch({ type: 'refresh' }));
  const refused = await f2.controller.dispatch({ type: 'review.prepare', tradeId: f2.document.termsHash, action: 'payout' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'PENDING_TRANSACTION');
});

test('fail-closed: offline unlock still cancels local pre-marker preparations during recover', async t => {
  const f = await setupRaceController(t);
  const prep = success(await f.controller.dispatch({ type: 'review.prepare', tradeId: f.document.termsHash, action: 'release', fiatReceiptConfirmed: true }));
  assert.ok(prep.snapshot.review);
  success(await f.controller.dispatch({ type: 'profile.lock' }));

  // Make RPC unavailable during profile unlock.
  f.env.cluster.handle = () => { throw Error('RPC offline'); };
  const unlocked = await f.controller.dispatch({ type: 'profile.unlock', profileId: f.profileId, passphrase: PASS });
  assert.equal(unlocked.ok, true);
  const trade = unlocked.snapshot.trades[0];
  assert.equal(trade.state, 'unverified', 'offline read fails closed');
  assert.equal(trade.intents[0].state, 'cancelled', 'local pre-marker preparation is still cancelled on recover');
  assert.equal(trade.canRelease, false);
  assert.equal(trade.canPayout, false);
});

test('fail-closed: rent-unknown remains blocked even after finalized settlement', async t => {
  const f = await setupRaceController(t);
  f.env.cluster.setEscrow({ state: 2 });
  f.env.cluster.world.accounts.set(RENT, account(rentBytes(6960, '000000000000f83f'), SYSVAR));
  const refreshed = success(await f.controller.dispatch({ type: 'refresh' }));
  const trade = refreshed.snapshot.trades[0];
  assert.equal(trade.state, 'refunded');
  assert.deepEqual(trade.payoutBlockedBy, ['rent-unknown']);
  assert.equal(trade.canPayout, false);
});

test('mounted SolanaLocalnetRoot renders Review separate payout enabled immediately after settled refund race', async t => {
  for (const advanceAfterCall of [2, 3, 5, 7]) {
    await t.test(`advanceAfterCall=${advanceAfterCall}`, async subT => {
      const env = setupClient();
      const data = memoryStore();
      const option = configOption(network => {
        network.genesisHash = network.chainIdentity = env.terms.genesisHash;
        network.deployments[0].artifactSha256 = env.trade.deployment.artifactSha256;
        network.deployments[0].runtime.programDataSha256 = env.trade.deployment.runtime.programDataSha256;
      });
      const documentConfig = solanaLocalnetConfigDocument(option);
      const config = await parseSolanaLocalnetConfig(documentConfig);
      const receipt = createRecoveryDocument(env.trade);
      assert.equal(receipt.ok, true);
      const recoveryDoc = receipt.value;
      const standardWallet = {
        name: 'Fixture wallet',
        accounts: [],
        features: {
          ...env.walletFake.wallet.features,
          'standard:events': { version: '1.0.0', on() { return () => {}; } },
        },
      };

      const outputs = [];
      const createdClient = deferred();
      const lifecycle = new EventTarget();
      let worker, client;
      const controller = new SolanaRecoveryController(config, env.walletFake.wallet, env.cluster.rpc, env.cluster.sendRpc, {
        store: data,
        onSnapshot: snapshot => outputs.push({ kind: 'snapshot', snapshot: structuredClone(snapshot) }),
      });

      class ControlledWorker {
        listeners = new Map(); posted = []; at = 0;
        constructor(url, opts) { assert.ok(url.pathname.endsWith('/solana-localnet.worker.ts')); assert.equal(opts.type, 'module'); worker = this; }
        addEventListener(type, cb) { this.listeners.set(type, cb); }
        removeEventListener(type, cb) { if (this.listeners.get(type) === cb) this.listeners.delete(type); }
        postMessage(value) { this.posted.push(structuredClone(value)); }
        terminate() { this.terminated = true; }
        emit(value) { this.listeners.get('message')?.({ data: structuredClone(value) }); }
        async execute() {
          const input = this.posted[this.at++];
          assert.equal(input.kind, 'command');
          const result = await controller.dispatch(input.command);
          outputs.push({ kind: 'result', id: input.id, result });
          return result;
        }
        deliver() { for (const value of outputs.splice(0)) this.emit(value); }
      }

      const globals = new Map(['Worker', 'addEventListener', 'removeEventListener'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
      Object.assign(globalThis, { Worker: ControlledWorker, addEventListener: lifecycle.addEventListener.bind(lifecycle), removeEventListener: lifecycle.removeEventListener.bind(lifecycle) });

      const source = await readFile(new URL('../src/solana-localnet/SolanaLocalnetRoot.tsx', import.meta.url), 'utf8');
      const body = source.slice(source.indexOf('function download')).replace('export function SolanaLocalnetRoot', 'function SolanaLocalnetRoot');
      const emitted = (await transformWithOxc(body, 'SolanaLocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } })).code;

      const states = [], refs = [], effects = [];
      let stateAt = 0, refAt = 0, effectAt = 0, live = true;
      const document = Object.assign(new EventTarget(), { hidden: false, createElement: () => ({ click() {} }) });
      const context = {
        useState(initial) { const at = stateAt++; if (!(at in states)) states[at] = initial; return [states[at], value => { if (live) states[at] = typeof value === 'function' ? value(states[at]) : value; }]; },
        useRef(initial) { const at = refAt++; return refs[at] ??= { current: initial }; },
        useEffect(callback) { const at = effectAt++; effects[at] ??= { callback }; },
        MAX_BACKUP_BYTES: 64 * 1024 * 1024, Uint8Array, TextEncoder, Blob, URL: { createObjectURL: () => 'blob:unit', revokeObjectURL() {} }, document, setTimeout,
        SOLANA_LOCALNET_BANNER: 'Local fixture', __P2P_SOLANA_LOCALNET_CONFIG__: documentConfig,
        parseSolanaLocalnetConfig,
        createSolanaRecoveryClient(...args) { client = createSolanaRecoveryClient(...args); createdClient.resolve(); return client; },
        discoverSolanaWallets(onChange) { onChange([{ id: 1, name: standardWallet.name, wallet: standardWallet }]); return () => {}; },
        useCallback: fn => fn, LocalBackupVerification: 'verify-backup', LockedBackup: 'locked-backup', React: { Fragment: 'fragment' }, jsx: (type, props, ...children) => ({ type, props: { ...props, children } }),
      };
      runInNewContext(`${emitted}\nglobalThis.Root = SolanaLocalnetRoot;`, context);

      const find = (node, predicate) => {
        if (Array.isArray(node)) return node.map(child => find(child, predicate)).find(Boolean);
        if (!node || typeof node !== 'object') return undefined;
        return predicate(node) ? node : find(node.props?.children, predicate);
      };
      const words = node => Array.isArray(node) ? node.map(words).join('') : typeof node === 'string' ? node : node?.props ? words(node.props.children) : '';
      const render = () => {
        stateAt = refAt = effectAt = 0;
        const root = context.Root();
        for (const effect of effects) if (!effect.ran) { effect.ran = true; effect.stop = effect.callback(); }
        return root;
      };
      const button = label => { const n = find(render(), x => x.type === 'button' && words(x) === label); assert.ok(n, `missing button ${label}`); return n; };
      const flush = async () => { const res = await worker.execute(); worker.deliver(); await turn(); return res; };

      subT.after(() => {
        if (live) { for (const e of effects) e.stop?.(); live = false; }
        client?.dispose(); controller.dispose(); env.client.dispose();
        for (const [key, desc] of globals) { if (desc) Object.defineProperty(globalThis, key, desc); else delete globalThis[key]; }
      });

      render();
      find(render(), n => n.type === 'select' && n.props.id === 'solana-wallet-choice').props.onChange({ target: { value: '1' } });
      button('Use selected wallet').props.onClick();
      await createdClient.promise;
      await flush();

      // Create has its own passphrase and a confirm field, apart from the unlock passphrase.
      for (const label of ['Passphrase for the new profile', 'Confirm passphrase for the new profile']) {
        find(find(render(), n => n.type === 'label' && words(n).startsWith(label)), n => n.type === 'input').props.onChange({ target: { value: PASS } });
      }
      button('Create recovery profile').props.onClick();
      success(await flush());

      env.cluster.advance(1, Number(env.terms.escrowExpirySeconds) - env.cluster.time + 10);
      find(render(), n => n.type === 'textarea' && n.props.id === 'solana-recovery-json').props.onChange({ target: { value: JSON.stringify(recoveryDoc) } });
      button('Verify and save recovery document').props.onClick();
      success(await flush());
      assert.equal(button('Connect seller wallet').props.disabled, true);
      for (let i = 0; i < 3; i++) {
        const risk = find(render(), n => n.props?.['data-manual-risk'] === 'required');
        const check = find(risk, n => n.type === 'input' && n.props.type === 'checkbox' && !n.props.checked);
        assert.equal(button('Acknowledge settlement risks').props.disabled, true);
        check.props.onChange({ target: { checked: true } });
      }
      button('Acknowledge settlement risks').props.onClick();
      success(await flush());
      assert.equal(button('Connect seller wallet').props.disabled, false);
      button('Connect seller wallet').props.onClick();
      success(await flush());
      button('Review refund').props.onClick();
      success(await flush());
      button('Confirm and sign in wallet').props.onClick();
      success(await flush());

      const sig = env.cluster.lastSentSignature();
      env.cluster.advance(2);
      const landSlot = env.cluster.slot;
      env.cluster.land(sig, { level: 'confirmed', slot: landSlot });
      let rpcCount = 0;
      let finalizedOnChain = false;
      env.cluster.handle = (input, cluster) => {
        rpcCount++;
        if (!finalizedOnChain && rpcCount === advanceAfterCall) {
          finalizedOnChain = true;
          let reply;
          if (input.method === 'getGenesisHash') reply = cluster.world.genesis;
          else if (input.method === 'getSignatureStatuses') {
            reply = {
              context: { slot: cluster.slot },
              value: input.params[0].map(s => structuredClone(cluster.statuses.get(s) ?? null)),
            };
          } else if (input.method === 'getMultipleAccounts') {
            reply = {
              context: { apiVersion: '4.1.2', slot: cluster.world.slot },
              value: input.params[0].map(addr => cluster.world.accounts.has(addr) ? structuredClone(cluster.world.accounts.get(addr)) : null),
            };
          } else if (input.method === 'getBlockHeight') reply = cluster.height;
          else if (input.method === 'getBlock') {
            const slot = input.params[0];
            reply = { blockhash: cluster.hashOf(slot), blockHeight: cluster.heightOf(slot), parentSlot: slot - 1 };
          }
          cluster.setEscrow({ state: 2 });
          cluster.land(sig, { level: 'finalized', slot: landSlot });
          cluster.advance(1);
          return reply;
        }
      };

      let rootNode, card;
      for (let poll = 0; poll < 3; poll++) {
        button('Refresh finalized state').props.onClick();
        success(await flush());
        rootNode = render();
        card = find(rootNode, n => n.type === 'section' && n.props?.['data-trade-id'] === recoveryDoc.termsHash);
        if (card.props['data-chain-state'] === 'refunded' && card.props['data-paid-out'] === 'false') break;
      }

      assert.equal(rootNode.props['aria-busy'], false);
      assert.equal(card.props['data-chain-state'], 'refunded');
      assert.equal(card.props['data-paid-out'], 'false');
      const payoutButton = find(card, n => n.type === 'button' && words(n) === 'Review separate payout');
      assert.equal(payoutButton.props.disabled, false, `advanceAfterCall=${advanceAfterCall}: Review separate payout button must be enabled immediately once settled state renders`);
    });
  }
});

for (const mode of ['forward', 'reverse']) {
  test(`proposal funding ${mode} slot-advance race promotes trade with finalized intent and release enabled immediately`, async t => {
    const env = setupClient('native', { clusterOptions: { absent: true } });
    const data = memoryStore();
    const option = configOption(network => {
      network.genesisHash = network.chainIdentity = env.terms.genesisHash;
      network.deployments[0].artifactSha256 = env.trade.deployment.artifactSha256;
      network.deployments[0].runtime.programDataSha256 = env.trade.deployment.runtime.programDataSha256;
    });
    const config = await parseSolanaLocalnetConfig(solanaLocalnetConfigDocument(option));
    const controller = new SolanaRecoveryController(config, env.walletFake.wallet, env.cluster.rpc, env.cluster.sendRpc, { store: data });
    t.after(() => { controller.dispose(); env.client.dispose(); });

    success(await controller.dispatch({ type: 'profile.create', passphrase: PASS }));
    const proposalText = JSON.stringify({ format: 'p2p-offramp/solana-local-funding-proposal/v1', terms: env.terms });
    const saved = success(await controller.dispatch({ type: 'funding.proposal.import', text: proposalText }));
    const proposalId = saved.snapshot.proposals[0].id;
    success(await acknowledgeAndConnect(controller, { proposalId }));
    const prep = success(await controller.dispatch({ type: 'funding.prepare', proposalId }));
    success(await controller.dispatch({ type: 'review.confirm', reviewId: prep.snapshot.review.id }));
    const signature = env.cluster.lastSentSignature();
    const sendsAfterSubmit = env.cluster.sent.length;

    env.cluster.advance(2);
    const landSlot = env.cluster.slot;
    env.cluster.land(signature, { level: 'confirmed', slot: landSlot });

    let injected = false;
    if (mode === 'forward') {
      // Forward race: recover/reconcile observes pre-finalized status, then finalized slot advances before read().
      env.cluster.handle = (input, cluster) => {
        if (!injected && input.method === 'getSignatureStatuses') {
          injected = true;
          const reply = {
            context: { slot: cluster.slot },
            value: input.params[0].map(sig => structuredClone(cluster.statuses.get(sig) ?? null)),
          };
          cluster.setEscrow({ state: 0 });
          cluster.land(signature, { level: 'finalized', slot: landSlot });
          cluster.advance(1);
          return reply;
        }
      };
    } else {
      // Reverse race: read() observes absent escrow at slot S, then funding lands at finalized slot S+1 before reconcile().
      env.cluster.handle = (input, cluster) => {
        if (!injected && input.method === 'getMultipleAccounts') {
          injected = true;
          const reply = {
            context: { apiVersion: '4.1.2', slot: cluster.world.slot },
            value: input.params[0].map(addr => cluster.world.accounts.has(addr) ? structuredClone(cluster.world.accounts.get(addr)) : null),
          };
          cluster.advance(1);
          cluster.setEscrow({ state: 0 });
          cluster.land(signature, { level: 'finalized', slot: landSlot + 1 });
          cluster.advance(1);
          return reply;
        }
      };
    }

    const refreshed = success(await controller.dispatch({ type: 'refresh' }));
    assert.equal(refreshed.snapshot.trades.length, 1, `${mode}: funded proposal must be promoted`);
    const trade = refreshed.snapshot.trades[0];
    assert.equal(trade.state, 'funded');
    assert.equal(trade.paidOut, false);
    assert.equal(trade.intents.find(entry => entry.action === 'fund')?.state, 'finalized', `${mode}: promoted trade must not retain pending fund intent`);
    assert.equal(trade.canRelease, true, `${mode}: seller must be able to review release immediately after promotion`);
    assert.equal(env.cluster.sent.length, sendsAfterSubmit);
  });
}

test('fail-closed: CONFLICT from reconcile() during #refresh() drops session instead of returning ok: true', async t => {
  const f = await setupRaceController(t);
  const { signature } = await submitAction(f, 'release');
  f.env.cluster.advance(2);
  const landSlot = f.env.cluster.slot;
  f.env.cluster.setEscrow({ state: 1 });
  f.env.cluster.land(signature, { level: 'finalized', slot: landSlot });
  f.env.cluster.advance(1);

  const origCompareAndSwap = f.data.compareAndSwap.bind(f.data);
  let failCas = true;
  f.data.compareAndSwap = async (before, after, options) => {
    if (failCas) {
      failCas = false;
      throw new VaultStorageError('CONFLICT');
    }
    return origCompareAndSwap(before, after, options);
  };

  const res = await f.controller.dispatch({ type: 'refresh' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'CONFLICT');
  assert.equal(res.snapshot.profileId, null);
  assert.equal(res.snapshot.phase, 'locked');
  assert.deepEqual(res.snapshot.trades, []);
});

test('fail-closed: STORAGE_UNAVAILABLE from recover() during #refresh() drops session cleanly', async t => {
  const f = await setupRaceController(t);
  const { signature } = await submitAction(f, 'release');
  f.env.cluster.advance(2);
  const landSlot = f.env.cluster.slot;
  f.env.cluster.setEscrow({ state: 1 });
  f.env.cluster.land(signature, { level: 'finalized', slot: landSlot });
  f.env.cluster.advance(1);

  const origCompareAndSwap = f.data.compareAndSwap.bind(f.data);
  let failCas = true;
  f.data.compareAndSwap = async (before, after, options) => {
    if (failCas) {
      failCas = false;
      throw new VaultStorageError('STORAGE_UNAVAILABLE');
    }
    return origCompareAndSwap(before, after, options);
  };

  const res = await f.controller.dispatch({ type: 'wallet.connect', tradeId: f.document.termsHash });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'LOCKED');
  assert.equal(res.snapshot.profileId, null);
  assert.equal(res.snapshot.phase, 'locked');
  assert.deepEqual(res.snapshot.trades, []);
});

test('fail-closed: nonce-reused CONFLICT from read() during #refresh() drops unlocked session instead of returning ok: true', async t => {
  const f = await setupRaceController(t);
  f.env.cluster.setEscrow({ termsHash: 'cd'.repeat(32) });
  const res = await f.controller.dispatch({ type: 'refresh' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'CONFLICT');
  assert.equal(res.snapshot.profileId, null);
  assert.equal(res.snapshot.phase, 'locked');
  assert.deepEqual(res.snapshot.trades, []);
});

test('offline profile.unlock preserves journaled unknown trade intent while keeping state unverified', async t => {
  const f = await setupRaceController(t);
  f.env.cluster.sendBehavior = () => { throw Error('uncertain broadcast'); };
  await submitAction(f, 'release');
  success(await f.controller.dispatch({ type: 'profile.lock' }));

  f.env.cluster.handle = () => { throw Error('RPC offline'); };
  const unlocked = success(await f.controller.dispatch({ type: 'profile.unlock', profileId: f.profileId, passphrase: PASS }));
  const trade = unlocked.snapshot.trades[0];
  assert.equal(trade.state, 'unverified');
  assert.equal(trade.canRelease, false);
  assert.equal(trade.canPayout, false);
  assert.equal(trade.intents.length, 1);
  assert.equal(trade.intents[0].action, 'release');
  assert.equal(trade.intents[0].state, 'unknown');
});
