import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { transformWithOxc } from 'vite';
import { makeTerms } from '../../../packages/chain-solana/test/support.mjs';
import { LOCAL_RESTORE_UNCERTAIN, localRestoreRefusal } from '../src/ui/local-restore-outcome.ts';

const source = await readFile(new URL('../src/solana-localnet/SolanaLocalnetRoot.tsx', import.meta.url), 'utf8');
const body = source.slice(source.indexOf('function download')).replace('export function SolanaLocalnetRoot', 'function SolanaLocalnetRoot');
const emitted = (await transformWithOxc(body, 'SolanaLocalnetRoot.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } })).code;
// The display helpers live inside the executed region, so tests read the shipped code, not a copy of it.
const regionContext = {};
runInNewContext(`${emitted}
globalThis.H = { FAILURES, MAY_BE_SENT_CODES, JOURNAL_RECORD_LIMIT, REVIEW_SECONDS, IDLE_MINUTES, SESSION_LOCK_NOTE, AUTO_LOCK_NOTICE,
  REVIEW_EXPIRED_NOTICE, describeFailure, reviewSecondsLeft, reviewCountdown, utc, span, deadlineNotes, exitNote, localBlock };`, regionContext);
const helpers = regionContext.H;
const PROFILE = 'a'.repeat(32), TRADE = 'b'.repeat(64), PUBLIC_JSON = '{"format":"ordinary-public-recovery-fixture"}\n';
const terms = makeTerms(), proposalText = JSON.stringify({ format: 'p2p-offramp/solana-local-funding-proposal/v1', terms });
const proposalView = { manualRiskAcknowledged: true, id: 'd'.repeat(32), binding: { chain: 'solana', networkId: 'local', deploymentId: 'original', tradeId: TRADE }, terms, escrow: 'original-escrow', restored: true, bindingStatus: 'configuration-mismatch', recoveryRetained: true, escrowConflict: true, state: 'unverified', chainTimeSeconds: null, walletConnected: false, intents: [] };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const nodes = (node, predicate) => Array.isArray(node) ? node.flatMap(child => nodes(child, predicate)) :
  !node || typeof node !== 'object' ? [] : [...(predicate(node) ? [node] : []), ...nodes(node.props?.children, predicate)];
const words = node => Array.isArray(node) ? node.map(words).join('') : typeof node === 'string' ? node : node?.props ? words(node.props.children) : '';

// Maintained TSX handlers with controlled client results; real controller/schema coverage is separate.
// This does not claim native browser, Worker, chain or download-manager execution.
async function mounted(t, initialProposal = {}, options = {}) {
  const states = [], refs = [], effects = [], calls = [], downloads = [], blobs = [], timers = [], cleared = [];
  // Date.now() is the only clock the Root reads while rendering; tests move it explicitly.
  const clock = { at: options.now ?? null };
  class ClockDate extends Date {
    static now() { return clock.at ?? super.now(); }
    constructor(...args) { if (args.length === 0 && clock.at !== null) super(clock.at); else super(...args); }
  }
  let forced = null;
  let stateAt = 0, refAt = 0, effectAt = 0, live = true, listener, held, disposals = 0;
  let snapshot = { version: 1, phase: 'ready', profileIds: [PROFILE], profileId: PROFILE, wallet: null, review: null, error: null, proposals: [{ ...proposalView, bindingStatus: 'available', recoveryRetained: false, escrowConflict: false, state: 'absent', walletConnected: true, ...initialProposal }], tradeCapacity: { used: 1, limit: 8 },
    trades: [{ id: TRADE, manualRiskAcknowledged: true, role: 'seller', seller: 'public-seller', buyer: 'public-buyer', amountBaseUnits: '100',
      deadlineSeconds: '2000', escrow: 'public-escrow', state: 'funded', paidOut: false, chainTimeSeconds: '1000',
      restored: false, intents: [], payoutBlockedBy: [], rentTopUpLamports: null, canRelease: false, canRefund: false, canPayout: false, ...options.trade }] };
  if (options.snapshot) snapshot = { ...snapshot, ...options.snapshot };
  const created = [];
  const client = { exportOnly: options.exportOnly === true, watchOnly: options.watchOnly === true, snapshot: () => snapshot, subscribe(fn) { listener = fn; fn(snapshot); return () => {}; }, dispose() { disposals++; },
    async request(command) {
      calls.push(command);
      if (forced) { const next = forced; forced = null; return next(); }
      if (['funding.proposal.import', 'funding.prepare', 'funding.wallet.connect'].includes(command.type) && held) return held.promise;
      if (command.type === 'profile.lock') { snapshot = { ...snapshot, phase: 'locked', profileId: null, trades: [], proposals: [], tradeCapacity: { used: 0, limit: 8 } }; listener(snapshot); }
      return { ok: true, snapshot };
    } };
  const document = Object.assign(new EventTarget(), { hidden: false, createElement() { return { click() {
    downloads.push({ filename: this.download, href: this.href, blob: blobs.at(-1) });
  } }; } });
  const context = {
    useState(initial) { const at = stateAt++; if (!(at in states)) states[at] = initial; return [states[at], value => {
      if (live) states[at] = typeof value === 'function' ? value(states[at]) : value;
    }]; },
    useRef(initial) { const at = refAt++; return refs[at] ??= { current: initial }; },
    // Like React: an effect with dependencies runs again, after its cleanup, only when one of them changed.
    useEffect(callback, deps) {
      const at = effectAt++, previous = effects[at];
      if (previous && deps && previous.deps && (deps.length !== previous.deps.length || deps.some((d, i) => !Object.is(d, previous.deps[i])))) {
        previous.stop?.(); effects[at] = { callback, deps };
      } else effects[at] ??= { callback, deps };
    },
    LOCAL_RESTORE_UNCERTAIN, localRestoreRefusal,
    MAX_BACKUP_BYTES: 64 * 1024 * 1024, Uint8Array, TextEncoder, Blob, document,
    URL: { createObjectURL(blob) { blobs.push(blob); return 'blob:ordinary-recovery-test'; }, revokeObjectURL() {} }, setTimeout() {},
    Date: ClockDate, setInterval(fn, ms) { timers.push({ fn, ms }); return timers.length; }, clearInterval(id) { cleared.push(id); },
    SOLANA_LOCALNET_BANNER: 'Local test', __P2P_SOLANA_LOCALNET_CONFIG__: {}, parseSolanaLocalnetConfig: async () => ({}),
    createSolanaRecoveryClient(...args) { created.push(args); return client; },
    discoverSolanaWallets(fn) { fn(options.watchOnly ? [] : [{ id: 1, name: 'Ordinary fixture wallet', wallet: {} }]); return () => {}; },
    useCallback: fn => fn, LocalBackupVerification: 'verify-backup', LockedBackup: 'locked-backup', React: { Fragment: 'fragment' }, jsx: (type, props, ...children) => ({ type, props: { ...props, children } }),
  };
  runInNewContext(`${emitted}\nglobalThis.Root = SolanaLocalnetRoot;`, context);
  const render = () => {
    stateAt = refAt = effectAt = 0; const root = context.Root();
    for (const effect of effects) if (!effect.ran) { effect.ran = true; effect.stop = effect.callback(); }
    return root;
  };
  const button = label => { const node = nodes(render(), n => n.type === 'button' && words(n) === label)[0]; assert.ok(node); return node; };
  const unmount = () => { if (live) { for (const effect of effects) effect.stop?.(); live = false; } };
  t.after(unmount); render();
  if (options.watchOnly) button('Open watch-only without a wallet').props.onClick();
  else if (options.exportOnly) button('Export a locked backup without a wallet').props.onClick();
  else {
    nodes(render(), n => n.type === 'select' && n.props.id === 'solana-wallet-choice')[0].props.onChange({ target: { value: '1' } });
    button('Use selected wallet').props.onClick();
  }
  await turn();
  const input = () => { const node = nodes(render(), n => n.type === 'textarea' && n.props.id === 'solana-funding-proposal-json')[0]; assert.ok(node); return node; };
  const fill = () => input().props.onChange({ target: { value: proposalText } });
  return { render, button, input, fill, calls, created, downloads, unmount,
    disposals: () => disposals, timers, cleared,
    /** Replace the snapshot the way a Worker broadcast would, and notify the document client's subscriber. */
    emit(fields) { snapshot = { ...snapshot, ...fields }; listener(snapshot); },
    snapshot: () => snapshot,
    setNow(ms) { clock.at = ms; },
    /** The next request settles as a refusal with this code, carrying the current snapshot. */
    failNext(code) { forced = () => ({ ok: false, code, snapshot }); },
    changeTrade(fields) { snapshot = { ...snapshot, trades: [{ ...snapshot.trades[0], ...fields }] }; listener(snapshot); },
    changeProposal(fields) { snapshot = { ...snapshot, proposals: [{ ...snapshot.proposals[0], ...fields }] }; listener(snapshot); },
    hold() { held = deferred(); return { finish() { held.resolve({ ok: true, snapshot }); }, fail() { held.resolve({ ok: false, snapshot, code: 'RETIRED_FUNDING_RESULT' }); } }; },
    start() { held = deferred(); const original = snapshot; fill(); const handler = button('Save seller funding proposal').props.onClick; handler();
      return { repeat: handler, finish() { held.resolve({ ok: true, snapshot: original,  }); },
        fail() { held.resolve({ ok: false, snapshot: original, code: 'STALE_PROPOSAL_FIXTURE' }); } };
    },
    replaceProfile() { snapshot = { ...snapshot, profileId: 'c'.repeat(32), proposals: [], tradeCapacity: { used: 0, limit: 8 } }; listener(snapshot); },
    hide() { document.hidden = true; document.dispatchEvent(new Event('visibilitychange')); },
  };
}


export { mounted, nodes, words, proposalView, helpers, PROFILE, TRADE };
