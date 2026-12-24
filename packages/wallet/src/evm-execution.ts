/** Test-only explicit EVM execution. Not exported or bundled by the application.
 * The injected canonical validator and journal are trusted composition capabilities, never imported data.
 * A durable marker precedes exactly one send. Unknown outcomes are never retried automatically.
 */
import { createCoreError, createOperationId } from '../../domain/index.ts';
import { intentData, parseIntent, type CoreErrorCode, type CoreResult, type Intent } from '../../schemas/index.ts';
import type { Eip1193Provider } from './evm-adapter.ts';

export interface PreparedEvmRequestV1 {
  readonly version: 1; readonly chainId: string; readonly from: string; readonly to: string;
  readonly value: string; readonly data: string; readonly nonce: string;
}
export interface ExecutionSession { readonly account: string; readonly chainId: string; readonly generation: number; }
export interface ExecutionJournalPort {
  reserve(intent: Intent, expectedRevision: number, signal?: AbortSignal): Promise<CoreResult<string>>;
  markSending(intentId: string, signal?: AbortSignal): Promise<CoreResult<void>>;
  recordBroadcast(intentId: string, hash: string, signal?: AbortSignal): Promise<CoreResult<void>>;
}
export interface EvmExecutionOptions {
  readonly provider: Eip1193Provider;
  readonly session: ExecutionSession;
  readonly isCurrent: (session: ExecutionSession) => boolean;
  readonly journal: ExecutionJournalPort;
  /** Must bind the exact call target, selector/arguments, principal, nonce and registry deployment to this intent. */
  readonly validateCanonical: (intent: Intent, request: PreparedEvmRequestV1) => CoreResult<void> | Promise<CoreResult<void>>;
}
const fail = (code: CoreErrorCode): CoreResult<never> => Object.freeze({ok:false,error:createCoreError(code,{operationId:createOperationId(),readOnly:false})});
const ADDRESS = /^0x[0-9a-f]{40}$/, HASH = /^0x[0-9a-f]{64}$/i;
const decimal = (value: unknown, bits: number, minimum=0n): value is string => typeof value === 'string' && /^(0|[1-9][0-9]{0,77})$/.test(value) && BigInt(value)>=minimum && BigInt(value)<(1n<<BigInt(bits));
const quantity = (value: string) => `0x${BigInt(value).toString(16)}`;
export function parsePreparedEvmRequest(input: unknown): PreparedEvmRequestV1 {
  if (typeof input !== 'string' || input.length > 65536 || new TextEncoder().encode(input).length > 65536) throw Error('INVALID_INPUT');
  const raw = intentData(JSON.parse(input),['version','chainId','from','to','value','data','nonce']);
  if (raw.version !== 1 || !decimal(raw.chainId,256,1n) || !decimal(raw.value,256) || !decimal(raw.nonce,64) ||
      typeof raw.from !== 'string' || !ADDRESS.test(raw.from) || /^0x0{40}$/.test(raw.from) ||
      typeof raw.to !== 'string' || !ADDRESS.test(raw.to) || /^0x0{40}$/.test(raw.to) ||
      typeof raw.data !== 'string' || !/^0x(?:[0-9a-f]{2})*$/.test(raw.data)) throw Error('INVALID_INPUT');
  const request = Object.freeze({version:1 as const,chainId:raw.chainId,from:raw.from,to:raw.to,value:raw.value,data:raw.data,nonce:raw.nonce});
  if (JSON.stringify(request)!==input) throw Error('INVALID_INPUT');
  return request;
}
function errorCode(error: unknown): number | undefined {
  try { const descriptor = Object.getOwnPropertyDescriptor(error,'code'); return descriptor && 'value' in descriptor && typeof descriptor.value === 'number' ? descriptor.value : undefined; }
  catch { return undefined; }
}
function readOk(result: unknown): boolean | null {
  try {
    if (typeof result !== 'object' || result === null) return null;
    const descriptor = Object.getOwnPropertyDescriptor(result, 'ok');
    return descriptor && 'value' in descriptor && typeof descriptor.value === 'boolean' ? descriptor.value : null;
  } catch { return null; }
}
/** Reject foreign account accessors instead of evaluating them during admission. */
function selectedAccount(value: unknown): string | null {
  try {
    if (!Array.isArray(value)) return null;
    const length = Object.getOwnPropertyDescriptor(value, 'length');
    if (!length || !('value' in length) || typeof length.value !== 'number' || !Number.isSafeInteger(length.value) || length.value < 1) return null;
    const index = Object.getOwnPropertyDescriptor(value, '0');
    if (!index || !index.enumerable || !('value' in index) || typeof index.value !== 'string') return null;
    const account = index.value.toLowerCase();
    return ADDRESS.test(account) && !/^0x0{40}$/.test(account) ? account : null;
  } catch { return null; }
}

