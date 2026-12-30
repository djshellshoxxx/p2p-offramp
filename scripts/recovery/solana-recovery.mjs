/**
 * Independent Solana escrow recovery. Read-only: it holds no key, signs nothing, sends nothing and replays no journal.
 * The document fixes what to look for, the finalized reader checks the chain against it, and the client's own planner
 * builds the unsigned message. Encoding, address derivation, account parsing and eligibility are not reimplemented here.
 */
import { lifecycleSemantics, parseStrictJsonBytes } from '../../packages/schemas/index.ts';
import { failureCode, canonicalKey, decimalU64, hex } from '../../packages/chain-solana/src/codec.ts';
import { associatedTokenAddress, ATA_PROGRAM_ID, SPL_PROGRAM_ID, SYSTEM_PROGRAM_ID } from '../../packages/chain-solana/src/address.ts';
import { decompileInstructions, encodeBase64, parseLegacyMessage } from '../../packages/chain-solana/src/message.ts';
import { readNativeRecipient, readTrustedSnapshot, verifyPlanMessage } from '../../packages/chain-solana/src/plan.ts';
import { DEFAULT_FUNDING_SUBMIT_MARGIN_SECONDS, DEFAULT_RELEASE_MARGIN_SECONDS } from '../../packages/chain-solana/src/policy.ts';
import { payoutRegressed, SolanaChainReader } from '../../packages/chain-solana/src/reader.ts';
import { bindRecoveryTrade, buildRecoveryMessage, parseRecoveryDocument, recoveryBinding, recoveryExits, recoveryRegistry,
  SOLANA_RECOVERY_FORMAT } from '../../packages/chain-solana/src/recovery.ts';
import { anchorBlockhash } from '../../packages/chain-solana/src/submit.ts';
import { rpcClient } from '../sepolia/lib.mjs';

/** The app's own import bound for this document. */
export const MAX_SOLANA_DOCUMENT_BYTES = 16 * 1024;
export const SOLANA_EXITS = Object.freeze(['release', 'refund', 'payout']);
/** Finalized and confirmed snapshots (5 each), the recipient (5) and the blockhash anchor (3), with two spare. */
const MAX_READS = 20, OPERATION_MS = 10_000, SESSION_MS = 30_000;
const READ_METHODS = new Set(['getGenesisHash', 'getMultipleAccounts', 'getBlock', 'getLatestBlockhash']);
/** The client's own margins. A release this close to the deadline could land after it. */
const MARGINS = Object.freeze({ submitMarginSeconds: DEFAULT_FUNDING_SUBMIT_MARGIN_SECONDS, releaseMarginSeconds: DEFAULT_RELEASE_MARGIN_SECONDS });
/** Mainnet-beta (docs.anza.xyz/clusters/available). Recovery grants no mainnet use, whatever a document calls the network. */
const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const failures = new WeakMap();

export class SolanaRecoveryError extends Error {
  constructor(code, reason = null, detail = {}) {
    super('Solana recovery refused.'); this.code = code;
    failures.set(this, Object.freeze({ code, ...(reason === null ? {} : { reason }), ...detail }));
  }
}
/** `reason` and `detail` come from fixed vocabularies and verified chain values, never from provider or file text. */
export const refuseSolanaRecovery = (code, reason, detail) => { throw new SolanaRecoveryError(code, reason, detail); };
export function solanaRecoveryFailure(error) {
  const known = typeof error === 'object' && error !== null ? failures.get(error) : undefined;
  return known ?? Object.freeze({ code: failureCode(error, 'UNAVAILABLE') });
}
const refuse = refuseSolanaRecovery;
const unwrap = result => result.ok ? result.value : refuse(result.error.code);
const input = work => { try { return work(); } catch (error) { return refuse(failureCode(error, 'INVALID_INPUT')); } };
const soft = error => ['UNAVAILABLE', 'TIMEOUT'].includes(solanaRecoveryFailure(error).code);

