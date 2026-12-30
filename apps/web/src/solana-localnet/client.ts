/** Document owns only the external wallet and one-shot review grants. Secret profile operations live in the Worker. */
import { parseBackupVerificationReceipt } from '../../../../packages/schemas/index.ts';
import { createWindowStoragePersistence, type StorageManagerPort, type StoragePersistenceSnapshot } from '../runtime/storage-persistence.ts';
import { clearVerificationInput, isLockedCommand, parseMigrationReview, parseSolanaCommand } from './validation.ts';
import type { SolanaLocalnetConfig } from './config.ts';
import { createSolanaWalletBridge, type BrowserSolanaWallet } from './wallet-bridge.ts';
import { WATCH_ONLY_COMMANDS } from './protocol.ts';
import type { SolanaBrowserClient, SolanaCommand, SolanaResult, SolanaSnapshot, SolanaWorkerInput, SolanaWorkerOutput } from './protocol.ts';

export type { StorageManagerPort, StoragePersistenceSnapshot };
export interface SolanaRecoveryClientOptions {
  readonly storage?: StorageManagerPort | null;
  readonly createWorker?: () => Pick<Worker, 'postMessage' | 'addEventListener' | 'removeEventListener' | 'terminate'>;
}

function isWalletRefusal(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
    return !!descriptor && 'value' in descriptor && (descriptor.value === 4001 || descriptor.value === 'USER_REJECTED');
  } catch { return false; }
}

