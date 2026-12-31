import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactElement } from 'react';
import type { AppServices } from '../app-services.ts';
import type { TradeReviewController } from '../trade/review-controller.ts';
import { GENERATION_TARGET_BYTES, MAX_QR_TEXT_LENGTH, type QrImportReview, type RecoveryFingerprintFormat } from '../../../../packages/qr/index.ts';
import { createQrReviewController } from '../qr/review-controller.ts';
import { createCameraCapture } from '../qr/capture-controller.ts';
import { captureQrFrame, createBrowserQrDecoder } from '../qr/browser-image.ts';
import { trustedQrContext } from '../qr/trusted-context.ts';
import { QrSymbol } from '../qr/display.tsx';
import { copyPublicQrText, downloadPublicQrText } from '../qr/public-export.ts';
import { fixedFailure, type QrAppCode, type QrAppResult } from '../qr/protocol.ts';
import { qrMessages as q } from './qr-messages.ts';

type Notice = { readonly code: QrAppCode } | { readonly key: 'copied' | 'copyUnavailable' } | null;

export function QrReviewDetails({ review }: { readonly review: QrImportReview }) {
  const reviewType = qpReadOwnData(review, 'type');
  const signature = qpReadOwnData(review, 'signature');
  const signatureProfile = qpReadOwnData(review, 'signatureProfile');
  const requestId = qpReadOwnData(review, 'requestId');
  const createdAt = qpNormalizeNonNegSafeInt(qpReadOwnData(review, 'createdAt'));
  const rawExpiresAt = qpReadOwnData(review, 'expiresAt');
  const expiresAt = rawExpiresAt === null ? null : qpNormalizeNonNegSafeInt(rawExpiresAt);
  const payloadSha256 = qpReadOwnData(review, 'payloadSha256');
  const originHint = qpReadOwnData(review, 'originHint');
  const rawDisplay = qpReadOwnData(review, 'display');
  const rawWarnings = qpReadOwnData(review, 'warnings');

  if (
    typeof reviewType !== 'string' || !qpHasOwn(q.types, reviewType) ||
    typeof signature !== 'string' || typeof requestId !== 'string' ||
    createdAt === null || (rawExpiresAt !== null && expiresAt === null) ||
    typeof payloadSha256 !== 'string' ||
    (originHint !== null && originHint !== undefined && typeof originHint !== 'string')
  ) {
    return null;
  }

  const field = (key: keyof typeof q.fields, value: string) => <div key={key}><dt>{q.fields[key]}</dt><dd><bdi dir="ltr">{value}</bdi></dd></div>;
  const displayNodes: ReactElement[] = [];
  if (qpArrayIsArray(rawDisplay)) {
    let outIdx = 0;
    for (let i = 0; i < rawDisplay.length; i++) {
      const item = qpReadOwnData(rawDisplay, i);
      const itemField = qpReadOwnData(item, 'field');
      const itemValue = qpReadOwnData(item, 'value');
      if (
        typeof itemField !== 'string' || itemField === 'expires-at' ||
        !qpHasOwn(q.fields, itemField) || typeof itemValue !== 'string'
      ) {
        continue;
      }
      qpDefineProperty(displayNodes, outIdx++, qpMakePlainDesc(field(itemField as keyof typeof q.fields, itemValue)));
    }
  }
  const warningNodes: ReactElement[] = [];
  if (qpArrayIsArray(rawWarnings)) {
    let outIdx = 0;
    for (let i = 0; i < rawWarnings.length; i++) {
      const warning = qpReadOwnData(rawWarnings, i);
      if (typeof warning !== 'string' || !qpHasOwn(q.warnings, warning)) continue;
      qpDefineProperty(
        warningNodes,
        outIdx++,
        qpMakePlainDesc(<li key={warning}>{q.warnings[warning as keyof typeof q.warnings]}</li>),
      );
    }
  }

  return <>
    <p className="warning">{q.unauthenticated}</p>
    <dl className="qr-fields">
      {field('type', q.types[reviewType as keyof typeof q.types])}{field('authentication', q.unauthenticated)}
      {field('signature', signature === 'absent' ? q.signatureAbsent : q.signatureUnverified)}
      {typeof signatureProfile === 'string' && signatureProfile.length > 0 ? field('signature-profile', signatureProfile) : null}
      {field('request-id', requestId)}{field('created-at', qpString(createdAt))}
      {field('expires-at', expiresAt === null ? q.noExpiry : qpString(expiresAt))}
      {displayNodes}
      {field('payload-sha256', payloadSha256)}
      {typeof originHint === 'string' ? <div><dt>{q.origin}</dt><dd><bdi dir="ltr">{originHint}</bdi></dd></div> : null}
    </dl>
    <ul>{warningNodes}</ul>
    {reviewType === 'trade-invite' ? <p className="warning">{q.inviteOpen}</p> : null}
  </>;
}

