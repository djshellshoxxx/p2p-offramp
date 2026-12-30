/** Bounded LOCAL fixture pages. Supplied anchors are claims; this module obtains no native canonicality. */
import { decodeLog, type DecodedAnnouncement } from './announcer.ts';
import { sameContext, type LocalProfileId, type OfflineContext } from './profiles.ts';
import { MAX_U256, stop, type DiagnosticOnly } from './shared.ts';
import { candidateKey, MAX_BLOCKS, MAX_CANDIDATES, MAX_LOGS_PER_PAGE, MAX_PAGES, sameCursor,
  type ClaimedCursor, type ObservedAnnouncement } from './records.ts';
import type { StoreLease } from './store.ts';

const NativeArray = Array;
const NativeMap = Map;
const NativeSet = Set;
const NativePromise = Promise;
const nativeSetTimeout = setTimeout;
const arrayIsArray = Array.isArray;
const numberIsSafeInteger = Number.isSafeInteger;
const objectIs = Object.is;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const objectPrototype = Object.prototype;
const reflectApply = Reflect.apply;
const reflectOwnKeys = Reflect.ownKeys;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;

const mapGet = NativeMap.prototype.get;
const mapSet = NativeMap.prototype.set;
const mapHas = NativeMap.prototype.has;
const mapSizeGet = objectGetOwnPropertyDescriptor(NativeMap.prototype, 'size')!.get!;
const setHas = NativeSet.prototype.has;
const setAdd = NativeSet.prototype.add;

const MAX_BLOCKS_BIGINT = BigInt(MAX_BLOCKS);

const REQUEST_KEYS = objectFreeze(['profileId', 'context', 'expectedAnnouncer', 'fromBlock', 'toBlock', 'anchorHash', 'expectedCursor'] as const);
const CONTEXT_KEYS = objectFreeze(['kind', 'id'] as const);
const CURSOR_KEYS = objectFreeze(['blockNumber', 'blockHash'] as const);
const SOURCE_KEYS = objectFreeze(['readOfflinePage'] as const);
const PAGE_KEYS = objectFreeze(['profileId', 'context', 'fromBlock', 'toBlock', 'anchorHash', 'token', 'nextToken', 'complete', 'logs'] as const);
const OBSERVED_KEYS = objectFreeze(['blockNumber', 'blockHash', 'transactionHash', 'logIndex', 'log'] as const);
const LOG_KEYS = objectFreeze(['address', 'topics', 'data'] as const);

function defineElement<T>(target: T[], index: number, value: T): void {
  const desc = objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  objectDefineProperty(target, index, desc);
}

function strictReflect<T>(operation: () => T): T {
  try { return operation(); } catch { return stop(); }
}

function strictData(input: unknown, required: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null) return stop();
  const proto = strictReflect(() => objectGetPrototypeOf(input));
  if (proto !== objectPrototype && proto !== null) return stop();
  const keys = strictReflect(() => reflectOwnKeys(input));
  if (keys.length !== required.length) return stop();
  const out = objectCreate(null) as Record<string, unknown>;
  for (let i = 0; i < required.length; i++) {
    const key = required[i]!;
    const d = strictReflect(() => objectGetOwnPropertyDescriptor(input, key));
    if (!d || !objectHasOwn(d, 'enumerable') || d.enumerable !== true || !objectHasOwn(d, 'value')) return stop();
    out[key] = d.value;
  }
  return out;
}

function strictArray(input: unknown, maximum: number): unknown[] {
  if (typeof input !== 'object' || input === null) return stop();
  if (!strictReflect(() => arrayIsArray(input)) || strictReflect(() => objectGetPrototypeOf(input)) !== NativeArray.prototype) return stop();
  const lenDesc = strictReflect(() => objectGetOwnPropertyDescriptor(input, 'length'));
  if (!lenDesc || !objectHasOwn(lenDesc, 'value')) return stop();
  const size = lenDesc.value;
  if (typeof size !== 'number' || !numberIsSafeInteger(size) || objectIs(size, -0) || size < 0) return stop();
  if (size > maximum) return stop('CAPACITY_EXCEEDED');
  if (strictReflect(() => reflectOwnKeys(input)).length !== size + 1) return stop();
  const out: unknown[] = new NativeArray();
  for (let i = 0; i < size; i++) {
    const d = strictReflect(() => objectGetOwnPropertyDescriptor(input, '' + i));
    if (!d || !objectHasOwn(d, 'enumerable') || d.enumerable !== true || !objectHasOwn(d, 'value')) return stop();
    defineElement(out, i, d.value);
  }
  return out;
}

