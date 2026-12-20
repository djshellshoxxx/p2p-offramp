/** Document side: external wallet provider and purpose-bound Worker messages only. */
import { parseBackupVerificationReceipt } from '../../../../packages/schemas/index.ts';
import { clearVerificationInput } from './validation.ts';
import type { Eip1193Provider } from '../../../../packages/wallet/localnet.ts';
import type { LocalnetConfig } from './config.ts';
import type { LocalnetClient, LocalnetCommand, LocalnetResult, LocalnetSnapshot, LocalnetWorkerInput, LocalnetWorkerOutput } from './protocol.ts';
import { createLocalnetWalletBridge } from './wallet-bridge.ts';
import { paymentRemainingMs } from './payment.ts';

export interface LocalnetClientOptions {
  readonly createWorker?: () => Pick<Worker, 'postMessage' | 'addEventListener' | 'removeEventListener' | 'terminate'>;
  readonly lifecycle?: boolean;
}
/** A provider without all invalidation subscriptions cannot authorize any operation. */
function attachWallet(provider: Eip1193Provider | null, post: (message: LocalnetWorkerInput) => void, forgetPayment: () => void) {
  if (!provider) return null;
  const bridge = createLocalnetWalletBridge(provider);
  const registered: Array<[string, (...args: unknown[]) => void]> = [];
  let listening = false;
  const dispose = () => {
    listening = false;
    bridge.dispose();
    for (const [name, listener] of registered) {
      try { provider.removeListener!(name, listener); } catch { /* Retained callbacks are inert. */ }
    }
    registered.length = 0;
  };
  try {
    if (typeof provider.request !== 'function' || typeof provider.on !== 'function' || typeof provider.removeListener !== 'function') {
      dispose(); return null;
    }
    for (const event of ['accountsChanged', 'chainChanged', 'disconnect'] as const) {
      const listener = (...values: unknown[]) => {
        if (!listening) return;
        bridge.revoke(); forgetPayment(); post({ kind: 'wallet.event', event, value: values[0] ?? null });
      };
      registered.push([event, listener]);
      provider.on(event, listener);
    }
    listening = true;
    return { bridge, dispose };
  } catch { dispose(); return null; }
}

