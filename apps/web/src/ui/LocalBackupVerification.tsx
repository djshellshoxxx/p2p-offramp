import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { parseBackupVerificationReceipt, type BackupVerificationReceipt } from '../../../../packages/schemas/index.ts';
import { LocalPolicyError, localPolicyCode, runBoundedImport } from '../content-policy/local-policy.ts';
import { messages as m } from './messages.ts';

export type Verify = (command: { type: 'backup.verify'; profileId: string; bytes: Uint8Array; passphrase: string }) =>
  Promise<BackupVerificationReceipt | string | null>;
interface Attempt { controller: AbortController; signal: AbortSignal; passphrase: string; dispatched: boolean; }
interface VerifiedReceiptView { readonly profileId: string; readonly revision: number; readonly backupSha256: string; }

/** Both local fixtures mount this only for an unlocked session and provide a stable, profile-bound callback. */
export function LocalBackupVerification({ profileId, busy, verify }: { profileId: string; busy: boolean; verify: Verify }) {
  const id = useId(), form = useRef<HTMLFormElement>(null);
  const owner = useRef<{ profileId: string; verify: Verify; busy: boolean } | null>(null);
  const active = useRef<Attempt | null>(null);
  const [working, setWorking] = useState(false);
  const [result, setResult] = useState<VerifiedReceiptView | string | null>(null);
  const valid = lbvIsValidProfileId(profileId);
  function revoke() {
    const attempt = active.current;
    active.current = null;
    if (attempt) { attempt.passphrase = ''; lbvAbortSafe(attempt.controller); }
  }
  useLayoutEffect(() => {
    const element = form.current;
    owner.current = { profileId, verify, busy };
    if (element) lbvResetForm(element);
    setWorking(false); setResult(null);
    return () => { owner.current = null; revoke(); if (element) lbvResetForm(element); };
  }, [profileId, verify]);
  useLayoutEffect(() => {
    if (owner.current) owner.current.busy = busy;
    if (!busy) return;
    if (form.current) lbvResetForm(form.current);
    setResult(null);
    // A competing operation invalidates the file read. Dispatching verification itself also makes the parent busy.
    if (!active.current?.dispatched) { revoke(); setWorking(false); }
  }, [busy]);

  function changed() {
    revoke(); setWorking(false); setResult(null);
  }
  function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    lbvPreventDefault(event);
    const session = owner.current, element = lbvReadCurrentTarget(event);
    if (active.current || !valid || busy || !session || session.busy || session.profileId !== profileId ||
        session.verify !== verify || element !== form.current || !element) {
      return lbvResolvedVoid();
    }
    let file: File | null = null;
    let rawPassphrase: unknown = '';
    try {
      const elements = lbvReadFormElements(element);
      const fileInput = lbvNamedItem(elements, 'verification-file');
      const passInput = lbvNamedItem(elements, 'verification-passphrase');
      file = lbvFirstFile(lbvReadInputFiles(fileInput));
      rawPassphrase = lbvReadInputValue(passInput);
    } catch {
      lbvResetForm(element);
      setResult(m.errors.PROTOCOL_ERROR);
      return lbvResolvedVoid();
    }
    lbvResetForm(element);
    setResult(null);
    const passphrase = typeof rawPassphrase === 'string' ? rawPassphrase : '';
    if (!file || !passphrase || passphrase.length > 1024) {
      setResult(file ? m.errors.INVALID_INPUT : m.backupVerifyFileRequired);
      return lbvResolvedVoid();
    }
    let attempt: Attempt;
    try {
      if (!lbvAbortController) throw new lbvTypeError('AbortController is unavailable.');
      const controller = new lbvAbortController();
      const signal = lbvReadControllerSignal(controller);
      attempt = { controller, signal, dispatched: false, passphrase };
    } catch {
      setResult(m.errors.PROTOCOL_ERROR);
      return lbvResolvedVoid();
    }
    active.current = attempt; setWorking(true);
    const current = () => owner.current === session && active.current === attempt && !lbvIsSignalAborted(attempt.signal);
    return new lbvPromise<void>(resolve => {
      let done = false;
      const finish = () => {
        attempt.passphrase = '';
        if (current()) { active.current = null; setWorking(false); }
        if (!done) { done = true; resolve(); }
      };
      try {
        // The bounded importer wipes the file buffer on abort and again when its consumer settles.
        const importOutcome = runBoundedImport('verify-backup', file, attempt.signal, bytes => {
          if (!current() || session.busy) throw new LocalPolicyError('CANCELLED');
          if (!lbvIsNonEmptyUint8Array(bytes)) throw new LocalPolicyError('INVALID_INPUT');
          attempt.dispatched = true;
          const cmd = lbvObjectCreate(null) as {
            type: 'backup.verify';
            profileId: string;
            bytes: Uint8Array;
            passphrase: string;
          };
          cmd.type = 'backup.verify';
          cmd.profileId = profileId;
          cmd.bytes = bytes;
          cmd.passphrase = attempt.passphrase;
          let rawVerifyOutcome: unknown;
          try { rawVerifyOutcome = verify(cmd); }
          finally { attempt.passphrase = ''; }
          return new lbvPromise<{ readonly value: unknown }>((res, rej) => {
            lbvObserveOutcome(
              rawVerifyOutcome,
              val => {
                // Box in a null-prototype envelope so neither res(...) nor runBoundedImport's
                // `return await` can invoke Object.prototype.then on a plain receipt object.
                const box = lbvObjectCreate(null) as { value: unknown };
                box.value = val;
                res(box);
              },
              err => { rej(err ?? new LocalPolicyError('UNAVAILABLE')); },
            );
          });
        });
        lbvObserveOutcome(
          importOutcome,
          boxed => {
            try {
              if (!current()) return;
              const response = lbvReadOwnData(boxed, 'value');
              if (response === null || typeof response === 'string') {
                if (response === 'BACKUP_MISMATCH') setResult(m.backupVerifyMismatch);
                else if (response === 'AUTHENTICATION_FAILED') setResult(m.errors.AUTHENTICATION_FAILED);
                else if (response === 'INVALID_INPUT') setResult(m.errors.INVALID_INPUT);
                else if (response === 'BUSY') setResult(m.errors.BUSY);
                else setResult(m.errors.PROTOCOL_ERROR);
                return;
              }
              const parsed = parseBackupVerificationReceipt(response);
              const validated = lbvCopyValidatedReceipt(parsed);
              if (!current()) return;
              if (!validated) { setResult(m.errors.PROTOCOL_ERROR); return; }
              setResult(validated.profileId === profileId ? validated : m.backupVerifyMismatch);
            } catch (error) {
              if (current()) {
                const code = localPolicyCode(error);
                setResult(code === 'LOCAL_LIMIT_REACHED' ? m.errors.BUSY : code === 'LIMIT_EXCEEDED' ? m.restoreFileHelp :
                  code === 'INVALID_INPUT' ? m.errors.INVALID_INPUT : m.errors.PROTOCOL_ERROR);
              }
            } finally {
              finish();
            }
          },
          error => {
            try {
              if (!current()) return;
              const code = localPolicyCode(error);
              setResult(code === 'LOCAL_LIMIT_REACHED' ? m.errors.BUSY : code === 'LIMIT_EXCEEDED' ? m.restoreFileHelp :
                code === 'INVALID_INPUT' ? m.errors.INVALID_INPUT : m.errors.PROTOCOL_ERROR);
            } finally {
              finish();
            }
          },
        );
      } catch (error) {
        try {
          if (current()) {
            const code = localPolicyCode(error);
            setResult(code === 'LOCAL_LIMIT_REACHED' ? m.errors.BUSY : code === 'LIMIT_EXCEEDED' ? m.restoreFileHelp :
              code === 'INVALID_INPUT' ? m.errors.INVALID_INPUT : m.errors.PROTOCOL_ERROR);
          }
        } finally {
          finish();
        }
      }
    });
  }
  const blocked = busy || working || !valid;
  return <section className="panel">
    <h2 id={id + '-title'}>{m.backupVerifyTitle}</h2>
    <p className="helper" id={id + '-scope'}>{m.backupVerifyScope}</p>
    <form ref={form} onSubmit={submit} noValidate autoComplete="off" aria-labelledby={id + '-title'} aria-describedby={id + '-scope'} aria-busy={working}>
      <label htmlFor={id + '-file'}>{m.backupVerifyFile}</label>
      <input id={id + '-file'} name="verification-file" type="file" required disabled={blocked} onChange={changed}
        accept=".json,.backup,application/json,application/octet-stream" aria-describedby={id + '-limit'} />
      <p className="helper" id={id + '-limit'}>{m.restoreFileHelp}</p>
      <label htmlFor={id + '-passphrase'}>{m.backupVerifyPassphrase}</label>
      <input id={id + '-passphrase'} name="verification-passphrase" type="password" autoComplete="off" maxLength={1024}
        required disabled={blocked} onChange={changed} />
      <div className="actions">
        <button className="primary" type="submit" disabled={blocked}>{m.backupVerify}</button>
        {working && <button type="button" onClick={() => {
          changed(); if (form.current) lbvResetForm(form.current); setResult(m.backupVerifyCancelled);
        }}>{m.backupVerifyCancel}</button>}
      </div>
    </form>
    {working && <p role="status">{m.backupVerifying}</p>}
    {result === m.backupVerifyCancelled ? <p role="status">{result}</p> : !blocked && result && (typeof result === 'string' ? <p className="notice error" role="alert">{result}</p>
      : <div className="notice" role="status" data-testid="local-backup-verification-result">
        <p>{m.backupVerified(result.profileId, result.revision)}</p>
        <dl><dt>{m.backupVerifyFileDigest}</dt><dd><code><bdi dir="ltr">{result.backupSha256}</bdi></code></dd></dl>
      </div>)}
  </section>;
}

const lbvCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const lbvCharCodeAt = String.prototype.charCodeAt;
const lbvIsSafeInteger = Number.isSafeInteger;
const lbvObjectCreate = Object.create;
const lbvDefineProperty = Object.defineProperty;
const lbvObjectFreeze = Object.freeze;
const lbvGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const lbvGetPrototypeOf = Object.getPrototypeOf;
const lbvHasOwn = Object.hasOwn;
const lbvIsExtensible = Object.isExtensible;
const lbvObjectPrototype = Object.prototype;
const lbvReflectDeleteProperty = Reflect.deleteProperty;
const lbvPromise = Promise;
const lbvPromiseProto = Promise.prototype;
const lbvPromiseThen = Promise.prototype.then;
const lbvTypeError = TypeError;
const lbvSymbolSpecies = Symbol.species;
const lbvSymbolToStringTag = Symbol.toStringTag;
const lbvOrigSpeciesGet = lbvGetOwnPropertyDescriptor(Promise, lbvSymbolSpecies)?.get ?? null;
const lbvMaxProtoDepth = 32;

function lbvIsValidProfileId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 32) return false;
  for (let i = 0; i < 32; i++) {
    const ch = lbvCall(lbvCharCodeAt, value, i);
    if (!((ch >= 48 && ch <= 57) || (ch >= 97 && ch <= 102))) return false;
  }
  return true;
}

