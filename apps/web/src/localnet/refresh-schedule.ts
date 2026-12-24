/**
 * Visible-tab chain refresh for the localnet screen.
 *
 * Chain state changes in this app only on explicit commands (connect, refresh, after an action), and a trade card is stale
 * after 60 s, so a buyer waiting for seller funding had to press "Refresh chain and messages" again and again. While the tab
 * is visible this repeats exactly that one command on a timer. It is the same read-only `refresh` the button sends: it
 * reconciles recorded transactions and re-reads the chain and never signs, sends or retries a wallet send. It is not a user
 * action, so the controller does not count it as activity and the 5 minute idle lock still ends the session on time.
 *
 * Pure decision plus a small timer loop so both are unit tested without a browser. No command other than `refresh` is ever
 * run from here: the caller passes in `run`.
 */
import type { LocalnetSnapshot, LocalnetTradeView } from './protocol.ts';

/** Time between automatic refreshes, counted from the end of the previous one. A card goes stale after 60 s, so two ticks fit inside it. */
export const AUTO_REFRESH_MS = 30_000;

/** True while a trade's next step still depends on the chain: not read yet, not funded yet, or funded and not yet settled. */
export function awaitsChain(trade: Pick<LocalnetTradeView, 'chainState'>): boolean {
  const state = trade.chainState as LocalnetTradeView['chainState'] | undefined;
  return state === undefined || state === null || state === 'absent' || state === 'funded';
}

export interface RefreshContext {
  /** `document.visibilityState === 'visible'`. A hidden tab locks the profile, so this is a second guard. */
  readonly visible: boolean;
  /** A command from this screen is in flight. An automatic refresh never queues behind or races it. */
  readonly pending: boolean;
  /** The person is typing in a field. The refresh disables the form while it runs, which would drop focus mid-word. */
  readonly editing: boolean;
}

/** Whether one automatic refresh is due right now, judged on the latest snapshot. Fails closed on anything missing. */
export function shouldAutoRefresh(snapshot: Pick<LocalnetSnapshot, 'phase' | 'profileId' | 'wallet' | 'review' | 'trades'> | null | undefined,
  context: RefreshContext): boolean {
  if (!snapshot || !context.visible || context.pending || context.editing) return false;
  if (snapshot.phase !== 'ready' || snapshot.profileId === null || snapshot.wallet === null || snapshot.review !== null) return false;
  return snapshot.trades.some(awaitsChain);
}

const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'range', 'color', 'image']);
/** True for a focused control that takes typed text or an open choice. Plain buttons, checkboxes and the page itself are not. */
export function isEditingField(element: { readonly tagName?: string; readonly type?: string; readonly isContentEditable?: boolean } | null | undefined): boolean {
  if (!element) return false;
  if (element.isContentEditable === true) return true;
  const tag = typeof element.tagName === 'string' ? element.tagName.toUpperCase() : '';
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return tag === 'INPUT' && !NON_TEXT_INPUTS.has(String(element.type ?? 'text').toLowerCase());
}

export interface RefreshTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
const BROWSER_TIMERS: RefreshTimers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

/**
 * Starts the loop and returns its cancel function. Each tick asks `due()` on fresh state and only then runs `run()`. The next
 * tick is armed after `run()` settles, so refreshes never overlap or pile up behind a slow chain read. A throwing `run` is
 * swallowed here: the caller reports its own failures. After cancel nothing runs again, even if a refresh is still settling.
 */
export function scheduleAutoRefresh(options: { readonly due: () => boolean; readonly run: () => Promise<unknown>;
  readonly intervalMs?: number; readonly timers?: RefreshTimers }): () => void {
  const intervalMs = options.intervalMs ?? AUTO_REFRESH_MS, timers = options.timers ?? BROWSER_TIMERS;
  let handle: unknown, stopped = false;
  const arm = () => { handle = timers.setTimeout(tick, intervalMs); };
  const tick = () => {
    if (stopped) return;
    let due = false;
    try { due = options.due(); } catch { due = false; }
    if (!due) { arm(); return; }
    void Promise.resolve().then(options.run).catch(() => undefined).finally(() => { if (!stopped) arm(); });
  };
  arm();
  return () => { stopped = true; timers.clearTimeout(handle); };
}