/** Use intrinsic native signal operations rather than caller-supplied property hooks. */
const reflectApply = Reflect.apply;
const objectCreate = Object.create;
const objectAssign = Object.assign;
const defineProperty = Object.defineProperty;
const deleteProperty = Reflect.deleteProperty;
const getPrototypeOf = Object.getPrototypeOf;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ownKeys = Reflect.ownKeys;
const objectFreeze = Object.freeze;
const nullProto = <T extends object>(props: T): T => objectAssign(objectCreate(null), props);
const AbortControllerCtor = AbortController;
const AbortSignalCtor = AbortSignal;
const AbortSignalProto = AbortSignalCtor.prototype;
const EventTargetProto = EventTarget.prototype;
const ObjectProto = Object.prototype;
const nativeToStringTag = Symbol.toStringTag;
const nativeSignalAny = typeof AbortSignalCtor.any === 'function' ? AbortSignalCtor.any : undefined;
const nativeAborted = Object.getOwnPropertyDescriptor(AbortSignalProto, 'aborted')?.get;
const nativeControllerSignal = Object.getOwnPropertyDescriptor(AbortControllerCtor.prototype, 'signal')?.get;
const nativeAbort = AbortControllerCtor.prototype.abort;
const nativeAddAbort = EventTarget.prototype.addEventListener;
const nativeRemoveAbort = EventTarget.prototype.removeEventListener;
const nativeDispatchEvent = EventTarget.prototype.dispatchEvent;
const nativeIteratorSymbol = Symbol.iterator;
const nativeArrayIterator = Array.prototype[Symbol.iterator];
const PromiseCtor = Promise;
const nativePromiseRace = PromiseCtor.race;
const racePromises = <T>(items: Promise<T>[]): Promise<T> => {
  defineProperty(items, nativeIteratorSymbol, nullProto({ value: nativeArrayIterator, configurable: true }));
  return reflectApply(nativePromiseRace, PromiseCtor, [items]) as Promise<T>;
};
const ONCE_OPTIONS: AddEventListenerOptions = objectFreeze(nullProto({ once: true }));
const anySignal = (signal: AbortSignal): AbortSignal => {
  const signals: AbortSignal[] = [signal];
  defineProperty(signals, nativeIteratorSymbol, nullProto({ value: nativeArrayIterator, configurable: true }));
  return reflectApply(nativeSignalAny!, AbortSignalCtor, [signals]);
};
const shieldSignal = (signal: AbortSignal): void => {
  defineProperty(signal, 'aborted', nullProto({
    get: () => reflectApply(nativeAborted!, signal, []),
    configurable: false,
  }));
  defineProperty(signal, 'constructor', nullProto({
    value: AbortSignalCtor,
    configurable: false,
  }));
  defineProperty(signal, 'dispatchEvent', nullProto({
    value: nativeDispatchEvent,
    configurable: false,
  }));
};

/** Before Node 24.22 (the devcontainer pins 24.19.0) signal state lives in inherited symbol properties, so
 * AbortSignal.any() reads the caller's own `aborted` and Proxy traps run instead of failing a brand check.
 * Detected by behavior: only there does any() accept an object that merely inherits from a signal.
 * Undefined in browsers and newer Node, which keep the brand-checked path. */
