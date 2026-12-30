/** N=5/9 fixed quorum reference and local commit/reveal simulation. No RPC, signatures or native vote authority. */
import { keccak_256 } from '@noble/hashes/sha3.js';
import {
  address, array, assertHashIntrinsics, bindingOf, choiceOf, data, defineIndex, diagnostic, HEX_CHARS, hex32,
  NativeArray, nativeCharCodeAt, nativeFreeze, NativeNumber, nativeReflectApply, NativeSet, nativeSetAdd,
  nativeSetHas, NativeUint8Array, nativeUint8Fill, result, roundOf, scopeFor, stop, verifyDigest32,
  type CaseBinding, type DiagnosticOnly, type ReferenceResult, type TrustedReferencePorts,
} from './shared.ts';
import { scheduleOf } from './clock.ts';
import { VOTE_TYPEHASH } from './vote.ts';
export type RoundOutcome = 'seller' | 'buyer' | 'inconclusive';
export interface TallyProjection extends DiagnosticOnly { readonly round: 0 | 1; readonly panelSize: 5 | 9; readonly quorum: 4 | 6;
  readonly seller: number; readonly buyer: number; readonly abstain: number; readonly missing: number; readonly result: RoundOutcome; readonly closed: boolean; }
function hexNibble(code: number): number { return code >= 48 && code <= 57 ? code - 48 : code - 87; }
function writeHex(buf: Uint8Array, offset: number, hex: string): void {
  const bytes = (hex.length - 2) >> 1;
  for (let i = 0; i < bytes; i++) {
    const hi = hexNibble(nativeReflectApply(nativeCharCodeAt, hex, [2 + i * 2]) as number);
    const lo = hexNibble(nativeReflectApply(nativeCharCodeAt, hex, [3 + i * 2]) as number);
    buf[offset + i] = (hi << 4) | lo;
  }
}
function writeU256(buf: Uint8Array, offset: number, value: bigint): void {
  let v = value;
  for (let i = 31; i >= 0; i--) { buf[offset + i] = NativeNumber(v & 0xffn); v >>= 8n; }
}
const TYPEHASH_BYTES = new NativeUint8Array(32);
writeHex(TYPEHASH_BYTES, 0, VOTE_TYPEHASH);
function voteDigest(binding: CaseBinding, round: 0 | 1, jurorId: string, evidenceRoot: string, choice: 0 | 1 | 2, salt: string): string {
  assertHashIntrinsics();
  const buf = new NativeUint8Array(320);
  let digest: Uint8Array | null = null;
  try {
    for (let i = 0; i < 32; i++) buf[i] = TYPEHASH_BYTES[i]!;
    writeU256(buf, 32, binding.chainId);
    writeHex(buf, 76, binding.tribunal);
    writeHex(buf, 96, binding.policyHash);
    writeHex(buf, 128, binding.caseId);
    buf[191] = round;
    writeHex(buf, 192, jurorId);
    writeHex(buf, 224, evidenceRoot);
    buf[287] = choice;
    writeHex(buf, 288, salt);
    digest = verifyDigest32(keccak_256(buf));
    let out = '0x';
    for (let i = 0; i < 32; i++) { const b = digest[i]!; out += HEX_CHARS[b >> 4]! + HEX_CHARS[b & 15]!; }
    return out;
  } finally {
    nativeReflectApply(nativeUint8Fill, buf, [0]);
    if (digest) nativeReflectApply(nativeUint8Fill, digest, [0]);
  }
}
function tally(round: 0 | 1, votes: readonly unknown[], closed: boolean): TallyProjection {
  const panelSize = round === 0 ? 5 : 9, quorum = round === 0 ? 4 : 6, directional = round === 0 ? 3 : 5;
  if (votes.length !== panelSize) return stop();
  let seller = 0, buyer = 0, abstain = 0, missing = 0;
  for (let i = 0; i < votes.length; i++) {
    const vote = votes[i];
    if (vote === null) missing++;
    else { const choice = choiceOf(vote); if (choice === 0) seller++; else if (choice === 1) buyer++; else abstain++; }
  }
  const participating = seller + buyer + abstain;
  const outcome = participating >= quorum ? seller >= directional ? 'seller' : buyer >= directional ? 'buyer' : 'inconclusive' : 'inconclusive';
  return diagnostic({ round, panelSize, quorum, seller, buyer, abstain, missing, result: outcome, closed });
}
export const calculateTally = (round: unknown, votes: unknown): ReferenceResult<TallyProjection> => result(() => tally(roundOf(round), array(votes, 9), false));
export interface PanelSeat { readonly jurorId: string; readonly votingAddress: string; readonly operatorGroup: string; }
interface Seat extends PanelSeat { commitment: string | null; revealed: 0 | 1 | 2 | null; }
export interface RoundModelOptions { readonly binding: CaseBinding; readonly openedAt: bigint; readonly round: 0 | 1;
  readonly panel: readonly PanelSeat[]; readonly evidenceRoot: string; readonly ports: TrustedReferencePorts; }