export function QrPanel({ services, trade, scope }: { readonly services: AppServices | null; readonly trade: TradeReviewController | null; readonly scope: number }) {
  const video = useRef<HTMLVideoElement>(null), reviewHeading = useRef<HTMLHeadingElement>(null);
  const context = useRef(() => trustedQrContext(services, trade)); context.current = () => trustedQrContext(services, trade);
  const generation = useRef(0);
  const createBundle = () => {
    const decoder = createBrowserQrDecoder();
    const controller = createQrReviewController({ context: () => context.current(), decodeImage: decoder.decodeImage, decodePixels: decoder.decodePixels });
    let retired = false, previewEpoch = 0;
    const camera = createCameraCapture<MediaStream>({
      request() {
        return qpRequestCameraStream();
      },
      attach(stream) {
        const target = video.current, current = ++previewEpoch;
        if (!target) throw new qpError('Preview unavailable.');
        qpSetSrcObject(target, stream);
        try {
          const playOutcome = qpPlayMedia(target);
          qpObserveOutcome(
            playOutcome,
            () => { /* playback started */ },
            () => { if (!retired && current === previewEpoch) camera.cancel(); },
          );
        } catch {
          if (!retired && current === previewEpoch) camera.cancel();
        }
      },
      detach() {
        previewEpoch++;
        const target = video.current;
        if (target) {
          try { qpPauseMedia(target); } catch { /* ignore */ }
          try { qpSetSrcObject(target, null); } catch { /* ignore */ }
        }
      },
    });
    return { controller, camera, decoder, get retired() { return retired; }, dispose() {
      if (retired) return; retired = true; camera.dispose(); controller.dispose(); decoder.dispose();
    } };
  };
  const [bundle, setBundle] = useState(createBundle);
  const snapshot = useSyncExternalStore(bundle.controller.subscribe, bundle.controller.getSnapshot, bundle.controller.getSnapshot);
  const camera = useSyncExternalStore(bundle.camera.subscribe, bundle.camera.getSnapshot, bundle.camera.getSnapshot);
  const [text, setText] = useState(''), [notice, setNotice] = useState<Notice>(null), [showSymbol, setShowSymbol] = useState(false);
  const [fileEpoch, setFileEpoch] = useState(0);
  const [imageFile, setImageFile] = useState<File | null>(null), [publicFile, setPublicFile] = useState<File | null>(null);
  const [fingerprintFile, setFingerprintFile] = useState<File | null>(null), [compareFile, setCompareFile] = useState<File | null>(null);
  const [format, setFormat] = useState<RecoveryFingerprintFormat>('p2p-offramp-backup/v1');
  const clearInputs = () => { setText(''); setImageFile(null); setPublicFile(null); setFingerprintFile(null); setCompareFile(null); setFileEpoch(value => value + 1); };
  const discard = () => {
    generation.current++; bundle.camera.cancel(); bundle.controller.cancel(); bundle.decoder.cancel();
    clearInputs(); setShowSymbol(false); setNotice(null);
  };
  const snapPhase = qpReadOwnData(snapshot, 'phase');
  const snapConfirmed = qpReadOwnData(snapshot, 'confirmed') === true;
  const snapBusy = qpReadOwnData(snapshot, 'busy') === true;
  const snapError = qpReadOwnData(snapshot, 'error');
  const snapReview = qpReadOwnData(snapshot, 'review') as QrImportReview | null | undefined;
  const snapMatrix = qpReadOwnData(snapshot, 'matrix') as typeof snapshot.matrix;
  const snapComparison = qpReadOwnData(snapshot, 'comparison');
  const camState = qpReadOwnData(camera, 'state');
  const camError = qpReadOwnData(camera, 'error');
  const reviewRequestId = qpReadOwnData(snapReview, 'requestId');
  const reviewType = qpReadOwnData(snapReview, 'type');
  const reviewEnvelopeBytes = qpNormalizeNonNegSafeInt(qpReadOwnData(snapReview, 'envelopeBytes'));

  useLayoutEffect(() => {
    if (bundle.retired) { setBundle(createBundle()); return; }
    const hidden = () => { if (qpDocumentVisibility() !== 'visible') discard(); };
    const hide = () => discard();
    const doc = qpReadAmbientDocument();
    const win = qpReadAmbientWindow();
    if (doc) qpAddListener(doc, 'visibilitychange', hidden);
    if (win) qpAddListener(win, 'pagehide', hide);
    return () => {
      generation.current++; bundle.dispose();
      if (doc) qpRemoveListener(doc, 'visibilitychange', hidden);
      if (win) qpRemoveListener(win, 'pagehide', hide);
    };
  }, [bundle]);
  useLayoutEffect(() => { discard(); }, [bundle, services, scope]);
  useLayoutEffect(() => {
    if (snapPhase === 'review' && reviewHeading.current) qpFocusElement(reviewHeading.current);
    const expiry = qpNormalizeNonNegSafeInt(qpReadOwnData(snapReview, 'expiresAt'));
    if (expiry === null) return;
    const timer = qpScheduleInterval(() => {
      const nowSec = qpNowSeconds();
      if (nowSec === null || nowSec + 60 >= expiry) { discard(); setNotice(qpMakeCodeNotice('EXPIRED')); }
    }, 1000);
    return () => { if (timer !== null) qpStopInterval(timer); };
  }, [bundle, reviewRequestId, snapPhase]);

  function run(action: () => Promise<QrAppResult>) {
    const current = ++generation.current;
    bundle.camera.cancel(); clearInputs(); setShowSymbol(false); setNotice(null);
    try {
      const outcome = action();
      qpObserveOutcome(
        outcome,
        result => {
          if (current !== generation.current || bundle.retired) return;
          if (qpReadOwnData(result, 'ok') === true) return;
          setNotice(qpMakeCodeNotice(qpSafeErrorCode(qpReadOwnData(result, 'code'))));
        },
        err => {
          if (current === generation.current && !bundle.retired) {
            setNotice(qpMakeCodeNotice(qpSafeErrorCode(qpReadOwnData(fixedFailure(err), 'code'))));
          }
        },
      );
    } catch (error) {
      if (current === generation.current && !bundle.retired) {
        setNotice(qpMakeCodeNotice(qpSafeErrorCode(qpReadOwnData(fixedFailure(error), 'code'))));
      }
    }
  }
  function cameraStart() {
    discard(); const current = generation.current;
    try {
      const outcome = bundle.camera.start();
      qpObserveOutcome(
        outcome,
        result => {
          if (current !== generation.current || bundle.retired) return;
          if (qpReadOwnData(result, 'ok') === true) return;
          setNotice(qpMakeCodeNotice(qpSafeErrorCode(qpReadOwnData(result, 'code'))));
        },
        () => {
          if (current === generation.current && !bundle.retired) setNotice(qpMakeCodeNotice('UNAVAILABLE'));
        },
      );
    } catch {
      if (current === generation.current && !bundle.retired) setNotice(qpMakeCodeNotice('UNAVAILABLE'));
    }
  }
  function capture() {
    try {
      if (!video.current) return;
      const pixels = captureQrFrame(video.current);
      run(() => bundle.controller.reviewPixels(pixels));
    } catch (error) {
      bundle.camera.cancel();
      setNotice(qpMakeCodeNotice(qpSafeErrorCode(qpReadOwnData(fixedFailure(error), 'code'))));
    }
  }
  function copy() {
    const ready = bundle.controller.confirmedText();
    if (qpReadOwnData(ready, 'ok') !== true) {
      setNotice(qpMakeCodeNotice(qpSafeErrorCode(qpReadOwnData(ready, 'code'))));
      return;
    }
    const textValue = qpReadOwnData(ready, 'value');
    if (typeof textValue !== 'string') {
      setNotice(qpMakeCodeNotice('UNAVAILABLE'));
      return;
    }
    const current = generation.current;
    try {
      const outcome = copyPublicQrText(textValue);
      qpObserveOutcome(
        outcome,
        result => {
          if (current === generation.current && !bundle.retired) {
            setNotice(qpMakeKeyNotice(qpReadOwnData(result, 'ok') === true ? 'copied' : 'copyUnavailable'));
          }
        },
        () => {
          if (current === generation.current && !bundle.retired) setNotice(qpMakeKeyNotice('copyUnavailable'));
        },
      );
    } catch {
      if (current === generation.current && !bundle.retired) setNotice(qpMakeKeyNotice('copyUnavailable'));
    }
  }
  function download() {
    const ready = bundle.controller.confirmedText();
    if (qpReadOwnData(ready, 'ok') !== true) {
      setNotice(qpMakeCodeNotice(qpSafeErrorCode(qpReadOwnData(ready, 'code'))));
      return;
    }
    const textValue = qpReadOwnData(ready, 'value');
    if (typeof textValue !== 'string') {
      setNotice(qpMakeCodeNotice('UNAVAILABLE'));
      return;
    }
    try { downloadPublicQrText(textValue); } catch (error) {
      setNotice(qpMakeCodeNotice(qpSafeErrorCode(qpReadOwnData(fixedFailure(error), 'code'))));
    }
  }
  const noticeText = qpResolveNoticeText(notice);
  const fallbackError = snapError ?? camError;
  const alertText = noticeText || (fallbackError !== null && fallbackError !== undefined ? qpErrorCopy(fallbackError) : null);
  return <section className="panel qr-panel" aria-labelledby="qr-title" data-qr-phase={typeof snapPhase === 'string' ? snapPhase : 'idle'} data-qr-confirmed={snapConfirmed ? 'true' : 'false'}>
    <h2 id="qr-title">{q.title}</h2><p>{q.intro}</p><p>{q.physical}</p><p>{q.chainScope}</p>
    <h3>{q.captureTitle}</h3><p id="qr-camera-help">{q.cameraHelp}</p>
    <video ref={video} className="qr-camera" muted playsInline aria-label={q.cameraPreview} hidden={camState !== 'live'} />
    <div className="actions">
      <button type="button" aria-describedby="qr-camera-help" disabled={snapBusy || camState === 'requesting' || camState === 'live'} onClick={() => cameraStart()}>{q.cameraStart}</button>
      <button type="button" disabled={snapBusy || camState !== 'live'} onClick={capture}>{q.cameraCapture}</button>
      <button type="button" disabled={camState === 'idle'} onClick={() => bundle.camera.cancel()}>{q.cameraStop}</button>
    </div>
    {camState === 'requesting' ? <p role="status">{q.cameraPending}</p> : null}
    <div className="qr-input-grid" key={fileEpoch}>
      <div><label htmlFor="qr-image-file">{q.imageFile}</label><input id="qr-image-file" aria-describedby="qr-image-limits" type="file" accept="image/png,image/jpeg" disabled={snapBusy} onChange={event => setImageFile(qpReadFileInputChange(event))} />
        <p id="qr-image-limits">{q.imageLimits}</p><button type="button" disabled={snapBusy || !imageFile} onClick={() => { const selected = imageFile; if (selected) run(() => bundle.controller.reviewImage(selected)); }}>{q.imageRead}</button></div>
      <div><label htmlFor="qr-public-file">{q.publicFile}</label><input id="qr-public-file" aria-describedby="qr-public-file-limits" type="file" accept="text/plain,.txt" disabled={snapBusy} onChange={event => setPublicFile(qpReadFileInputChange(event))} />
        <p id="qr-public-file-limits">{q.fileLimits}</p><button type="button" disabled={snapBusy || !publicFile} onClick={() => { const selected = publicFile; if (selected) run(() => bundle.controller.readEnvelopeFile(selected)); }}>{q.publicFileRead}</button></div>
    </div>
    <form onSubmit={event => { qpPreventDefault(event); const entered = text; run(() => bundle.controller.reviewText(entered)); }}>
      <label htmlFor="qr-public-text">{q.text}</label><textarea id="qr-public-text" aria-describedby="qr-public-text-help" value={text} maxLength={MAX_QR_TEXT_LENGTH + 1} spellCheck={false} autoComplete="off" disabled={snapBusy} onChange={event => setText(qpReadTextAreaChange(event))} />
      <p id="qr-public-text-help">{q.textHelp}</p><button type="submit" disabled={snapBusy || text.length === 0}>{q.textRead}</button>
    </form>
    <h3>{q.fingerprintTitle}</h3><p id="qr-fingerprint-help">{q.fingerprintHelp}</p>
    <label htmlFor="qr-fingerprint-format">{q.fingerprintFormat}</label><select id="qr-fingerprint-format" aria-describedby="qr-fingerprint-help" value={format} disabled={snapBusy} onChange={event => { const next = qpReadFormatChange(event); if (next !== null) setFormat(next); }}>
      <option value="p2p-offramp-backup/v1">{q.formatBackup}</option><option value="p2p-offramp/offline-recovery-references/v1">{q.formatReferences}</option>
    </select>
    <label htmlFor="qr-fingerprint-file">{q.fingerprintFile}</label><input id="qr-fingerprint-file" aria-describedby="qr-fingerprint-help" key={`fingerprint-${fileEpoch}`} type="file" disabled={snapBusy} onChange={event => setFingerprintFile(qpReadFileInputChange(event))} />
    <button type="button" disabled={snapBusy || !fingerprintFile} onClick={() => { const selected = fingerprintFile, selectedFormat = format; if (selected) run(() => bundle.controller.createFingerprint(selected, selectedFormat)); }}>{q.fingerprintCreate}</button>
    <div className="actions"><button type="button" onClick={discard}>{q.cancel}</button></div>
    {snapBusy ? <p role="status">{q.busy}</p> : null}
    {alertText ? <p className="notice" role="alert">{alertText}</p> : null}
    {snapReview ? <section className="qr-review" aria-labelledby="qr-review-title">
      <h3 id="qr-review-title" ref={reviewHeading} tabIndex={-1}>{q.reviewTitle}</h3><QrReviewDetails review={snapReview} />
      {!snapConfirmed ? <button type="button" disabled={snapBusy} onClick={() => run(() => bundle.controller.confirm())}>{q.confirm}</button> : <>
        <p role="status">{q.confirmed}</p>
        <div className="actions"><button type="button" disabled={snapBusy} onClick={() => {
          const result = bundle.controller.confirmedText();
          if (qpReadOwnData(result, 'ok') === true) setShowSymbol(true);
          else setNotice(qpMakeCodeNotice(qpSafeErrorCode(qpReadOwnData(result, 'code'))));
        }}>{q.display}</button>
          <button type="button" disabled={snapBusy} onClick={() => copy()}>{q.copy}</button><button type="button" disabled={snapBusy} onClick={download}>{q.download}</button></div>
        {showSymbol && snapMatrix ? <><QrSymbol matrix={snapMatrix} label={q.symbolLabel} />
          {reviewEnvelopeBytes !== null && reviewEnvelopeBytes > GENERATION_TARGET_BYTES ? <p>{q.generationTarget}</p> : null}</> : null}
        {reviewType === 'recovery-fingerprint' ? <div className="qr-compare"><h4>{q.compareTitle}</h4><p id="qr-compare-help">{q.compareHelp}</p>
          <label htmlFor="qr-compare-file">{q.compareFile}</label><input id="qr-compare-file" aria-describedby="qr-compare-help" key={`compare-${fileEpoch}`} type="file" disabled={snapBusy} onChange={event => setCompareFile(qpReadFileInputChange(event))} />
          <button type="button" disabled={snapBusy || !compareFile} onClick={() => { const selected = compareFile; if (selected) run(() => bundle.controller.compareFingerprint(selected)); }}>{q.compare}</button>
          {typeof snapComparison === 'string' && snapComparison.length > 0 ? <p role="status" data-qr-comparison={snapComparison}>{snapComparison === 'match' ? q.match : q.different}</p> : null}
        </div> : null}
      </>}
    </section> : null}
  </section>;
}

