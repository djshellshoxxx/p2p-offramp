/** Same-origin module Worker. Only purpose-bound commands and exact external-wallet bridge requests cross it. */
import { loadInjectedLocalnetConfig } from './config.ts';
import { LocalnetController } from './controller.ts';
import { paymentRemainingMs } from './payment.ts';
import type { Eip1193Provider } from '../../../../packages/wallet/localnet.ts';
import type { LocalnetCommand, LocalnetWorkerOutput } from './protocol.ts';
import { clearVerificationInput } from './validation.ts';

const OBJ_PROTO = Object.prototype;
const NativeError = Error;
const NativeMap = Map;
const NativePromise = Promise;
const NativeSet = Set;
const objCreate = Object.create;
const objDefineProperty = Object.defineProperty;
const objFreeze = Object.freeze;
const objGetOwnPropDesc = Object.getOwnPropertyDescriptor;
const objGetProto = Object.getPrototypeOf;
const objHasOwn = Object.hasOwn;
const arrayIsArray = Array.isArray;
const arrayPush = Array.prototype.push;
const isSafeInteger = Number.isSafeInteger;
const reflectApply = Reflect.apply;
const promiseThen = Promise.prototype.then;
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;
const mapDelete = Map.prototype.delete;
const mapClear = Map.prototype.clear;
const mapForEach = Map.prototype.forEach;
const mapSizeGet = Object.getOwnPropertyDescriptor(Map.prototype, 'size')!.get!;
const setHas = Set.prototype.has;
const setAdd = Set.prototype.add;
const setDelete = Set.prototype.delete;
const setForEach = Set.prototype.forEach;
const setSizeGet = Object.getOwnPropertyDescriptor(Set.prototype, 'size')!.get!;
const nativeSetTimeout = setTimeout;
const nativeClearTimeout = clearTimeout;
const MAX_SAFE_ID = Number.MAX_SAFE_INTEGER;
const MAX_PENDING_WALLET_REQUESTS = 32;
const MAX_EVENT_LISTENERS = 32;

const ALLOWED_WALLET_EVENTS = (() => {
  const table = objCreate(null) as Record<string, true>;
  table.accountsChanged = true;
  table.chainChanged = true;
  table.disconnect = true;
  return objFreeze(table);
})();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (arrayIsArray(value)) return false;
    const proto = objGetProto(value);
    return proto === OBJ_PROTO || proto === null || objGetProto(proto) === null;
  } catch {
    return false;
  }
}

function readOwnEnumerableData(obj: object, key: string): { readonly ok: boolean; readonly value: unknown } {
  try {
    const desc = objGetOwnPropDesc(obj, key);
    if (!desc || !desc.enumerable || !objHasOwn(desc, 'value')) {
      return { ok: false, value: undefined };
    }
    return { ok: true, value: desc.value };
  } catch {
    return { ok: false, value: undefined };
  }
}

function makeCodeError(code: number): Error {
  const error = new NativeError('Wallet operation refused.');
  const desc = objCreate(null) as PropertyDescriptor;
  desc.value = code;
  desc.enumerable = true;
  desc.writable = true;
  desc.configurable = true;
  objDefineProperty(error, 'code', desc);
  return error;
}

function rejectedPromise(error: Error): Promise<never> {
  return new NativePromise<never>((_resolve, reject) => {
    reject(error);
  });
}

function safeClearVerification(command: unknown): void {
  try {
    if (typeof clearVerificationInput === 'function' && command !== undefined) {
      clearVerificationInput(command as LocalnetCommand);
    }
  } catch {
    /* Best-effort secret clearing. */
  }
}

const host = globalThis as unknown as {
  postMessage(message: LocalnetWorkerOutput): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void;
  addEventListener(type: 'messageerror', listener: () => void): void;
  close(): void;
};
const hostPostMessage = host.postMessage;
const hostAddEventListener = host.addEventListener;
const hostClose = host.close;

let closed = false, nextWalletId = 0, lastCommandId = 0;
let activeController: LocalnetController | null = null;
const pending = new NativeMap<number, { readonly resolve: (value: unknown) => void; readonly reject: (error: Error) => void; readonly timer: ReturnType<typeof setTimeout> }>();
const listeners = new NativeMap<string, Set<(...args: unknown[]) => void>>();

const shutdown = (): void => {
  if (closed) return;
  closed = true;
  const jobs: Array<{ readonly resolve: (value: unknown) => void; readonly reject: (error: Error) => void; readonly timer: ReturnType<typeof setTimeout> }> = [];
  reflectApply(mapForEach, pending, [(job: { readonly resolve: (value: unknown) => void; readonly reject: (error: Error) => void; readonly timer: ReturnType<typeof setTimeout> }) => {
    reflectApply(arrayPush, jobs, [job]);
  }]);
  reflectApply(mapClear, pending, []);
  reflectApply(mapClear, listeners, []);
  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i]!;
    nativeClearTimeout(job.timer);
    job.reject(new NativeError('LOCKED'));
  }
  const current = activeController;
  activeController = null;
  try {
    current?.dispose();
  } catch {
    /* Ensure Worker still closes if controller cleanup throws. */
  } finally {
    try {
      reflectApply(hostClose, host, []);
    } catch {
      /* Best-effort Worker close. */
    }
  }
};

