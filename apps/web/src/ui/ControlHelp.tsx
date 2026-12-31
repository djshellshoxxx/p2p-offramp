import { useEffect, useRef, useState } from 'react';
import { message as english, messageGroup as englishGroup, messageText } from './locale/runtime.ts';
import { TooltipRegistry } from './help-registry.ts';

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const objectCreate = Object.create;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const MAX_PROTO_DEPTH = 32;

const NativeDocument = typeof document === 'object' && document !== null ? document : null;
const hasBrowserWindow = typeof Window === 'function';
const hasBrowserDocument = typeof Document === 'function';
const nodeProto = typeof Node === 'function' ? Node.prototype : null;
const hasBrowserNode = nodeProto !== null;
const hasBrowserKeyboardEvent = typeof KeyboardEvent === 'function';
const eventProto = typeof Event === 'function' ? Event.prototype : null;
const hasBrowserHtmlElement = typeof HTMLElement === 'function';
const eventTargetProto = typeof EventTarget === 'function' ? EventTarget.prototype : null;

function captureGetterOnChain(start: object | null, prop: string): ((this: object) => unknown) | null {
  let cursor = start;
  for (let depth = 0; depth < MAX_PROTO_DEPTH && cursor !== null && cursor !== objectPrototype; depth++) {
    const desc = objectGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return objectHasOwn(desc, 'get') && typeof desc.get === 'function'
        ? (desc.get as (this: object) => unknown)
        : null;
    }
    cursor = objectGetPrototypeOf(cursor);
  }
  return null;
}

function captureMethodOnChain(start: object | null, prop: string): ((this: object, ...args: unknown[]) => unknown) | null {
  let cursor = start;
  for (let depth = 0; depth < MAX_PROTO_DEPTH && cursor !== null && cursor !== objectPrototype; depth++) {
    const desc = objectGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return objectHasOwn(desc, 'value') && typeof desc.value === 'function'
        ? (desc.value as (this: object, ...args: unknown[]) => unknown)
        : null;
    }
    cursor = objectGetPrototypeOf(cursor);
  }
  return null;
}

const nativeAddEventListener = captureMethodOnChain(eventTargetProto, 'addEventListener');
const nativeRemoveEventListener = captureMethodOnChain(eventTargetProto, 'removeEventListener');
const nativeNodeContains = nodeProto ? captureMethodOnChain(nodeProto, 'contains') : null;
const docActiveElementGet = hasBrowserDocument ? captureGetterOnChain(Document.prototype, 'activeElement') : null;
const keyboardKeyGet = hasBrowserKeyboardEvent ? captureGetterOnChain(KeyboardEvent.prototype, 'key') : null;
const eventPreventDefault = eventProto ? captureMethodOnChain(eventProto, 'preventDefault') : null;
const eventStopPropagation = eventProto ? captureMethodOnChain(eventProto, 'stopPropagation') : null;
const htmlElementFocus = hasBrowserHtmlElement ? captureMethodOnChain(HTMLElement.prototype, 'focus') : null;

function isOnProtoChain(target: object, proto: object | null): boolean {
  if (proto === null) return false;
  let cursor: object | null = target;
  for (let depth = 0; depth < MAX_PROTO_DEPTH && cursor !== null; depth++) {
    cursor = objectGetPrototypeOf(cursor);
    if (cursor === proto) return true;
  }
  return false;
}

function readChainProp(target: object, prop: string): unknown {
  let cursor: object | null = target;
  for (let depth = 0; depth < MAX_PROTO_DEPTH && cursor !== null && cursor !== objectPrototype; depth++) {
    const desc = objectGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      if (objectHasOwn(desc, 'value')) return desc.value;
      if (objectHasOwn(desc, 'get') && typeof desc.get === 'function') {
        return fnCall(desc.get as (this: object) => unknown, target);
      }
      return undefined;
    }
    cursor = objectGetPrototypeOf(cursor);
  }
  return undefined;
}

function readAmbientDocument(): object | null {
  if (NativeDocument !== null) return NativeDocument;
  try {
    const candidate = readChainProp(globalThis, 'document');
    return typeof candidate === 'object' && candidate !== null ? (candidate as object) : null;
  } catch {
    return null;
  }
}

function readActiveElement(doc: object | null): unknown {
  if (!doc) return null;
  if (docActiveElementGet) {
    try { return fnCall(docActiveElementGet, doc); } catch { return null; }
  }
  if (hasBrowserDocument) return null;
  try { return readChainProp(doc, 'activeElement'); } catch { return null; }
}

function nodeContainsTarget(container: unknown, target: unknown): boolean {
  if (!container || typeof container !== 'object') return false;
  if (nativeNodeContains) {
    try { return fnCall(nativeNodeContains, container, target) === true; } catch { return false; }
  }
  if (hasBrowserNode) return false;
  try {
    const fn = readChainProp(container, 'contains');
    return typeof fn === 'function' ? fnCall(fn as (this: object, arg: unknown) => unknown, container, target) === true : false;
  } catch {
    return false;
  }
}