function isLowerHexRange(input: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const code = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) return false;
  }
  return true;
}

function strictBareHex(input: unknown, minimumBytes: number, maximumBytes = minimumBytes): string {
  if (typeof input !== 'string') return stop();
  const len = input.length;
  if (len < minimumBytes * 2 || len > maximumBytes * 2 || len % 2 !== 0 || !isLowerHexRange(input, 0, len)) return stop();
  return input;
}

function strictAddress(input: unknown): string {
  if (typeof input !== 'string' || input.length !== 42 || reflectApply(stringSlice, input, [0, 2]) !== '0x' || !isLowerHexRange(input, 2, 42)) return stop();
  return input;
}

function strictHash(input: unknown): string {
  if (typeof input !== 'string' || input.length !== 66 || reflectApply(stringSlice, input, [0, 2]) !== '0x' || !isLowerHexRange(input, 2, 66)) return stop();
  return input;
}

function strictUint(input: unknown): bigint {
  return typeof input === 'bigint' && input >= 0n && input <= MAX_U256 ? input : stop();
}

function strictProfileOf(input: unknown): LocalProfileId {
  if (input === 'local-erc5564-reference-xy64-v1' || input === 'local-scopelift-ecdh33-comparison-v1') return input;
  return stop('UNSUPPORTED_PROFILE');
}

function strictContextOf(input: unknown): OfflineContext {
  const raw = strictData(input, CONTEXT_KEYS);
  if (raw.kind !== 'offline-fixture' || typeof raw.id !== 'string') return stop('CONTEXT_MISMATCH');
  const id = raw.id;
  if (id.length < 1 || id.length > 64) return stop('CONTEXT_MISMATCH');
  const first = reflectApply(stringCharCodeAt, id, [0]) as number;
  if (!((first >= 97 && first <= 122) || (first >= 48 && first <= 57))) return stop('CONTEXT_MISMATCH');
  for (let i = 1; i < id.length; i++) {
    const code = reflectApply(stringCharCodeAt, id, [i]) as number;
    if (!((code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 46 || code === 95 || code === 45)) {
      return stop('CONTEXT_MISMATCH');
    }
  }
  return objectFreeze({ kind: 'offline-fixture' as const, id });
}

function strictCursorOf(input: unknown): ClaimedCursor | null {
  if (input === null) return null;
  const raw = strictData(input, CURSOR_KEYS);
  return objectFreeze({ blockNumber: strictUint(raw.blockNumber), blockHash: strictHash(raw.blockHash) });
}

function strictObservedOf(input: unknown): ObservedAnnouncement {
  const raw = strictData(input, OBSERVED_KEYS);
  const event = strictData(raw.log, LOG_KEYS);
  const rawTopics = strictArray(event.topics, 4);
  if (rawTopics.length !== 4 || typeof event.data !== 'string' || reflectApply(stringSlice, event.data, [0, 2]) !== '0x') return stop();
  const topics: string[] = new NativeArray();
  for (let i = 0; i < 4; i++) {
    defineElement(topics, i, strictHash(rawTopics[i]));
  }
  strictBareHex(reflectApply(stringSlice, event.data, [2]), 224, 448);
  return objectFreeze({
    blockNumber: strictUint(raw.blockNumber),
    blockHash: strictHash(raw.blockHash),
    transactionHash: strictHash(raw.transactionHash),
    logIndex: strictUint(raw.logIndex),
    log: objectFreeze({ address: strictAddress(event.address), topics: objectFreeze(topics), data: event.data }),
  });
}

function strictFingerprintOf(event: ObservedAnnouncement): string {
  const topics = event.log.topics;
  return `{"blockNumber":"${event.blockNumber}","blockHash":"${event.blockHash}","transactionHash":"${event.transactionHash}","logIndex":"${event.logIndex}","log":{"address":"${event.log.address}","topics":["${topics[0]}","${topics[1]}","${topics[2]}","${topics[3]}"],"data":"${event.log.data}"}}`;
}

export interface ComparisonRequest {
  readonly profileId: LocalProfileId; readonly context: OfflineContext; readonly expectedAnnouncer: string;
  readonly fromBlock: bigint; readonly toBlock: bigint; readonly anchorHash: string; readonly expectedCursor: ClaimedCursor | null;
}
export interface OfflinePageQuery extends ComparisonRequest { readonly token: string | null; }
export interface OfflinePageSource { readOfflinePage(query: Readonly<OfflinePageQuery>, signal: AbortSignal): Promise<unknown>; }
export interface ComparisonReport extends DiagnosticOnly { readonly profileId: LocalProfileId; readonly context: OfflineContext;
  readonly cursor: ClaimedCursor; readonly pages: number; readonly compared: number; readonly added: number; readonly tracked: number; }

function tokenOf(input: unknown): string | null {
  if (input === null) return null;
  if (typeof input !== 'string' || input.length < 1 || input.length > 64) return stop();
  for (let i = 0; i < input.length; i++) {
    const code = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 46 || code === 95 || code === 45)) {
      return stop();
    }
  }
  return input;
}