interface SymbolStateRuntime {
  readonly isProxy: ((value: unknown) => boolean) | undefined;
  readonly compositeKey: PropertyKey | undefined;
  readonly reasonKey: PropertyKey | undefined;
}
const symbolState: SymbolStateRuntime | undefined = (() => {
  if (!nativeAborted || !nativeSignalAny) return undefined;
  const plain = new AbortControllerCtor().signal;
  try { anySignal(objectCreate(plain)); } catch { return undefined; }
  const own = (target: unknown, key: PropertyKey): unknown =>
    (typeof target === 'object' && target !== null) || typeof target === 'function' ? getOwnPropertyDescriptor(target, key)?.value : undefined;
  const reason = {};
  const composite = reflectApply(nativeSignalAny, AbortSignalCtor, [[]]), aborted = AbortSignalCtor.abort(reason);
  let isProxy: SymbolStateRuntime['isProxy'];
  try {
    // getBuiltinModule avoids a static node:* import in browser-reachable source.
    const proc = (globalThis as { process?: unknown }).process, getBuiltin = own(proc, 'getBuiltinModule');
    const candidate = typeof getBuiltin === 'function' ? own(own(reflectApply(getBuiltin, proc, ['node:util']), 'types'), 'isProxy') : undefined;
    if (typeof candidate === 'function') isProxy = value => reflectApply(candidate, undefined, [value]) === true;
  } catch { /* Without a Proxy check every supplied signal is refused below. */ }
  return {
    isProxy,
    compositeKey: ownKeys(composite).find(key => own(composite, key) === true && own(plain, key) === false),
    reasonKey: ownKeys(aborted).find(key => own(aborted, key) === reason),
  };
})();
/** Symbol-state runtimes only: an owned view inherits the genuine internal state while its own shields hide
 * every caller-defined property that native reads and listener removal would otherwise look up. */
function shieldedView(untrusted: AbortSignal, runtime: SymbolStateRuntime): AbortSignal | null {
  const { isProxy, compositeKey, reasonKey } = runtime;
  if (!isProxy || compositeKey === undefined || reasonKey === undefined || isProxy(untrusted)) return null;
  if (getPrototypeOf(untrusted) !== AbortSignalProto || getPrototypeOf(AbortSignalProto) !== EventTargetProto ||
      getPrototypeOf(EventTargetProto) !== ObjectProto) return null;
  const keys = ownKeys(untrusted);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (typeof key !== 'symbol' || key === nativeToStringTag) continue;
    const descriptor = getOwnPropertyDescriptor(untrusted, key);
    if (!descriptor || !('value' in descriptor)) return null;
    // An abort reason is opaque caller data; it is never inspected or forwarded to the journal.
    if (key !== reasonKey && (typeof descriptor.value === 'function' || isProxy(descriptor.value))) return null;
  }
  const view = objectCreate(untrusted) as AbortSignal;
  shieldSignal(view);
  return view;
}
/** Symbol-state runtimes only: register on the genuine signal, whose `constructor` and (for timeouts) `aborted`
 * are looked up natively. Intrinsics cover both for this synchronous call only; no foreign code runs meanwhile. */
