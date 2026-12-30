/**
 * QR text form (D6 Option B): `P2POFFRAMP:1:` followed by RFC 9285 base45 of the RFC 8785 canonical envelope bytes.
 * The prefix and the base45 alphabet are both inside the QR alphanumeric set, so an encoder can keep the whole code in
 * alphanumeric mode. The text must travel as plain text, never inside a URL, and must not be trimmed: space is a base45
 * digit.
 *
 * Decoding order (each step fails closed with no side effect): text length cap, prefix (an unknown version is refused
 * before decoding), strict base45, the 2,048-byte decoded cap (before any UTF-8 or JSON work), strict UTF-8, strict
 * JSON (depth 8, duplicate keys refused), canonical-bytes equality, secret/URL refusal, envelope schema, chain
 * allowlist, payload hash, clock, then signature (trade invite only, through an injected verifier).
 */
import { decodeBase45, encodeBase45, maxBase45Length } from './base45.ts';
import {
  EXPIRY_SAFETY_MARGIN_SECONDS, GENERATION_TARGET_BYTES, MAX_ENVELOPE_BYTES, MAX_ENVELOPE_DEPTH, MAX_FUTURE_SKEW_SECONDS,
  SIGNABLE_QR_TYPE, assertPayloadHash, envelopeBytes, failure, inviteSigningMessage, isQrChain, isSecretLike, isUrlLike,
  parseAdReference, refuse, sha256Bytes, toFailure, validateEnvelopeTree, normalizeTree,
  type InviteSignature, type QrEnvelope, type QrFailure, type Sha256,
} from './envelope.ts';
import { JcsError, parseCanonicalJsonBytes } from './jcs.ts';
import { buildReview, type QrImportReview, type QrWarning } from './review.ts';

export const QR_TEXT_PREFIX = 'P2POFFRAMP:1:';
/** Any version of this protocol's text form; a non-matching version is VERSION_UNSUPPORTED, not FORMAT_UNSUPPORTED. */
export const QR_TEXT_PREFIX_FAMILY = 'P2POFFRAMP:';
export const MAX_QR_TEXT_LENGTH = QR_TEXT_PREFIX.length + maxBase45Length(MAX_ENVELOPE_BYTES);

const FunctionCall = Function.prototype.call;
const uncurry = <T, A extends unknown[], R>(fn: (this: T, ...args: A) => R) =>
  FunctionCall.bind(fn) as (thisArg: T, ...args: A) => R;

const ObjectPrototype = Object.prototype;
const ArrayPrototype = Array.prototype;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectHasOwn = Object.hasOwn;
const ObjectIs = Object.is;
const ObjectFreeze = Object.freeze;
const ReflectOwnKeys = Reflect.ownKeys;
const ReflectApply = Reflect.apply;
const ArrayIsArray = Array.isArray;
const NumberIsSafeInteger = Number.isSafeInteger;
const MathMax = Math.max;
const NativeSet = Set;
const setHas = uncurry(NativeSet.prototype.has);
const setAdd = uncurry(NativeSet.prototype.add);
const regexpExec = uncurry(RegExp.prototype.exec);
const regexpTest = (re: RegExp, str: string): boolean => regexpExec(re, str) !== null;
const stringStartsWith = uncurry(String.prototype.startsWith);
const stringSlice = uncurry(String.prototype.slice);
const typedArrayByteLengthGet = uncurry(
  ObjectGetOwnPropertyDescriptor(ObjectGetPrototypeOf(Uint8Array.prototype), 'byteLength')!.get as (this: Uint8Array) => number,
);

const WC_PREFIX_RE = /^wc:/i;
const VERIFIER_PROFILE_RE = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const MAX_CHAINS_LIST = 256;

const detectIsProxy = (): ((value: unknown) => boolean) => {
  try {
    const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    const util =
      typeof proc?.getBuiltinModule === 'function'
        ? (proc.getBuiltinModule('node:util') as { types?: { isProxy?: (v: unknown) => boolean } } | undefined)
        : undefined;
    if (typeof util?.types?.isProxy === 'function') return util.types.isProxy;
  } catch {
    // Non-Node runtimes fall back to strict try/catch descriptor checks.
  }
  return () => false;
};
const isProxy = detectIsProxy();