const post = (message: LocalnetWorkerOutput): void => {
  if (closed) return;
  try {
    reflectApply(hostPostMessage, host, [message]);
  } catch {
    shutdown();
  }
};

const provider: Eip1193Provider = {
  request(request) {
    const pendingCount = reflectApply(mapSizeGet, pending, []) as number;
    if (closed || pendingCount >= MAX_PENDING_WALLET_REQUESTS || nextWalletId >= MAX_SAFE_ID) {
      return rejectedPromise(new NativeError('WALLET_UNAVAILABLE'));
    }
    if (typeof request !== 'object' || request === null) {
      return rejectedPromise(new NativeError('WALLET_UNAVAILABLE'));
    }
    const methodSlot = readOwnEnumerableData(request, 'method');
    if (!methodSlot.ok || typeof methodSlot.value !== 'string' || methodSlot.value.length === 0) {
      return rejectedPromise(new NativeError('WALLET_UNAVAILABLE'));
    }
    const method = methodSlot.value;
    const id = ++nextWalletId;
    return new NativePromise((resolve, reject) => {
      const timeoutMs = method === 'eth_signTypedData_v4' || method === 'eth_sendTransaction' || method === 'eth_requestAccounts'
        ? 90_000
        : 20_000;
      const timer = nativeSetTimeout(() => {
        reflectApply(mapDelete, pending, [id]);
        reject(new NativeError('WALLET_TIMEOUT'));
      }, timeoutMs);
      reflectApply(mapSet, pending, [id, { resolve, reject, timer }]);
      post({ kind: 'wallet.request', id, request });
    });
  },
  on(event, listener) {
    if (closed || typeof event !== 'string' || !objHasOwn(ALLOWED_WALLET_EVENTS, event) || typeof listener !== 'function') return;
    let group = reflectApply(mapGet, listeners, [event]) as Set<(...args: unknown[]) => void> | undefined;
    if (!group) {
      group = new NativeSet();
      reflectApply(mapSet, listeners, [event, group]);
    }
    const alreadyPresent = reflectApply(setHas, group, [listener]) as boolean;
    const groupSize = reflectApply(setSizeGet, group, []) as number;
    if (!alreadyPresent && groupSize >= MAX_EVENT_LISTENERS) return;
    reflectApply(setAdd, group, [listener]);
  },
  removeListener(event, listener) {
    if (typeof event !== 'string' || !objHasOwn(ALLOWED_WALLET_EVENTS, event) || typeof listener !== 'function') return;
    const group = reflectApply(mapGet, listeners, [event]) as Set<(...args: unknown[]) => void> | undefined;
    if (!group) return;
    reflectApply(setDelete, group, [listener]);
    if ((reflectApply(setSizeGet, group, []) as number) === 0) {
      reflectApply(mapDelete, listeners, [event]);
    }
  },
};

const controller: Promise<LocalnetController> = reflectApply(promiseThen, loadInjectedLocalnetConfig(), [
  (config: Awaited<ReturnType<typeof loadInjectedLocalnetConfig>>) => {
    if (closed) throw new NativeError('LOCKED');
    const created = new LocalnetController(config, provider, { onSnapshot: snapshot => post({ kind: 'snapshot', snapshot }) });
    if (closed) {
      try { created.dispose(); } catch { /* Best-effort dispose after concurrent shutdown. */ }
      throw new NativeError('LOCKED');
    }
    activeController = created;
    return created;
  },
]) as Promise<LocalnetController>;

// Attach initial status dispatch and fail-closed rejection handling without relying on Promise.prototype.catch.
void reflectApply(promiseThen, controller, [
  (value: LocalnetController) => {
    if (closed) return;
    try {
      const initDispatch = value.dispatch({ type: 'status' });
      void reflectApply(promiseThen, initDispatch, [undefined, () => { shutdown(); }]);
    } catch {
      shutdown();
    }
  },
  () => { shutdown(); },
]);