// Keep all module-level intrinsic captures AFTER QrPanel because
// apps/web/test/qr-notices-locale.test.mjs slices this file starting at `export function QrReviewDetails`.
const qpCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const qpArrayIsArray = Array.isArray;
const qpIsSafeInteger = Number.isSafeInteger;
const qpMathFloor = Math.floor;
const qpString = String;
const qpError = Error;
const qpTypeError = TypeError;
const qpObjectCreate = Object.create;
const qpDefineProperty = Object.defineProperty;
const qpObjectFreeze = Object.freeze;
const qpGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const qpGetPrototypeOf = Object.getPrototypeOf;
const qpHasOwn = Object.hasOwn;
const qpIsExtensible = Object.isExtensible;
const qpObjectPrototype = Object.prototype;
const qpReflectDeleteProperty = Reflect.deleteProperty;
const qpPromise = Promise;
const qpPromiseProto = Promise.prototype;
const qpPromiseThen = Promise.prototype.then;
const qpSymbolSpecies = Symbol.species;
const qpSymbolToStringTag = Symbol.toStringTag;
const qpOrigSpeciesGet = qpGetOwnPropertyDescriptor(Promise, qpSymbolSpecies)?.get ?? null;
const qpMaxProtoDepth = 32;

const qpHasBrowserWindow = typeof Window === 'function';
const qpNativeDocument = typeof document === 'object' && document !== null ? (document as object) : null;
const qpNativeWindow = typeof window === 'object' && window !== null ? (window as object) : null;
const qpNativeNavigator = typeof navigator === 'object' && navigator !== null ? (navigator as object) : null;
const qpDocumentProto = typeof Document === 'function' ? Document.prototype : null;
const qpNativeDocProto = qpNativeDocument ? qpGetPrototypeOf(qpNativeDocument) : qpDocumentProto;
const qpEventTargetProto = typeof EventTarget === 'function' ? EventTarget.prototype : null;
const qpEventProto = typeof Event === 'function' ? Event.prototype : null;
const qpHtmlElementProto = typeof HTMLElement === 'function' ? HTMLElement.prototype : null;
const qpHtmlMediaProto = typeof HTMLMediaElement === 'function' ? HTMLMediaElement.prototype : null;
const qpHtmlInputProto = typeof HTMLInputElement === 'function' ? HTMLInputElement.prototype : null;
const qpHtmlTextAreaProto = typeof HTMLTextAreaElement === 'function' ? HTMLTextAreaElement.prototype : null;
const qpHtmlSelectProto = typeof HTMLSelectElement === 'function' ? HTMLSelectElement.prototype : null;
const qpNavigatorProto = typeof Navigator === 'function' ? Navigator.prototype : null;
const qpMediaDevicesProto = typeof MediaDevices === 'function' ? MediaDevices.prototype : null;
const qpFileListProto = typeof FileList === 'function' ? FileList.prototype : null;
const qpDateOwner: object | null =
  typeof Date === 'function' || (typeof Date === 'object' && Date !== null) ? (Date as unknown as object) : null;