function safeMeta<T>(op: () => T): T {
  try {
    return op();
  } catch {
    return refuse('INVALID_INPUT');
  }
}

/** Everything a verifier needs to bind the signing key to the advertisement. `author` is parsed from `ad`. */
export interface InviteBinding {
  readonly ad: string; readonly author: string; readonly orderId: string; readonly termsHash: string;
  readonly chain: string; readonly requestId: string; readonly createdAt: number; readonly expiresAt: number;
  readonly originHint: string | null;
}
/**
 * A verifier's attestation: the public key it actually verified with and the advertisement author its OWN key registry
 * binds that key to. `{ ok: true }` alone is not enough.
 */
export type InviteVerdict = { readonly ok: true; readonly publicKey: string; readonly boundTo: string } | { readonly ok: false };

/**
 * Injected trade-invite verifier. The invite signing-key profile is an open owner decision: this package ships none
 * and must not be given a wallet key or a release-signing key. Without a verifier every invite is unauthenticated.
 */
export interface InviteVerifier {
  /** The single signature profile this verifier understands. */
  readonly profile: string;
  /** Exact public-key and signature sizes of this profile; any other size is refused before `verify` runs. */
  readonly publicKeyBytes: number;
  readonly signatureBytes: number;
  /**
   * MUST verify `signature` over `digest`, then look up the author bound to that key in the verifier's OWN key
   * registry or profile rules, and return `{ ok: true, publicKey: <the key it verified with>, boundTo: <the author that
   * registry names> }`. It MUST NOT copy `binding.author` (or `signature.publicKey`) into the result: the codec compares
   * `boundTo` with the advertisement author and `publicKey` with the signature's key, and refuses any mismatch, a bare
   * `true` or a missing field (SIGNATURE_INVALID); a throw is UNAVAILABLE. The codec cannot tell an honest result from
   * one that merely echoes its input, so until the invite key profile is decided the key-to-author binding is the
   * verifier's responsibility.
   */
  verify(input: { readonly digest: Uint8Array; readonly signature: InviteSignature; readonly binding: InviteBinding }): Promise<InviteVerdict>;
}

export interface QrDecodeContext {
  readonly sha256: Sha256;
  readonly nowSeconds: () => number;
  /** Chains this device's registry knows. Any other chain fails closed (CHAIN_UNSUPPORTED). */
  readonly chains: readonly string[];
  /** When set, a chain-bound code on another chain is refused (CHAIN_MISMATCH). */
  readonly expectedChain?: string;
  readonly inviteVerifier?: InviteVerifier;
  /**
   * Defaults to true whenever `inviteVerifier` is supplied: an unsigned invite is then refused (SIGNATURE_REQUIRED) and
   * a signature under another profile is refused (PROFILE_UNSUPPORTED), so stripping or relabelling a signature cannot
   * downgrade a code to "unauthenticated". `false` restores the review-only behaviour. Requiring a signature without a
   * verifier is a configuration error (INVALID_INPUT); with neither, invites decode as unauthenticated.
   */
  readonly requireInviteSignature?: boolean;
}
export type QrDecodeResult = { readonly ok: true; readonly review: QrImportReview } | QrFailure;
export type QrBytesResult = { readonly ok: true; readonly bytes: Uint8Array } | QrFailure;
export type QrEncodeResult = {
  readonly ok: true; readonly text: string; readonly envelopeBytes: number;
  readonly generationTargetBytes: number; readonly withinGenerationTarget: boolean;
} | QrFailure;

/**
 * Text to canonical-envelope bytes, with every pre-parse refusal. The decoded cap is enforced here, before any UTF-8
 * or JSON processing.
 */