reflectApply(hostAddEventListener, host, [
  'message',
  (event: MessageEvent<unknown>) => {
    if (closed) return;
    let rawData: unknown;
    try {
      rawData = event.data;
    } catch {
      shutdown();
      return;
    }
    if (!isPlainObject(rawData)) return;
    const kindSlot = readOwnEnumerableData(rawData, 'kind');
    if (!kindSlot.ok || typeof kindSlot.value !== 'string') return;
    const kind = kindSlot.value;

    if (kind === 'wallet.result') {
      const idSlot = readOwnEnumerableData(rawData, 'id');
      if (!idSlot.ok || typeof idSlot.value !== 'number' || !isSafeInteger(idSlot.value) || idSlot.value < 1) return;
      const job = reflectApply(mapGet, pending, [idSlot.value]) as
        | { readonly resolve: (value: unknown) => void; readonly reject: (error: Error) => void; readonly timer: ReturnType<typeof setTimeout> }
        | undefined;
      if (!job) return;
      reflectApply(mapDelete, pending, [idSlot.value]);
      nativeClearTimeout(job.timer);
      const okSlot = readOwnEnumerableData(rawData, 'ok');
      if (okSlot.ok && okSlot.value === true) {
        const valueSlot = readOwnEnumerableData(rawData, 'value');
        job.resolve(valueSlot.ok ? valueSlot.value : undefined);
      } else {
        const codeSlot = readOwnEnumerableData(rawData, 'code');
        const rawCode = codeSlot.ok && typeof codeSlot.value === 'number' && isSafeInteger(codeSlot.value) ? codeSlot.value : 4100;
        const code = rawCode === 0 ? 0 : rawCode;
        job.reject(makeCodeError(code));
      }
      return;
    }

    if (kind === 'wallet.event') {
      const eventSlot = readOwnEnumerableData(rawData, 'event');
      if (!eventSlot.ok || typeof eventSlot.value !== 'string' || !objHasOwn(ALLOWED_WALLET_EVENTS, eventSlot.value)) return;
      const valueSlot = readOwnEnumerableData(rawData, 'value');
      const eventValue = valueSlot.ok ? valueSlot.value : undefined;
      const group = reflectApply(mapGet, listeners, [eventSlot.value]) as Set<(...args: unknown[]) => void> | undefined;
      if (!group) return;
      const snapshotListeners: Array<(...args: unknown[]) => void> = [];
      reflectApply(setForEach, group, [(listener: (...args: unknown[]) => void) => { reflectApply(arrayPush, snapshotListeners, [listener]); }]);
      for (let i = 0; i < snapshotListeners.length; i++) {
        if (closed) break;
        try { snapshotListeners[i]!(eventValue); } catch { /* Adapter owns invalidation. */ }
      }
      return;
    }

    if (kind !== 'command') return;
    const idSlot = readOwnEnumerableData(rawData, 'id');
    const cmdSlot = readOwnEnumerableData(rawData, 'command');
    const rawCommand = cmdSlot.ok ? cmdSlot.value : undefined;
    if (!isPlainObject(rawCommand)) {
      safeClearVerification(rawCommand);
      return;
    }
    const typeSlot = readOwnEnumerableData(rawCommand, 'type');
    if (!typeSlot.ok || typeof typeSlot.value !== 'string' || typeSlot.value.length === 0) {
      safeClearVerification(rawCommand);
      return;
    }
    if (!idSlot.ok || typeof idSlot.value !== 'number' || !isSafeInteger(idSlot.value) || idSlot.value <= lastCommandId) {
      safeClearVerification(rawCommand);
      return;
    }
    const commandId = idSlot.value;
    const command = rawCommand as LocalnetCommand;
    lastCommandId = commandId;

    const failCommand = () => {
      safeClearVerification(command);
      shutdown();
    };

    void reflectApply(promiseThen, controller, [
      (value: LocalnetController) => {
        if (closed) {
          safeClearVerification(command);
          return;
        }
        try {
          const dispatchPromise = value.dispatch(command);
          void reflectApply(promiseThen, dispatchPromise, [
            (result: Awaited<ReturnType<LocalnetController['dispatch']>>) => {
              if (closed) {
                safeClearVerification(command);
                return;
              }
              try {
                // dispatch's finally may start relay work after capturing its result. Never overwrite a newer projection.
                let snapshot = value.snapshot();
                if (result.ok && command.type === 'backup.verify' &&
                    (commandId !== lastCommandId || snapshot.phase !== 'ready' || snapshot.review ||
                     snapshot.profileId !== command.profileId || result.backupVerification?.profileId !== snapshot.profileId)) {
                  post({ kind: 'result', id: commandId, result: { ok: false, code: 'CANCELLED', snapshot } });
                  return;
                }
                if (result.ok && command.type === 'payment.check' && commandId === lastCommandId && snapshot.phase === 'ready' &&
                    snapshot.profileId !== null && snapshot.profileId === result.snapshot.profileId && snapshot.wallet &&
                    snapshot.wallet.account === result.snapshot.wallet?.account) {
                  const id = command.tradeId, checked = result.snapshot.trades.find(trade => trade.id === id);
                  const payment = checked?.payment;
                  // Keep only the explicitly requested, still-current details. Never replace a newer chain or wallet projection.
                  if (payment && payment.termsHash === id && paymentRemainingMs(payment) > 0) {
                    snapshot = { ...snapshot, trades: snapshot.trades.map(trade => trade.id === id && trade.canCheckPayment &&
                      trade.chainFresh && trade.chainObservedAtMs === checked.chainObservedAtMs && trade.chainTimeSeconds === checked.chainTimeSeconds
                      ? { ...trade, payment } : trade) };
                  }
                }
                post({ kind: 'result', id: commandId, result: { ...result, snapshot } });
              } catch {
                failCommand();
              }
            },
            failCommand,
          ]);
        } catch {
          failCommand();
        }
      },
      failCommand,
    ]);
  },
]);

reflectApply(hostAddEventListener, host, ['messageerror', shutdown]);