const qpNativeSetInterval = typeof setInterval === 'function' ? setInterval : null;
const qpNativeClearInterval = typeof clearInterval === 'function' ? clearInterval : null;

function qpCaptureGetter(start: object | null, prop: string): ((this: object) => unknown) | null {
  let cursor = start;
  for (let depth = 0; depth < qpMaxProtoDepth && cursor !== null && cursor !== qpObjectPrototype; depth++) {
    const parent = qpGetPrototypeOf(cursor);
    if (depth > 0 && parent === null) break;
    const desc = qpGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return qpHasOwn(desc, 'get') && typeof desc.get === 'function' ? (desc.get as (this: object) => unknown) : null;
    }
    cursor = parent;
  }
  return null;
}

function qpCaptureSetter(start: object | null, prop: string): ((this: object, value: unknown) => void) | null {
  let cursor = start;
  for (let depth = 0; depth < qpMaxProtoDepth && cursor !== null && cursor !== qpObjectPrototype; depth++) {
    const parent = qpGetPrototypeOf(cursor);
    if (depth > 0 && parent === null) break;
    const desc = qpGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return qpHasOwn(desc, 'set') && typeof desc.set === 'function'
        ? (desc.set as (this: object, value: unknown) => void)
        : null;
    }
    cursor = parent;
  }
  return null;
}