function requestOf(input: unknown): ComparisonRequest {
  const r = strictData(input, REQUEST_KEYS);
  const fromBlock = strictUint(r.fromBlock), toBlock = strictUint(r.toBlock);
  if (toBlock < fromBlock) return stop();
  if (toBlock - fromBlock >= MAX_BLOCKS_BIGINT) return stop('CAPACITY_EXCEEDED');
  return objectFreeze({
    profileId: strictProfileOf(r.profileId),
    context: strictContextOf(r.context),
    expectedAnnouncer: strictAddress(r.expectedAnnouncer),
    fromBlock,
    toBlock,
    anchorHash: strictHash(r.anchorHash),
    expectedCursor: strictCursorOf(r.expectedCursor),
  });
}

export async function compareOfflinePages(options: {
  readonly input: unknown; readonly profileId: LocalProfileId; readonly context: OfflineContext; readonly source: unknown; readonly store: StoreLease;
  readonly signal: AbortSignal; readonly guard: () => void; readonly matches: (claim: DecodedAnnouncement) => boolean;
}): Promise<ComparisonReport> {
  const { guard, store, signal } = options; guard();
  const request = requestOf(options.input), source = strictData(options.source, SOURCE_KEYS); guard();
  if (typeof source.readOfflinePage !== 'function') return stop();
  const read = source.readOfflinePage as OfflinePageSource['readOfflinePage'];
  if (request.profileId !== options.profileId) return stop('PROFILE_MISMATCH');
  if (!sameContext(request.context, options.context)) return stop('CONTEXT_MISMATCH');
  const snapshot = await store.read(); guard(); store.guard(); guard();
  if (!sameCursor(snapshot.cursor, request.expectedCursor) || (snapshot.cursor && request.fromBlock !== snapshot.cursor.blockNumber + 1n)) return stop('CURSOR_CONFLICT');
  const seen = new NativeMap<string, string>();
  const additions: ObservedAnnouncement[] = new NativeArray();
  let additionsCount = 0;
  let compared = 0;
  const compare = (event: ObservedAnnouncement): boolean => {
    guard(); if (compared >= MAX_CANDIDATES) return stop('CAPACITY_EXCEEDED');
    const decoded = decodeLog(options.profileId, options.context, request.expectedAnnouncer, event.log); guard(); compared++;
    const matched = options.matches(decoded); guard(); return matched;
  };
  const yieldToCancellation = async (): Promise<void> => {
    await new NativePromise<void>(resolve => { nativeSetTimeout(resolve, 0); });
    guard(); store.guard(); guard();
  };
  // Never import an encrypted candidate's match flag: authenticate its bytes and compare under this live viewing capability.
  const existingCandidates = snapshot.candidates;
  const existingCount = existingCandidates.length;
  for (let i = 0; i < existingCount; i++) {
    const event = existingCandidates[i]!;
    if (!compare(event)) return stop('INTEGRITY_FAILURE');
    reflectApply(mapSet, seen, [candidateKey(event), strictFingerprintOf(event)]);
    if (compared % 32 === 0) await yieldToCancellation();
  }
  let token: string | null = null, pages = 0, prior: ObservedAnnouncement | undefined;
  const tokens = new NativeSet<string>(), blockHashes = new NativeMap<bigint, string>(), locators = new NativeMap<string, string>();
  while (true) {
    guard(); store.guard(); guard(); if (pages >= MAX_PAGES) return stop('CAPACITY_EXCEEDED');
    const query = objectFreeze({
      profileId: request.profileId,
      context: request.context,
      expectedAnnouncer: request.expectedAnnouncer,
      fromBlock: request.fromBlock,
      toBlock: request.toBlock,
      anchorHash: request.anchorHash,
      expectedCursor: request.expectedCursor,
      token,
    });
    const pageInput = await reflectApply(read, options.source, [query, signal]); guard(); store.guard(); guard();
    const page = strictData(pageInput, PAGE_KEYS);
    if (strictProfileOf(page.profileId) !== options.profileId) return stop('PROFILE_MISMATCH');
    if (!sameContext(strictContextOf(page.context), options.context)) return stop('CONTEXT_MISMATCH');
    if (strictUint(page.fromBlock) !== request.fromBlock || strictUint(page.toBlock) !== request.toBlock || strictHash(page.anchorHash) !== request.anchorHash || tokenOf(page.token) !== token) return stop('INTEGRITY_FAILURE');
    const next = tokenOf(page.nextToken), logs = strictArray(page.logs, MAX_LOGS_PER_PAGE); guard(); store.guard(); guard();
    if (typeof page.complete !== 'boolean' || page.complete !== (next === null)) return stop('INCOMPLETE_PAGE');
    if (next !== null && reflectApply(setHas, tokens, [next])) return stop('INCOMPLETE_PAGE');
    for (let i = 0; i < logs.length; i++) {
      const event = strictObservedOf(logs[i]); guard(); store.guard(); guard();
      if (event.blockNumber < request.fromBlock || event.blockNumber > request.toBlock || (event.blockNumber === request.toBlock && event.blockHash !== request.anchorHash)) return stop('INTEGRITY_FAILURE');
      if (prior && (event.blockNumber < prior.blockNumber || (event.blockNumber === prior.blockNumber && event.logIndex < prior.logIndex))) return stop('INTEGRITY_FAILURE');
      const blockHash = reflectApply(mapGet, blockHashes, [event.blockNumber]) as string | undefined;
      if (blockHash && blockHash !== event.blockHash) return stop('INTEGRITY_FAILURE');
      if ((reflectApply(mapSizeGet, blockHashes, []) as number) >= MAX_BLOCKS && !reflectApply(mapHas, blockHashes, [event.blockNumber])) return stop('CAPACITY_EXCEEDED');
      reflectApply(mapSet, blockHashes, [event.blockNumber, event.blockHash]);
      const key = candidateKey(event), fingerprint = strictFingerprintOf(event);
      const previous = reflectApply(mapGet, seen, [key]) as string | undefined;
      prior = event;
      const locator = `${event.blockNumber}:${event.logIndex}`;
      const previousLocator = reflectApply(mapGet, locators, [locator]) as string | undefined;
      if (previousLocator !== undefined && previousLocator !== key) return stop('INTEGRITY_FAILURE');
      if (previous !== undefined) { if (previous !== fingerprint) return stop('INTEGRITY_FAILURE'); continue; }
      // Apply caps after all untrusted parsing callbacks and before allocation or expensive scalar multiplication.
      guard(); if ((reflectApply(mapSizeGet, seen, []) as number) >= MAX_CANDIDATES || compared >= MAX_CANDIDATES) return stop('CAPACITY_EXCEEDED');
      reflectApply(mapSet, seen, [key, fingerprint]);
      reflectApply(mapSet, locators, [locator, key]);
      if (compare(event)) {
        if (existingCount + additionsCount >= MAX_CANDIDATES) return stop('CAPACITY_EXCEEDED');
        defineElement(additions, additionsCount++, event);
      }
      if (compared % 32 === 0) await yieldToCancellation();
    }
    guard(); pages++;
    if (page.complete) break;
    if (next === null) return stop('INCOMPLETE_PAGE');
    reflectApply(setAdd, tokens, [next]);
    token = next;
  }
  const cursor = objectFreeze({ blockNumber: request.toBlock, blockHash: request.anchorHash });
  guard(); store.guard(); guard();
  await store.commit(snapshot, objectFreeze(additions), cursor);
  guard(); store.guard(); guard();
  return objectFreeze({
    profileId: options.profileId,
    context: options.context,
    cursor,
    pages,
    compared,
    added: additionsCount,
    tracked: existingCount + additionsCount,
    diagnosticOnly: true as const,
    economicAuthority: false as const,
  });
}