/** Strict, bounded and self-consistent. Every derived value (terms hash, PDAs, ProgramData address) is recomputed. */
export function parseSolanaRecoveryBytes(bytes) {
  if (bytes.length > MAX_SOLANA_DOCUMENT_BYTES) return refuse('LIMIT_EXCEEDED');
  return checkedDocument(input(() => parseStrictJsonBytes(bytes, MAX_SOLANA_DOCUMENT_BYTES)));
}
function checkedDocument(value) {
  const format = typeof value === 'object' && value !== null ? Object.getOwnPropertyDescriptor(value, 'format')?.value : undefined;
  if (typeof format === 'string' && format !== SOLANA_RECOVERY_FORMAT) return refuse('UNSUPPORTED_VERSION');
  const document = input(() => parseRecoveryDocument(value));
  // The chain cannot contradict native decimals, so a wrong value here would only misstate every displayed amount.
  if (document.asset.kind === 'native' && document.asset.decimals !== 9) return refuse('INTEGRITY_FAILURE');
  if (document.network.environment === 'mainnet' || document.network.genesisHash === MAINNET_GENESIS) return refuse('UNSUPPORTED_PROVIDER', 'mainnet');
  return document;
}

/** The app's journal export carries no terms, so it can only cross-check the document and flag an unresolved transaction. */
function journalHint(document, item) {
  if (item === undefined) return null;
  const expected = recoveryBinding(document), { binding } = item;
  if (binding.chain !== 'solana' || binding.networkId !== expected.networkId || binding.deploymentId !== expected.deploymentId) return refuse('WRONG_CHAIN', 'reference-mismatch');
  if (binding.tradeId !== expected.tradeId) return refuse('CONFLICT', 'reference-mismatch');
  // The export drops the send marker. A label that the lifecycle contract cannot call settled stays unresolved.
  let unresolved = true;
  try {
    unresolved = lifecycleSemantics({ chain: 'solana', state: item.storedState, hasReference: item.chainReference !== null, sendMarker: 'unknown' }).open;
  } catch { /* an unclassified label is unresolved */ }
  return Object.freeze({ authority: 'unverified-offline-reference', action: item.action, storedState: item.storedState,
    signature: item.chainReference, unresolved });
}

function transportFor(rpcUrl) {
  let send;
  // A bad URL is the caller's input. Everything after this point is the endpoint's failure.
  try { send = rpcClient(rpcUrl, { timeoutMs: OPERATION_MS }); } catch { return refuse('INVALID_INPUT', 'rpc-url'); }
  return ({ method, params }) => send(method, params);
}

/** One deadline, a fixed read-only method list and a read budget around every provider call. */
async function recoverySession({ document: raw, rpcUrl, request, reference, expectProgram, signal }, work) {
  const timed = new AbortController(), timer = setTimeout(() => timed.abort(), SESSION_MS);
  const stop = signal ? AbortSignal.any([signal, timed.signal]) : timed.signal;
  let reader, latest, overBudget = false;
  try {
    if (stop.aborted) return refuse('CANCELLED');
    const document = checkedDocument(raw), hint = journalHint(document, reference);
    if (expectProgram !== undefined && input(() => canonicalKey(expectProgram, 'INVALID_INPUT')) !== document.network.programId) {
      return refuse('ASSET_MISMATCH', 'program-not-expected');
    }
    const trade = unwrap(bindRecoveryTrade(document)), registry = recoveryRegistry(document);
    const provider = request ?? transportFor(rpcUrl);
    let reads = 0, sequence = 0;
    const rpcAt = commitment => ({ request: ({ method, params = [] }) => {
      if (!READ_METHODS.has(method)) throw new Error('read only');
      if (++reads > MAX_READS) { overBudget = true; throw new Error('read budget'); }
      const at = params.map(value => typeof value === 'object' && !Array.isArray(value) && value?.commitment ? { ...value, commitment } : value);
      return provider({ method, params: at });
    } });
    const readerAt = commitment => new SolanaChainReader({ rpc: rpcAt(commitment), registry, now: () => 0, timeoutMs: OPERATION_MS });
    reader = readerAt('finalized'); latest = readerAt('confirmed');
    return await work({ document, trade, hint, reader, latest, rpc: rpcAt('finalized'), signal: stop, expectProgram,
      next: () => ({ generation: 0, requestSequence: sequence++, signal: stop }) });
  } catch (error) {
    if (timed.signal.aborted) return refuse('TIMEOUT');
    if (signal?.aborted) return refuse('CANCELLED');
    if (overBudget) return refuse('LIMIT_EXCEEDED');
    const { code, reason, ...detail } = solanaRecoveryFailure(error);
    return refuse(code, reason, detail);
  } finally { clearTimeout(timer); reader?.dispose(); latest?.dispose(); }
}