function addShadowedAbort(untrusted: AbortSignal, listener: () => void): void {
  const constructor = getOwnPropertyDescriptor(untrusted, 'constructor'), aborted = getOwnPropertyDescriptor(untrusted, 'aborted');
  if (constructor && !constructor.configurable) throw Error();
  if (aborted && !aborted.configurable) {
    // Only timeout signals read `aborted` here, and they carry an own `true` marker.
    const keys = ownKeys(untrusted);
    for (let i = 0; i < keys.length; i++) {
      if (typeof keys[i] === 'symbol' && getOwnPropertyDescriptor(untrusted, keys[i]!)?.value === true) throw Error();
    }
  }
  const restore = (key: PropertyKey, descriptor: PropertyDescriptor | undefined) => {
    if (descriptor) defineProperty(untrusted, key, objectAssign(objectCreate(null), descriptor));
    else deleteProperty(untrusted, key);
  };
  try {
    defineProperty(untrusted, 'constructor', nullProto({ value: AbortSignalCtor, configurable: true }));
    if (!aborted || aborted.configurable) defineProperty(untrusted, 'aborted', nullProto({ get: nativeAborted!, configurable: true }));
    reflectApply(nativeAddAbort, untrusted, ['abort', listener, ONCE_OPTIONS]);
  } finally {
    restore('constructor', constructor);
    if (!aborted || aborted.configurable) restore('aborted', aborted);
  }
}

interface IsolatedAbortSignal {
  readonly signal: AbortSignal | undefined;
  readonly isAborted: () => boolean;
  readonly setOnAbort: (cb: () => void) => void;
  readonly close: () => void;
}
function isolateAbortSignal(untrusted: AbortSignal | undefined): IsolatedAbortSignal | null {
  if (untrusted === undefined) return { signal: undefined, isAborted: () => false, setOnAbort: () => {}, close: () => {} };
  if (typeof untrusted !== 'object' || untrusted === null || !nativeSignalAny || !nativeAborted || !nativeControllerSignal) return null;
  let wrapped: AbortSignal, polled = untrusted, direct = false;
  try {
    if (symbolState) {
      const view = shieldedView(untrusted, symbolState);
      if (!view) return null;
      // Following a composite writes state to the receiver, so its sources are followed by an owned composite.
      const composite = getOwnPropertyDescriptor(untrusted, symbolState.compositeKey!)?.value === true;
      direct = !composite || reflectApply(nativeAborted, view, []) === true;
      wrapped = direct ? view : anySignal(view);
      polled = wrapped;
    } else {
      wrapped = anySignal(untrusted);
      if (getPrototypeOf(untrusted) !== AbortSignalProto) return null;
    }
  } catch {
    return null;
  }
  const owned = new AbortControllerCtor();
  let privateSignal: AbortSignal;
  try {
    privateSignal = reflectApply(nativeControllerSignal, owned, []);
    if (!direct) shieldSignal(wrapped);
    shieldSignal(privateSignal);
  } catch {
    return null;
  }
  let abortedFlag = false;
  let directOnAbort: (() => void) | undefined;
  const stop = () => {
    abortedFlag = true;
    try { reflectApply(nativeAbort, owned, []); } catch {}
    const cb = directOnAbort;
    directOnAbort = undefined;
    if (cb) {
      try { cb(); } catch {}
    }
  };
  let linked = false;
  try {
    const wrappedAborted: unknown = reflectApply(nativeAborted, wrapped, []);
    const untrustedAborted: unknown = reflectApply(nativeAborted, polled, []);
    if (typeof wrappedAborted !== 'boolean' || typeof untrustedAborted !== 'boolean') return null;
    if (wrappedAborted || untrustedAborted) {
      stop();
      return {
        signal: privateSignal,
        isAborted: () => true,
        setOnAbort: (cb: () => void) => { cb(); },
        close: () => { directOnAbort = undefined; },
      };
    }
    if (direct) addShadowedAbort(untrusted, stop);
    else reflectApply(nativeAddAbort, wrapped, ['abort', stop, ONCE_OPTIONS]);
    linked = true;
    if (reflectApply(nativeAborted, wrapped, []) || reflectApply(nativeAborted, polled, [])) stop();
    return {
      signal: privateSignal,
      isAborted: () => {
        if (abortedFlag) return true;
        try {
          return reflectApply(nativeAborted, privateSignal, []) === true ||
            reflectApply(nativeAborted, wrapped, []) === true ||
            reflectApply(nativeAborted, polled, []) === true;
        } catch {
          return true;
        }
      },
      setOnAbort: (cb: () => void) => {
        directOnAbort = cb;
        if (abortedFlag) {
          directOnAbort = undefined;
          cb();
        }
      },
      close: () => {
        directOnAbort = undefined;
        if (linked) {
          linked = false;
          try { reflectApply(nativeRemoveAbort, wrapped, ['abort', stop]); } catch {}
        }
      },
    };
  } catch {
    directOnAbort = undefined;
    if (linked) try { reflectApply(nativeRemoveAbort, wrapped, ['abort', stop]); } catch {}
    return null;
  }
}

