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
const isSafeInteger = Number.isSafeInteger;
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
let closed = false, nextWalletId = 0, lastCommandId = 0;
const pending = new NativeMap<number, { readonly resolve: (value: unknown) => void; readonly reject: (error: Error) => void; readonly timer: ReturnType<typeof setTimeout> }>();
const listeners = new NativeMap<string, Set<(...args: unknown[]) => void>>();

const shutdown = (): void => {
  if (closed) return;
  closed = true;
  const jobs = [...pending.values()];
  pending.clear();
  listeners.clear();
  for (const job of jobs) {
    clearTimeout(job.timer);
    job.reject(new NativeError('LOCKED'));
  }
  void controller.then(
    value => { try { value.dispose(); } catch { /* Ensure close still runs. */ } },
    () => undefined,
  );
  try { host.close(); } catch { /* Best-effort Worker close. */ }
};

const post = (message: LocalnetWorkerOutput): void => {
  if (closed) return;
  try {
    host.postMessage(message);
  } catch {
    shutdown();
  }
};

const provider: Eip1193Provider = {
  request(request) {
    if (
      closed ||
      pending.size >= MAX_PENDING_WALLET_REQUESTS ||
      nextWalletId >= MAX_SAFE_ID ||
      typeof request !== 'object' ||
      request === null ||
      typeof request.method !== 'string' ||
      request.method.length === 0
    ) {
      return NativePromise.reject(new NativeError('WALLET_UNAVAILABLE'));
    }
    const id = ++nextWalletId;
    return new NativePromise((resolve, reject) => {
      const timeoutMs = request.method === 'eth_signTypedData_v4' || request.method === 'eth_sendTransaction' || request.method === 'eth_requestAccounts'
        ? 90_000
        : 20_000;
      const timer = setTimeout(() => { pending.delete(id); reject(new NativeError('WALLET_TIMEOUT')); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      post({ kind: 'wallet.request', id, request });
    });
  },
  on(event, listener) {
    if (closed || typeof event !== 'string' || !objHasOwn(ALLOWED_WALLET_EVENTS, event) || typeof listener !== 'function') return;
    const group = listeners.get(event) ?? new NativeSet();
    if (!group.has(listener) && group.size >= MAX_EVENT_LISTENERS) return;
    group.add(listener);
    listeners.set(event, group);
  },
  removeListener(event, listener) {
    if (typeof event !== 'string' || !objHasOwn(ALLOWED_WALLET_EVENTS, event) || typeof listener !== 'function') return;
    const group = listeners.get(event);
    if (!group) return;
    group.delete(listener);
    if (group.size === 0) listeners.delete(event);
  },
};

const controller = loadInjectedLocalnetConfig().then(
  config => new LocalnetController(config, provider, { onSnapshot: snapshot => post({ kind: 'snapshot', snapshot }) }),
);

void controller.then(value => value.dispatch({ type: 'status' })).catch(shutdown);

host.addEventListener('message', event => {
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
    const job = pending.get(idSlot.value);
    if (!job) return;
    pending.delete(idSlot.value);
    clearTimeout(job.timer);
    const okSlot = readOwnEnumerableData(rawData, 'ok');
    if (okSlot.ok && okSlot.value === true) {
      const valueSlot = readOwnEnumerableData(rawData, 'value');
      job.resolve(valueSlot.ok ? valueSlot.value : undefined);
    } else {
      const codeSlot = readOwnEnumerableData(rawData, 'code');
      const code = codeSlot.ok && typeof codeSlot.value === 'number' && isSafeInteger(codeSlot.value) ? codeSlot.value : 4100;
      job.reject(makeCodeError(code));
    }
    return;
  }

  if (kind === 'wallet.event') {
    const eventSlot = readOwnEnumerableData(rawData, 'event');
    if (!eventSlot.ok || typeof eventSlot.value !== 'string' || !objHasOwn(ALLOWED_WALLET_EVENTS, eventSlot.value)) return;
    const valueSlot = readOwnEnumerableData(rawData, 'value');
    const eventValue = valueSlot.ok ? valueSlot.value : undefined;
    for (const listener of [...(listeners.get(eventSlot.value) ?? [])]) {
      if (closed) break;
      try { listener(eventValue); } catch { /* Adapter owns invalidation. */ }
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

  void controller.then(async value => {
    if (closed) {
      safeClearVerification(command);
      return;
    }
    const result = await value.dispatch(command);
    if (closed) return;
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
  }).catch(() => {
    safeClearVerification(command);
    shutdown();
  });
});

host.addEventListener('messageerror', shutdown);