const lbvTypedArrayProto = lbvGetPrototypeOf(Uint8Array.prototype) as object;
const lbvTypedArrayTagGet = (() => {
  const d = lbvGetOwnPropertyDescriptor(lbvTypedArrayProto, lbvSymbolToStringTag);
  return d && lbvHasOwn(d, 'get') && typeof d.get === 'function' ? (d.get as (this: unknown) => unknown) : null;
})();
const lbvTypedArrayByteLengthGet = (() => {
  const d = lbvGetOwnPropertyDescriptor(lbvTypedArrayProto, 'byteLength');
  return d && lbvHasOwn(d, 'get') && typeof d.get === 'function' ? (d.get as (this: Uint8Array) => number) : null;
})();
const lbvTypedArrayBufferGet = (() => {
  const d = lbvGetOwnPropertyDescriptor(lbvTypedArrayProto, 'buffer');
  return d && lbvHasOwn(d, 'get') && typeof d.get === 'function' ? (d.get as (this: Uint8Array) => ArrayBufferLike) : null;
})();
const lbvArrayBufferDetachedGet = (() => {
  const d = lbvGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached');
  return d && lbvHasOwn(d, 'get') && typeof d.get === 'function' ? (d.get as (this: ArrayBuffer) => boolean) : null;
})();

