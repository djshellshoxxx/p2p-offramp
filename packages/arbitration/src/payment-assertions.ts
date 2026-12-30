/** Optional in-memory party-assertion diagnostics. No verifier, evidence-root codec or economic authority. */
import { sha256 } from '@noble/hashes/sha2.js';
import {
  address, assertHashIntrinsics, bindingOf, data, defineIndex, diagnostic, HEX_CHARS, hex32, integer, NativeArray,
  nativeArrayBufferByteLength, nativeArrayBufferProto, nativeCharCodeAt, nativeFreeze, nativeGetPrototypeOf,
  NativeMap, nativeMapClear, nativeMapForEach, nativeMapGet, nativeMapHas, nativeMapSet, nativeReflectApply,
  nativeTypedAt, nativeTypedBuffer, nativeTypedByteLength, nativeTypedSet, nativeTypedTag, NativeUint8Array,
  nativeUint8Fill, nativeUint8Proto, result, roundOf, scopeFor, stop, uint, verifyDigest32,
  type CaseBinding, type TrustedReferencePorts,
} from './shared.ts';
export interface PaymentAssertion { readonly caseId: string; readonly tradeId: string; readonly termsHash: string; readonly evidenceId: string; readonly providerId: string; readonly verifierVersion: number; readonly sourcePolicyHash: string; readonly amountMinor: bigint; readonly currency: string; readonly recipientCommitment: string; readonly paymentReferenceCommitment: string; readonly observedAt: bigint; readonly status: 'pending' | 'posted' | 'reversed' | 'unknown'; readonly assurance: 'party-assertion'; readonly artifactHash: string; readonly verifierReportHash: string; }
export interface PaymentAssertionOptions { readonly binding: CaseBinding; readonly round: 0 | 1; readonly evidenceRoot: string; readonly buyer: string; readonly seller: string; readonly evidenceStart: bigint; readonly evidenceEnd: bigint; readonly expected: { readonly termsHash: string; readonly amountMinor: bigint; readonly currency: string; readonly recipientCommitment: string; readonly paymentReferenceCommitment: string }; readonly ports: TrustedReferencePorts; }
const KEYS = ['caseId', 'tradeId', 'termsHash', 'evidenceId', 'providerId', 'verifierVersion', 'sourcePolicyHash', 'amountMinor', 'currency', 'recipientCommitment', 'paymentReferenceCommitment', 'observedAt', 'status', 'assurance', 'artifactHash', 'verifierReportHash'] as const;
const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;