export function createSolanaRecoveryClient(config: SolanaLocalnetConfig, wallet: BrowserSolanaWallet | null,
  withoutWallet: 'locked-export' | 'watch-only' = 'locked-export', options: SolanaRecoveryClientOptions = {}): SolanaBrowserClient {
  if (config.ReleaseEnabled !== 0) throw Error('LOCAL_PROFILE_REQUIRED');
  const watchOnly = withoutWallet === 'watch-only';
  if (watchOnly && wallet !== null) throw Error('INVALID_INPUT');
  const worker = options.createWorker
    ? options.createWorker()
    : watchOnly
    ? new Worker(new URL('./solana-localnet.worker.ts', import.meta.url), { type: 'module', name: 'solana-watch-only' })
    : wallet === null
    ? new Worker(new URL('./solana-localnet.worker.ts', import.meta.url), { type: 'module', name: 'solana-locked-export' })
    : new Worker(new URL('./solana-localnet.worker.ts', import.meta.url), { type: 'module', name: 'solana-localnet' });
  let closed = false, sequence = 0, epoch = 0, privateBlocked = true, walletBlocked = true, reviewBlocked = true;
  let snapshot: SolanaSnapshot | null = null;
  let migration: SolanaSnapshot['migrationReview'] = null;
  let profile: string | null = null;
  const listeners = new Set<(snapshot: SolanaSnapshot) => void>();
  const jobs = new Map<number, { resolve: (r: SolanaResult) => void; end: () => void; timer: ReturnType<typeof setTimeout>; epoch: number; type: SolanaCommand['type']; migrationTrade?: string; verificationProfile?: string }>();
  const blank = (error: string | null = null): SolanaSnapshot => ({ version: 1, phase: 'locked', profileIds: snapshot?.profileIds ?? [],
    profileId: null, wallet: null, trades: [], proposals: [], tradeCapacity: { used: 0, limit: 8 }, review: null, migrationReview: null, error });
  const post = (value: SolanaWorkerInput) => { if (!closed) worker.postMessage(value); };
  function notify(next: SolanaSnapshot): void {
    if (next.profileId === null) { privateBlocked = true; profile = null; bridge?.revoke(); }
    if (next.profileId !== null && !privateBlocked && profile !== next.profileId) return;
    // Only a validated prepare reply may establish a display. Unsolicited snapshots can only retire it.
    if (privateBlocked || !migration || next.migrationReview?.id !== migration.id ||
        next.review || !(Date.now() < migration.expiresAtMs)) migration = null;
    snapshot = privateBlocked ? { ...blank(next.error), phase: next.phase === 'working' ? 'working' : 'locked', profileIds: next.profileIds,
      // Locked restore facts are public inventory state: the committed destination ID and an unresolved add.
      ...(next.restoredProfileId ? { restoredProfileId: next.restoredProfileId } : {}), ...(next.restoreUncertain ? { restoreUncertain: true as const } : {}) } : { ...next,
      migrationReview: migration, wallet: walletBlocked ? null : next.wallet, review: reviewBlocked ? null : next.review,
      proposals: !bridge ? next.proposals.map(p => ({ ...p, walletConnected: false, canArchive: false, canRemoveMismatched: false }))
        : walletBlocked ? next.proposals.map(p => ({ ...p, walletConnected: false })) : next.proposals,
      trades: !bridge ? next.trades.map(t => ({ ...t, canRelease: false, canRefund: false, canPayout: false, canArchive: false, canRemoveMismatched: false,
        intents: t.intents.map(intent => ({ ...intent, canRebuild: false })) }))
        : walletBlocked ? next.trades.map(t => ({ ...t, canRelease: false, canRefund: false, canPayout: false,
        intents: t.intents.map(intent => ({ ...intent, canRebuild: false })) })) : next.trades };
    for (const listener of [...listeners]) { try { listener(snapshot); } catch { /* Display only. */ } }
  }
  function cancelJobs(): void {
    const old = [...jobs.values()]; jobs.clear();
    for (const job of old) { clearTimeout(job.timer); job.end(); job.resolve({ ok: false, code: 'CANCELLED', snapshot: snapshot ?? blank() }); }
  }
  let bridge: ReturnType<typeof createSolanaWalletBridge> | null;
  try { bridge = wallet === null ? null : createSolanaWalletBridge(wallet, () => {
    epoch++; walletBlocked = true; reviewBlocked = true; migration = null;
    if (snapshot) notify({ ...snapshot, wallet: null, review: null });
    cancelJobs();
    post({ kind: 'wallet.changed' });
  }); } catch (error) { worker.terminate(); throw error; }
  const persistence = createWindowStoragePersistence(options.storage);
  function dispose(): void {
    if (closed) return; closed = true; epoch++; privateBlocked = true; bridge?.dispose(); persistence.dispose();
    worker.removeEventListener('message', onMessage); worker.terminate(); globalThis.removeEventListener?.('pagehide', dispose);
    notify(blank('UNAVAILABLE')); cancelJobs(); listeners.clear();
  }
  function onMessage(event: MessageEvent<SolanaWorkerOutput>): void {
    if (closed) return;
    const message = event.data;
    if (!message || typeof message !== 'object') { dispose(); return; }
    if (message.kind === 'snapshot') { notify(message.snapshot); return; }
    if (message.kind === 'wallet.request') {
      if (!bridge) { post({ kind: 'wallet.result', id: message.id, ok: false }); return; }
      void bridge.request(message.request).then(value => post({ kind: 'wallet.result', id: message.id, ok: true, value }),
        error => post({ kind: 'wallet.result', id: message.id, ok: false,
          ...(isWalletRefusal(error) ? { code: 'USER_REJECTED' } : {}) })); return;
    }
    if (message.kind !== 'result') { dispose(); return; }
    const job = jobs.get(message.id); if (!job) return;
    jobs.delete(message.id); clearTimeout(job.timer); job.end();
    if (job.epoch !== epoch) { job.resolve({ ok: false, code: 'LOCKED', snapshot: snapshot ?? blank() }); return; }
    if (job.type === 'backup.verify' && message.result.ok) {
      const next = message.result.snapshot;
      try {
        const receipt = parseBackupVerificationReceipt(message.result.backupVerification);
        if (privateBlocked || receipt.profileId !== profile || profile !== job.verificationProfile ||
            next.phase !== 'ready' || next.profileId !== profile || next.review || next.migrationReview) throw Error();
        notify(next);
        if (privateBlocked || epoch !== job.epoch || snapshot?.phase !== 'ready' ||
            snapshot.profileId !== receipt.profileId || snapshot.review || snapshot.migrationReview) throw Error();
        job.resolve({ ok: true, backupVerification: receipt, snapshot });
      } catch { job.resolve({ ok: false, code: 'LOCKED', snapshot: snapshot ?? blank() }); }
      return;
    }
    if (message.result.ok) {
      if (['profile.create', 'profile.unlock', 'backup.restore'].includes(job.type) && message.result.snapshot.profileId !== null) {
        profile = message.result.snapshot.profileId; privateBlocked = false;
        persistence.request();
      } else if (job.type === 'status') {
        persistence.check();
      }
      if (job.type === 'journal.migration.prepare') {
        try {
          const next = message.result.snapshot, display = parseMigrationReview(next.migrationReview);
          if (privateBlocked || next.profileId !== profile || !profile || next.review ||
              job.migrationTrade !== display.binding.tradeId || display.expiresAtMs <= Date.now()) throw Error();
          migration = display;
        } catch {
          migration = null; job.resolve({ ok: false, code: 'REVIEW_EXPIRED', snapshot: snapshot ?? blank() }); return;
        }
      }
      if (job.type === 'wallet.connect' || job.type === 'funding.wallet.connect') walletBlocked = false;
      if (job.type === 'review.prepare' || job.type === 'funding.prepare') reviewBlocked = false;
    }
    notify(message.result.snapshot); job.resolve({ ...message.result, snapshot: snapshot! });
  }
  function enqueue(command: SolanaCommand, end: () => void): Promise<SolanaResult> {
    const id = ++sequence;
    return new Promise(resolve => {
      const timer = setTimeout(dispose, 120000);
      jobs.set(id, { resolve, end, timer, epoch, type: command.type,
        ...(command.type === 'journal.migration.prepare' ? { migrationTrade: command.tradeId } : {}),
        ...(command.type === 'backup.verify' ? { verificationProfile: command.profileId } : {}) });
      try { post({ kind: 'command', id, command }); } catch { dispose(); }
    });
  }
  function verifyBackup(input: Extract<SolanaCommand, { type: 'backup.verify' }>): Promise<SolanaResult> {
    const refuse = (code: string): Promise<SolanaResult> => Promise.resolve({ ok: false, code, snapshot: snapshot ?? blank() });
    try {
      if (!bridge) return refuse('WALLET_REQUIRED');
      if (closed || privateBlocked) return refuse('LOCKED');
      if (migration || snapshot?.review) return refuse('REVIEW_PENDING');
      if (jobs.size) return refuse('BUSY');
      const command = parseSolanaCommand(input);
      if (command.type !== 'backup.verify') return refuse('INVALID_INPUT');
      try {
        if (command.profileId !== profile || snapshot?.profileId !== profile) return refuse('UNAUTHORIZED');
        return enqueue(command, () => {});
      } finally { command.bytes.fill(0); }
    } catch { return refuse('INVALID_INPUT'); }
    finally { clearVerificationInput(input); }
  }
  worker.addEventListener('message', onMessage); worker.addEventListener('messageerror', dispose); worker.addEventListener('error', dispose);
  globalThis.addEventListener?.('pagehide', dispose);
  return {
    exportOnly: !bridge && !watchOnly, watchOnly,
    request(command) {
      if (command.type === 'backup.verify') return verifyBackup(command);
      if (closed) return Promise.resolve({ ok: false, code: 'LOCKED', snapshot: blank() });
      if (!bridge && !(watchOnly ? WATCH_ONLY_COMMANDS.has(command.type) : isLockedCommand(command.type)))
        return Promise.resolve({ ok: false, code: 'WALLET_REQUIRED', snapshot: snapshot ?? blank() });
      if (!privateBlocked && command.type === 'backup.exportLocked')
        return Promise.resolve({ ok: false, code: 'UNAUTHORIZED', snapshot: snapshot ?? blank() });
      const changesProfile = ['profile.create', 'profile.unlock', 'backup.restore', 'profile.lock'].includes(command.type);
      if (privateBlocked && !changesProfile && !isLockedCommand(command.type)) return Promise.resolve({ ok: false, code: 'LOCKED', snapshot: snapshot ?? blank() });
      if (!changesProfile && command.type !== 'status' && [...jobs.values()].some(job => job.type === 'backup.verify'))
        return Promise.resolve({ ok: false, code: 'BUSY', snapshot: snapshot ?? blank() });
      if (changesProfile) { epoch++; privateBlocked = true; walletBlocked = true; reviewBlocked = true; bridge?.revoke(); notify(blank()); cancelJobs(); }
      if (!changesProfile && (migration || [...jobs.values()].some(j => j.type.startsWith('journal.migration.'))) &&
          !['status', 'backup.export', 'journal.migration.confirm', 'journal.migration.cancel'].includes(command.type))
        return Promise.resolve({ ok: false, code: 'REVIEW_ACTIVE', snapshot: snapshot ?? blank() });
      if (command.type === 'journal.migration.prepare' && (snapshot?.review || jobs.size))
        return Promise.resolve({ ok: false, code: 'REVIEW_ACTIVE', snapshot: snapshot ?? blank() });
      if (command.type === 'journal.migration.confirm' || command.type === 'journal.migration.cancel') {
        if (!migration || migration.id !== command.reviewId || !snapshot)
          return Promise.resolve({ ok: false, code: 'REVIEW_EXPIRED', snapshot: snapshot ?? blank() });
        const expired = migration.expiresAtMs <= Date.now();
        migration = null; notify({ ...snapshot, migrationReview: null });
        if (expired) return Promise.resolve({ ok: false, code: 'REVIEW_EXPIRED', snapshot });
      }
      if (command.type === 'review.cancel') { epoch++; reviewBlocked = true; bridge?.revoke(); cancelJobs(); }
      let end = () => {};
      try {
        if (command.type === 'wallet.connect' || command.type === 'funding.wallet.connect') {
          const connect = command;
          const selected = connect.type === 'wallet.connect' ? snapshot?.trades.find(t => t.id === connect.tradeId)
            : snapshot?.proposals.find(p => p.id === connect.proposalId);
          if (connect.type === 'wallet.connect' && selected?.bindingStatus === 'configuration-mismatch')
            return Promise.resolve({ ok: false, code: 'WRONG_CHAIN', snapshot: snapshot ?? blank() });
          if (selected?.manualRiskAcknowledged !== true)
            return Promise.resolve({ ok: false, code: 'MANUAL_RISK_REQUIRED', snapshot: snapshot ?? blank() });
          if (!bridge) throw Error();
          end = bridge.beginConnect();
        }
        if (command.type === 'review.confirm') {
          if (!bridge || !snapshot?.review || snapshot.review.id !== command.reviewId || reviewBlocked) throw Error();
          const review = snapshot.review, tradeId = snapshot.wallet?.tradeId;
          const selected = review.action === 'fund' ? snapshot.proposals.find(p => p.id === review.proposalId)
            : snapshot.trades.find(t => t.id === tradeId);
          if (selected?.manualRiskAcknowledged !== true)
            return Promise.resolve({ ok: false, code: 'MANUAL_RISK_REQUIRED', snapshot });
          try { end = bridge.beginReview(review); }
          catch (error) {
            if (snapshot.review.action !== 'fund' || (snapshot.review.expiresAtMs > Date.now() &&
                snapshot.review.monotonicExpiresAtMs > performance.timeOrigin + performance.now())) throw error;
            command = { type: 'funding.review.expire', reviewId: snapshot.review.id };
          }
        }
      } catch { return Promise.resolve({ ok: false, code: 'UNAUTHORIZED', snapshot: snapshot ?? blank() }); }
      if (jobs.size >= 8) { end(); return Promise.resolve({ ok: false, code: 'BUSY', snapshot: snapshot ?? blank() }); }
      return enqueue(command, end);
    },
    subscribe(listener) { listeners.add(listener); if (snapshot) listener(snapshot); return () => { listeners.delete(listener); }; },
    snapshot: () => snapshot,
    storagePersistence: () => persistence.snapshot(),
    subscribeStoragePersistence: listener => persistence.subscribe(listener),
    dispose,
  };
}