export function qrTextToBytes(text: unknown): QrBytesResult {
  if (typeof text !== 'string') return failure('INVALID_INPUT');
  if (text.length > MAX_QR_TEXT_LENGTH) return failure('QR_TOO_LARGE');
  if (!stringStartsWith(text, QR_TEXT_PREFIX)) {
    if (stringStartsWith(text, QR_TEXT_PREFIX_FAMILY)) return failure('VERSION_UNSUPPORTED');
    if (regexpTest(WC_PREFIX_RE, text)) return failure('WALLET_SESSION_REFUSED');
    if (isSecretLike(text)) return failure('SECRET_REFUSED');
    if (isUrlLike(text)) return failure('URL_REFUSED');
    return failure('FORMAT_UNSUPPORTED');
  }
  const decoded = decodeBase45(stringSlice(text, QR_TEXT_PREFIX.length), MAX_ENVELOPE_BYTES);
  if (!decoded.ok) return failure(decoded.code === 'TOO_LARGE' ? 'QR_TOO_LARGE' : 'INVALID_ENCODING');
  if (typedArrayByteLengthGet(decoded.bytes) > MAX_ENVELOPE_BYTES) return failure('QR_TOO_LARGE');
  return ObjectFreeze({ ok: true, bytes: decoded.bytes });
}

interface VerifierSnapshot {
  readonly receiver: InviteVerifier;
  readonly profile: string;
  readonly publicKeyBytes: number;
  readonly signatureBytes: number;
  readonly verify: InviteVerifier['verify'];
}

interface Context {
  readonly sha256: Sha256;
  readonly now: number;
  readonly nowSeconds: () => number;
  readonly chains: ReadonlySet<string>;
  readonly expectedChain: string | null;
  readonly verifier: VerifierSnapshot | null;
  readonly requireSignature: boolean;
}

const isByteCount = (value: unknown, max: number): value is number =>
  typeof value === 'number' && NumberIsSafeInteger(value) && !ObjectIs(value, -0) && value >= 1 && value <= max;

const isValidClock = (value: unknown): value is number =>
  typeof value === 'number' && NumberIsSafeInteger(value) && !ObjectIs(value, -0) && value >= 0;

function readOwnPlainField(obj: object, key: string): { readonly present: boolean; readonly value: unknown } {
  const desc = safeMeta(() => ObjectGetOwnPropertyDescriptor(obj, key));
  if (desc === undefined) return { present: false, value: undefined };
  if (!desc.enumerable || !ObjectHasOwn(desc, 'value')) return refuse('INVALID_INPUT');
  return { present: true, value: desc.value };
}

function assertNoOwnAccessors(obj: object): void {
  const keys = safeMeta(() => ReflectOwnKeys(obj));
  for (let i = 0; i < keys.length; i++) {
    const desc = safeMeta(() => ObjectGetOwnPropertyDescriptor(obj, keys[i]!));
    if (!desc || !ObjectHasOwn(desc, 'value')) return refuse('INVALID_INPUT');
  }
}

function assertPlainObject(value: unknown): object {
  if (typeof value !== 'object' || value === null || isProxy(value)) return refuse('INVALID_INPUT');
  if (safeMeta(() => ArrayIsArray(value))) return refuse('INVALID_INPUT');
  const proto: unknown = safeMeta(() => ObjectGetPrototypeOf(value));
  if (proto !== ObjectPrototype && proto !== null) return refuse('INVALID_INPUT');
  assertNoOwnAccessors(value);
  return value;
}

function snapshotChains(chains: unknown): ReadonlySet<string> {
  if (typeof chains !== 'object' || chains === null || isProxy(chains)) return refuse('INVALID_INPUT');
  if (!safeMeta(() => ArrayIsArray(chains)) || safeMeta(() => ObjectGetPrototypeOf(chains)) !== ArrayPrototype) {
    return refuse('INVALID_INPUT');
  }
  const lenDesc = safeMeta(() => ObjectGetOwnPropertyDescriptor(chains, 'length'));
  const length = lenDesc && ObjectHasOwn(lenDesc, 'value') ? lenDesc.value : undefined;
  if (typeof length !== 'number' || !NumberIsSafeInteger(length) || length < 0 || length > MAX_CHAINS_LIST) {
    return refuse('INVALID_INPUT');
  }
  const allowed = new NativeSet<string>();
  for (let i = 0; i < length; i++) {
    const desc = safeMeta(() => ObjectGetOwnPropertyDescriptor(chains, i));
    if (!desc || !desc.enumerable || !ObjectHasOwn(desc, 'value')) return refuse('INVALID_INPUT');
    if (!isQrChain(desc.value)) return refuse('INVALID_INPUT');
    setAdd(allowed, desc.value);
  }
  return allowed;
}