function bytes(input: unknown, max: number): Uint8Array<ArrayBuffer> {
  if (!input || typeof input !== 'object') return stop();
  let n: number;
  try {
    if (nativeReflectApply(nativeTypedTag, input, []) !== 'Uint8Array') return stop();
    if (nativeGetPrototypeOf(input) !== nativeUint8Proto) return stop();
    const b = nativeReflectApply(nativeTypedBuffer, input, []) as unknown;
    if (!b || typeof b !== 'object' || nativeGetPrototypeOf(b) !== nativeArrayBufferProto) return stop();
    nativeReflectApply(nativeArrayBufferByteLength, b, []);
    n = nativeReflectApply(nativeTypedByteLength, input, []) as number;
    nativeReflectApply(nativeTypedAt, input, [0]);
  } catch { return stop(); }
  if (n > max) return stop('LIMIT_EXCEEDED');
  const out = new NativeUint8Array(n);
  if (n > 0) {
    try { nativeReflectApply(nativeTypedSet, out, [input as ArrayLike<number>]); }
    catch { nativeReflectApply(nativeUint8Fill, out, [0]); return stop(); }
  }
  return out;
}
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
function sortBy<T>(items: T[], cmp: (a: T, b: T) => number): T[] {
  for (let i = 1; i < items.length; i++) {
    const cur = items[i]!;
    let j = i - 1;
    while (j >= 0 && cmp(items[j]!, cur) > 0) {
      defineIndex(items, j + 1, items[j]!);
      j--;
    }
    defineIndex(items, j + 1, cur);
  }
  return items;
}
function currency(v: unknown): string {
  if (typeof v !== 'string' || v.length !== 3) return stop();
  for (let i = 0; i < 3; i++) {
    const c = nativeReflectApply(nativeCharCodeAt, v, [i]) as number;
    if (c < 65 || c > 90) return stop();
  }
  return v;
}
const fingerprint = (b: Uint8Array): string => {
  assertHashIntrinsics();
  const digest = verifyDigest32(sha256(b));
  try {
    let out = '';
    for (let i = 0; i < 32; i++) { const v = digest[i]!; out += HEX_CHARS[v >> 4]! + HEX_CHARS[v & 15]!; }
    return out;
  } finally { nativeReflectApply(nativeUint8Fill, digest, [0]); }
};
function parsed(input: unknown): PaymentAssertion {
  const r = data(input, KEYS);
  if (r.assurance !== 'party-assertion') return stop();
  const amountMinor = uint(r.amountMinor);
  const status = r.status;
  if (amountMinor === 0n || (status !== 'pending' && status !== 'posted' && status !== 'reversed' && status !== 'unknown')) return stop();
  return nativeFreeze({
    caseId: hex32(r.caseId), tradeId: hex32(r.tradeId), termsHash: hex32(r.termsHash), evidenceId: hex32(r.evidenceId),
    providerId: hex32(r.providerId), verifierVersion: integer(r.verifierVersion, MAX_SAFE_INT), sourcePolicyHash: hex32(r.sourcePolicyHash),
    amountMinor, currency: currency(r.currency), recipientCommitment: hex32(r.recipientCommitment),
    paymentReferenceCommitment: hex32(r.paymentReferenceCommitment), observedAt: uint(r.observedAt),
    status, assurance: 'party-assertion', artifactHash: hex32(r.artifactHash), verifierReportHash: hex32(r.verifierReportHash),
  });
}
function same(a: PaymentAssertion, b: PaymentAssertion): boolean {
  for (let i = 0; i < KEYS.length; i++) {
    const k = KEYS[i]!;
    if (a[k] !== b[k]) return false;
  }
  return true;
}
export function createPaymentAssertionModel(options: PaymentAssertionOptions) {
  return result(() => {
    const raw = data(options, ['binding', 'round', 'evidenceRoot', 'buyer', 'seller', 'evidenceStart', 'evidenceEnd', 'expected', 'ports']);
    const binding = bindingOf(raw.binding), round = roundOf(raw.round), root = hex32(raw.evidenceRoot), buyer = address(raw.buyer), seller = address(raw.seller);
    if (buyer === seller) return stop();
    const start = uint(raw.evidenceStart), end = uint(raw.evidenceEnd);
    if (end <= start) return stop();
    const e = data(raw.expected, ['termsHash', 'amountMinor', 'currency', 'recipientCommitment', 'paymentReferenceCommitment']);
    const expected = nativeFreeze({ termsHash: hex32(e.termsHash), amountMinor: uint(e.amountMinor), currency: currency(e.currency), recipientCommitment: hex32(e.recipientCommitment), paymentReferenceCommitment: hex32(e.paymentReferenceCommitment) });
    if (!expected.amountMinor) return stop();
    const scope = scopeFor(binding, raw.ports as TrustedReferencePorts);
    type RecEntry = { actor: string; record: PaymentAssertion; fingerprint: string; bytes: number };
    type RespEntry = Readonly<{ actor: string; responseHash: string; bytes: number; fingerprint: string }>;
    const records = new NativeMap<string, RecEntry>();
    const responses = new NativeMap<string, RespEntry>();
    let total = 0;
    const party = (input: unknown): string => { const actor = address(input); if (actor !== buyer && actor !== seller) return stop('NOT_PARTY'); return actor; };
    const window = () => { const now = scope.now(); if (now < start || now >= end) return stop('WRONG_PHASE'); };
    const view = () => {
      const rows = new NativeArray<RecEntry>();
      let rowIdx = 0;
      nativeReflectApply(nativeMapForEach, records, [(entry: RecEntry) => { defineIndex(rows, rowIdx++, entry); }]);
      sortBy(rows, (a, b) => compare(a.record.evidenceId, b.record.evidenceId));

      const groups = new NativeMap<string, string[]>();
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]!.record;
        const key = `${r.paymentReferenceCommitment}/${r.recipientCommitment}/${r.currency}`;
        let ids = nativeReflectApply(nativeMapGet, groups, [key]) as string[] | undefined;
        if (!ids) { ids = new NativeArray<string>(); nativeReflectApply(nativeMapSet, groups, [key, ids]); }
        defineIndex(ids, ids.length, r.evidenceId);
      }

      type IssueEntry = Readonly<{ claims: readonly string[]; issue: 'identity' | 'amount' | 'status' | 'timing' | 'completeness'; disposition: 'unresolved' }>;
      const issues = new NativeArray<IssueEntry>();
      let issueIdx = 0;
      const addIssue = (ids: readonly string[], kind: IssueEntry['issue']) => {
        const copy = new NativeArray<string>(ids.length);
        for (let i = 0; i < ids.length; i++) defineIndex(copy, i, ids[i]!);
        sortBy(copy, compare);
        defineIndex(issues, issueIdx++, nativeFreeze({ claims: nativeFreeze(copy), issue: kind, disposition: 'unresolved' as const }));
      };

      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]!.record;
        if (r.amountMinor !== expected.amountMinor || r.currency !== expected.currency) addIssue([r.evidenceId], 'amount');
        if (r.recipientCommitment !== expected.recipientCommitment || r.paymentReferenceCommitment !== expected.paymentReferenceCommitment) addIssue([r.evidenceId], 'identity');
      }
      for (let i = 0; i < rows.length; i++) {
        for (let j = i + 1; j < rows.length; j++) {
          const a = rows[i]!.record, b = rows[j]!.record;
          if (a.paymentReferenceCommitment !== b.paymentReferenceCommitment) continue;
          const pair = new NativeArray<string>(2);
          defineIndex(pair, 0, a.evidenceId); defineIndex(pair, 1, b.evidenceId);
          if (a.recipientCommitment !== b.recipientCommitment) addIssue(pair, 'identity');
          if (a.currency !== b.currency || a.amountMinor !== b.amountMinor) addIssue(pair, 'amount');
          if (a.status !== b.status) addIssue(pair, 'status');
          if (a.observedAt !== b.observedAt) addIssue(pair, 'timing');
        }
      }

      const recordViews = new NativeArray<Readonly<{ actor: string; record: PaymentAssertion }>>(rows.length);
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        defineIndex(recordViews, i, nativeFreeze({ actor: row.actor, record: row.record }));
      }

      const groupPairs = new NativeArray<readonly [string, string[]]>();
      let gIdx = 0;
      nativeReflectApply(nativeMapForEach, groups, [(claims: string[], key: string) => {
        const tuple = new NativeArray<unknown>(2);
        defineIndex(tuple, 0, key); defineIndex(tuple, 1, claims);
        defineIndex(groupPairs, gIdx++, tuple as unknown as readonly [string, string[]]);
      }]);
      sortBy(groupPairs, (a, b) => compare(a[0], b[0]));
      const groupViews = new NativeArray<Readonly<{ key: string; claims: readonly string[] }>>(groupPairs.length);
      for (let i = 0; i < groupPairs.length; i++) {
        const pair = groupPairs[i]!;
        defineIndex(groupViews, i, nativeFreeze({ key: pair[0], claims: nativeFreeze(pair[1]) }));
      }

      const respPairs = new NativeArray<readonly [string, RespEntry]>();
      let rIdx = 0;
      nativeReflectApply(nativeMapForEach, responses, [(r: RespEntry, evidenceId: string) => {
        const tuple = new NativeArray<unknown>(2);
        defineIndex(tuple, 0, evidenceId); defineIndex(tuple, 1, r);
        defineIndex(respPairs, rIdx++, tuple as unknown as readonly [string, RespEntry]);
      }]);
      sortBy(respPairs, (a, b) => compare(a[0], b[0]));
      const respViews = new NativeArray<Readonly<{ evidenceId: string; actor: string; responseHash: string; bytes: number }>>(respPairs.length);
      for (let i = 0; i < respPairs.length; i++) {
        const pair = respPairs[i]!, r = pair[1];
        defineIndex(respViews, i, nativeFreeze({ evidenceId: pair[0], actor: r.actor, responseHash: r.responseHash, bytes: r.bytes }));
      }

      return diagnostic({
        binding, round, evidenceRoot: root, sourceAuthenticated: false as const, verdictAvailable: false as const, artifactBytes: total,
        records: nativeFreeze(recordViews), groups: nativeFreeze(groupViews), issues: nativeFreeze(issues), responses: nativeFreeze(respViews),
      });
    };
    return nativeFreeze({
      submitPartyAssertion(actorInput: unknown, input: unknown, artifact: unknown) {
        return scope.run(() => {
          const actor = party(actorInput), record = parsed(input); window();
          if (record.caseId !== binding.caseId || record.tradeId !== binding.tradeId || record.termsHash !== expected.termsHash) return stop('BINDING_MISMATCH');
          scope.authorize('submit-evidence', round, actor, null);
          const body = bytes(artifact, 1048576);
          const byteLength = nativeReflectApply(nativeTypedByteLength, body, []) as number;
          let mark: string;
          try {
            const prior = nativeReflectApply(nativeMapGet, records, [record.evidenceId]) as RecEntry | undefined;
            if (!prior) {
              let actorCount = 0;
              nativeReflectApply(nativeMapForEach, records, [(r: RecEntry) => { if (r.actor === actor) actorCount++; }]);
              if (total + byteLength > 8388608 || actorCount >= 32) return stop('LIMIT_EXCEEDED');
            }
            mark = fingerprint(body);
            scope.invoke(window);
            if (prior) {
              if (prior.actor !== actor || !same(prior.record, record) || prior.bytes !== byteLength || prior.fingerprint !== mark) return stop('CONFLICT');
              return view();
            }
            nativeReflectApply(nativeMapSet, records, [record.evidenceId, { actor, record, bytes: byteLength, fingerprint: mark }]);
            total += byteLength;
            return view();
          } finally { nativeReflectApply(nativeUint8Fill, body, [0]); }
        });
      },
      recordResponse(actorInput: unknown, evidenceIdInput: unknown, responseHashInput: unknown, input: unknown) {
        return scope.run(() => {
          const actor = party(actorInput), evidenceId = hex32(evidenceIdInput), responseHash = hex32(responseHashInput); window();
          if (!nativeReflectApply(nativeMapHas, records, [evidenceId])) return stop('INVALID_INPUT');
          scope.authorize('respond-evidence', round, actor, null);
          const body = bytes(input, 4096);
          const byteLength = nativeReflectApply(nativeTypedByteLength, body, []) as number;
          try {
            const mark = fingerprint(body);
            const prior = nativeReflectApply(nativeMapGet, responses, [evidenceId]) as RespEntry | undefined;
            scope.invoke(window);
            if (prior) {
              if (prior.actor !== actor || prior.responseHash !== responseHash || prior.bytes !== byteLength || prior.fingerprint !== mark) return stop('CONFLICT');
              return view();
            }
            nativeReflectApply(nativeMapSet, responses, [evidenceId, nativeFreeze({ actor, responseHash, bytes: byteLength, fingerprint: mark })]);
            return view();
          } finally { nativeReflectApply(nativeUint8Fill, body, [0]); }
        });
      },
      matrix() { return scope.run(view); },
      close() { scope.dispose(); nativeReflectApply(nativeMapClear, records, []); nativeReflectApply(nativeMapClear, responses, []); total = 0; },
    });
  });
}