const lbvHasBrowserWindow = typeof Window === 'function';
const lbvAbortController = typeof AbortController === 'function' ? AbortController : null;
const lbvEventProto = typeof Event === 'function' ? Event.prototype : null;
const lbvFormProto = typeof HTMLFormElement === 'function' ? HTMLFormElement.prototype : null;
const lbvControlsCollectionProto =
  typeof HTMLFormControlsCollection === 'function'
    ? HTMLFormControlsCollection.prototype
    : typeof HTMLCollection === 'function'
      ? HTMLCollection.prototype
      : null;
const lbvInputProto = typeof HTMLInputElement === 'function' ? HTMLInputElement.prototype : null;
const lbvFileListProto = typeof FileList === 'function' ? FileList.prototype : null;

function lbvCaptureGetter(start: object | null, prop: string): ((this: object) => unknown) | null {
  let cursor = start;
  for (let depth = 0; depth < lbvMaxProtoDepth && cursor !== null && cursor !== lbvObjectPrototype; depth++) {
    const parent = lbvGetPrototypeOf(cursor);
    if (depth > 0 && parent === null) break;
    const desc = lbvGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return lbvHasOwn(desc, 'get') && typeof desc.get === 'function' ? (desc.get as (this: object) => unknown) : null;
    }
    cursor = parent;
  }
  return null;
}

function lbvCaptureMethod(start: object | null, prop: string): ((this: object, ...args: unknown[]) => unknown) | null {
  let cursor = start;
  for (let depth = 0; depth < lbvMaxProtoDepth && cursor !== null && cursor !== lbvObjectPrototype; depth++) {
    const parent = lbvGetPrototypeOf(cursor);
    if (depth > 0 && parent === null) break;
    const desc = lbvGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return lbvHasOwn(desc, 'value') && typeof desc.value === 'function'
        ? (desc.value as (this: object, ...args: unknown[]) => unknown)
        : null;
    }
    cursor = parent;
  }
  return null;
}

function lbvIsOnProtoChain(target: object, proto: object | null): boolean {
  if (proto === null) return false;
  let cursor: object | null = target;
  for (let depth = 0; depth < lbvMaxProtoDepth && cursor !== null; depth++) {
    cursor = lbvGetPrototypeOf(cursor);
    if (cursor === proto) return true;
  }
  return false;
}

function lbvReadOwnData(target: unknown, key: PropertyKey): unknown {
  if (!target || typeof target !== 'object') return undefined;
  try {
    const desc = lbvGetOwnPropertyDescriptor(target, key);
    return desc && lbvHasOwn(desc, 'value') ? desc.value : undefined;
  } catch {
    return undefined;
  }
}

function lbvReadChainProp(target: object, prop: string): unknown {
  let cursor: object | null = target;
  for (let depth = 0; depth < lbvMaxProtoDepth && cursor !== null && cursor !== lbvObjectPrototype; depth++) {
    const parent = lbvGetPrototypeOf(cursor);
    if (depth > 0 && parent === null) break;
    const desc = lbvGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      if (lbvHasOwn(desc, 'value')) return desc.value;
      if (lbvHasOwn(desc, 'get') && typeof desc.get === 'function') {
        return lbvCall(desc.get as (this: object) => unknown, target);
      }
      return undefined;
    }
    cursor = parent;
  }
  return undefined;
}

function lbvMakeDesc(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = lbvObjectCreate(null) as { value: unknown; writable: boolean; enumerable: boolean; configurable: boolean };
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc as PropertyDescriptor;
}

const lbvAbortControllerAbort = lbvAbortController ? lbvCaptureMethod(lbvAbortController.prototype, 'abort') : null;
const lbvAbortControllerSignalGet = lbvAbortController ? lbvCaptureGetter(lbvAbortController.prototype, 'signal') : null;
const lbvAbortSignalProto: object | null = (() => {
  if (typeof AbortSignal === 'function') return AbortSignal.prototype;
  if (!lbvAbortController) return null;
  try {
    const probe = new lbvAbortController();
    const sig = lbvAbortControllerSignalGet ? lbvCall(lbvAbortControllerSignalGet, probe) : lbvReadChainProp(probe, 'signal');
    return sig && typeof sig === 'object' ? lbvGetPrototypeOf(sig) : null;
  } catch {
    return null;
  }
})();
const lbvAbortSignalAbortedGet = lbvCaptureGetter(lbvAbortSignalProto, 'aborted');