function snapshotVerifier(rawVerifier: unknown): VerifierSnapshot {
  if (typeof rawVerifier !== 'object' || rawVerifier === null || isProxy(rawVerifier)) return refuse('INVALID_INPUT');
  if (safeMeta(() => ArrayIsArray(rawVerifier))) return refuse('INVALID_INPUT');
  assertNoOwnAccessors(rawVerifier);
  const profileDesc = safeMeta(() => ObjectGetOwnPropertyDescriptor(rawVerifier, 'profile'));
  const pkDesc = safeMeta(() => ObjectGetOwnPropertyDescriptor(rawVerifier, 'publicKeyBytes'));
  const sigDesc = safeMeta(() => ObjectGetOwnPropertyDescriptor(rawVerifier, 'signatureBytes'));
  if (
    !profileDesc || !ObjectHasOwn(profileDesc, 'value') ||
    !pkDesc || !ObjectHasOwn(pkDesc, 'value') ||
    !sigDesc || !ObjectHasOwn(sigDesc, 'value')
  ) {
    return refuse('INVALID_INPUT');
  }
  const profile = profileDesc.value;
  const publicKeyBytes = pkDesc.value;
  const signatureBytes = sigDesc.value;
  if (typeof profile !== 'string' || !regexpTest(VERIFIER_PROFILE_RE, profile)) return refuse('INVALID_INPUT');
  if (!isByteCount(publicKeyBytes, 128) || !isByteCount(signatureBytes, 1024)) return refuse('INVALID_INPUT');

  // Allow verify to be an own data property or a prototype method on a non-Proxy class instance (never an accessor).
  let verifyFn: unknown;
  let cur: object | null = rawVerifier;
  let hops = 0;
  while (cur !== null && cur !== ObjectPrototype) {
    if (hops++ > 8 || isProxy(cur)) return refuse('INVALID_INPUT');
    const desc = safeMeta(() => ObjectGetOwnPropertyDescriptor(cur!, 'verify'));
    if (desc !== undefined) {
      if (!ObjectHasOwn(desc, 'value')) return refuse('INVALID_INPUT');
      verifyFn = desc.value;
      break;
    }
    cur = safeMeta(() => ObjectGetPrototypeOf(cur!));
  }
  if (typeof verifyFn !== 'function') return refuse('INVALID_INPUT');
  return ObjectFreeze({
    receiver: rawVerifier as InviteVerifier,
    profile,
    publicKeyBytes,
    signatureBytes,
    verify: verifyFn as InviteVerifier['verify'],
  });
}

function readContext(context: QrDecodeContext): Context {
  const ctx = assertPlainObject(context);
  const sha256 = readOwnPlainField(ctx, 'sha256').value;
  const nowSeconds = readOwnPlainField(ctx, 'nowSeconds').value;
  const chains = readOwnPlainField(ctx, 'chains').value;
  const expectedChain = readOwnPlainField(ctx, 'expectedChain').value;
  const inviteVerifier = readOwnPlainField(ctx, 'inviteVerifier').value;
  const requireInviteSignature = readOwnPlainField(ctx, 'requireInviteSignature').value;

  if (typeof sha256 !== 'function' || typeof nowSeconds !== 'function') return refuse('INVALID_INPUT');
  const allowed = snapshotChains(chains);
  if (expectedChain !== undefined && (!isQrChain(expectedChain) || !setHas(allowed, expectedChain))) {
    return refuse('INVALID_INPUT');
  }
  const verifier = inviteVerifier !== undefined ? snapshotVerifier(inviteVerifier) : null;
  if (requireInviteSignature !== undefined && typeof requireInviteSignature !== 'boolean') return refuse('INVALID_INPUT');
  if (requireInviteSignature === true && verifier === null) return refuse('INVALID_INPUT');
  let now: number;
  try { now = ReflectApply(nowSeconds as () => number, undefined, []); } catch { return refuse('UNAVAILABLE'); }
  if (!isValidClock(now)) return refuse('UNAVAILABLE');
  return ObjectFreeze({
    sha256: sha256 as Sha256,
    now,
    nowSeconds: nowSeconds as () => number,
    chains: allowed,
    expectedChain: expectedChain ?? null,
    verifier,
    requireSignature: verifier !== null && requireInviteSignature !== false,
  });
}