function readEventKey(event: unknown): unknown {
  if (!event || typeof event !== 'object') return undefined;
  if (keyboardKeyGet) {
    try { return fnCall(keyboardKeyGet, event); } catch { return undefined; }
  }
  if (hasBrowserKeyboardEvent) return undefined;
  try { return readChainProp(event, 'key'); } catch { return undefined; }
}

function stopEvent(event: unknown): void {
  if (!event || typeof event !== 'object') return;
  const useNativeEvent = hasBrowserWindow || isOnProtoChain(event, eventProto);
  try {
    if (useNativeEvent && eventPreventDefault) fnCall(eventPreventDefault, event);
    else if (!useNativeEvent) {
      const fn = readChainProp(event, 'preventDefault');
      if (typeof fn === 'function') fnCall(fn as (this: object) => unknown, event);
    }
  } catch { /* ignore */ }
  try {
    if (useNativeEvent && eventStopPropagation) fnCall(eventStopPropagation, event);
    else if (!useNativeEvent) {
      const fn = readChainProp(event, 'stopPropagation');
      if (typeof fn === 'function') fnCall(fn as (this: object) => unknown, event);
    }
  } catch { /* ignore */ }
}

function focusElement(el: unknown): void {
  if (!el || typeof el !== 'object') return;
  try {
    if (htmlElementFocus) fnCall(htmlElementFocus, el);
    else if (!hasBrowserHtmlElement) {
      const fn = readChainProp(el, 'focus');
      if (typeof fn === 'function') fnCall(fn as (this: object) => unknown, el);
    }
  } catch { /* ignore */ }
}

function bindDocumentKeydown(doc: object | null, listener: (event: KeyboardEvent) => void): void {
  if (!doc) return;
  try {
    if (nativeAddEventListener && (hasBrowserWindow || isOnProtoChain(doc, eventTargetProto))) {
      fnCall(nativeAddEventListener, doc, 'keydown', listener, true);
      return;
    }
    if (hasBrowserWindow) return;
    const fn = readChainProp(doc, 'addEventListener');
    if (typeof fn === 'function') fnCall(fn as (this: object, ...args: unknown[]) => unknown, doc, 'keydown', listener, true);
  } catch { /* ignore */ }
}

function unbindDocumentKeydown(doc: object | null, listener: (event: KeyboardEvent) => void): void {
  if (!doc) return;
  try {
    if (nativeRemoveEventListener && (hasBrowserWindow || isOnProtoChain(doc, eventTargetProto))) {
      fnCall(nativeRemoveEventListener, doc, 'keydown', listener, true);
      return;
    }
    if (hasBrowserWindow) return;
    const fn = readChainProp(doc, 'removeEventListener');
    if (typeof fn === 'function') fnCall(fn as (this: object, ...args: unknown[]) => unknown, doc, 'keydown', listener, true);
  } catch { /* ignore */ }
}

const labels = englishGroup('help');
/** Help never reads its associated control: private input cannot enter a tooltip. */
export function ControlHelp({ controlId, label }: { readonly controlId: string; readonly label: string }) {
  const entry = typeof controlId === 'string' ? TooltipRegistry.get(controlId) : undefined;
  const wrapper = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null), pinned = useRef(false), suppressed = useRef(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open || !entry) return;
    const doc = readAmbientDocument();
    const escape = (event: KeyboardEvent) => {
      if (readEventKey(event) !== 'Escape') return;
      const ownsFocus = nodeContainsTarget(wrapper.current, readActiveElement(doc));
      suppressed.current = true; pinned.current = false; setOpen(false);
      if (ownsFocus) { stopEvent(event); focusElement(trigger.current); }
    };
    bindDocumentKeydown(doc, escape);
    return () => unbindDocumentKeydown(doc, escape);
  }, [open, entry]);
  if (!entry) return null;
  const dismiss = () => { pinned.current = false; setOpen(false); };
  const ariaVars = objectCreate(null) as { control: string };
  ariaVars.control = label;
  return <span ref={wrapper} data-control-help={controlId} onPointerEnter={() => { if (!suppressed.current) setOpen(true); }}
    onPointerLeave={() => { suppressed.current = false; if (!pinned.current && readActiveElement(readAmbientDocument()) !== trigger.current) setOpen(false); }}
    onBlur={event => { if (!nodeContainsTarget(event.currentTarget, event.relatedTarget)) { suppressed.current = false; dismiss(); } }}
    >
    <button ref={trigger} id={`${controlId}-help-trigger`} type="button" aria-label={english('help', 'show', ariaVars)}
      aria-expanded={open} aria-controls={open ? `${controlId}-tooltip` : undefined} aria-describedby={open ? `${controlId}-tooltip` : undefined}
      onFocus={() => { if (!suppressed.current) setOpen(true); }} onClick={() => { if (pinned.current) { suppressed.current = true; dismiss(); } else { pinned.current = true; suppressed.current = false; setOpen(true); } }}>{labels.label}</button>
    {open ? <span id={`${controlId}-tooltip`} role="tooltip">{messageText(entry.messageKey)}</span> : null}
  </span>;
}