const stateOf = snapshot => snapshot.escrow?.state ?? 'absent';
const sameState = (a, b) => stateOf(a) === stateOf(b) && (a.escrow?.paidOut ?? false) === (b.escrow?.paidOut ?? false);
/**
 * The same checks at `confirmed`. It only warns or refuses: it is never marked trusted, so the planner cannot use it.
 * An endpoint that cannot answer it must not close an exit that the finalized state allows.
 */
async function readLatest(session, finalized) {
  const { latest, trade, next } = session;
  let snapshot;
  try { snapshot = unwrap(await latest.read(trade.binding, next(), trade.terms)); }
  catch (error) { if (soft(error)) return null; throw error; }
  const before = stateOf(finalized), after = stateOf(snapshot);
  if (payoutRegressed(finalized, snapshot) || before !== after && before !== 'funded' && before !== 'absent' ||
      before === 'funded' && after === 'absent') return refuse('INTEGRITY_FAILURE');
  return snapshot;
}

/** Whether the original recipient could be credited now, with the client's own recipient rules. */
async function recipientBlock(session, snapshot) {
  const { reader, trade, next } = session, role = snapshot.escrow.state === 'released' ? 'buyer' : 'seller';
  try {
    if (trade.terms.assetKind === 'native') return await readNativeRecipient(reader, trade, snapshot, role, next());
    const { pending } = unwrap(await reader.readPayout(trade.binding, next(), trade.terms));
    if (pending === null) return { reason: 'paid-out' };
    return pending.kind === 'blocked' ? { reason: pending.reason, destination: pending.destination } : null;
  } catch (error) {
    if (soft(error)) return { reason: 'recipient-unreadable' };
    throw error;
  }
}

async function observe(session) {
  const { document, trade, reader, next } = session;
  const snapshot = unwrap(await readTrustedSnapshot(reader, trade, next()));
  const latest = await readLatest(session, snapshot);
  const { exits } = unwrap(recoveryExits(document, trade, snapshot, MARGINS)), payout = exits.find(item => item.exit === 'payout');
  const payable = payout.open || payout.reason === 'rent-shortfall';
  return { snapshot, latest, exits, blocked: payable ? await recipientBlock(session, snapshot) : null };
}

const utc = seconds => { const time = Number(seconds) * 1000; return time <= 8.64e15 ? new Date(time).toISOString() : null; };
function decimal(units, decimals) {
  const digits = units.padStart(decimals + 1, '0'), whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, '');
  return decimals > 0 && fraction ? `${whole}.${fraction}` : whole;
}
const amountOf = document => Object.freeze({ baseUnits: document.terms.amountBaseUnits,
  decimal: decimal(document.terms.amountBaseUnits, document.asset.decimals), unit: document.asset.kind === 'native' ? 'SOL' : document.asset.mint });