function qpCaptureMethod(start: object | null, prop: string): ((this: object, ...args: unknown[]) => unknown) | null {
  let cursor = start;
  for (let depth = 0; depth < qpMaxProtoDepth && cursor !== null && cursor !== qpObjectPrototype; depth++) {
    const parent = qpGetPrototypeOf(cursor);
    if (depth > 0 && parent === null) break;
    const desc = qpGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      return qpHasOwn(desc, 'value') && typeof desc.value === 'function'
        ? (desc.value as (this: object, ...args: unknown[]) => unknown)
        : null;
    }
    cursor = parent;
  }
  return null;
}

function qpIsOnProtoChain(target: object, proto: object | null): boolean {
  if (proto === null) return false;
  let cursor: object | null = target;
  for (let depth = 0; depth < qpMaxProtoDepth && cursor !== null; depth++) {
    cursor = qpGetPrototypeOf(cursor);
    if (cursor === proto) return true;
  }
  return false;
}

function qpReadOwnData(target: unknown, key: PropertyKey): unknown {
  if (!target || typeof target !== 'object') return undefined;
  try {
    const desc = qpGetOwnPropertyDescriptor(target, key);
    return desc && qpHasOwn(desc, 'value') ? desc.value : undefined;
  } catch {
    return undefined;
  }
}

function qpReadChainProp(target: object, prop: string): unknown {
  let cursor: object | null = target;
  for (let depth = 0; depth < qpMaxProtoDepth && cursor !== null && cursor !== qpObjectPrototype; depth++) {
    const parent = qpGetPrototypeOf(cursor);
    if (depth > 0 && parent === null) break;
    const desc = qpGetOwnPropertyDescriptor(cursor, prop);
    if (desc !== undefined) {
      if (qpHasOwn(desc, 'value')) return desc.value;
      if (qpHasOwn(desc, 'get') && typeof desc.get === 'function') {
        return qpCall(desc.get as (this: object) => unknown, target);
      }
      return undefined;
    }
    cursor = parent;
  }
  return undefined;
}

function qpHasAnyThenOnChain(target: object): boolean {
  let cursor: object | null = target;
  for (let depth = 0; depth < qpMaxProtoDepth && cursor !== null; depth++) {
    try {
      if (qpGetOwnPropertyDescriptor(cursor, 'then') !== undefined) return true;
      cursor = qpGetPrototypeOf(cursor);
    } catch {
      return true;
    }
  }
  return cursor !== null;
}

function qpMakeDesc(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = qpObjectCreate(null) as { value: unknown; writable: boolean; enumerable: boolean; configurable: boolean };
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc as PropertyDescriptor;
}

function qpMakePlainDesc(value: unknown): PropertyDescriptor {
  return qpMakeDesc(value, true, true, true);
}

function qpNormalizeNonNegSafeInt(v: unknown): number | null {
  if (typeof v !== 'number' || !qpIsSafeInteger(v) || v < 0) return null;
  return v === 0 ? 0 : v;
}

function qpMakeCodeNotice(code: QrAppCode): NonNullable<Notice> {
  const out = qpObjectCreate(null) as { code: QrAppCode };
  out.code = code;
  return qpObjectFreeze(out);
}

function qpMakeKeyNotice(key: 'copied' | 'copyUnavailable'): NonNullable<Notice> {
  const out = qpObjectCreate(null) as { key: 'copied' | 'copyUnavailable' };
  out.key = key;
  return qpObjectFreeze(out);
}

const qpDateNow = qpCaptureMethod(qpDateOwner, 'now') as ((this: object) => number) | null;
const qpDocVisibilityGet = qpCaptureGetter(qpNativeDocProto, 'visibilityState') ?? qpCaptureGetter(qpDocumentProto, 'visibilityState');
const qpEventTargetAdd = qpCaptureMethod(qpEventTargetProto, 'addEventListener');
const qpEventTargetRemove = qpCaptureMethod(qpEventTargetProto, 'removeEventListener');
const qpEventPreventDefault = qpCaptureMethod(qpEventProto, 'preventDefault');
const qpEventCurrentTargetGet = qpCaptureGetter(qpEventProto, 'currentTarget');
const qpHtmlFocus = qpCaptureMethod(qpHtmlElementProto, 'focus');
const qpMediaPlay = qpCaptureMethod(qpHtmlMediaProto, 'play');
const qpMediaPause = qpCaptureMethod(qpHtmlMediaProto, 'pause');
const qpMediaSrcObjectSet = qpCaptureSetter(qpHtmlMediaProto, 'srcObject');
const qpInputFilesGet = qpCaptureGetter(qpHtmlInputProto, 'files');
const qpTextAreaValueGet = qpCaptureGetter(qpHtmlTextAreaProto, 'value');
const qpSelectValueGet = qpCaptureGetter(qpHtmlSelectProto, 'value');
const qpNavMediaDevicesGet = qpCaptureGetter(qpNavigatorProto, 'mediaDevices');
const qpGetUserMedia = qpCaptureMethod(qpMediaDevicesProto, 'getUserMedia');
const qpInitialMediaDevices: object | null = (() => {
  if (!qpNativeNavigator) return null;
  try {
    const devices = qpNavMediaDevicesGet && (qpHasBrowserWindow || qpIsOnProtoChain(qpNativeNavigator, qpNavigatorProto))
      ? qpCall(qpNavMediaDevicesGet, qpNativeNavigator)
      : (!qpHasBrowserWindow ? qpReadChainProp(qpNativeNavigator, 'mediaDevices') : null);
    return devices && typeof devices === 'object' ? (devices as object) : null;
  } catch {
    return null;
  }
})();
const qpInitialOwnGetUserMedia: ((this: object, constraints: unknown) => unknown) | null = (() => {
  if (!qpInitialMediaDevices) return null;
  const own = qpReadOwnData(qpInitialMediaDevices, 'getUserMedia');
  return typeof own === 'function' ? (own as (this: object, constraints: unknown) => unknown) : null;
})();
const qpFileListItem = qpCaptureMethod(qpFileListProto, 'item');

