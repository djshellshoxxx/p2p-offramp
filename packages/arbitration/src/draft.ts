/** Bounded partial Fisher-Yates reference. The exact domain/ABI-to-word profile is deliberately not invented. */
import {
  address, array, bindingOf, codeOf, data, defineIndex, diagnostic, hex32, integer, NativeArray, NativeBigInt,
  nativeFreeze, NativeNumber, nativeReflectApply, NativeSet, nativeSetAdd, nativeSetHas, portMethod, result,
  roundOf, scopeFor, stop, uint, type CaseBinding, type DiagnosticOnly, type ReferenceResult, type TrustedReferencePorts,
} from './shared.ts';
import { scheduleOf } from './clock.ts';
export const MAX_POOL = 4096, MAX_DRAW_ATTEMPTS = 256, MAX_DRAW_STEPS = 64;
export interface DraftWordRequest { readonly binding: CaseBinding; readonly round: 0 | 1; readonly poolRoot: string; readonly seed: string; readonly counter: bigint; }
export interface DraftSnapshot extends Omit<DraftWordRequest, 'counter'> { readonly pool: readonly string[]; readonly excluded: readonly string[]; }
export interface DraftPorts extends TrustedReferencePorts {
  readonly validateSnapshot: (snapshot: DraftSnapshot) => boolean;
  /** Trusted deterministic uint256 words only, never a JSON randomness/provider/proof claim. */
  readonly drawWord: (request: DraftWordRequest) => bigint;
  readonly bondAvailable: (binding: CaseBinding, round: 0 | 1, jurorId: string) => boolean;
}
export interface DraftOptions { readonly binding: CaseBinding; readonly openedAt: bigint; readonly round: 0 | 1; readonly poolRoot: string;
  readonly seed: string; readonly pool: readonly string[]; readonly excluded: readonly string[]; readonly ports: DraftPorts; }
export interface DraftView extends DiagnosticOnly { readonly binding: CaseBinding; readonly round: 0 | 1; readonly targetSeats: 5 | 9;
  readonly status: 'drawing' | 'offered' | 'formed' | 'inconclusive'; readonly attempts: number; readonly cursor: number;
  readonly candidates: readonly string[]; readonly accepted: readonly string[]; readonly seated: readonly string[]; readonly reason: string | null; }