/** Refresh after asynchronous work; never let a backwards clock increase an already sampled deadline. */
function currentClock(context: Context, earliest: number): number {
  let sampled: number;
  try { sampled = ReflectApply(context.nowSeconds, undefined, []); } catch { return refuse('UNAVAILABLE'); }
  if (!isValidClock(sampled)) return refuse('UNAVAILABLE');
  return MathMax(earliest, sampled);
}

function checkClock(envelope: QrEnvelope, now: number): void {
  // Overflow-safe subtraction: createdAt, expiresAt, and now are all non-negative safe integers.
  if (envelope.createdAt - now > MAX_FUTURE_SKEW_SECONDS) refuse('NOT_YET_VALID');
  if (envelope.expiresAt !== null && envelope.expiresAt - now <= EXPIRY_SAFETY_MARGIN_SECONDS) refuse('EXPIRED');
}

function checkVerdictAttestation(verdict: unknown, expectedPublicKey: string, expectedAuthor: string): boolean {
  if (typeof verdict !== 'object' || verdict === null || isProxy(verdict)) return false;
  try {
    if (ArrayIsArray(verdict)) return false;
    const proto: unknown = ObjectGetPrototypeOf(verdict);
    if (proto !== ObjectPrototype && proto !== null) return false;
    if (ReflectOwnKeys(verdict).length !== 3) return false;
    const okDesc = ObjectGetOwnPropertyDescriptor(verdict, 'ok');
    const pkDesc = ObjectGetOwnPropertyDescriptor(verdict, 'publicKey');
    const boundDesc = ObjectGetOwnPropertyDescriptor(verdict, 'boundTo');
    if (
      !okDesc || !okDesc.enumerable || !ObjectHasOwn(okDesc, 'value') || okDesc.value !== true ||
      !pkDesc || !pkDesc.enumerable || !ObjectHasOwn(pkDesc, 'value') || pkDesc.value !== expectedPublicKey ||
      !boundDesc || !boundDesc.enumerable || !ObjectHasOwn(boundDesc, 'value') || boundDesc.value !== expectedAuthor
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function signatureState(
  envelope: QrEnvelope,
  context: Context,
  earliestClock: number,
): Promise<{ state: 'absent' | 'unverified' | 'verified'; warnings: QrWarning[]; clock: number }> {
  if (envelope.type !== SIGNABLE_QR_TYPE) return { state: 'absent', warnings: [], clock: earliestClock };
  const signature = envelope.signature;
  const verifier = context.verifier;
  if (signature === undefined) {
    if (context.requireSignature) return refuse('SIGNATURE_REQUIRED');
    return { state: 'absent', warnings: [], clock: earliestClock };
  }
  if (verifier === null) return { state: 'unverified', warnings: ['no-invite-verifier'], clock: earliestClock };
  if (verifier.profile !== signature.profile) {
    if (context.requireSignature) return refuse('PROFILE_UNSUPPORTED');
    return { state: 'unverified', warnings: ['signature-profile-unknown'], clock: earliestClock };
  }
  if (signature.publicKey.length !== verifier.publicKeyBytes * 2 || signature.value.length !== verifier.signatureBytes * 2) {
    return refuse('SIGNATURE_INVALID');
  }
  const ad = parseAdReference(envelope.payload.ad);
  if (ad === null) return refuse('INVALID_PAYLOAD');
  const binding: InviteBinding = ObjectFreeze({
    ad: envelope.payload.ad, author: ad.author, orderId: ad.orderId, termsHash: envelope.payload.termsHash, chain: envelope.chain as string,
    requestId: envelope.requestId, createdAt: envelope.createdAt, expiresAt: envelope.expiresAt as number, originHint: envelope.originHint,
  });
  const digest = await sha256Bytes(context.sha256, inviteSigningMessage(envelope));
  const afterDigest = currentClock(context, earliestClock);
  checkClock(envelope, afterDigest);
  let verdict: unknown;
  try {
    verdict = await ReflectApply(verifier.verify, verifier.receiver, [ObjectFreeze({ digest, signature, binding })]);
  } catch { return refuse('UNAVAILABLE'); }
  if (!checkVerdictAttestation(verdict, signature.publicKey, ad.author)) return refuse('SIGNATURE_INVALID');
  return { state: 'verified', warnings: [], clock: afterDigest };
}

/** Decodes canonical envelope bytes (already size-capped) into a review. */
async function reviewBytes(bytes: Uint8Array, context: Context): Promise<QrImportReview> {
  const byteCount = typedArrayByteLengthGet(bytes);
  let tree;
  try { tree = parseCanonicalJsonBytes(bytes, { maxBytes: MAX_ENVELOPE_BYTES, maxDepth: MAX_ENVELOPE_DEPTH }); }
  catch (error) { if (error instanceof JcsError) throw error; return refuse('INVALID_JSON'); }
  const envelope = validateEnvelopeTree(tree);
  if (envelope.chain !== null) {
    if (!setHas(context.chains, envelope.chain)) refuse('CHAIN_UNSUPPORTED');
    if (context.expectedChain !== null && envelope.chain !== context.expectedChain) refuse('CHAIN_MISMATCH');
  }
  await assertPayloadHash(context.sha256, envelope);
  // Hash providers and signature verifiers may take long enough for a once-valid code to expire.
  const beforeSignature = currentClock(context, context.now);
  checkClock(envelope, beforeSignature);
  const signature = await signatureState(envelope, context, beforeSignature);
  const acceptedAt = currentClock(context, signature.clock);
  checkClock(envelope, acceptedAt);
  return buildReview({ envelope, envelopeBytes: byteCount, nowSeconds: acceptedAt, signature: signature.state, signatureWarnings: signature.warnings });
}

/**
 * Decodes scanned, pasted or typed QR text into a frozen import review. Never navigates, signs, stores or makes a
 * network request; an `ok` result authorizes nothing.
 */
export async function decodeQrText(text: unknown, context: QrDecodeContext): Promise<QrDecodeResult> {
  try {
    const read = readContext(context);
    const bytes = qrTextToBytes(text);
    if (!bytes.ok) return bytes;
    return ObjectFreeze({ ok: true, review: await reviewBytes(bytes.bytes, read) });
  } catch (error) { return toFailure(error); }
}

/**
 * Re-validates an envelope (schema, payload hash and clock) and produces its QR text. Refuses an envelope that is
 * already expired or inside the expiry safety margin (EXPIRED) or dated in the future (NOT_YET_VALID), refuses
 * QR_TOO_LARGE above 2,048 canonical bytes, and reports whether the 1,024-byte generation target is met.
 */
export async function encodeQrText(envelope: unknown, deps: { readonly sha256: Sha256; readonly nowSeconds: () => number }): Promise<QrEncodeResult> {
  try {
    const checkedDeps = assertPlainObject(deps);
    const sha256Fn = readOwnPlainField(checkedDeps, 'sha256').value;
    const nowSecondsFn = readOwnPlainField(checkedDeps, 'nowSeconds').value;
    if (typeof sha256Fn !== 'function' || typeof nowSecondsFn !== 'function') return failure('INVALID_INPUT');
    const parsed = validateEnvelopeTree(normalizeTree(envelope));
    await assertPayloadHash(sha256Fn as Sha256, parsed);
    let now: number;
    try { now = ReflectApply(nowSecondsFn as () => number, undefined, []); } catch { return failure('UNAVAILABLE'); }
    if (!isValidClock(now)) return failure('UNAVAILABLE');
    checkClock(parsed, now);
    const bytes = envelopeBytes(parsed);
    const byteCount = typedArrayByteLengthGet(bytes);
    if (byteCount > MAX_ENVELOPE_BYTES) return failure('QR_TOO_LARGE');
    return ObjectFreeze({
      ok: true, text: QR_TEXT_PREFIX + encodeBase45(bytes), envelopeBytes: byteCount,
      generationTargetBytes: GENERATION_TARGET_BYTES, withinGenerationTarget: byteCount <= GENERATION_TARGET_BYTES,
    });
  } catch (error) { return toFailure(error); }
}