export function createLocalnetClient(config: LocalnetConfig, provider: Eip1193Provider | null, options: LocalnetClientOptions = {}): LocalnetClient {
  if (config.ReleaseEnabled !== 0 || config.network.chainIdentity !== '31337') throw new Error('LOCALNET_CONFIG_INVALID');
  const worker = options.createWorker?.() ?? new Worker(new URL('./localnet.worker.ts', import.meta.url), { type: 'module' });
  const listeners = new Set<(snapshot: LocalnetSnapshot) => void>();
  let snapshot: LocalnetSnapshot | null = null, sequence = 0, closed = false, profileEpoch = 0, privateBlocked = true;
  let paymentRequest: { id: number; tradeId: string } | null = null;
  let paymentTimer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Map<number, { readonly resolve: (result: LocalnetResult) => void; readonly end: () => void;
    readonly timer: ReturnType<typeof setTimeout>; readonly epoch: number; readonly opensProfile: boolean; readonly verifyProfile: string | null }>();
  const post = (message: LocalnetWorkerInput): void => { if (!closed) worker.postMessage(message); };
  const wallet = attachWallet(provider, post, () => forgetPayment()), bridge = wallet?.bridge;
  const blank = (error: string | null = null, inventory = snapshot): LocalnetSnapshot => ({ version: 1, phase: 'locked', profileIds: inventory?.profileIds ?? [], profileId: null,
    ...(inventory?.restoredProfileId ? { restoredProfileId: inventory.restoredProfileId } : {}),
    ...(inventory?.restoreUncertain ? { restoreUncertain: true } : {}),
    publicKey: null, wallet: null, relay: 'closed', ads: [], sessions: [], trades: [], review: null, error });
  const notify = (value: LocalnetSnapshot, checkedTradeId?: string): void => {
    if (paymentTimer !== undefined) { clearTimeout(paymentTimer); paymentTimer = undefined; }
    if (value.profileId === null) { privateBlocked = true; bridge?.revoke(); }
    // A queued Worker projection cannot undo a document-side lock. Only an acknowledged, current explicit
    // create/unlock/restore request can open this fence again.
    snapshot = privateBlocked ? blank(value.error, value) : value;
    // A grant travels only in the matching command result. Status updates, replays and old wallet epochs
    // cannot bring the instructions back. The deadline includes time already spent in the Worker.
    if (snapshot.trades.some(trade => trade.payment)) {
      const trades = snapshot.trades.map(trade => {
        if (!trade.payment) return trade;
        const remaining = paymentRemainingMs(trade.payment);
        if (checkedTradeId !== trade.id || trade.id !== trade.payment.termsHash || !trade.canCheckPayment || trade.role !== 'buyer' ||
            trade.buyer !== value.wallet?.account || !trade.manualRiskAcknowledged || value.phase !== 'ready' ||
            globalThis.document?.visibilityState === 'hidden' || remaining <= 0) return { ...trade, payment: null };
        paymentTimer = setTimeout(() => { if (snapshot) notify(snapshot); }, remaining);
        return trade;
      });
      snapshot = { ...snapshot, trades };
    }
    for (const listener of [...listeners]) { try { listener(snapshot); } catch { /* UI observers have no authority. */ } }
  };
  const forgetPayment = (): void => {
    paymentRequest = null;
    if (snapshot?.trades.some(trade => trade.payment)) notify(snapshot);
  };
  const cancelPending = (): void => {
    const previous = [...pending.values()]; pending.clear();
    for (const item of previous) { clearTimeout(item.timer); item.end(); item.resolve({ ok: false, code: 'LOCKED', snapshot: snapshot ?? blank() }); }
  };
  const dispose = (): void => {
    if (closed) return;
    closed = true; profileEpoch++; privateBlocked = true; wallet?.dispose(); worker.removeEventListener('message', onMessage); worker.removeEventListener('messageerror', dispose);
    worker.terminate();
    if (options.lifecycle !== false) {
      globalThis.removeEventListener('pagehide', dispose);
      for (const event of ['visibilitychange', 'freeze', 'resume']) globalThis.document?.removeEventListener(event, forgetPayment);
    }
    notify(blank('UNAVAILABLE')); cancelPending(); listeners.clear();
  };
  const onMessage = (event: MessageEvent<LocalnetWorkerOutput>): void => {
    if (closed) return;
    const message = event.data;
    if (!message || typeof message !== 'object') { dispose(); return; }
    if (message.kind === 'snapshot') { notify(message.snapshot); return; }
    if (message.kind === 'result') {
      const item = pending.get(message.id); if (!item) return;
      pending.delete(message.id); clearTimeout(item.timer); item.end();
      if (item.epoch !== profileEpoch) { item.resolve({ ok: false, code: 'LOCKED', snapshot: snapshot ?? blank() }); return; }
      if (item.verifyProfile && message.result.ok) {
        try {
          const receipt = parseBackupVerificationReceipt(message.result.backupVerification), next = message.result.snapshot;
          if (privateBlocked || receipt.profileId !== item.verifyProfile || next.profileId !== item.verifyProfile ||
              next.phase !== 'ready' || next.review) throw new Error();
          notify(next);
          if (item.epoch !== profileEpoch || privateBlocked || snapshot?.phase !== 'ready' || snapshot.review ||
              snapshot.profileId !== item.verifyProfile) throw new Error();
          item.resolve({ ok: true, snapshot, backupVerification: receipt });
        } catch { item.resolve({ ok: false, code: 'CANCELLED', snapshot: snapshot ?? blank() }); }
        return;
      }
      if (item.opensProfile && message.result.ok && message.result.snapshot.profileId !== null) privateBlocked = false;
      const checked = paymentRequest?.id === message.id ? paymentRequest : null;
      if (checked) paymentRequest = null;
      notify(message.result.snapshot, message.result.ok ? checked?.tradeId : undefined);
      item.resolve({ ...message.result, snapshot: snapshot! }); return;
    }
    if (message.kind === 'wallet.request') {
      if (!bridge) { post({ kind: 'wallet.result', id: message.id, ok: false, code: 4100 }); return; }
      void bridge.request(message.request).then(value => post({ kind: 'wallet.result', id: message.id, ok: true, value }), error => {
        let code = 4100;
        try { if (typeof error?.code === 'number') code = error.code; } catch { /* Fixed refusal only. */ }
        post({ kind: 'wallet.result', id: message.id, ok: false, code });
      });
      return;
    }
    dispose();
  };
  worker.addEventListener('message', onMessage); worker.addEventListener('messageerror', dispose);
  if (options.lifecycle !== false) {
    globalThis.addEventListener('pagehide', dispose);
    for (const event of ['visibilitychange', 'freeze', 'resume']) globalThis.document?.addEventListener(event, forgetPayment);
  }
  return {
    walletAvailable: wallet !== null,
    request(command: LocalnetCommand) {
      const refuse = (code: string): Promise<LocalnetResult> => {
        if (command.type === 'backup.verify') clearVerificationInput(command);
        return Promise.resolve({ ok: false, code, snapshot: closed ? blank() : snapshot ?? blank() });
      };
      if (closed) return refuse('LOCKED');
      const lockedCommand = command.type === 'status' || command.type === 'profile.lock' || command.type === 'backup.exportLocked';
      if (!bridge && !lockedCommand) return refuse('WALLET_REQUIRED');
      forgetPayment();
      const opensProfile = command.type === 'profile.unlock' || command.type === 'profile.create' || command.type === 'backup.restore' || command.type === 'profile.adoptRestored';
      const changesProfile = opensProfile || command.type === 'profile.lock';
      if (privateBlocked && !changesProfile && !lockedCommand) return refuse('LOCKED');
      if (command.type === 'backup.verify') {
        if (snapshot?.profileId !== command.profileId) return refuse('UNAUTHORIZED');
        if (snapshot.review) return refuse('REVIEW_PENDING');
        if (pending.size || snapshot.phase !== 'ready') return refuse('BUSY');
      }
      let epoch = profileEpoch;
      if (changesProfile) {
        epoch = ++profileEpoch; privateBlocked = true; bridge?.revoke(); notify(blank()); cancelPending();
        if (epoch !== profileEpoch || closed) return Promise.resolve({ ok: false, code: 'LOCKED', snapshot: snapshot ?? blank() });
      }
      let end = (): void => undefined;
      try {
        if (command.type === 'review.cancel') bridge?.revoke();
        if (command.type === 'wallet.connect' && bridge) end = bridge.beginConnect();
        if (command.type === 'review.confirm') {
          if (!bridge || !snapshot?.review || snapshot.review.id !== command.reviewId) throw new Error();
          end = bridge.beginReview(snapshot.review);
        }
      } catch { return Promise.resolve({ ok: false, code: 'UNAUTHORIZED', snapshot: snapshot ?? blank() }); }
      if (pending.size >= 8) { end(); return Promise.resolve({ ok: false, code: 'BUSY', snapshot: snapshot ?? blank() }); }
      const id = ++sequence;
      if (command.type === 'payment.check') paymentRequest = { id, tradeId: command.tradeId };
      return new Promise(resolve => {
        const timer = setTimeout(() => { dispose(); }, 120_000);
        const verifyProfile = command.type === 'backup.verify' ? command.profileId : null;
        pending.set(id, { resolve, end, timer, epoch, opensProfile, verifyProfile });
        try { post({ kind: 'command', id, command }); }
        catch (error) {
          if (command.type !== 'backup.verify') throw error;
          pending.delete(id); clearTimeout(timer);
          resolve({ ok: false, code: 'INVALID_INPUT', snapshot: snapshot ?? blank() });
        }
        finally { if (command.type === 'backup.verify') clearVerificationInput(command); }
      });
    },
    subscribe(listener) { listeners.add(listener); if (snapshot) listener(snapshot); return () => { listeners.delete(listener); }; },
    snapshot: () => {
      if (snapshot?.trades.some(trade => trade.payment && !paymentRemainingMs(trade.payment))) forgetPayment();
      return snapshot;
    },
    dispose,
  };
}