/** The physical slot is held until the provider settles, even when it ignores cancellation. */
export function createEvmExecution(options: EvmExecutionOptions) {
  let active = false, disposed = false;
  let activeStopDisposed: (() => void) | undefined;
  const lifecycle = new AbortControllerCtor();
  let lifecycleSignal: AbortSignal;
  let originalSession: ExecutionSession, session: ExecutionSession;
  let provider: Eip1193Provider, isCurrent: EvmExecutionOptions['isCurrent'], journal: ExecutionJournalPort, validateCanonical: EvmExecutionOptions['validateCanonical'];
  try {
    if (!nativeAborted || !nativeControllerSignal) throw Error();
    lifecycleSignal = reflectApply(nativeControllerSignal, lifecycle, []);
    shieldSignal(lifecycleSignal);
    if (typeof options !== 'object' || options === null) throw Error();
    provider = options.provider;
    isCurrent = options.isCurrent;
    journal = options.journal;
    validateCanonical = options.validateCanonical;
    originalSession = options.session;
    if (typeof provider !== 'object' || provider === null || typeof journal !== 'object' || journal === null ||
        typeof isCurrent !== 'function' || typeof validateCanonical !== 'function') throw Error();
    const raw = intentData(originalSession,['account','chainId','generation']);
    if (typeof raw.account !== 'string' || !ADDRESS.test(raw.account) || /^0x0{40}$/.test(raw.account) || !decimal(raw.chainId,256,1n) ||
        typeof raw.generation !== 'number' || !Number.isSafeInteger(raw.generation) || raw.generation < 0) throw Error();
    session = Object.freeze({account:raw.account,chainId:raw.chainId,generation:raw.generation});
  } catch { throw Error('INVALID_INPUT'); }
  const current = () => {
    if (disposed) return false;
    try {
      // A callback can synchronously retire this execution, even if it returns true.
      const allowed = isCurrent(originalSession);
      return !disposed && allowed === true;
    } catch { return false; }
  };
  return Object.freeze({
    async submit(input: Intent, expectedRevision: number, signal?: AbortSignal): Promise<CoreResult<{readonly hash:string}>> {
      if (!current()) return fail('LOCKED');
      const isolated = isolateAbortSignal(signal);
      if (!isolated) return fail('INVALID_INPUT');
      let stopDisposed: (() => void) | undefined;
      let onAbort: (() => void) | undefined;
      let disposedAdded = false;
      let abortAdded = false;
      const privateSignal = isolated.signal;
      try {
        // A reflective input proxy or tampered prototype can retire the owner during native brand checking.
        if (signal !== undefined && !current()) return fail('LOCKED');
        if (isolated.isAborted()) return fail('CANCELLED');
        if (active) return fail('CONFLICT');

        let sent = false, marking = false;
        const disposedResult = new Promise<CoreResult<never>>(resolve => {
          stopDisposed = () => resolve(fail(sent || marking ? 'BROADCAST_UNKNOWN' : 'LOCKED'));
        });
        const cancelled = privateSignal
          ? new Promise<CoreResult<never>>(resolve => {
              onAbort = () => resolve(fail(sent || marking ? 'BROADCAST_UNKNOWN' : 'CANCELLED'));
            })
          : undefined;

        try {
          reflectApply(nativeAddAbort, lifecycleSignal, ['abort', stopDisposed!, ONCE_OPTIONS]);
          disposedAdded = true;
          activeStopDisposed = stopDisposed;
          if (disposed || reflectApply(nativeAborted!, lifecycleSignal, [])) return fail('LOCKED');

          if (privateSignal && onAbort) {
            reflectApply(nativeAddAbort, privateSignal, ['abort', onAbort, ONCE_OPTIONS]);
            abortAdded = true;
            isolated.setOnAbort(onAbort);
            if (isolated.isAborted()) return fail('CANCELLED');
          }
        } catch {
          return fail(disposed || !current() ? 'LOCKED' : 'INVALID_INPUT');
        }

        if (!current()) return fail('LOCKED');
        if (active) return fail('CONFLICT');

        active=true;
        const guard = (): CoreResult<never> | undefined => !current() ? fail('LOCKED') : isolated.isAborted() ? fail('CANCELLED') : undefined;
        const work = async (): Promise<CoreResult<{readonly hash:string}>> => {
        try {
          let intent:Intent,request:PreparedEvmRequestV1;
          try {
            if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) return fail('INVALID_INPUT');
            intent=parseIntent(input);request=parsePreparedEvmRequest(intent.preparedRequest);
            if (intent.binding.chain!=='evm' || intent.submission.chain!=='evm' || intent.state!=='prepared' || intent.submission.hash!==null ||
                intent.account!==session.account || request.from!==session.account || request.chainId!==session.chainId ||
                intent.walletGeneration!==session.generation || intent.submission.nonce!==request.nonce || intent.replacementOf!==null) return fail('INVALID_INPUT');
          } catch { return fail('INVALID_INPUT'); }
          const afterInput=guard();if(afterInput)return afterInput;
          const valid:unknown=await validateCanonical(intent,request);
          const stopped=guard();if(stopped)return stopped;
          const validOk=(()=>{
            try{
              const ok=Object.getOwnPropertyDescriptor(valid,'ok');
              if(!ok || !('value' in ok) || ok.value!==true)return false;
              const raw=intentData(valid,['ok','value']);
              return raw.ok===true && raw.value===undefined;
            }catch{return false;}
          })();
          const afterValid=guard();if(afterValid)return afterValid;
          if(!validOk)return fail('INTEGRITY_FAILURE');
          const requestAccount=provider.request;
          const beforeAccounts=guard();if(beforeAccounts)return beforeAccounts;
          if(typeof requestAccount!=='function')return fail('UNAVAILABLE');
          const account=selectedAccount(await Reflect.apply(requestAccount,provider,[{method:'eth_accounts'}]));
          const afterAccounts=guard();if(afterAccounts)return afterAccounts;
          if(account!==session.account)return fail('UNAUTHORIZED');
          const requestChain=provider.request;
          const beforeChain=guard();if(beforeChain)return beforeChain;
          if(typeof requestChain!=='function')return fail('UNAVAILABLE');
          const chain=await Reflect.apply(requestChain,provider,[{method:'eth_chainId'}]);
          const changed=guard();if(changed)return changed;
          if(typeof chain!=='string' || chain.length>66 || !/^0x[0-9a-f]+$/.test(chain) || BigInt(chain).toString()!==session.chainId)return fail('WRONG_CHAIN');
          const reserve=journal.reserve;
          const beforeReserve=guard();if(beforeReserve)return beforeReserve;
          if(typeof reserve!=='function')return fail('UNAVAILABLE');
          const reserved:unknown=await Reflect.apply(reserve,journal,[intent,expectedRevision,privateSignal]);
          const afterReserve=guard();if(afterReserve)return afterReserve;
          const reservedOk=readOk(reserved);
          const afterReserveRead=guard();if(afterReserveRead)return afterReserveRead;
          if(reservedOk===false){
            const errorDesc=Object.getOwnPropertyDescriptor(reserved,'error');
            const afterErrorRead=guard();if(afterErrorRead)return afterErrorRead;
            if(!errorDesc || !('value' in errorDesc) || typeof errorDesc.value!=='object' || errorDesc.value===null)return fail('INTEGRITY_FAILURE');
            return reserved as CoreResult<never>;
          }
          if(reservedOk!==true)return fail('INTEGRITY_FAILURE');
          const markSending=journal.markSending;
          const beforeMarker=guard();if(beforeMarker)return beforeMarker;
          if(typeof markSending!=='function')return fail('UNAVAILABLE');
          marking=true;
          // The marker may have reached durable storage even if the journal reports an error.
          // Never surface a retry-safe code after a send-capable marker attempt.
          const marked:unknown=await Reflect.apply(markSending,journal,[intent.intentId,privateSignal]);
          const afterMarker=guard();if(afterMarker || readOk(marked)!==true || guard())return fail('BROADCAST_UNKNOWN');
          // A wallet may omit change events while durable preparation waits on storage.
          const finalAccountsReq=provider.request;
          if(typeof finalAccountsReq!=='function' || guard())return fail('BROADCAST_UNKNOWN');
          const finalAccount=selectedAccount(await Reflect.apply(finalAccountsReq,provider,[{method:'eth_accounts'}]));
          if(guard() || finalAccount!==session.account)return fail('BROADCAST_UNKNOWN');
          const finalChainReq=provider.request;
          if(typeof finalChainReq!=='function' || guard())return fail('BROADCAST_UNKNOWN');
          const finalChain=await Reflect.apply(finalChainReq,provider,[{method:'eth_chainId'}]);
          if(guard() || typeof finalChain!=='string' || finalChain.length>66 || !/^0x[0-9a-f]+$/.test(finalChain) || BigInt(finalChain).toString()!==session.chainId)return fail('BROADCAST_UNKNOWN');
          // The final capability lookup may retire the session via an injected property getter.
          const sendRequest=provider.request;
          if(typeof sendRequest!=='function' || guard())return fail('BROADCAST_UNKNOWN');
          // A persisted marker consumes this explicit attempt even if the following wallet call rejects.
          sent=true;
          const result=await Reflect.apply(sendRequest,provider,[{method:'eth_sendTransaction',params:[{from:request.from,to:request.to,value:quantity(request.value),data:request.data,nonce:quantity(request.nonce),chainId:quantity(request.chainId)}]}]);
          if(typeof result!=='string' || !HASH.test(result))return fail('BROADCAST_UNKNOWN');
          const late=guard();if(late)return fail('BROADCAST_UNKNOWN');
          const canonicalHash=result.toLowerCase();
          const recordBroadcast=journal.recordBroadcast;
          if(typeof recordBroadcast!=='function' || guard())return fail('BROADCAST_UNKNOWN');
          const recorded:unknown=await Reflect.apply(recordBroadcast,journal,[intent.intentId,canonicalHash,privateSignal]);
          if(readOk(recorded)!==true || guard())return fail('BROADCAST_UNKNOWN');
          return Object.freeze({ok:true,value:Object.freeze({hash:canonicalHash})});
        } catch(error) {
          if(sent || marking)return fail('BROADCAST_UNKNOWN');
          const code=errorCode(error);
          const stopped=guard();if(stopped)return stopped;
          return fail(code===4001?'USER_REJECTED':'UNAVAILABLE');
        } finally {active=false;}
        };
        const running=work();
        return cancelled ? await racePromises([running, cancelled, disposedResult]) : await racePromises([running, disposedResult]);
      } finally {
        if (activeStopDisposed === stopDisposed) activeStopDisposed = undefined;
        if (abortAdded && privateSignal && onAbort) try { reflectApply(nativeRemoveAbort, privateSignal, ['abort', onAbort]); } catch {}
        if (disposedAdded && stopDisposed) try { reflectApply(nativeRemoveAbort, lifecycleSignal, ['abort', stopDisposed]); } catch {}
        isolated.close();
      }
    },
    dispose(){
      disposed=true;
      const stop=activeStopDisposed;
      activeStopDisposed=undefined;
      if(stop){try{stop();}catch{}}
      try{reflectApply(nativeAbort, lifecycle, []);}catch{}
    },
  });
}