const lbvEventPreventDefault = lbvCaptureMethod(lbvEventProto, 'preventDefault');
const lbvEventCurrentTargetGet = lbvCaptureGetter(lbvEventProto, 'currentTarget');
const lbvFormElementsGet = lbvCaptureGetter(lbvFormProto, 'elements');
const lbvFormReset = lbvCaptureMethod(lbvFormProto, 'reset');
const lbvCollectionNamedItem = lbvCaptureMethod(lbvControlsCollectionProto, 'namedItem');
const lbvInputFilesGet = lbvCaptureGetter(lbvInputProto, 'files');
const lbvInputValueGet = lbvCaptureGetter(lbvInputProto, 'value');
const lbvFileListItem = lbvCaptureMethod(lbvFileListProto, 'item');

function lbvResolvedVoid(): Promise<void> {
  return new lbvPromise<void>(resolve => { resolve(); });
}

function lbvPreventDefault(event: unknown): void {
  if (!event || typeof event !== 'object') return;
  try {
    if (lbvEventPreventDefault && lbvIsOnProtoChain(event, lbvEventProto)) {
      lbvCall(lbvEventPreventDefault, event);
      return;
    }
    const nativeEv = lbvReadOwnData(event, 'nativeEvent');
    if (lbvEventPreventDefault && nativeEv && typeof nativeEv === 'object' && lbvIsOnProtoChain(nativeEv, lbvEventProto)) {
      lbvCall(lbvEventPreventDefault, nativeEv);
      return;
    }
    if (lbvHasBrowserWindow) return;
    const fn = lbvReadChainProp(event, 'preventDefault');
    if (typeof fn === 'function') lbvCall(fn as (this: object) => void, event);
  } catch { /* ignore */ }
}

function lbvReadCurrentTarget(event: unknown): HTMLFormElement | null {
  if (!event || typeof event !== 'object') return null;
  try {
    const target = lbvEventCurrentTargetGet && lbvIsOnProtoChain(event, lbvEventProto)
      ? lbvCall(lbvEventCurrentTargetGet, event)
      : lbvReadOwnData(event, 'currentTarget');
    return target && typeof target === 'object' ? (target as HTMLFormElement) : null;
  } catch {
    return null;
  }
}

function lbvResetForm(element: HTMLFormElement): void {
  try {
    if (lbvFormReset && (lbvHasBrowserWindow || lbvIsOnProtoChain(element, lbvFormProto))) {
      if (!lbvIsOnProtoChain(element, lbvFormProto)) return;
      lbvCall(lbvFormReset, element);
      return;
    }
    if (lbvHasBrowserWindow) return;
    const fn = lbvReadChainProp(element, 'reset');
    if (typeof fn === 'function') lbvCall(fn as (this: object) => void, element);
  } catch { /* ignore */ }
}

function lbvReadFormElements(element: HTMLFormElement): object | null {
  const els = lbvFormElementsGet && (lbvHasBrowserWindow || lbvIsOnProtoChain(element, lbvFormProto))
    ? (lbvIsOnProtoChain(element, lbvFormProto) ? lbvCall(lbvFormElementsGet, element) : null)
    : (!lbvHasBrowserWindow ? lbvReadChainProp(element, 'elements') : null);
  return els && typeof els === 'object' ? (els as object) : null;
}

function lbvNamedItem(collection: object | null, name: string): object | null {
  if (!collection) return null;
  const item = lbvCollectionNamedItem && (lbvHasBrowserWindow || lbvIsOnProtoChain(collection, lbvControlsCollectionProto))
    ? (lbvIsOnProtoChain(collection, lbvControlsCollectionProto) ? lbvCall(lbvCollectionNamedItem, collection, name) : null)
    : (!lbvHasBrowserWindow ? (() => {
      const fn = lbvReadChainProp(collection, 'namedItem');
      return typeof fn === 'function' ? lbvCall(fn as (this: object, n: string) => unknown, collection, name) : null;
    })() : null);
  return item && typeof item === 'object' ? (item as object) : null;
}