export interface RoundView extends DiagnosticOnly { readonly binding: CaseBinding; readonly round: 0 | 1; readonly evidenceRoot: string;
  readonly committed: number; readonly revealed: number; readonly closedTally: TallyProjection | null; }
export interface RoundModel {
  commit(actor: string, jurorId: string, commitment: string): ReferenceResult<RoundView>;
  reveal(actor: string, jurorId: string, choice: number, salt: string): ReferenceResult<RoundView>;
  close(): ReferenceResult<TallyProjection>;
  inspect(): ReferenceResult<RoundView>;
  dispose(): void;
}
export function createRoundModel(input: RoundModelOptions): ReferenceResult<RoundModel> {
  return result(() => {
    const raw = data(input, ['binding', 'openedAt', 'round', 'panel', 'evidenceRoot', 'ports']), binding = bindingOf(raw.binding), round = roundOf(raw.round);
    const clock = round === 0 ? scheduleOf(raw.openedAt).initial : scheduleOf(raw.openedAt).appeal, evidenceRoot = hex32(raw.evidenceRoot);
    const rawPanel = array(raw.panel, 9);
    const expectedSeats = round === 0 ? 5 : 9;
    const seats = new NativeArray<Seat>(rawPanel.length);
    const seenJurors = new NativeSet<string>(), seenAddresses = new NativeSet<string>(), seenGroups = new NativeSet<string>();
    for (let i = 0; i < rawPanel.length; i++) {
      const row = data(rawPanel[i], ['jurorId', 'votingAddress', 'operatorGroup']);
      const jurorId = hex32(row.jurorId), votingAddress = address(row.votingAddress), operatorGroup = hex32(row.operatorGroup);
      if (nativeReflectApply(nativeSetHas, seenJurors, [jurorId]) || nativeReflectApply(nativeSetHas, seenAddresses, [votingAddress]) || nativeReflectApply(nativeSetHas, seenGroups, [operatorGroup])) return stop();
      nativeReflectApply(nativeSetAdd, seenJurors, [jurorId]);
      nativeReflectApply(nativeSetAdd, seenAddresses, [votingAddress]);
      nativeReflectApply(nativeSetAdd, seenGroups, [operatorGroup]);
      defineIndex(seats, i, { jurorId, votingAddress, operatorGroup, commitment: null, revealed: null });
    }
    if (seats.length !== expectedSeats) return stop();
    const scope = scopeFor(binding, raw.ports as TrustedReferencePorts); let closed: TallyProjection | null = null;
    const view = (): RoundView => {
      let committed = 0, revealed = 0;
      for (let i = 0; i < seats.length; i++) {
        if (seats[i]!.commitment !== null) committed++;
        if (seats[i]!.revealed !== null) revealed++;
      }
      return diagnostic({ binding, round, evidenceRoot, committed, revealed, closedTally: closed });
    };
    function seatFor(actorInput: unknown, jurorInput: unknown): { actor: string; seat: Seat } {
      const actor = address(actorInput), jurorId = hex32(jurorInput);
      let seat: Seat | undefined;
      for (let i = 0; i < seats.length; i++) if (seats[i]!.jurorId === jurorId) { seat = seats[i]; break; }
      if (!seat || seat.votingAddress !== actor) return stop('NOT_SEATED'); return { actor, seat };
    }
    return nativeFreeze({
      commit(actorInput, jurorInput, input) { return scope.run(() => {
        const commitment = hex32(input), { actor, seat } = seatFor(actorInput, jurorInput), now = scope.now();
        if (closed || now < clock.commitStart || now >= clock.commitEnd) return stop('WRONG_PHASE');
        scope.authorize('commit', round, actor, seat.jurorId);
        if (seat.commitment !== null) return stop('ALREADY_COMMITTED'); seat.commitment = commitment; return view();
      }); },
      reveal(actorInput, jurorInput, choiceInput, saltInput) { return scope.run(() => {
        const choice = choiceOf(choiceInput), salt = hex32(saltInput), { actor, seat } = seatFor(actorInput, jurorInput), now = scope.now();
        if (closed || now < clock.commitEnd || now >= clock.revealEnd) return stop('WRONG_PHASE');
        scope.authorize('reveal', round, actor, seat.jurorId);
        if (seat.revealed !== null) return stop('ALREADY_REVEALED');
        if (seat.commitment === null || voteDigest(binding, round, seat.jurorId, evidenceRoot, choice, salt) !== seat.commitment) return stop('INVALID_PREIMAGE');
        seat.revealed = choice; return view();
      }); },
      close() { return scope.run(() => {
        if (closed) return closed; if (scope.now() < clock.revealEnd) return stop('WRONG_PHASE');
        const revealedVotes = new NativeArray<0 | 1 | 2 | null>(seats.length);
        for (let i = 0; i < seats.length; i++) defineIndex(revealedVotes, i, seats[i]!.revealed);
        closed = tally(round, revealedVotes, true); return closed;
      }); },
      inspect() { return scope.run(view); }, dispose: scope.dispose,
    } satisfies RoundModel);
  });
}