function qpReadAmbientDocument(): object | null {
  if (qpNativeDocument !== null) return qpNativeDocument;
  try {
    const d = qpReadChainProp(globalThis, 'document');
    return typeof d === 'object' && d !== null ? (d as object) : null;
  } catch {
    return null;
  }
}

function qpReadAmbientWindow(): object | null {
  if (qpNativeWindow !== null) return qpNativeWindow;
  try {
    const w = qpReadChainProp(globalThis, 'window');
    return typeof w === 'object' && w !== null ? (w as object) : null;
  } catch {
    return null;
  }
}

function qpDocumentVisibility(): unknown {
  const doc = qpReadAmbientDocument();
  if (!doc) return undefined;
  try {
    if (qpDocVisibilityGet && (qpHasBrowserWindow || qpIsOnProtoChain(doc, qpDocumentProto) || qpIsOnProtoChain(doc, qpNativeDocProto))) {
      const nativeVal = qpCall(qpDocVisibilityGet, doc);
      if (nativeVal !== 'visible') return nativeVal;
      const ownVal = qpReadOwnData(doc, 'visibilityState');
      if (typeof ownVal === 'string' && ownVal !== 'visible') return ownVal;
      return nativeVal;
    }
    if (qpHasBrowserWindow) return 'hidden';
    return qpReadChainProp(doc, 'visibilityState');
  } catch {
    return 'hidden';
  }
}

function qpAddListener(target: object, type: string, listener: () => void): void {
  try {
    if (qpEventTargetAdd && (qpHasBrowserWindow || qpIsOnProtoChain(target, qpEventTargetProto))) {
      qpCall(qpEventTargetAdd, target, type, listener);
      return;
    }
    if (qpHasBrowserWindow) return;
    const fn = qpReadChainProp(target, 'addEventListener');
    if (typeof fn === 'function') qpCall(fn as (this: object, t: string, cb: () => void) => void, target, type, listener);
  } catch { /* ignore */ }
}

function qpRemoveListener(target: object, type: string, listener: () => void): void {
  try {
    if (qpEventTargetRemove && (qpHasBrowserWindow || qpIsOnProtoChain(target, qpEventTargetProto))) {
      qpCall(qpEventTargetRemove, target, type, listener);
      return;
    }
    if (qpHasBrowserWindow) return;
    const fn = qpReadChainProp(target, 'removeEventListener');
    if (typeof fn === 'function') qpCall(fn as (this: object, t: string, cb: () => void) => void, target, type, listener);
  } catch { /* ignore */ }
}

function qpPreventDefault(event: unknown): void {
  if (!event || typeof event !== 'object') return;
  try {
    if (qpEventPreventDefault && qpIsOnProtoChain(event, qpEventProto)) {
      qpCall(qpEventPreventDefault, event);
      return;
    }
    const nativeEv = qpReadOwnData(event, 'nativeEvent');
    if (qpEventPreventDefault && nativeEv && typeof nativeEv === 'object' && qpIsOnProtoChain(nativeEv, qpEventProto)) {
      qpCall(qpEventPreventDefault, nativeEv);
      return;
    }
    if (qpHasBrowserWindow) return;
    const fn = qpReadChainProp(event, 'preventDefault');
    if (typeof fn === 'function') qpCall(fn as (this: object) => void, event);
  } catch { /* ignore */ }
}

function qpReadEventCurrentTarget(event: unknown): object | null {
  if (!event || typeof event !== 'object') return null;
  try {
    const target = qpEventCurrentTargetGet && qpIsOnProtoChain(event, qpEventProto)
      ? qpCall(qpEventCurrentTargetGet, event)
      : qpReadOwnData(event, 'currentTarget');
    return target && typeof target === 'object' ? (target as object) : null;
  } catch {
    return null;
  }
}

function qpReadFileInputChange(event: unknown): File | null {
  const target = qpReadEventCurrentTarget(event);
  if (!target) return null;
  try {
    let files: unknown;
    if (qpInputFilesGet && (qpHasBrowserWindow || qpIsOnProtoChain(target, qpHtmlInputProto))) {
      if (!qpIsOnProtoChain(target, qpHtmlInputProto)) return null;
      files = qpCall(qpInputFilesGet, target);
    } else if (!qpHasBrowserWindow) {
      files = qpReadOwnData(target, 'files');
    } else {
      return null;
    }
    return qpFirstFile(files as FileList | null | undefined);
  } catch {
    return null;
  }
}

function qpReadTextAreaChange(event: unknown): string {
  const target = qpReadEventCurrentTarget(event);
  if (!target) return '';
  try {
    let val: unknown;
    if (qpTextAreaValueGet && (qpHasBrowserWindow || qpIsOnProtoChain(target, qpHtmlTextAreaProto))) {
      if (!qpIsOnProtoChain(target, qpHtmlTextAreaProto)) return '';
      val = qpCall(qpTextAreaValueGet, target);
    } else if (!qpHasBrowserWindow) {
      val = qpReadOwnData(target, 'value');
    } else {
      return '';
    }
    return typeof val === 'string' ? val : '';
  } catch {
    return '';
  }
}