function view(snapshot) {
  return Object.freeze({ slot: snapshot.live.height, chainTimeSeconds: snapshot.live.timestampSeconds, chainTimeUtc: utc(snapshot.live.timestampSeconds),
    decision: stateOf(snapshot), payout: snapshot.payout });
}
/** Set only by the finalized decision stored in the escrow. */
function recipientOf(document, snapshot) {
  const state = stateOf(snapshot);
  if (state !== 'released' && state !== 'refunded') return null;
  const role = state === 'released' ? 'buyer' : 'seller', address = document.roles[role];
  return Object.freeze({ role, address, destination: document.asset.kind === 'native' ? address : associatedTokenAddress(address, document.asset.mint).address });
}
function exitView(exits, blocked, custody) {
  return Object.freeze(exits.map(item => {
    if (item.exit !== 'payout') return Object.freeze({ action: item.exit, eligible: item.open, reason: item.reason, roles: item.roles });
    const reason = blocked?.reason ?? item.reason, shortfall = custody?.kind === 'native' && item.reason === 'rent-shortfall'
      ? (BigInt(custody.rentExemptMinimum) - BigInt(custody.lamports) + BigInt(custody.principalHeld)).toString() : null;
    return Object.freeze({ action: 'payout', eligible: item.open && blocked === null, reason, roles: item.roles,
      ...(blocked === null ? {} : { recipientBlock: blocked }), ...(shortfall === null ? {} : { escrowRentShortfallLamports: shortfall }) });
  }));
}

function report(session, { snapshot, latest, exits, blocked }) {
  const { document, hint, expectProgram } = session, { network, terms } = document, warnings = [];
  if (expectProgram === undefined) warnings.push('program-pinned-by-document-only');
  if (latest === null) warnings.push('latest-state-unavailable');
  else if (!sameState(snapshot, latest)) warnings.push('newer-unfinalized-state');
  if (hint?.unresolved) warnings.push('earlier-transaction-unresolved');
  return Object.freeze({
    trade: Object.freeze({ ...recoveryBinding(document) }),
    identity: Object.freeze({ environment: network.environment, genesisHash: network.genesisHash, programId: network.programId,
      programDataSha256: snapshot.live.programDataSha256, escrow: document.escrow.address, vault: document.vault?.address ?? null }),
    terms: Object.freeze({ assetKind: terms.assetKind, amount: amountOf(document), seller: terms.seller, buyer: terms.buyer,
      expirySeconds: terms.escrowExpirySeconds, expiryUtc: utc(terms.escrowExpirySeconds) }),
    finalized: view(snapshot), latest: latest === null ? null : Object.freeze({ commitment: 'confirmed', ...view(latest) }),
    originalRecipient: recipientOf(document, snapshot), custody: snapshot.custody, exits: exitView(exits, blocked, snapshot.custody),
    journalHint: hint, warnings: Object.freeze(warnings), releaseEnabled: false,
  });
}

/** Escrow state at finalized and confirmed, and which exits the finalized chain time allows. */
export async function inspectSolanaRecovery(options) {
  return recoverySession(options, async session => Object.freeze({ kind: 'inspect', ...report(session, await observe(session)) }));
}

/** Decoded from the final bytes, not from the plan that produced them. */
function decodeMessage(document, action, bytes) {
  const parsed = parseLegacyMessage(bytes), { roles, asset, network } = document;
  const labels = new Map([[SYSTEM_PROGRAM_ID, 'system-program'], [SPL_PROGRAM_ID, 'spl-token-program'], [ATA_PROGRAM_ID, 'associated-token-program'],
    [network.programId, 'escrow-program'], [document.escrow.address, 'escrow'], [roles.seller, 'seller'], [roles.buyer, 'buyer']]);
  if (document.vault) {
    labels.set(document.vault.address, 'vault').set(asset.mint, 'mint');
    for (const role of ['seller', 'buyer']) labels.set(associatedTokenAddress(roles[role], asset.mint).address, `${role}-token-account`);
  }
  const names = new Map([[SYSTEM_PROGRAM_ID, 'escrow-rent-top-up'], [ATA_PROGRAM_ID, 'create-token-account-if-missing'], [network.programId, action]]);
  return Object.freeze({ feePayer: parsed.accountKeys[0], recentBlockhash: parsed.recentBlockhash,
    requiredSigners: Object.freeze(parsed.accountKeys.slice(0, parsed.header.numRequiredSignatures)),
    instructions: Object.freeze(decompileInstructions(parsed).map(item => Object.freeze({ name: names.get(item.programId), programId: item.programId,
      accounts: Object.freeze(item.accounts.map(meta => Object.freeze({ address: meta.pubkey, label: labels.get(meta.pubkey) ?? null,
        signer: meta.isSigner, writable: meta.isWritable }))), dataHex: hex(item.data) }))) });
}