function lbvReadInputFiles(input: object | null): object | null {
  if (!input) return null;
  const files = lbvInputFilesGet && (lbvHasBrowserWindow || lbvIsOnProtoChain(input, lbvInputProto))
    ? (lbvIsOnProtoChain(input, lbvInputProto) ? lbvCall(lbvInputFilesGet, input) : null)
    : (!lbvHasBrowserWindow ? lbvReadChainProp(input, 'files') : null);
  return files && typeof files === 'object' ? (files as object) : null;
}

function lbvReadInputValue(input: object | null): unknown {
  if (!input) return '';
  if (lbvInputValueGet && (lbvHasBrowserWindow || lbvIsOnProtoChain(input, lbvInputProto))) {
    return lbvIsOnProtoChain(input, lbvInputProto) ? lbvCall(lbvInputValueGet, input) : '';
  }
  if (lbvHasBrowserWindow) return '';
  return lbvReadChainProp(input, 'value');
}

function lbvFirstFile(files: object | null): File | null {
  if (!files) return null;
  try {
    if (lbvFileListItem && (lbvHasBrowserWindow || lbvIsOnProtoChain(files, lbvFileListProto))) {
      if (!lbvIsOnProtoChain(files, lbvFileListProto)) return null;
      const f = lbvCall(lbvFileListItem, files, 0);
      return f && typeof f === 'object' ? (f as File) : null;
    }
    if (lbvHasBrowserWindow) return null;
    const f = lbvReadOwnData(files, 0);
    return f && typeof f === 'object' ? (f as File) : null;
  } catch {
    return null;
  }
}

function lbvIsNonEmptyUint8Array(input: unknown): boolean {
  if (!lbvTypedArrayTagGet || !lbvTypedArrayByteLengthGet || !lbvTypedArrayBufferGet || !input || typeof input !== 'object') {
    return false;
  }
  try {
    if (lbvCall(lbvTypedArrayTagGet, input) !== 'Uint8Array') return false;
    const buf = lbvCall(lbvTypedArrayBufferGet, input as Uint8Array);
    if (lbvArrayBufferDetachedGet) {
      let detached = false;
      try { detached = lbvCall(lbvArrayBufferDetachedGet, buf as ArrayBuffer) === true; }
      catch { detached = false; }
      if (detached) return false;
    }
    return lbvCall(lbvTypedArrayByteLengthGet, input as Uint8Array) > 0;
  } catch {
    return false;
  }
}

function lbvReadControllerSignal(controller: AbortController): AbortSignal {
  const sig = lbvAbortControllerSignalGet ? lbvCall(lbvAbortControllerSignalGet, controller) : lbvReadChainProp(controller, 'signal');
  if (!sig || typeof sig !== 'object') throw new lbvTypeError('AbortController signal is unavailable.');
  return sig as AbortSignal;
}

function lbvAbortSafe(controller: AbortController): void {
  try {
    if (lbvAbortControllerAbort) {
      lbvCall(lbvAbortControllerAbort, controller);
      return;
    }
    const fn = lbvReadChainProp(controller, 'abort');
    if (typeof fn === 'function') lbvCall(fn as (this: object) => unknown, controller);
  } catch { /* ignore */ }
}

function lbvIsSignalAborted(signal: AbortSignal): boolean {
  try {
    if (lbvAbortSignalAbortedGet) return lbvCall(lbvAbortSignalAbortedGet, signal) === true;
    return lbvReadChainProp(signal, 'aborted') === true;
  } catch {
    return true;
  }
}

function lbvCopyValidatedReceipt(raw: unknown): VerifiedReceiptView | null {
  const rProfileId = lbvReadOwnData(raw, 'profileId');
  const rRevision = lbvReadOwnData(raw, 'revision');
  const rSha = lbvReadOwnData(raw, 'backupSha256');
  if (
    typeof rProfileId !== 'string' ||
    typeof rRevision !== 'number' || !lbvIsSafeInteger(rRevision) || rRevision < 0 ||
    typeof rSha !== 'string'
  ) {
    return null;
  }
  const copy = lbvObjectCreate(null) as { profileId: string; revision: number; backupSha256: string };
  copy.profileId = rProfileId;
  copy.revision = rRevision === 0 ? 0 : rRevision;
  copy.backupSha256 = rSha;
  return lbvObjectFreeze(copy);
}