function qpReadFormatChange(event: unknown): RecoveryFingerprintFormat | null {
  const target = qpReadEventCurrentTarget(event);
  if (!target) return null;
  try {
    let val: unknown;
    if (qpSelectValueGet && (qpHasBrowserWindow || qpIsOnProtoChain(target, qpHtmlSelectProto))) {
      if (!qpIsOnProtoChain(target, qpHtmlSelectProto)) return null;
      val = qpCall(qpSelectValueGet, target);
    } else if (!qpHasBrowserWindow) {
      val = qpReadOwnData(target, 'value');
    } else {
      return null;
    }
    if (val === 'p2p-offramp-backup/v1' || val === 'p2p-offramp/offline-recovery-references/v1') return val;
    return null;
  } catch {
    return null;
  }
}

function qpFocusElement(el: HTMLElement): void {
  try {
    if (qpHtmlFocus && (qpHasBrowserWindow || qpIsOnProtoChain(el, qpHtmlElementProto))) {
      qpCall(qpHtmlFocus, el);
      return;
    }
    if (qpHasBrowserWindow) return;
    const fn = qpReadChainProp(el, 'focus');
    if (typeof fn === 'function') qpCall(fn as (this: object) => void, el);
  } catch { /* ignore */ }
}

function qpSetSrcObject(el: HTMLVideoElement, stream: MediaStream | null): void {
  if (qpMediaSrcObjectSet && (qpHasBrowserWindow || qpIsOnProtoChain(el, qpHtmlMediaProto))) {
    qpCall(qpMediaSrcObjectSet, el, stream);
    return;
  }
  if (qpHasBrowserWindow) throw new qpTypeError('Video srcObject setter is unavailable.');
  qpDefineProperty(el, 'srcObject', qpMakePlainDesc(stream));
}

function qpPlayMedia(el: HTMLVideoElement): unknown {
  if (qpMediaPlay && (qpHasBrowserWindow || qpIsOnProtoChain(el, qpHtmlMediaProto))) {
    return qpCall(qpMediaPlay, el);
  }
  if (qpHasBrowserWindow) throw new qpTypeError('Video play is unavailable.');
  const fn = qpReadChainProp(el, 'play');
  if (typeof fn !== 'function') throw new qpTypeError('Video play is unavailable.');
  return qpCall(fn as (this: object) => unknown, el);
}

function qpPauseMedia(el: HTMLVideoElement): void {
  if (qpMediaPause && (qpHasBrowserWindow || qpIsOnProtoChain(el, qpHtmlMediaProto))) {
    qpCall(qpMediaPause, el);
    return;
  }
  if (qpHasBrowserWindow) return;
  const fn = qpReadChainProp(el, 'pause');
  if (typeof fn === 'function') qpCall(fn as (this: object) => void, el);
}

function qpRequestCameraStream(): Promise<MediaStream> {
  return new qpPromise<MediaStream>((resolve, reject) => {
    try {
      const nav = qpNativeNavigator;
      if (!nav) { reject(new qpError('Camera unavailable.')); return; }
      const devices = qpNavMediaDevicesGet && (qpHasBrowserWindow || qpIsOnProtoChain(nav, qpNavigatorProto))
        ? qpCall(qpNavMediaDevicesGet, nav)
        : (!qpHasBrowserWindow ? qpReadChainProp(nav, 'mediaDevices') : null);
      if (!devices || typeof devices !== 'object') { reject(new qpError('Camera unavailable.')); return; }
      const facing = qpObjectCreate(null) as { ideal: string };
      facing.ideal = 'environment';
      const width = qpObjectCreate(null) as { ideal: number; max: number };
      width.ideal = 1280;
      width.max = 1600;
      const height = qpObjectCreate(null) as { ideal: number; max: number };
      height.ideal = 960;
      height.max = 1200;
      const videoOpts = qpObjectCreate(null) as { facingMode: unknown; width: unknown; height: unknown };
      videoOpts.facingMode = facing;
      videoOpts.width = width;
      videoOpts.height = height;
      const constraints = qpObjectCreate(null) as { audio: boolean; video: unknown };
      constraints.audio = false;
      constraints.video = videoOpts;

      let outcome: unknown;
      if (devices === qpInitialMediaDevices && qpInitialOwnGetUserMedia) {
        outcome = qpCall(qpInitialOwnGetUserMedia, devices, constraints);
      } else if (qpGetUserMedia && (qpHasBrowserWindow || qpIsOnProtoChain(devices, qpMediaDevicesProto))) {
        outcome = qpCall(qpGetUserMedia, devices, constraints);
      } else if (!qpHasBrowserWindow) {
        const fn = qpReadChainProp(devices, 'getUserMedia');
        if (typeof fn !== 'function') { reject(new qpError('Camera unavailable.')); return; }
        outcome = qpCall(fn as (this: object, c: unknown) => unknown, devices, constraints);
      } else {
        reject(new qpError('Camera unavailable.'));
        return;
      }
      qpObserveOutcome(
        outcome,
        stream => {
          if (!stream || typeof stream !== 'object') {
            reject(new qpError('Camera unavailable.'));
            return;
          }
          // Shadow own `then: undefined` synchronously across resolve(stream) so
          // ECMA-262 Promise Resolve Functions never invoke Object.prototype.then.
          let ownThenDesc: PropertyDescriptor | undefined;
          try { ownThenDesc = qpGetOwnPropertyDescriptor(stream, 'then'); } catch {
            reject(new qpError('Camera unavailable.'));
            return;
          }
          if (ownThenDesc !== undefined) {
            reject(new qpError('Camera unavailable.'));
            return;
          }
          let extensible = false;
          try { extensible = qpIsExtensible(stream); } catch { extensible = false; }
          if (extensible) {
            try {
              qpDefineProperty(stream, 'then', qpMakeDesc(undefined, true, false, true));
              try { resolve(stream as MediaStream); }
              finally { qpReflectDeleteProperty(stream, 'then'); }
            } catch {
              reject(new qpError('Camera unavailable.'));
            }
            return;
          }
          if (qpHasAnyThenOnChain(stream)) {
            reject(new qpError('Camera unavailable.'));
            return;
          }
          resolve(stream as MediaStream);
        },
        err => { reject(err ?? new qpError('Camera unavailable.')); },
      );
    } catch (err) {
      reject(err);
    }
  });
}