/** One unsigned message for the user's own wallet. The recipient comes from the finalized escrow state and is never an input. */
export async function planSolanaRecovery(options) {
  const { action, role, expectProgram, maxRentTopUpLamports = '0' } = options;
  if (!SOLANA_EXITS.includes(action) || role !== 'seller' && role !== 'buyer') return refuse('INVALID_INPUT');
  if (action !== 'payout' && role !== 'seller') return refuse('UNAUTHORIZED', 'seller-only');
  // A forged document can agree with itself and with a chain that runs its harmful program, so only the caller can pin it.
  if (expectProgram === undefined) return refuse('INVALID_INPUT', 'expect-program-required');
  input(() => decimalU64(maxRentTopUpLamports));
  return recoverySession(options, async session => {
    const { document, trade, rpc, signal } = session, seen = await observe(session), { snapshot, latest, blocked } = seen;
    if (latest !== null && !sameState(snapshot, latest)) return refuse('CONFLICT', 'newer-unfinalized-state');
    const exit = seen.exits.find(item => item.exit === action);
    if (!exit.open && !(action === 'payout' && exit.reason === 'rent-shortfall')) return refuse('CONFLICT', exit.reason);
    if (action === 'payout' && blocked !== null) {
      const { reason, ...detail } = blocked;
      return refuse(reason === 'recipient-unreadable' ? 'UNAVAILABLE' : 'CONFLICT', reason, detail);
    }
    const anchor = await anchorBlockhash({ rpc, timeoutMs: OPERATION_MS, floors: new Map() }, trade,
      { snapshotSlot: snapshot.live.height, snapshotBlockHeight: snapshot.live.blockHeight }, signal);
    const built = buildRecoveryMessage(document, trade, snapshot, action, role, MARGINS, anchor.blockhash, { maxRentTopUpLamports });
    if (!built.ok) return refuse(built.error.code, built.error.code === 'LIMIT_EXCEEDED' ? 'escrow-rent-top-up-needed' : undefined);
    const { message, plan, unsignedTransaction } = built.value;
    const shape = verifyPlanMessage(trade, action, plan.expectedEscrowState, document.roles[role], message);
    const status = report(session, seen), decided = action === 'payout' ? status.originalRecipient : null;
    return Object.freeze({ kind: 'plan', action, role, ...status,
      effect: Object.freeze(action === 'payout'
        ? { paysOut: true, amount: status.terms.amount, recipient: decided, escrowRentTopUpLamports: shape.rentTopUpLamports }
        : { paysOut: false, decision: action === 'release' ? 'released' : 'refunded', laterPayoutRole: action === 'release' ? 'buyer' : 'seller',
          laterPayoutAddress: document.roles[action === 'release' ? 'buyer' : 'seller'] }),
      unsigned: Object.freeze({ messageBase64: encodeBase64(message), transactionBase64: encodeBase64(unsignedTransaction) }),
      decoded: decodeMessage(document, action, message),
      expires: Object.freeze({ blockhash: anchor.blockhash, observedBlockHeight: String(anchor.lastValidBlockHeight - 150),
        lastValidBlockHeight: String(anchor.lastValidBlockHeight),
        note: 'Usually about a minute. After a send, do not plan again until you have checked the first signature.' }) });
  });
}