function lbvIsSpeciesIntact(): boolean {
  try {
    const desc = lbvGetOwnPropertyDescriptor(lbvPromise, lbvSymbolSpecies);
    return !!desc && !lbvHasOwn(desc, 'value') && lbvHasOwn(desc, 'get') && desc.get === lbvOrigSpeciesGet;
  } catch {
    return false;
  }
}

function lbvIsPromiseProtoCtorIntact(): boolean {
  try {
    const desc = lbvGetOwnPropertyDescriptor(lbvPromiseProto, 'constructor');
    return !!desc && lbvHasOwn(desc, 'value') && desc.value === lbvPromise;
  } catch {
    return false;
  }
}

function lbvIsCrossRealmPromiseProto(proto: object): boolean {
  try {
    const parent = lbvGetPrototypeOf(proto);
    if (parent === null || parent === lbvObjectPrototype || parent === lbvPromiseProto || lbvGetPrototypeOf(parent) !== null) return false;
    const tagDesc = lbvGetOwnPropertyDescriptor(proto, lbvSymbolToStringTag);
    return !!tagDesc && lbvHasOwn(tagDesc, 'value') && tagDesc.value === 'Promise';
  } catch {
    return false;
  }
}

function lbvObserveOutcome(value: unknown, onOk: (resolved: unknown) => void, onErr: (err: unknown) => void): void {
  let settled = false;
  const safeOk = (resolved: unknown) => {
    if (settled) return;
    settled = true;
    try { onOk(resolved); } catch { /* ignore */ }
  };
  const safeErr = (err?: unknown) => {
    if (settled) return;
    settled = true;
    try { onErr(err); } catch { /* ignore */ }
  };
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    safeErr(undefined);
    return;
  }
  let proto: object | null = null;
  try { proto = lbvGetPrototypeOf(value); } catch { safeErr(undefined); return; }
  if (proto === lbvPromiseProto) {
    let ownCtorDesc: PropertyDescriptor | undefined;
    try { ownCtorDesc = lbvGetOwnPropertyDescriptor(value, 'constructor'); } catch { safeErr(undefined); return; }
    if (ownCtorDesc === undefined && lbvIsPromiseProtoCtorIntact() && lbvIsSpeciesIntact()) {
      try { lbvCall(lbvPromiseThen, value as Promise<unknown>, safeOk, safeErr); return; } catch { safeErr(undefined); return; }
    }
    if (ownCtorDesc !== undefined && lbvHasOwn(ownCtorDesc, 'value') && ownCtorDesc.value === lbvPromise && lbvIsSpeciesIntact()) {
      try { lbvCall(lbvPromiseThen, value as Promise<unknown>, safeOk, safeErr); return; } catch { safeErr(undefined); return; }
    }
    if (ownCtorDesc === undefined) {
      let extensible = false;
      try { extensible = lbvIsExtensible(value); } catch { extensible = false; }
      if (extensible) {
        try {
          lbvDefineProperty(value, 'constructor', lbvMakeDesc(undefined, true, false, true));
          try { lbvCall(lbvPromiseThen, value as Promise<unknown>, safeOk, safeErr); return; }
          finally { lbvReflectDeleteProperty(value, 'constructor'); }
        } catch { safeErr(undefined); return; }
      }
    }
    safeErr(undefined);
    return;
  }
  if (proto !== null && lbvIsCrossRealmPromiseProto(proto)) {
    let ownCtorDesc: PropertyDescriptor | undefined;
    let extensible = false;
    try {
      ownCtorDesc = lbvGetOwnPropertyDescriptor(value, 'constructor');
      extensible = lbvIsExtensible(value);
    } catch { safeErr(undefined); return; }
    if (ownCtorDesc === undefined && extensible) {
      try {
        lbvDefineProperty(value, 'constructor', lbvMakeDesc(undefined, true, false, true));
        try { lbvCall(lbvPromiseThen, value as Promise<unknown>, safeOk, safeErr); return; }
        finally { lbvReflectDeleteProperty(value, 'constructor'); }
      } catch { safeErr(undefined); return; }
    }
    safeErr(undefined);
    return;
  }
  safeErr(undefined);
}