function qpNowSeconds(): number | null {
  try {
    if (!qpDateOwner || !qpDateNow) return null;
    const ms = qpCall(qpDateNow, qpDateOwner);
    if (typeof ms !== 'number' || !qpIsSafeInteger(ms)) return null;
    return qpMathFloor(ms / 1000);
  } catch {
    return null;
  }
}

function qpScheduleInterval(cb: () => void, ms: number): ReturnType<typeof setInterval> | null {
  if (!qpNativeSetInterval) return null;
  try {
    return qpCall(qpNativeSetInterval, globalThis, cb, ms);
  } catch {
    return null;
  }
}

function qpStopInterval(timer: ReturnType<typeof setInterval>): void {
  if (!qpNativeClearInterval) return;
  try {
    qpCall(qpNativeClearInterval, globalThis, timer);
  } catch { /* ignore */ }
}

function qpFirstFile(files: FileList | null | undefined): File | null {
  if (!files || typeof files !== 'object') return null;
  try {
    if (qpFileListItem && (qpHasBrowserWindow || qpIsOnProtoChain(files, qpFileListProto))) {
      if (!qpIsOnProtoChain(files, qpFileListProto)) return null;
      const f = qpCall(qpFileListItem, files, 0);
      return f && typeof f === 'object' ? (f as File) : null;
    }
    if (qpHasBrowserWindow) return null;
    const f = qpReadOwnData(files, 0);
    return f && typeof f === 'object' ? (f as File) : null;
  } catch {
    return null;
  }
}

function qpSafeErrorCode(code: unknown): QrAppCode {
  return typeof code === 'string' && qpHasOwn(q.errors, code) ? (code as QrAppCode) : 'UNAVAILABLE';
}

function qpErrorCopy(code: unknown): string {
  return q.errors[qpSafeErrorCode(code)];
}

function qpResolveNoticeText(notice: Notice): string | null {
  if (!notice || typeof notice !== 'object') return null;
  const code = qpReadOwnData(notice, 'code');
  if (code !== undefined) return qpErrorCopy(code);
  const key = qpReadOwnData(notice, 'key');
  if (key === 'copied') return q.copied;
  if (key === 'copyUnavailable') return q.copyUnavailable;
  return null;
}

function qpIsSpeciesIntact(): boolean {
  try {
    const desc = qpGetOwnPropertyDescriptor(qpPromise, qpSymbolSpecies);
    return !!desc && !qpHasOwn(desc, 'value') && qpHasOwn(desc, 'get') && desc.get === qpOrigSpeciesGet;
  } catch {
    return false;
  }
}

function qpIsPromiseProtoCtorIntact(): boolean {
  try {
    const desc = qpGetOwnPropertyDescriptor(qpPromiseProto, 'constructor');
    return !!desc && qpHasOwn(desc, 'value') && desc.value === qpPromise;
  } catch {
    return false;
  }
}

function qpIsCrossRealmPromiseProto(proto: object): boolean {
  try {
    const parent = qpGetPrototypeOf(proto);
    if (parent === null || parent === qpObjectPrototype || parent === qpPromiseProto || qpGetPrototypeOf(parent) !== null) return false;
    const tagDesc = qpGetOwnPropertyDescriptor(proto, qpSymbolToStringTag);
    return !!tagDesc && qpHasOwn(tagDesc, 'value') && tagDesc.value === 'Promise';
  } catch {
    return false;
  }
}

function qpObserveOutcome(value: unknown, onOk: (resolved: unknown) => void, onErr: (err: unknown) => void): void {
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
  try { proto = qpGetPrototypeOf(value); } catch { safeErr(undefined); return; }
  if (proto === qpPromiseProto) {
    let ownCtorDesc: PropertyDescriptor | undefined;
    try { ownCtorDesc = qpGetOwnPropertyDescriptor(value, 'constructor'); } catch { safeErr(undefined); return; }
    if (ownCtorDesc === undefined && qpIsPromiseProtoCtorIntact() && qpIsSpeciesIntact()) {
      try { qpCall(qpPromiseThen, value as Promise<unknown>, safeOk, safeErr); return; } catch { safeErr(undefined); return; }
    }
    if (ownCtorDesc !== undefined && qpHasOwn(ownCtorDesc, 'value') && ownCtorDesc.value === qpPromise && qpIsSpeciesIntact()) {
      try { qpCall(qpPromiseThen, value as Promise<unknown>, safeOk, safeErr); return; } catch { safeErr(undefined); return; }
    }
    if (ownCtorDesc === undefined) {
      let extensible = false;
      try { extensible = qpIsExtensible(value); } catch { extensible = false; }
      if (extensible) {
        try {
          qpDefineProperty(value, 'constructor', qpMakeDesc(undefined, true, false, true));
          try { qpCall(qpPromiseThen, value as Promise<unknown>, safeOk, safeErr); return; }
          finally { qpReflectDeleteProperty(value, 'constructor'); }
        } catch { safeErr(undefined); return; }
      }
    }
    safeErr(undefined);
    return;
  }
  if (proto !== null && qpIsCrossRealmPromiseProto(proto)) {
    let ownCtorDesc: PropertyDescriptor | undefined;
    let extensible = false;
    try {
      ownCtorDesc = qpGetOwnPropertyDescriptor(value, 'constructor');
      extensible = qpIsExtensible(value);
    } catch { safeErr(undefined); return; }
    if (ownCtorDesc === undefined && extensible) {
      try {
        qpDefineProperty(value, 'constructor', qpMakeDesc(undefined, true, false, true));
        try { qpCall(qpPromiseThen, value as Promise<unknown>, safeOk, safeErr); return; }
        finally { qpReflectDeleteProperty(value, 'constructor'); }
      } catch { safeErr(undefined); return; }
    }
    safeErr(undefined);
    return;
  }
  safeErr(undefined);
}