export interface DraftModel {
  process(maxSteps: number): ReferenceResult<DraftView>;
  acceptSeat(actor: string, jurorId: string): ReferenceResult<DraftView>;
  closeAcceptance(): ReferenceResult<DraftView>;
  inspect(): ReferenceResult<DraftView>;
  dispose(): void;
}
function sliceStrings(source: readonly string[], count: number): string[] {
  const out = new NativeArray<string>(count);
  for (let i = 0; i < count; i++) defineIndex(out, i, source[i]!);
  return out;
}
export function createDraftModel(input: DraftOptions): ReferenceResult<DraftModel> {
  return result(() => {
    const raw = data(input, ['binding', 'openedAt', 'round', 'poolRoot', 'seed', 'pool', 'excluded', 'ports']), binding = bindingOf(raw.binding), round = roundOf(raw.round);
    const clock = round === 0 ? scheduleOf(raw.openedAt).initial : scheduleOf(raw.openedAt).appeal;
    const rawPool = array(raw.pool, MAX_POOL), rawExcluded = array(raw.excluded, 5);
    const pool = new NativeArray<string>(rawPool.length);
    const poolSet = new NativeSet<string>();
    for (let i = 0; i < rawPool.length; i++) {
      const id = hex32(rawPool[i]);
      if (nativeReflectApply(nativeSetHas, poolSet, [id])) return stop();
      nativeReflectApply(nativeSetAdd, poolSet, [id]);
      defineIndex(pool, i, id);
    }
    const excluded = new NativeArray<string>(rawExcluded.length);
    const excludedSet = new NativeSet<string>();
    for (let i = 0; i < rawExcluded.length; i++) {
      const id = hex32(rawExcluded[i]);
      if (nativeReflectApply(nativeSetHas, excludedSet, [id]) || nativeReflectApply(nativeSetHas, poolSet, [id])) return stop();
      nativeReflectApply(nativeSetAdd, excludedSet, [id]);
      defineIndex(excluded, i, id);
    }
    if (round === 0 && excluded.length !== 0) return stop();
    const poolRoot = hex32(raw.poolRoot), seed = hex32(raw.seed);
    const ports = raw.ports as DraftPorts;
    if (typeof ports !== 'object' || ports === null) return stop();
    const validateFn = portMethod(ports, 'validateSnapshot'), drawWordFn = portMethod(ports, 'drawWord'), bondAvailableFn = portMethod(ports, 'bondAvailable');
    const scope = scopeFor(binding, ports), targetSeats = round === 0 ? 5 : 9;
    const snapshot = nativeFreeze({ binding, round, poolRoot, seed, pool: nativeFreeze(sliceStrings(pool, pool.length)), excluded: nativeFreeze(sliceStrings(excluded, excluded.length)) });
    const validated = scope.run(() => scope.invoke(() => nativeReflectApply(validateFn, ports, [snapshot])));
    if (!validated.ok) return stop(validated.error.code);
    if (validated.value !== true) return stop('BINDING_MISMATCH');
    let status: DraftView['status'] = pool.length < 3 * targetSeats ? 'inconclusive' : 'drawing';
    let reason: string | null = status === 'inconclusive' ? 'insufficient-pool' : null;
    let cursor = 0, attempts = 0;
    const accepted = new NativeSet<string>();
    let seated: readonly string[] = nativeFreeze(new NativeArray<string>(0));
    const acceptedOrdered = (): string[] => {
      const out = new NativeArray<string>();
      let idx = 0;
      for (let i = 0; i < cursor; i++) {
        const id = pool[i]!;
        if (nativeReflectApply(nativeSetHas, accepted, [id])) defineIndex(out, idx++, id);
      }
      return out;
    };
    const view = (): DraftView => diagnostic({
      binding, round, targetSeats, status, attempts, cursor,
      candidates: nativeFreeze(sliceStrings(pool, cursor)),
      accepted: nativeFreeze(acceptedOrdered()), seated, reason,
    });
    return nativeFreeze({
      process(maxSteps) { return scope.run(() => {
        const steps = integer(maxSteps, MAX_DRAW_STEPS); if (steps === 0) return stop();
        if (status !== 'drawing') return view();
        const now = scope.now();
        if (now < clock.startsAt) return stop('WRONG_PHASE');
        if (now >= clock.acceptanceEnd) { status = 'inconclusive'; reason = 'draft-expired'; return view(); }
        const range = 1n << 256n;
        for (let step = 0; step < steps && cursor < 3 * targetSeats; step++) {
          if (attempts >= MAX_DRAW_ATTEMPTS) { status = 'inconclusive'; reason = 'rejection-limit'; break; }
          const request = nativeFreeze({ binding, round, poolRoot, seed, counter: NativeBigInt(attempts) }); let draw: bigint;
          try { draw = uint(scope.invoke(() => nativeReflectApply(drawWordFn, ports, [request]))); }
          catch (err) { if (codeOf(err) === 'CANCELLED') throw err; status = 'inconclusive'; reason = 'word-unavailable'; break; }
          attempts++; const remaining = NativeBigInt(pool.length - cursor), limit = range - range % remaining;
          if (draw >= limit) continue;
          const selected = cursor + NativeNumber(draw % remaining), prior = pool[cursor]!;
          defineIndex(pool, cursor, pool[selected]!); defineIndex(pool, selected, prior); cursor++;
        }
        if (cursor === 3 * targetSeats) status = 'offered'; else if (attempts >= MAX_DRAW_ATTEMPTS) { status = 'inconclusive'; reason = 'rejection-limit'; }
        return view();
      }); },
      acceptSeat(actorInput, jurorInput) { return scope.run(() => {
        const actor = address(actorInput), jurorId = hex32(jurorInput), now = scope.now();
        if (status !== 'offered' || now < clock.randomnessEnd || now >= clock.acceptanceEnd) return stop('WRONG_PHASE');
        let offered = false;
        for (let i = 0; i < cursor; i++) if (pool[i] === jurorId) { offered = true; break; }
        if (!offered) return stop('NOT_SEATED');
        scope.authorize('accept-seat', round, actor, jurorId);
        if (nativeReflectApply(nativeSetHas, accepted, [jurorId])) return stop('ALREADY_ACCEPTED');
        if (scope.invoke(() => nativeReflectApply(bondAvailableFn, ports, [binding, round, jurorId])) !== true) return stop('BOND_UNAVAILABLE');
        nativeReflectApply(nativeSetAdd, accepted, [jurorId]); return view();
      }); },
      closeAcceptance() { return scope.run(() => {
        if (status === 'formed' || status === 'inconclusive') return view(); if (scope.now() < clock.acceptanceEnd) return stop('WRONG_PHASE');
        const ordered = acceptedOrdered();
        if (status !== 'offered' || ordered.length < targetSeats) { status = 'inconclusive'; reason = 'insufficient-accepts'; }
        else { seated = nativeFreeze(sliceStrings(ordered, targetSeats)); status = 'formed'; }
        return view();
      }); },
      inspect() { return scope.run(view); }, dispose: scope.dispose,
    } satisfies DraftModel);
  });
}
