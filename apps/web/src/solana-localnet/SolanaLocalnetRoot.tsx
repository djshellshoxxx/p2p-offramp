import { useCallback, useEffect, useRef, useState } from 'react';
import { MAX_BACKUP_BYTES } from '../../../../packages/schemas/index.ts';
import { SOLANA_LOCALNET_BANNER, parseSolanaLocalnetConfig } from './config.ts';
import { LockedBackup } from '../ui/LockedBackup.tsx';
import { LocalBackupVerification, type Verify } from '../ui/LocalBackupVerification.tsx';
import { LOCAL_RESTORE_UNCERTAIN, localRestoreRefusal } from '../ui/local-restore-outcome.ts';
import { createSolanaRecoveryClient } from './client.ts';
import { discoverSolanaWallets, type DiscoveredSolanaWallet } from './discovery.ts';
import type { ComposedSolanaProposal } from './proposal-composer.ts';
import type { RecoveryAction, SolanaBrowserClient, SolanaCommand, SolanaExitReason, SolanaFundingProposalView, SolanaRebuild, SolanaSnapshot, SolanaTradeView, StoragePersistenceSnapshot } from './protocol.ts';
import './solana-localnet.css';

function download(bytes: Uint8Array, name = 'solana-recovery-encrypted.backup', type = 'application/octet-stream'): void {
  const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type }));
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = name; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
/*
 * Display-only wording for refusals, settlement exits and session limits. Inline English on purpose: this screen is
 * localnet-only and outside the locale catalog. Nothing here grants, gates, retries or sends anything. It sits below
 * `download` because tests run this file from that point with a stub context, so render-time helpers cannot be imports.
 */
// Copy mirrors of controller.ts REVIEW_MS / IDLE_MS and chain-solana MAX_INTENTS_PER_TRADE. solana-ui-copy.test.mjs fails on drift.
const REVIEW_SECONDS = 30, IDLE_MINUTES = 5, JOURNAL_RECORD_LIMIT = 32;
const STORAGE_PERSISTENCE_COPY: Readonly<Record<StoragePersistenceSnapshot['status'], string>> = {
  persisted: 'Browser persistent storage is granted for this origin. Clearing site data or resetting this browser can still remove local profiles; keep an encrypted backup.',
  'not-persisted': 'Browser persistent storage is not granted. This browser can evict local encrypted profiles under storage pressure or inactivity; keep an encrypted backup.',
  unsupported: 'Browser persistent storage is unsupported or unavailable in this browser. Local encrypted profiles can be evicted; keep an encrypted backup.',
  unknown: 'Checking browser persistent storage status... Local encrypted profiles may be evictable; keep an encrypted backup.',
};
type FailureTone = 'unknown-outcome' | 'action' | 'refused';
interface FailureCopy { readonly tone: FailureTone; readonly text: string }
interface Failure { readonly text: string; readonly code: string | null; readonly tone: FailureTone | null }
/** The request that produced the visible refusal. It only chooses wording; it never changes what a code means to the app. */
type FailedCommand = { readonly type: SolanaCommand['type']; readonly target?: string; readonly action?: string } | null;
const said = (tone: FailureTone, text: string): FailureCopy => ({ tone, text });
const MAY_BE_SENT = 'This transaction may already have been sent, and the app could not confirm it either way. Do not repeat it and do not start another one. ' +
  'Refresh finalized state, then read this trade\'s transaction list and your wallet history before doing anything else.';
const UPGRADE_UNCERTAIN = 'The journal upgrade may or may not have been saved. Do not repeat it. Unlock the profile again, then check whether this trade shows journal v2 before doing anything else.';
const FAILURES: Readonly<Record<string, FailureCopy>> = {
  PENDING_TRANSACTION: said('unknown-outcome', 'An earlier transaction for this trade has not settled yet and may already be on the chain. Do not start another one. Refresh finalized state and wait until it shows finalized, failed or dropped.'),
  BROADCAST_UNKNOWN: said('unknown-outcome', MAY_BE_SENT),
  RECOVERY_REQUIRED: said('action', 'Funding for these terms was already seen on the chain, so a recovery document is saved for this trade. Use its Escrow settlement section and refresh finalized state.'),
  REPLACEMENT_REQUIRED: said('action', 'An earlier transaction of this kind was dropped. Only the matching "Review a new ... after this definitive drop" button may replace it. Refresh finalized state and use that button if it is offered.'),
  FUNDED_ESCROW_REQUIRED: said('action', 'Finalized state shows no funded escrow for these terms. Fund it first, or wait until the funding finalizes, then refresh finalized state.'),
  REVIEW_EXPIRED: said('action', `This review expired. Reviews last ${REVIEW_SECONDS} seconds, and nothing was signed, sent or changed. Prepare it again, then confirm before the countdown ends.`),
  WRONG_CHAIN: said('action', 'This wallet, document or saved proposal does not match the local validator this build is set up for (network, program or asset). Nothing was sent. Use a wallet on the local Solana network and a document made for this exact setup.'),
  RPC_UNAVAILABLE: said('action', 'The local validator did not answer. Check that it is running at the configured address, then refresh finalized state.'),
  USER_REJECTED: said('action', 'The wallet declined to sign, so nothing was sent. Prepare a new review only if you still want this transaction.'),
  WALLET_UNAUTHORIZED: said('action', 'The wallet answered with something other than the exact transaction in the review, so the app did not use it. Refresh finalized state and read this trade\'s transaction list before preparing another review.'),
  FIAT_RECEIPT_REQUIRED: said('action', 'Release needs your own bank check. Only after you have checked your bank account and received the agreed fiat payment, tick the box on the trade and review release again.'),
  LOCAL_PROFILE_REQUIRED: said('action', 'This screen only runs on the local test network with release switched off. Nothing was sent. Reload the local build.'),
  BACKUP_TOO_LARGE: said('action', 'That file is empty or larger than the 12 MiB backup limit. Choose the encrypted backup file you exported from this app.'),
  WALLET_REQUIRED: said('action', 'Connect the wallet for your role on this trade first, then try again.'),
  ALREADY_UPGRADED: said('action', 'This trade\'s journal is already v2, so no upgrade is needed. Refresh finalized state.'),
  UNAVAILABLE: said('action', 'Something this step needed did not answer: the local validator, the wallet or browser storage. Refresh finalized state and read this trade\'s transaction list before doing anything else.'),
  TIMEOUT: said('action', 'A step timed out waiting for the validator or the wallet. Nothing here confirms a transaction either way. Refresh finalized state and read this trade\'s transaction list before doing anything else.'),
  CANCELLED: said('action', 'This step was cancelled before it finished. Refresh finalized state and read this trade\'s transaction list before trying again.'),
  CONFLICT: said('action', 'This conflicts with a record already saved, or with another tab using this profile, and the profile was locked to protect it. Unlock it again, refresh finalized state and check your saved proposals and trades.'),
  LOCKED: said('action', 'The profile locked while this was running. Unlock it, reconnect your wallet, refresh finalized state, and check this trade\'s transaction list before trying again.'),
  STORAGE_UNAVAILABLE: said('action', 'Browser storage did not answer, so the profile was locked. Unlock it again, refresh finalized state, and check this trade\'s transaction list before doing anything else.'),
  INTEGRITY_FAILURE: said('action', 'A saved record or chain read failed its integrity check. Do not edit saved data. Export an encrypted backup if you can, lock and unlock the profile, then refresh finalized state.'),
  AUTHENTICATION_FAILED: said('action', 'That passphrase did not open this profile. Check it and try again.'),
  UNAUTHORIZED: said('action', 'The connected wallet or role is not allowed to do that for these terms. Connect the wallet that matches your role and try again.'),
  EXPIRED: said('action', 'This step is outside its allowed time window at the current finalized chain time. Nothing was sent. Refresh finalized state and read the time notes on the trade or proposal.'),
  BUSY: said('action', 'Another action is still running. Wait for it to finish.'),
  REVIEW_ACTIVE: said('action', 'A review is open. Confirm or cancel it first. Nothing else can start while it is open.'),
  REVIEW_PENDING: said('action', 'A review is open, so the backup check cannot start. Confirm or cancel the review first.'),
  TRADE_NOT_FOUND: said('action', 'This trade is not saved in the open profile. Refresh, or import its recovery document again.'),
  PROPOSAL_NOT_FOUND: said('action', 'This proposal is not saved in the open profile. Refresh, or save the proposal again.'),
  INVALID_INPUT: said('action', 'The request did not pass the app\'s checks, so nothing was done. Check what you typed or pasted and try again.'),
  UNSUPPORTED_COMMAND: said('refused', 'This build does not support that request. Nothing was done.'),
  UNSUPPORTED_VERSION: said('refused', 'This build cannot read that version. Nothing was changed. Keep your files and use compatible recovery software.'),
  RESTORE_INVENTORY_REQUIRED: said('action', 'An earlier restore may have saved a profile. Recheck stored profiles before importing again. Nothing was imported this time.'),
  MANUAL_RISK_CONFLICT: said('action', 'An incompatible local record prevents acknowledgement. Export an encrypted backup, then restore it with a fresh key to acknowledge these terms in a new profile.'),
  MANUAL_RISK_REQUIRED: said('action', 'Acknowledge the settlement risks for these terms before connecting a wallet.'),
  UNFUNDABLE_WINDOW: said('action', 'These time limits cannot be funded. Allow more time to fund, and keep escrow expiry between 30 minutes plus the submit margin and 7 days.'),
  UNSAFE_PAYMENT_TEXT: said('action', 'The payment instructions contain hidden or control characters. Type them again as plain text.'),
  TRADE_NOT_ARCHIVABLE: said('action', 'This record cannot be archived yet, and nothing was deleted. A trade must be released or refunded and paid out, or a proposal must stay unfunded past its acceptance deadline on chain, with no unsettled transaction. Refresh finalized state and check again.'),
  RECOVERY_EXPORT_REQUIRED: said('action', 'Export the public recovery JSON for this mismatched trade first, and nothing was deleted. This app cannot verify its old chain state, so keep a copy before removing the record from this profile.'),
};
/** Payout refusals from the recipient check. The app never sent the payout, before or after the wallet signed. */
const PAYOUT_REFUSALS: Readonly<Record<string, FailureCopy>> = {
  PAYOUT_RECIPIENT_RENT_SHORTFALL: said('action', 'The fixed recipient wallet cannot receive this payout yet, because it would stay below the balance the network requires. No payout was sent. Read the exact missing lamports on this trade.'),
  PAYOUT_RECIPIENT_EXECUTABLE: said('action', 'The fixed recipient address is a program account, so it cannot receive this payout. No payout was sent. The SOL is still in escrow.'),
};
const GENERIC_FAILURE = said('refused', 'The request was refused. Nothing here confirms a transaction either way. Refresh finalized state and read the trade\'s transaction list before trying again.');
/** After Confirm, any of these may mean the wallet or network already acted. The text then never invites a repeat. */
const MAY_BE_SENT_CODES: ReadonlySet<string> = new Set(['BROADCAST_UNKNOWN', 'TIMEOUT', 'UNAVAILABLE', 'CANCELLED', 'LOCKED', 'CONFLICT',
  'INTEGRITY_FAILURE', 'STORAGE_UNAVAILABLE', 'RPC_UNAVAILABLE', 'WALLET_UNAUTHORIZED']);
const JOURNAL_FULL_V1 = `This trade's transaction journal holds the v1 maximum of ${JOURNAL_RECORD_LIMIT} records, so no new transaction can be prepared for it, including a refund after the deadline. ` +
  'Nothing was sent. Choose "Review journal upgrade" on this trade, export an encrypted backup first, then confirm. After the upgrade, prepare again: a v2 journal can retire one older cancellation ' +
  'record that has no stored signature to make room, but only if one qualifies. Details: packages/chain-solana/docs/retention.md.';
const JOURNAL_FULL_V2 = `This trade's transaction journal holds the maximum of ${JOURNAL_RECORD_LIMIT} records and none of them can be retired, so no new transaction can be prepared for it. ` +
  'Nothing was sent. Keep your encrypted backup and public recovery file, and read packages/chain-solana/docs/retention.md.';
function limitCopy(failed: FailedCommand, snapshot: SolanaSnapshot | null): FailureCopy {
  const subject = failed?.target === undefined ? undefined : snapshot?.trades.find(t => t.id === failed.target) ?? snapshot?.proposals.find(p => p.id === failed.target);
  if ((failed?.type === 'review.prepare' || failed?.type === 'funding.prepare') && subject?.journalVersion && subject.intents.length >= JOURNAL_RECORD_LIMIT)
    return said('action', subject.journalVersion === 1 ? JOURNAL_FULL_V1 : JOURNAL_FULL_V2);
  const trade = snapshot?.trades.find(t => t.id === failed?.target);
  if (failed?.type === 'review.prepare' && failed.action === 'payout' && trade?.rentTopUpLamports)
    return said('action', `The maximum rent top-up allowed for this payout is below the ${trade.rentTopUpLamports} lamports it needs. Raise the maximum to at least that amount, then review separate payout again. Nothing was sent.`);
  const importing = failed?.type === 'funding.proposal.import' || failed?.type === 'recovery.import';
  if (importing && snapshot && snapshot.tradeCapacity.used >= snapshot.tradeCapacity.limit)
    return said('action', `This profile already keeps ${snapshot.tradeCapacity.limit} trades and proposals, the most this app admits, so this one was not saved. Existing ones stay fully usable. Use a different profile for a new trade.`);
  if (importing && snapshot?.readOnlyRecords && snapshot.readOnlyRecords.used >= snapshot.readOnlyRecords.limit)
    return said('action', `This profile already keeps ${snapshot.readOnlyRecords.used} read-only records this local configuration cannot use, at or above the limit of ${snapshot.readOnlyRecords.limit}, so this one was not saved. ` +
      'Nothing was deleted, and every saved record can still be opened. Export and remove an old read-only record, or use a different profile for a new trade.');
  if (failed?.type === 'recovery.export')
    return said('action', 'The public recovery file would be larger than its 16 KiB limit, so nothing was exported. Export an encrypted backup instead.');
  return said('action', 'This request is over a fixed limit (saved trades, journal records or file size). Nothing was changed. Refresh and check the trade\'s record counts before trying again.');
}
/** A bare controller code gets a sentence and a safe next step; its literal code stays visible. Any other text passes through unchanged. */
function describeFailure(message: string, failed: FailedCommand, snapshot: SolanaSnapshot | null): Failure {
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(message)) return { text: message, code: null, tone: null };
  const copy = message === 'LIMIT_EXCEEDED' ? limitCopy(failed, snapshot)
    : failed?.type === 'review.confirm' && MAY_BE_SENT_CODES.has(message) ? said('unknown-outcome', MAY_BE_SENT)
    : failed?.type === 'journal.migration.confirm' && MAY_BE_SENT_CODES.has(message) ? said('unknown-outcome', UPGRADE_UNCERTAIN)
    : Object.hasOwn(PAYOUT_REFUSALS, message) ? PAYOUT_REFUSALS[message]!
    : Object.hasOwn(FAILURES, message) ? FAILURES[message]! : GENERIC_FAILURE;
  return { text: copy.text, code: message, tone: copy.tone };
}
const SESSION_LOCK_NOTE = `This profile locks by itself when this tab is hidden and after ${IDLE_MINUTES} minutes without a command. Refresh finalized state does not reset that timer. ` +
  `A review you have not confirmed is discarded when the profile locks, and every review expires after ${REVIEW_SECONDS} seconds. After a lock, unlock the profile, reconnect your wallet and refresh finalized state.`;
const AUTO_LOCK_NOTICE = 'This profile locked without you pressing Lock profile. The tab was hidden, the session sat idle, or a step ended it. ' +
  'Any review you had not confirmed was discarded. To continue, unlock the profile, reconnect your wallet and refresh finalized state.';
// Watch-only has no wallet to reconnect and no review to lose, so its notes name only the steps that mode has.
const WATCH_LOCK_NOTE = `This profile locks by itself when this tab is hidden and after ${IDLE_MINUTES} minutes without a command. Refresh finalized state does not reset that timer. ` +
  'After a lock, unlock the profile and refresh finalized state.';
const WATCH_AUTO_LOCK_NOTICE = 'This profile locked without you pressing Lock profile. The tab was hidden, the session sat idle, or a step ended it. ' +
  'To continue, unlock the profile and refresh finalized state.';
const REVIEW_EXPIRED_NOTICE = `The review expired after ${REVIEW_SECONDS} seconds. Nothing was signed, sent or changed. Prepare it again, then confirm before the countdown ends.`;
/** Whole seconds left, rounded up and never above one review, or null once expired or when an input is not finite. */
function reviewSecondsLeft(expiresAtMs: number, nowMs: number): number | null {
  if (!Number.isFinite(expiresAtMs) || !Number.isFinite(nowMs) || nowMs >= expiresAtMs) return null;
  return Math.min(REVIEW_SECONDS, Math.ceil((expiresAtMs - nowMs) / 1000));
}
function reviewCountdown(expiresAtMs: number, nowMs: number): string {
  const left = reviewSecondsLeft(expiresAtMs, nowMs);
  return left === null ? 'This review has expired. Cancel it if it is still open, then prepare a new one.'
    : `${left} ${left === 1 ? 'second' : 'seconds'} left to confirm this review. After that it is discarded and you must prepare a new one.`;
}
const chainSeconds = (input: string | null | undefined): bigint | null => typeof input === 'string' && /^[0-9]{1,20}$/.test(input) ? BigInt(input) : null;
/** UTC date of a finalized chain second, or null when it is not a displayable date. */
function utc(seconds: string | null | undefined): string | null {
  const value = chainSeconds(seconds);
  if (value === null || value > 8_640_000_000_000n) return null;
  return new Date(Number(value) * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}
function span(seconds: bigint): string {
  if (seconds < 120n) return `${seconds} s`;
  const days = seconds / 86400n, hours = seconds % 86400n / 3600n, minutes = seconds % 3600n / 60n;
  return `${seconds} s (${[days > 0n ? `${days} d` : '', days > 0n || hours > 0n ? `${hours} h` : '', `${minutes} min`].filter(Boolean).join(' ')})`;
}
/**
 * The deadline opens refund and closes release only for an escrow that finalized state shows as funded and undecided.
 * For a released, refunded, paid-out, absent or unread escrow the timing lines would contradict the exit notes.
 */
function deadlineTimingApplies(trade: SolanaTradeView): boolean {
  if (trade.state !== 'funded' || trade.paidOut) return false;
  const reasons = trade.exitReasons;
  return !reasons || ![reasons.release, reasons.refund].some(reason => reason === 'not-funded' || reason === 'unverified');
}
/** What the deadline means in finalized chain time, including the gap where neither release nor refund is open. */
function deadlineNotes(trade: SolanaTradeView): readonly string[] {
  const deadline = chainSeconds(trade.deadlineSeconds), now = chainSeconds(trade.chainTimeSeconds), margin = chainSeconds(trade.releaseMarginSeconds);
  if (deadline === null || now === null) return ['Finalized chain time is unavailable, so the time left cannot be shown. Refresh finalized state.'];
  if (!deadlineTimingApplies(trade)) return [
    `${trade.state === 'released' || trade.state === 'refunded' ? `Finalized state shows this escrow as ${trade.state}${trade.paidOut ? ' and paid out' : ''}.` : 'Finalized state shows no funded escrow.'} ` +
    'No release or refund timing applies, so the deadline above is for reference only.'];
  if (now >= deadline) return ['The deadline has passed in finalized chain time. Release is closed. Refund is available only while the escrow is still undecided.'];
  const notes = [`Refund opens in ~${span(deadline - now)} of finalized chain time.`];
  if (margin !== null) notes.push(now + margin < deadline
    ? `Release stays open for ~${span(deadline - margin - now)} more of finalized chain time. It closes ${margin} s before the deadline.`
    : `Gap window: release closed ${margin} s before the deadline and refund opens only at the deadline. Until then neither release nor refund can be sent.`);
  notes.push('These times use finalized chain time, not this device\'s clock. The finalized clock lags the live chain, so the real wait can be a little longer.');
  return notes;
}
type Exit = 'release' | 'refund' | 'payout';
const EXIT_NAME: Readonly<Record<Exit, string>> = { release: 'Release', refund: 'Refund', payout: 'Separate payout' };
/** Why one exit is open or closed. Wording only: the can* flags remain the sole authority for the buttons. */
function exitNote(exit: Exit, reason: SolanaExitReason, trade: SolanaTradeView): string {
  const name = EXIT_NAME[exit], deadline = chainSeconds(trade.deadlineSeconds), now = chainSeconds(trade.chainTimeSeconds), margin = trade.releaseMarginSeconds;
  if (reason === 'unverified') return `${name} cannot be explained now: finalized state was not read in the last minute. Refresh finalized state.`;
  if (reason === 'seller-only') return `${name} is for the seller wallet only.`;
  if (reason === 'not-funded') return `${name} is closed: finalized state shows no funded escrow.`;
  if (exit === 'release') {
    if (reason === 'open') return `Release is open to the seller. It closes ${margin ? margin + ' s of finalized chain time' : 'a margin'} before the deadline.`;
    if (reason === 'deadline-margin') return `Release is closed: the program accepts it only more than ${margin ? margin + ' s of finalized chain time' : 'a safety margin'} before the deadline, and that point has passed.`;
  }
  if (exit === 'refund') {
    if (reason === 'open') return 'Refund is open: the deadline has passed and the escrow is undecided. It only marks the escrow refunded for the original seller. The SOL moves in the separate payout afterwards.';
    if (reason === 'before-deadline') return deadline !== null && now !== null && now < deadline
      ? `Refund is closed until the deadline. It opens in ~${span(deadline - now)} of finalized chain time.` : 'Refund is closed until the deadline.';
  }
  if (exit === 'payout') {
    if (reason === 'open') return 'Separate payout is open. It sends the SOL to the fixed recipient in its own transaction.';
    if (reason === 'not-terminal') return 'Separate payout is closed until the escrow has been released or refunded.';
    if (reason === 'paid-out') return 'Separate payout is closed: this escrow has already paid out.';
    if (reason === 'rent-shortfall') return trade.rentTopUpLamports
      ? `Separate payout needs a rent top-up of ${trade.rentTopUpLamports} lamports from your wallet. Set the maximum rent top-up to at least that amount, then review separate payout.`
      : 'Separate payout is closed: the escrow is short of rent and the top-up could not be worked out. Refresh finalized state.';
    if (reason === 'rent-unknown') return 'Separate payout is closed: the escrow rent minimum could not be read. Refresh finalized state. It stays closed until the validator answers.';
    if (reason === 'vault-frozen') return 'Separate payout is closed: the token vault is frozen by its mint authority, and this app cannot unfreeze it.';
  }
  return `${name} is closed.`;
}
/** The same note without the top-up step, which needs a wallet. */
const watchExitNote = (exit: Exit, reason: SolanaExitReason, trade: SolanaTradeView): string => exit === 'payout' && reason === 'rent-shortfall' && trade.rentTopUpLamports
  ? `Separate payout needs a rent top-up of ${trade.rentTopUpLamports} lamports from the wallet that sends it.` : exitNote(exit, reason, trade);
/** Whose exit it is and whether it is open, before the sentence. Empty when the finalized read is not fresh. */
function watchExitState(exit: Exit, trade: SolanaTradeView): string {
  const state = trade.exits?.find(e => e.exit === exit);
  return state ? `${exit} (${state.roles.join(' or ')}): ${state.open ? 'open' : 'closed'}. ` : '';
}
const exitNoteId = (trade: SolanaTradeView, exit: Exit) => `solana-exit-${exit}-${trade.id}`;
/** Ties a disabled button to the sentence that says why, for assistive technology. */
const describedBy = (trade: SolanaTradeView, exit: Exit) => trade.exitReasons ? { 'aria-describedby': exitNoteId(trade, exit) } : {};
const UNSETTLED = ['finalized', 'failed', 'dropped', 'cancelled'];
/** True while an open record can only settle against a fuller history, so a refresh of this validator changes nothing. */
const historyBlocked = (item: Pick<SolanaTradeView | SolanaFundingProposalView, 'intents' | 'intentDiagnostics'>): boolean =>
  item.intentDiagnostics?.some(d => d.reason === 'expired-history-unavailable' && item.intents.some(i => i.id === d.intentId && !UNSETTLED.includes(i.state))) ?? false;
/** When the finalized exit is open but its button is still off, name the local step that is missing. Null when nothing local blocks it. */
function localBlock(exit: Exit, trade: SolanaTradeView, walletReady: boolean, received: boolean): string | null {
  const reason = trade.exitReasons?.[exit], flag = exit === 'release' ? trade.canRelease : exit === 'refund' ? trade.canRefund : trade.canPayout;
  if (!reason || (reason !== 'open' && !(exit === 'payout' && reason === 'rent-shortfall' && trade.rentTopUpLamports))) return null;
  // Before the other steps: neither an acknowledgement nor a wallet would open this exit here.
  if (historyBlocked(trade)) return 'This local validator cannot settle an earlier transaction for this trade. Do not start another one. Refreshing will not change that. The transaction list below says why and what still works.';
  if (!trade.manualRiskAcknowledged) return 'Acknowledge the settlement risks above first.';
  if (!walletReady) return `Connect the ${trade.role} wallet for this trade first.`;
  if (trade.intents.some(i => !UNSETTLED.includes(i.state))) return 'A transaction for this trade has not settled yet. Do not start another one. Refresh finalized state until it shows finalized, failed or dropped.';
  if (exit === 'release' && flag && !received) return 'Tick the box that you received the agreed fiat payment before reviewing release.';
  if (!flag && trade.intents.some(i => i.action === exit && i.state === 'dropped'))
    return `An earlier ${exit} was dropped. Use the "Review a new ${exit} after this definitive drop" button in the list below.`;
  return null;
}
type IntentDiagnostic = NonNullable<SolanaTradeView['intentDiagnostics']>[number];
/** What the finalized escrow read says about one action. It never says which transaction caused it. */
const effectText = (action: string, visible: boolean): string => action === 'fund' ? visible ? 'the escrow existed' : 'no escrow existed'
  : `the escrow was ${visible ? '' : 'not '}${action === 'release' ? 'released' : action === 'refund' ? 'refunded' : 'paid out'}`;
/** Why this record cannot be settled here and which independent route still works. Explains only; it offers no action. */
function diagnosticText(why: IntentDiagnostic, action: string, watchOnly: boolean, paidOut: boolean): readonly string[] {
  const visible = why.effect === 'visible', seen = `At finalized slot ${why.observedSlot} ${effectText(action, visible)}.`;
  if (why.reason === 'dropped-effect-visible') return [
    `${seen} This restored record is still marked dropped: the backup held no signature for it, so this app cannot tell which transaction did it.`,
    `Do not start this ${action} again. The exits shown above follow the escrow, not this record.`];
  const history = 'To settle this record itself, run this app against a local validator that still has the full history, then refresh finalized state.';
  const reason = [`This ${action} expired, so it can no longer be added to the chain, but this local validator cannot show whether it landed before that. ` +
    `Its history starts at slot ${why.historyFromSlot} and would have to reach back to slot ${why.requiredSlot}.`,
    why.effect === 'unknown' ? 'The escrow could not be checked after the expiry. Refresh finalized state to check it.'
      : visible ? `${seen} That does not prove that this transaction did it, so the record stays open.`
        : `${seen} The record stays open, because this app settles a record only from the transaction history.`,
    'Nothing is sent again. Refreshing against the same history will not settle it, and this profile starts no other transaction for the trade while it is open.'];
  if (action === 'fund' && !visible) return [...reason, ...(why.effect === 'absent' ? ['Without an escrow there is nothing to recover.'] : []), history];
  // Nothing is left behind a paid-out escrow, whichever record is open, so no new profile is needed.
  if (paidOut || action === 'payout' && visible) return [...reason, 'Nothing is left to pay out.', history];
  return [...reason, 'To use the exits the escrow still allows, choose "Export public recovery JSON" on this trade, lock this profile, create a new profile and import that file with the same role. ' +
    `This profile and its record stay as they are.${watchOnly ? ' Watch-only mode cannot sign, so open the new profile with a wallet selected.' : ''}`, history];
}
function intentDiagnostic(list: readonly IntentDiagnostic[] | undefined, intent: { readonly id: string; readonly action: string }, watchOnly: boolean, paidOut = false) {
  const why = list?.find(d => d.intentId === intent.id);
  return why ? <div data-intent-diagnostic={why.reason} data-effect={why.effect}>{diagnosticText(why, intent.action, watchOnly, paidOut).map(text => <p key={text}>{text}</p>)}</div> : null;
}
type SolanaFundStateId = 'uncommitted' | 'awaiting-funding' | 'locked' | 'awaiting-confirmation' | 'released' | 'refunded' | 'unresolved';
interface SolanaFundBadge { readonly state: SolanaFundStateId; readonly label: string; readonly note: string }
interface SolanaCopyFeedback { readonly scope: string; readonly label: string; readonly value: string; readonly status: 'copied' | 'fallback' }
const HISTORY_NOTE = 'This local validator\'s history cannot show whether an expired transaction landed. Do not repeat it. The transaction list says why and what still works.';
/** Display-only fund-state summary for a saved proposal. Never grants, gates or changes any action. */
function solanaProposalFundState(proposal: SolanaFundingProposalView): SolanaFundBadge {
  if (proposal.bindingStatus !== 'available' || proposal.escrowConflict) {
    return { state: 'unresolved', label: 'Unresolved', note: 'Saved proposal does not match the active local configuration or conflicts with another retained escrow.' };
  }
  if (historyBlocked(proposal)) return { state: 'unresolved', label: 'Unresolved', note: HISTORY_NOTE };
  const hasUnknown = proposal.intents.some(i => i.state === 'unknown' || i.state === 'broadcast-unknown');
  if (hasUnknown) {
    return { state: 'unresolved', label: 'Unresolved', note: 'A funding transaction outcome is unconfirmed. Do not repeat it; refresh finalized state and read the transaction list.' };
  }
  if (proposal.state === 'released') return { state: 'released', label: 'Released', note: 'Finalized chain state shows this escrow was released.' };
  if (proposal.state === 'refunded') return { state: 'refunded', label: 'Refunded', note: 'Finalized chain state shows this escrow was refunded.' };
  if (proposal.state === 'funded') return { state: 'locked', label: 'Locked', note: 'Finalized chain state shows SOL locked in escrow. Use Escrow settlement to inspect exits.' };
  if (proposal.intents.some(i => i.state === 'sent' || i.state === 'signed')) {
    return { state: 'awaiting-confirmation', label: 'Awaiting confirmation', note: 'A funding transaction has been signed or sent and is waiting for finalized confirmation.' };
  }
  if (proposal.state === 'unverified') {
    return { state: 'unresolved', label: 'Unresolved', note: 'Finalized chain state has not been verified yet. Refresh finalized state to check whether an escrow exists.' };
  }
  if (proposal.manualRiskAcknowledged && proposal.walletConnected) {
    return { state: 'awaiting-funding', label: 'Awaiting funding', note: 'No funded escrow exists yet in finalized state. Review funding to lock principal on chain.' };
  }
  return { state: 'uncommitted', label: 'Uncommitted', note: 'Saved terms only. Peer acceptance is not established and no SOL is locked in escrow.' };
}
/** Display-only fund-state summary for a tracked escrow. Never grants, gates or changes any action. */
function solanaTradeFundState(trade: SolanaTradeView): SolanaFundBadge {
  if (trade.bindingStatus === 'configuration-mismatch') {
    return { state: 'unresolved', label: 'Unresolved', note: 'Saved recovery document does not match the active local validator configuration. Chain actions are disabled; public recovery export remains available.' };
  }
  if (trade.state === 'released' && trade.paidOut) {
    return { state: 'released', label: 'Released', note: 'Finalized state shows the escrow is released and paid out to the fixed recipient.' };
  }
  if (trade.state === 'refunded' && trade.paidOut) {
    return { state: 'refunded', label: 'Refunded', note: 'Finalized state shows the escrow is refunded and paid out to the original seller.' };
  }
  if (historyBlocked(trade)) return { state: 'unresolved', label: 'Unresolved', note: HISTORY_NOTE };
  const hasUnknown = trade.intents.some(i => i.state === 'unknown' || i.state === 'broadcast-unknown');
  if (hasUnknown) {
    return { state: 'unresolved', label: 'Unresolved', note: 'A transaction outcome could not be confirmed from validator history. Do not repeat it; refresh finalized state and read the transaction list.' };
  }
  const allUnverified = trade.exitReasons?.release === 'unverified' && trade.exitReasons?.refund === 'unverified' && trade.exitReasons?.payout === 'unverified';
  if (trade.state === 'unverified' || allUnverified) {
    return { state: 'unresolved', label: 'Unresolved', note: 'Finalized escrow state has not been verified in a fresh read. Refresh finalized state before taking action.' };
  }
  if (trade.intents.some(i => i.state === 'sent' || i.state === 'signed')) {
    return { state: 'awaiting-confirmation', label: 'Awaiting confirmation', note: 'A settlement transaction has been signed or sent and is waiting for finalized confirmation.' };
  }
  if (trade.state === 'released') {
    return { state: 'released', label: 'Released', note: 'Finalized state shows the escrow is released. The SOL stays in escrow until the separate payout completes.' };
  }
  if (trade.state === 'refunded') {
    return { state: 'refunded', label: 'Refunded', note: 'Finalized state shows the escrow is refunded for the original seller. The SOL stays in escrow until the separate payout completes.' };
  }
  if (trade.state === 'funded') {
    return { state: 'locked', label: 'Locked', note: 'Finalized state shows SOL principal is locked in escrow.' };
  }
  return { state: 'unresolved', label: 'Unresolved', note: 'Finalized escrow state could not be classified. Refresh finalized state.' };
}
const EMPTY_DRAFT = { seller: '', buyer: '', amountBaseUnits: '', fiatCurrency: '', fiatMinorUnits: '', fiatScale: '2',
  acceptWindowSeconds: '3600', escrowWindowSeconds: '86400', paymentInstructions: '' };
export function SolanaLocalnetRoot() {
  const client = useRef<SolanaBrowserClient | null>(null), observedProfile = useRef<string | null>(null);
  const active = useRef(true), commandEpoch = useRef(0), pendingRequest = useRef(false), inputEpoch = useRef(0);
  const backupInput = useRef<HTMLInputElement | null>(null), backupBytes = useRef<Uint8Array | null>(null);
  const [wallets, setWallets] = useState<readonly DiscoveredSolanaWallet[]>([]), [choice, setChoice] = useState('');
  const [snapshot, setSnapshot] = useState<SolanaSnapshot | null>(null), [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<FailedCommand>(null), [autoLocked, setAutoLocked] = useState(false), [reviewExpired, setReviewExpired] = useState(false);
  // Only forces a repaint so the review countdown re-reads the clock while a review is open.
  const [, setTick] = useState(0);
  const lockWatch = useRef({ open: false, userLock: false }), reviewWatch = useRef<{ id: string; expiresAtMs: number } | null>(null), closedReview = useRef<string | null>(null);
  const [passphrase, setPassphrase] = useState(''), [profile, setProfile] = useState('');
  // The create passphrase is its own state, asked twice, because a typo locks the new profile for good.
  const [createPass, setCreatePass] = useState(''), [createConfirm, setCreateConfirm] = useState('');
  const [proposal, setProposal] = useState(''), [recovery, setRecovery] = useState(''), [role, setRole] = useState<'seller' | 'buyer'>('seller');
  const [backup, setBackup] = useState<Uint8Array | null>(null), [sourcePass, setSourcePass] = useState(''), [newPass, setNewPass] = useState('');
  const [draft, setDraft] = useState(EMPTY_DRAFT), [composed, setComposed] = useState<ComposedSolanaProposal | null>(null);
  const walletScope = useRef<string | null>(null);
  const [riskChecks, setRiskChecks] = useState<Record<string, boolean>>({});
  const [archiveChecks, setArchiveChecks] = useState<Record<string, boolean>>({});
  const [received, setReceived] = useState<Record<string, boolean>>({}), [topUp, setTopUp] = useState<Record<string, string>>({});
  const [copyFeedback, setCopyFeedback] = useState<SolanaCopyFeedback | null>(null);
  const [storagePersistence, setStoragePersistence] = useState<StoragePersistenceSnapshot | null>(null);
  const stopPersistence = useRef<(() => void) | null>(null);
  const busy = pending || snapshot?.phase === 'working', open = !!snapshot?.profileId;
  const exportOnly = client.current?.exportOnly === true, privateControls = !!client.current && !exportOnly;
  const watchOnly = client.current?.watchOnly === true;
  const clearPrivate = () => {
    inputEpoch.current++; backupBytes.current?.fill(0); backupBytes.current = null;
    if (backupInput.current) backupInput.current.value = '';
    setPassphrase(''); setCreatePass(''); setCreateConfirm(''); setSourcePass(''); setNewPass(''); setRiskChecks({}); setArchiveChecks({}); setReceived({}); setProposal(''); setDraft(EMPTY_DRAFT); setComposed(null); setRecovery(''); setRole('seller'); setBackup(null); setTopUp({}); setCopyFeedback(null);
  };
  async function copyWithFallback(scope: string, label: string, value: string) {
    const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (clip && typeof clip.writeText === 'function') {
      try {
        await clip.writeText(value);
        if (active.current) setCopyFeedback({ scope, label, value, status: 'copied' });
        return;
      } catch {
        // Fall through to manual-copy status below when clipboard access is denied or unavailable.
      }
    }
    if (active.current) setCopyFeedback({ scope, label, value, status: 'fallback' });
  }
  async function request(command: SolanaCommand) {
    const owned = client.current, interrupts = command.type === 'profile.lock' || command.type === 'review.cancel';
    if (!active.current || !owned || pendingRequest.current && !interrupts) {
      if (command.type === 'backup.restore' || command.type === 'backup.verify') command.bytes.fill(0);
      return null;
    }
    const generation = ++commandEpoch.current, profileId = owned.snapshot()?.profileId;
    pendingRequest.current = true; setPending(true); setError(null); setFailed(null); setReviewExpired(false);
    // Confirm or cancel ends a review on purpose, so its disappearance is not an expiry.
    if (['review.confirm', 'review.cancel', 'journal.migration.confirm', 'journal.migration.cancel'].includes(command.type)) closedReview.current = reviewWatch.current?.id ?? null;
    try {
      const response = owned.request(command);
      // postMessage has synchronously cloned the payload; the document retains no submitted bytes.
      if (command.type === 'backup.restore' || command.type === 'backup.verify') command.bytes.fill(0);
      const result = await response;
      if (!active.current || generation !== commandEpoch.current || client.current !== owned) return null;
      if ((command.type === 'funding.proposal.import' || command.type === 'funding.proposal.compose') && (!profileId || result.snapshot.profileId !== profileId || owned.snapshot()?.profileId !== profileId)) return null;
      if (!result.ok) {
        if (command.type !== 'backup.verify' || !result.snapshot.profileId) {
          setError(command.type === 'backup.restore' ? localRestoreRefusal(result.code) ?? result.code : result.code);
          setFailed({ type: command.type, ...('tradeId' in command ? { target: command.tradeId } : 'proposalId' in command ? { target: command.proposalId } : {}),
            ...(command.type === 'review.prepare' ? { action: command.action } : {}) });
        }
      } else if (command.type === 'backup.export' && result.backupBytes) download(result.backupBytes);
      else if (command.type === 'recovery.export' && result.recoveryJson && profileId &&
        result.snapshot.profileId === profileId && owned.snapshot()?.profileId === profileId) {
        download(new TextEncoder().encode(result.recoveryJson), `solana-escrow-${command.tradeId}.recovery.json`, 'application/json');
      }
      return result;
    } catch { if (active.current && generation === commandEpoch.current) { setError('UNAVAILABLE'); setFailed({ type: command.type }); } return null; }
    finally {
      if (command.type === 'backup.restore' || command.type === 'backup.verify') command.bytes.fill(0);
      if (active.current && generation === commandEpoch.current) { pendingRequest.current = false; setPending(false); }
    }
  }
  // An error that no command caused must not inherit the wording of an earlier failed command.
  const refuse = (code: string) => { setFailed(null); setError(code); };
  const verificationProfile = snapshot?.profileId;
  const verifyBackup = useCallback<Verify>(async command => {
    const owner = client.current;
    if (!owner || verificationProfile !== command.profileId || owner.snapshot()?.profileId !== command.profileId) return null;
    const result = await request(command);
    if (!result || owner !== client.current || owner.snapshot()?.profileId !== command.profileId) return null;
    return result.ok ? result.backupVerification ?? null : result.code;
  }, [verificationProfile]);
  async function readBackup(file: File | undefined) {
    const generation = ++inputEpoch.current, owned = client.current;
    backupBytes.current?.fill(0); backupBytes.current = null; setBackup(null);
    const current = () => active.current && generation === inputEpoch.current && client.current === owned &&
      !pendingRequest.current && owned?.snapshot()?.profileId === null && owned.snapshot()?.phase !== 'working';
    if (!current()) return;
    if (!file || !file.size || file.size > MAX_BACKUP_BYTES) { refuse('BACKUP_TOO_LARGE'); return; }
    let bytes: Uint8Array | null = null;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
      if (!current()) return;
      if (bytes.byteLength !== file.size || bytes.byteLength > MAX_BACKUP_BYTES) { refuse('BACKUP_TOO_LARGE'); return; }
      backupBytes.current = bytes; setBackup(bytes); bytes = null;
    } catch { if (current()) refuse('UNAVAILABLE'); }
    finally { bytes?.fill(0); }
  }
  const liveReviewId = snapshot?.review?.id ?? snapshot?.migrationReview?.id ?? null;
  useEffect(() => {
    if (!liveReviewId) return;
    const timer = setInterval(() => setTick(n => n + 1), 500);
    return () => clearInterval(timer);
  }, [liveReviewId]);
  useEffect(() => {
    active.current = true;
    const stop = discoverSolanaWallets(setWallets);
    const hide = () => { if (document.hidden) { clearPrivate(); void request({ type: 'profile.lock' }); } };
    document.addEventListener('visibilitychange', hide);
    return () => { active.current = false; commandEpoch.current++; clearPrivate(); stop(); stopPersistence.current?.(); stopPersistence.current = null; document.removeEventListener('visibilitychange', hide); client.current?.dispose(); client.current = null; };
  }, []);
  /** A locked snapshot after an open one, with no Lock profile press, is an automatic lock. A review that vanishes unanswered at its deadline expired. */
  function watchSession(next: SolanaSnapshot) {
    const lock = lockWatch.current;
    if (next.profileId !== null) { lock.open = true; lock.userLock = false; setAutoLocked(false); }
    else if (lock.open) { lock.open = false; setAutoLocked(!lock.userLock); }
    const live = next.review ?? next.migrationReview, seen = reviewWatch.current;
    if (live) {
      if (seen?.id !== live.id) { reviewWatch.current = { id: live.id, expiresAtMs: live.expiresAtMs }; closedReview.current = null; setReviewExpired(false); }
    } else if (seen) {
      reviewWatch.current = null;
      if (next.profileId !== null && closedReview.current !== seen.id && Date.now() >= seen.expiresAtMs - 1500) setReviewExpired(true);
    }
  }
  async function selectWallet(lockedOnly = false, watch = false) {
    if (client.current) return;
    const selected = wallets.find(w => String(w.id) === choice);
    if (!lockedOnly && !watch && !selected) { refuse('Select a Wallet Standard wallet.'); return; }
    try {
      const config = await parseSolanaLocalnetConfig(__P2P_SOLANA_LOCALNET_CONFIG__);
      if (!active.current || client.current) return;
      const created = watch ? createSolanaRecoveryClient(config, null, 'watch-only')
        : createSolanaRecoveryClient(config, lockedOnly ? null : selected!.wallet); client.current = created;
      stopPersistence.current?.(); stopPersistence.current = null;
      if (typeof created.storagePersistence === 'function') {
        const syncPersistence = () => {
          if (active.current && client.current === created) setStoragePersistence(created.storagePersistence!());
        };
        syncPersistence();
        if (typeof created.subscribeStoragePersistence === 'function') {
          stopPersistence.current = created.subscribeStoragePersistence(syncPersistence);
        }
      } else {
        setStoragePersistence(null);
      }
      created.subscribe(next => { if (active.current && client.current === created) {
        if (next.profileId === null || next.profileId !== observedProfile.current) clearPrivate();
        const scope = next.wallet ? next.wallet.tradeId + ':' + next.wallet.address : null;
        if (scope !== walletScope.current) { setReceived({}); setRiskChecks({}); }
        walletScope.current = scope; observedProfile.current = next.profileId; setSnapshot(next);
        watchSession(next);
      } });
      await request({ type: 'status' });
    } catch { refuse(watch ? 'Watch-only mode is unavailable.' : lockedOnly ? 'Locked backup export is unavailable.' :
      'This wallet does not support localnet sign-only transactions and change notifications.'); }
  }
  async function prepare(trade: SolanaTradeView, action: RecoveryAction, rebuildOf?: SolanaRebuild) {
    const confirmed = received[trade.id] === true; setReceived({});
    await request({ type: 'review.prepare', tradeId: trade.id, action,
      ...(action === 'release' ? { fiatReceiptConfirmed: confirmed } : {}),
      ...(action === 'payout' ? { maxRentTopUpLamports: topUp[trade.id] ?? '0' } : {}),
      ...(rebuildOf ? { rebuildOf } : {}) });
  }
  async function compose() {
    if (pendingRequest.current) return;
    setComposed(null);
    const result = await request({ type: 'funding.proposal.compose', ...draft, fiatScale: Number(draft.fiatScale) });
    if (!result?.ok || !result.composedProposal) return;
    setComposed(result.composedProposal); setProposal(result.composedProposal.proposalJson); setDraft(EMPTY_DRAFT);
  }
  const draftInput = (name: keyof typeof EMPTY_DRAFT, label: string, maxLength: number, numeric = false) => <div className="solana-field">
    <label htmlFor={'solana-compose-' + name}>{label}</label>
    <input id={'solana-compose-' + name} value={draft[name]} maxLength={maxLength} inputMode={numeric ? 'numeric' : 'text'} autoComplete="off"
      spellCheck={false} disabled={blocked} onChange={event => setDraft({ ...draft, [name]: event.target.value })} /></div>;
  // No passphrase recovery exists, and the vault imposes no minimum, so the 12-character floor and the match are enforced here.
  const createReady = createPass.length >= 12 && createPass === createConfirm;
  const createMismatch = createConfirm !== '' && createConfirm.length >= createPass.length && createConfirm !== createPass;
  const message = error ?? snapshot?.error;
  const failure = message ? describeFailure(message, error === null ? null : failed, snapshot) : null, now = Date.now();
  const migration = watchOnly ? null : snapshot?.migrationReview;
  const blocked = busy || !!migration;
  function manualRisk(termsHash: string, role: 'seller' | 'buyer', acknowledged: boolean) {
    const key = role + ':' + termsHash + ':';
    const withholding = riskChecks[key + 'withholding'] === true;
    const reversal = riskChecks[key + 'reversal'] === true;
    const deadline = riskChecks[key + 'deadline'] === true;
    const check = (name: string, label: string) => <label className="solana-check">
      <input type="checkbox" checked={riskChecks[key + name] === true} disabled={blocked || !!snapshot?.review}
        onChange={event => setRiskChecks({ ...riskChecks, [key + name]: event.target.checked })} />{label}
    </label>;
    return <div className="solana-risk" data-manual-risk={acknowledged ? 'acknowledged' : 'required'}>
      <h3>Manual settlement risks for the {role}</h3>
      <p>The seller funds SOL. The buyer sends fiat outside escrow and may lose it if the seller withholds release.
        No operator can force release or return the fiat.</p>
      <p>Only the seller can release before expiry. The seller must independently check the correct fiat amount,
        beneficiary and payment status. A payment may still be reversed after apparent receipt.</p>
      <p>At expiry anyone can refund an undecided escrow, and only for the original seller. This app offers refund to the seller wallet only.
        Release and refund only record the decision. After it, a separate payout transfers the SOL to the fixed recipient.</p>
      {acknowledged ? <p>Risks acknowledged for these terms. This does not verify payment or peer acceptance.</p> : watchOnly ? null :
        <fieldset><legend>Before connecting a wallet, acknowledge each risk for these terms</legend>
          {check('withholding', 'I understand the buyer can lose fiat if the seller withholds release.')}
          {check('reversal', 'I understand fiat payments can be reversed after receipt.')}
          {check('deadline', 'I understand the seller alone can release before expiry and refunds go only to the seller.')}
          <div className="solana-actions">
            <button disabled={blocked || !!snapshot?.review || !withholding || !reversal || !deadline}
              onClick={() => {
                if (pendingRequest.current || !withholding || !reversal || !deadline) return;
                setRiskChecks({});
                void request({ type: 'manualRisk.acknowledge', acknowledgement: { termsHash, role,
                  disclosureVersion: 'manual-v1', sellerWithholdingAcknowledged: withholding,
                  railReversibilityAcknowledged: reversal, deadlineRiskAcknowledged: deadline } });
              }}>Acknowledge settlement risks</button>
            <button disabled={blocked} onClick={() => setRiskChecks({})}>Decline and stay read-only</button>
          </div>
        </fieldset>}
    </div>;
  }
  function journal(tradeId: string, version: 1 | 2 | null) {
    if (!version) return null;
    return <div data-journal-version={version}>
      <p>Encrypted transaction journal v{version}</p>
      {version === 1 && !migration && !watchOnly && <button disabled={busy || !!snapshot?.review}
        onClick={() => void request({ type: 'journal.migration.prepare', tradeId })}>Review journal upgrade</button>}
      {migration?.binding.tradeId === tradeId && <div data-migration-id={migration.id}>
        <h3>Upgrade this journal from v1 to v2</h3>
        <p>Network <code>{migration.binding.networkId}</code>, deployment <code>{migration.binding.deploymentId}</code>,
          trade <code>{tradeId}</code>. Revision {migration.revision}, {migration.recordCount} records.</p>
        <p>Older readers cannot open this journal after upgrade. Export an encrypted backup before confirming.
          This local change keeps every record. At the 32-record limit, a new transaction may replace an older
          cancellation from this profile with no stored signature. Signed and restored records stay protected.</p>
        <p>Upgrading does not sign or send a transaction.</p>
        <p data-testid="review-seconds-left">{reviewCountdown(migration.expiresAtMs, now)}</p>
        <div className="solana-actions">
          <button disabled={busy} onClick={() => void request({ type: 'backup.export' })}>Back up before upgrade</button>
          <button disabled={busy} onClick={() => void request({ type: 'journal.migration.confirm', reviewId: migration.id })}>Confirm journal upgrade</button>
          <button disabled={busy} onClick={() => void request({ type: 'journal.migration.cancel', reviewId: migration.id })}>Cancel journal upgrade</button>
        </div>
      </div>}
    </div>;
  }
  function archiveControl(kind: 'proposal' | 'trade', targetId: string, capacity: SolanaSnapshot['tradeCapacity']) {
    const key = kind + ':' + targetId;
    const checked = archiveChecks[key] === true;
    const disabled = blocked || !!snapshot?.review;
    return <details data-testid={`archive-${kind}`} data-archive-target={targetId}>
      <summary>{kind === 'proposal' ? 'Archive expired proposal' : 'Archive paid-out trade'}</summary>
      <p>{`Archiving permanently removes this ${kind === 'proposal' ? 'unfunded proposal' : 'settled recovery record and any paired proposal'} from this profile and frees one slot (${capacity.used} of ${capacity.limit} used). It cannot be undone, opens no wallet prompt and moves no funds.`}</p>
      <p>Export an encrypted backup first if you may need this record later. Encrypted transaction journal records stay in the profile.</p>
      <label className="solana-check">
        <input type="checkbox" autoComplete="off" checked={checked} disabled={disabled}
          onChange={event => setArchiveChecks({ ...archiveChecks, [key]: event.target.checked })} />
        I understand that this profile will permanently remove this {kind === 'proposal' ? 'proposal' : 'trade'} record.
      </label>
      <div className="solana-actions">
        <button disabled={disabled || !checked} onClick={() => {
          if (pendingRequest.current || !checked) return;
          setArchiveChecks(prev => ({ ...prev, [key]: false }));
          void request(kind === 'proposal'
            ? { type: 'funding.proposal.archive', proposalId: targetId, confirmed: true }
            : { type: 'recovery.archive', tradeId: targetId, confirmed: true });
        }}>{kind === 'proposal' ? 'Archive proposal permanently' : 'Archive trade permanently'}</button>
      </div>
    </details>;
  }
  function removeMismatchedControl(kind: 'proposal' | 'trade', targetId: string, exported: boolean) {
    const key = 'mismatch:' + kind + ':' + targetId;
    const checked = archiveChecks[key] === true;
    const disabled = blocked || !!snapshot?.review || (kind === 'trade' && !exported);
    return <details data-testid={`remove-mismatched-${kind}`} data-remove-target={targetId}>
      <summary>{kind === 'proposal' ? 'Remove mismatched proposal' : 'Remove mismatched recovery record'}</summary>
      <p>This record belongs to an older local validator configuration that this page cannot verify on chain. Removing it deletes only this {kind === 'proposal' ? 'proposal' : 'recovery'} record from the profile; encrypted transaction journal records stay intact.</p>
      {kind === 'trade' && !exported && <p data-testid="mismatch-export-required">Export the public recovery JSON above before removing this mismatched recovery record.</p>}
      <label className="solana-check">
        <input type="checkbox" autoComplete="off" checked={checked} disabled={disabled}
          onChange={event => setArchiveChecks({ ...archiveChecks, [key]: event.target.checked })} />
        I understand that this record is unverified under the current validator and want to remove it from this profile.
      </label>
      <div className="solana-actions">
        <button disabled={disabled || !checked} onClick={() => {
          if (pendingRequest.current || !checked) return;
          setArchiveChecks(prev => ({ ...prev, [key]: false }));
          void request(kind === 'proposal'
            ? { type: 'funding.proposal.archive', proposalId: targetId, confirmed: true, unverifiedMismatchAcknowledged: true }
            : { type: 'recovery.archive', tradeId: targetId, confirmed: true, unverifiedMismatchAcknowledged: true });
        }}>{kind === 'proposal' ? 'Remove mismatched proposal permanently' : 'Remove mismatched record permanently'}</button>
      </div>
    </details>;
  }
  return <main className="solana-recovery" aria-busy={busy} data-release-enabled="0" data-profile-id={snapshot?.profileId ?? ''}
    data-watch-only={watchOnly ? 'true' : undefined}
    data-phase={snapshot?.phase ?? 'locked'} data-wallet-account={snapshot?.wallet?.address ?? ''} data-wallet-trade={snapshot?.wallet?.tradeId ?? ''}>
    <header><p className="solana-banner">{SOLANA_LOCALNET_BANNER}</p><h1>Local Solana proposals and recovery</h1>
      <p>Save fixed seller proposals, explicitly review native SOL funding, or import the original recovery document for finalized escrow settlement.</p></header>
    {!client.current && <section><h2>Choose your wallet</h2><div className="solana-field"><label htmlFor="solana-wallet-choice">Wallet Standard wallet</label><select id="solana-wallet-choice" value={choice} onChange={e => setChoice(e.target.value)}>
      <option value="">Select wallet</option>{wallets.map(w => <option key={w.id} value={String(w.id)}>{w.name}</option>)}</select></div>
      <p>Wallet names are unverified. Choosing a wallet does not connect it or request an account. Each connection asks separately after you review the local cluster.</p>
      <button type="button" onClick={() => void selectWallet()}>Use selected wallet</button>
      {!wallets.length && <p>No compatible wallet has registered with this page.</p>}
      <p>Without a wallet you can still open or restore a profile, import a recovery document and check finalized escrow state.</p>
      <button type="button" onClick={() => void selectWallet(false, true)}>Open watch-only without a wallet</button>
      <button type="button" onClick={() => void selectWallet(true)}>Export a locked backup without a wallet</button></section>}
    {watchOnly && <section aria-labelledby="solana-watch-only-title"><h2 id="solana-watch-only-title">Watch-only mode</h2>
      <p>No wallet is in use. This view cannot sign, send, cancel or upgrade anything. It can open or restore a profile,
        import a recovery document, export backups and refresh finalized state. Opening, restoring, importing or refreshing
        may save finalized, failed or dropped outcomes in your encrypted profile, and the recovery document of a proposal that was funded.</p>
      <p>An unsigned transaction created in this profile stays listed as prepared here. A restored one may be recorded as dropped after it expires.
        To act on an escrow, lock the profile, return to wallet selection and use the matching wallet.</p>
    </section>}
    {exportOnly && <section><h2>Locked backup export</h2>
      <p>Only encrypted copies of profiles stored in this browser are available here. Return to wallet selection to open or restore a profile, with a wallet or watch-only.</p>
      {!busy && !snapshot?.profileIds.length && !message && <p>No local profiles found.</p>}
      <button disabled={busy} onClick={() => {
        if (pendingRequest.current || !client.current?.exportOnly) return;
        const previous = client.current; client.current = null; stopPersistence.current?.(); stopPersistence.current = null; previous.dispose();
        setStoragePersistence(null); setSnapshot(null); setError(null); clearPrivate();
      }}>Return to wallet selection</button>
    </section>}
    {!open && !!snapshot?.profileIds.length && <LockedBackup profiles={snapshot.profileIds} busy={busy}
      send={async command => (await request(command)) ?? undefined} />}
    {privateControls && <section><h2>Your encrypted recovery profile</h2>
      {storagePersistence && <p role="status" data-testid="solana-storage-persistence" data-storage-persistence={storagePersistence.status}>
        <strong>Browser storage persistence:</strong> {STORAGE_PERSISTENCE_COPY[storagePersistence.status]}
      </p>}
      {!open ? <><div className="solana-field"><label htmlFor="solana-profile-choice">Profile</label><select id="solana-profile-choice" disabled={busy} value={profile} onChange={e => setProfile(e.target.value)}><option value="">Choose an existing profile</option>
        {snapshot?.profileIds.map(id => <option key={id} value={id}>{id}</option>)}</select></div>
        <label>Profile passphrase<input type="password" disabled={busy} value={passphrase} autoComplete="off" onChange={e => setPassphrase(e.target.value)} /></label>
        <div className="solana-actions">
          <button disabled={busy || !profile || !passphrase} onClick={() => { const p = passphrase; clearPrivate(); void request({ type: 'profile.unlock', profileId: profile, passphrase: p }); }}>Unlock recovery profile</button>
          <button disabled={busy || !!snapshot?.restoreUncertain} onClick={() => {
            // Selection is not connection: a locked document may retire this binding before any account request.
            const previous = client.current;
            // Disposing the Worker drops its in-memory restore hold, so an unresolved add keeps this binding.
            if (pendingRequest.current || !previous || previous.exportOnly || previous.snapshot()?.profileId !== null || previous.snapshot()?.restoreUncertain) return;
            commandEpoch.current++; client.current = null; stopPersistence.current?.(); stopPersistence.current = null; previous.dispose(); walletScope.current = null; observedProfile.current = null;
            setStoragePersistence(null); setSnapshot(null); setError(null); setChoice(''); clearPrivate();
          }}>{watchOnly ? 'Return to wallet selection' : 'Choose a different wallet'}</button></div>
        <h3>Create a new profile</h3>
        <label>Passphrase for the new profile<input type="password" disabled={busy} value={createPass} minLength={12} maxLength={1024} autoComplete="new-password"
          aria-describedby="solana-create-help" onChange={e => setCreatePass(e.target.value)} /></label>
        <label>Confirm passphrase for the new profile<input type="password" disabled={busy} value={createConfirm} minLength={12} maxLength={1024} autoComplete="new-password"
          aria-invalid={createMismatch} aria-describedby="solana-create-help" onChange={e => setCreateConfirm(e.target.value)} /></label>
        <p id="solana-create-help">Use at least 12 characters. There is no passphrase reset: a typo here locks this profile for good, and its encrypted backups need the same passphrase.
          Store the passphrase separately from your encrypted backup.</p>
        {createMismatch && <p role="alert">The passphrases do not match.</p>}
        <div className="solana-actions"><button disabled={busy || !createReady} onClick={() => {
          if (pendingRequest.current || !createReady) return;
          const p = createPass; clearPrivate(); void request({ type: 'profile.create', passphrase: p });
        }}>Create recovery profile</button></div></>
        : <><p>Profile: <code>{snapshot?.profileId}</code></p>{snapshot?.wallet && <p>Connected wallet: <code>{snapshot.wallet.address}</code></p>}<div className="solana-actions"><button onClick={() => { lockWatch.current.userLock = true; clearPrivate(); void request({ type: 'profile.lock' }); }}>Lock profile</button>
          <button disabled={busy} onClick={() => void request({ type: 'backup.export' })}>Export encrypted backup</button>
          <button disabled={blocked} onClick={() => void request({ type: 'refresh' })}>Refresh finalized state</button></div>
          <p data-testid="session-lock-note">{watchOnly ? WATCH_LOCK_NOTE : SESSION_LOCK_NOTE}</p></>}
    </section>}
    {!open && autoLocked && <div role="status" data-testid="auto-lock-notice"><strong>Locked automatically</strong> {watchOnly ? WATCH_AUTO_LOCK_NOTICE : AUTO_LOCK_NOTICE}</div>}
    {reviewExpired && !snapshot?.review && !migration && <p role="status" data-testid="review-expired-notice">{REVIEW_EXPIRED_NOTICE}</p>}
    {privateControls && !watchOnly && verificationProfile && <LocalBackupVerification key={verificationProfile}
      profileId={verificationProfile} busy={blocked || !!snapshot?.review} verify={verifyBackup} />}
    {privateControls && !open && snapshot?.restoredProfileId && <p role="status">Backup saved as profile <code>{snapshot.restoredProfileId}</code>.
      It is locked. Choose this profile and unlock it with the new passphrase before importing the file again.</p>}
    {privateControls && !open && snapshot?.restoreUncertain && <div role="alert"><p>{LOCAL_RESTORE_UNCERTAIN}</p>
      <button disabled={busy} onClick={() => void request({ type: 'status' })}>Recheck stored profiles</button></div>}
    {privateControls && !open && <section><h2>Restore an encrypted backup</h2>
      <label>Encrypted backup<input ref={backupInput} type="file" disabled={busy} onChange={e => readBackup(e.target.files?.[0])} /></label>
      <label>Backup passphrase<input type="password" disabled={busy} value={sourcePass} autoComplete="off" onChange={e => setSourcePass(e.target.value)} /></label>
      <label>New profile passphrase<input type="password" disabled={busy} value={newPass} autoComplete="off" onChange={e => setNewPass(e.target.value)} /></label>
      <button disabled={busy || !backup || !sourcePass || !newPass || !!snapshot?.restoreUncertain} onClick={() => { if (!backup || pendingRequest.current) return; const bytes = backup, s = sourcePass, d = newPass; backupBytes.current = null; clearPrivate(); void request({ type: 'backup.restore', bytes, sourcePassphrase: s, destinationPassphrase: d }); }}>Restore with a fresh key</button>
      <p>Restored transactions are reconciled with finalized chain state. They are never resent automatically.</p>
    </section>}
    {open && !watchOnly && <section><h2>Compose a seller funding proposal</h2>
      <p>Fill in native SOL terms for this local validator. Composing does not sign, send, save or establish peer acceptance.
        Deadlines count from the finalized chain time, not this device's clock.</p>
      {draftInput('seller', 'Seller address (your wallet, checked when you connect)', 44)}
      {draftInput('buyer', 'Buyer address', 44)}
      {draftInput('amountBaseUnits', 'Principal in lamports (1 SOL = 1000000000 lamports)', 20, true)}
      {draftInput('fiatCurrency', 'Fiat currency code (three capital letters)', 3)}
      {draftInput('fiatMinorUnits', 'Fiat amount in minor units (12500 with 2 decimal places is 125.00)', 39, true)}
      <div className="solana-field"><label htmlFor="solana-compose-fiatScale">Fiat decimal places</label><select id="solana-compose-fiatScale" value={draft.fiatScale} disabled={blocked} onChange={event => setDraft({ ...draft, fiatScale: event.target.value })}>
        {['0', '1', '2', '3', '4', '5', '6'].map(scale => <option key={scale} value={scale}>{scale}</option>)}</select></div>
      {draftInput('acceptWindowSeconds', 'Time left to fund, in seconds', 6, true)}
      {draftInput('escrowWindowSeconds', 'Time until escrow expiry, in seconds (at least 1800 plus the submit margin, at most 604800)', 6, true)}
      <div className="solana-field"><label htmlFor="solana-compose-paymentInstructions">Private payment instructions</label><textarea id="solana-compose-paymentInstructions" rows={4} value={draft.paymentInstructions} maxLength={4096} spellCheck={false} disabled={blocked} onChange={event => setDraft({ ...draft, paymentInstructions: event.target.value })} /></div>
      <button disabled={blocked || Object.values(draft).some(entry => !entry)} onClick={() => void compose()}>Compose proposal</button>
      {composed && <div data-composed-terms={composed.termsHash}>
        <p>Composed terms SHA-256: <code>{composed.termsHash}</code>. The proposal JSON is copied to the form below. Composing did not save it.</p>
        <p>The private agreement holds the fiat amount and payment instructions in plain text. This app does not keep it, and it cannot be
          rebuilt from the proposal. Download it now, keep a copy, and share it only with the buyer over a private channel.</p>
        <div className="solana-actions">
          <button onClick={() => download(new TextEncoder().encode(composed.privateAgreementJson), `solana-private-agreement-${composed.termsHash}.json`, 'application/json')}>Download private agreement JSON</button>
          <button onClick={() => download(new TextEncoder().encode(composed.proposalJson), `solana-funding-proposal-${composed.termsHash}.json`, 'application/json')}>Download proposal JSON</button>
        </div></div>}
    </section>}
    {open && !watchOnly && <section><h2>Save a seller funding proposal</h2>
      <p>Paste the complete proposal JSON for this local validator. Saving retains the fixed terms in your encrypted profile. Peer acceptance has not been established, and saving does not prepare or send a transaction.</p>
      <div className="solana-field"><label htmlFor="solana-funding-proposal-json">Funding proposal JSON</label><textarea id="solana-funding-proposal-json" rows={5} value={proposal} maxLength={4096} disabled={blocked} onChange={e => setProposal(e.target.value)} /></div>
      <button disabled={blocked || !proposal} onClick={() => { if (pendingRequest.current) return; const text = proposal; setProposal(''); void request({ type: 'funding.proposal.import', text }); }}>Save seller funding proposal</button>
      <p>Retained trade bindings: {snapshot?.tradeCapacity.used} of {snapshot?.tradeCapacity.limit}. Existing recovery remains available when a restored profile exceeds this admission limit.</p>
      {snapshot?.readOnlyRecords && <p data-testid="solana-read-only-records">Read-only records this local configuration cannot use: {snapshot.readOnlyRecords.used} of {snapshot.readOnlyRecords.limit}. They take none of the slots above and stay in your encrypted profile.</p>}
    </section>}
    {snapshot?.proposals.map(proposal => { const fundBadge = solanaProposalFundState(proposal), proposalCopyable = proposal.bindingStatus === 'available' && !proposal.recoveryRetained && !proposal.escrowConflict, copyScope = `proposal:${proposal.id}`; return <section key={proposal.id} data-proposal-id={proposal.id} data-binding-status={proposal.bindingStatus}
      data-proposal-state={proposal.state} data-wallet-connected={String(proposal.walletConnected)}>
      <h2>Saved proposal</h2>
      <p data-testid="solana-fund-status" data-fund-state={fundBadge.state}><strong>Fund status: {fundBadge.label}</strong>. {fundBadge.note}</p>
      <p>Peer acceptance has not been established. Saving these terms does not prepare or send a transaction.</p>
      <p>Finalized escrow observation: {proposal.state}. Chain time: {proposal.chainTimeSeconds ?? 'Unavailable'}.</p>
      {proposal.restored && <p>Original provenance preserved after restore</p>}
      {proposal.bindingStatus === 'configuration-mismatch' && <p>Saved with a different local configuration</p>}
      {proposal.bindingStatus === 'unsupported' && <p>These terms are unsupported by this build</p>}
      {proposal.escrowConflict && <p>Another retained binding uses this escrow</p>}
      {proposal.recoveryRetained && <p>A recovery document is retained; use its settlement section</p>}
      <dl><dt>Terms SHA-256</dt><dd>{proposal.binding.tradeId}</dd><dt>Local network</dt><dd>{proposal.binding.networkId}</dd>
        <dt>Deployment</dt><dd>{proposal.binding.deploymentId}</dd><dt>Escrow</dt><dd>{proposal.escrow ?? 'Unavailable under this configuration'}</dd>
        {[
          ['Network genesis', proposal.terms.genesisHash], ['Wallet chain', 'solana:localnet'], ['Immutable program', proposal.terms.programId], ['Order ID', proposal.terms.orderId],
          ['Seller', proposal.terms.seller], ['Buyer', proposal.terms.buyer], ['Asset', 'Native SOL'], ['Mint', 'None'], ['Token program', 'None'],
          ['Private agreement SHA-256', proposal.terms.privateAgreementHash], ['Capabilities SHA-256', proposal.terms.capabilitiesHash],
          ['Seller nonce', proposal.terms.sellerNonce], ['Revision', proposal.terms.revision], ['Principal (lamports)', proposal.terms.amountBaseUnits],
          ['Acceptance deadline (chain seconds)', proposal.terms.acceptBeforeSeconds], ['Escrow expiry (chain seconds)', proposal.terms.escrowExpirySeconds],
        ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      {proposalCopyable && <div className="solana-actions" data-testid="solana-copy-actions">
        <button type="button" onClick={() => void copyWithFallback(copyScope, 'trade ID', proposal.binding.tradeId)}>Copy trade ID</button>
        {proposal.escrow && <button type="button" onClick={() => void copyWithFallback(copyScope, 'escrow PDA', proposal.escrow!)}>Copy escrow PDA</button>}
      </div>}
      {copyFeedback?.scope === copyScope && <p role="status" data-testid="solana-copy-status" data-copy-status={copyFeedback.status}>
        {copyFeedback.status === 'copied' ? `Copied ${copyFeedback.label}: ` : `Clipboard unavailable. Copy ${copyFeedback.label} manually: `}<code>{copyFeedback.value}</code></p>}
      {proposalCopyable && manualRisk(proposal.binding.tradeId, 'seller', proposal.manualRiskAcknowledged)}
      {!watchOnly && proposalCopyable && <div className="solana-actions">
        <button disabled={blocked || !proposal.manualRiskAcknowledged} onClick={() => void request({ type: 'funding.wallet.connect', proposalId: proposal.id })}>Connect seller wallet</button>
        <button disabled={blocked || !proposal.manualRiskAcknowledged || !proposal.walletConnected || proposal.state !== 'absent' ||
          proposal.intents.some(intent => !['finalized', 'failed', 'dropped', 'cancelled'].includes(intent.state)) ||
          proposal.intents.some(intent => intent.action === 'fund' && intent.state === 'dropped' && !proposal.intents.some(next => next.replacementOf === intent.id))}
          onClick={() => void request({ type: 'funding.prepare', proposalId: proposal.id })}>Review funding</button>
      </div>}
      {proposalCopyable && journal(proposal.binding.tradeId, proposal.journalVersion)}
      <ul>{proposal.intents.map(intent => <li key={intent.id}>{intent.action}: {intent.state} {intent.signature && <code>{intent.signature}</code>}
        {intent.signature && proposalCopyable && <button type="button" onClick={() => void copyWithFallback(copyScope, 'transaction signature', intent.signature!)}>Copy signature</button>}
        {!watchOnly && intent.action === 'fund' && intent.state === 'dropped' && !proposal.intents.some(next => next.replacementOf === intent.id) &&
          proposalCopyable &&
          <button disabled={blocked || !proposal.manualRiskAcknowledged || !proposal.walletConnected || proposal.state !== 'absent' ||
            proposal.intents.some(record => !['finalized', 'failed', 'dropped', 'cancelled'].includes(record.state))}
            onClick={() => void request({ type: 'funding.prepare', proposalId: proposal.id, rebuildOf: intent.identity ?? intent.id })}>Review new funding after this definitive drop</button>}
        {!proposal.recoveryRetained && intentDiagnostic(proposal.intentDiagnostics, intent, watchOnly)}
      </li>)}</ul>
      {!watchOnly && proposal.canArchive === true && archiveControl('proposal', proposal.id, snapshot.tradeCapacity)}
      {!watchOnly && proposal.canRemoveMismatched === true && removeMismatchedControl('proposal', proposal.id, true)}
    </section>; })}
    {open && <section><h2>Import the original recovery document</h2>
      <div className="solana-field"><label htmlFor="solana-recovery-json">Recovery JSON</label><textarea id="solana-recovery-json" rows={5} value={recovery} maxLength={16384} onChange={e => setRecovery(e.target.value)} /></div>
      <div className="solana-field"><label htmlFor="solana-recovery-role">Your role</label><select id="solana-recovery-role" value={role} onChange={e => setRole(e.target.value as 'seller' | 'buyer')}><option value="seller">Seller</option><option value="buyer">Buyer</option></select></div>
      <button disabled={blocked || !recovery} onClick={() => void request({ type: 'recovery.import', text: recovery, role })}>Verify and save recovery document</button>
      <p>The document must name this local validator and the original immutable program. The escrow must already be funded.</p>
    </section>}
    {snapshot?.trades.map(trade => { const mismatch = trade.bindingStatus === 'configuration-mismatch', fundBadge = solanaTradeFundState(trade), copyScope = `trade:${trade.id}`; return <section key={trade.id} data-trade-id={trade.id} data-binding-status={trade.bindingStatus ?? 'available'} data-chain-state={trade.state} data-paid-out={String(trade.paidOut)}>
      <h2>Escrow settlement</h2>
      <p data-testid="solana-fund-status" data-fund-state={fundBadge.state}><strong>Fund status: {fundBadge.label}</strong>. {fundBadge.note}</p>
      {mismatch && <p data-testid="trade-config-mismatch">Saved with a different local validator configuration (network, program or asset pin mismatch). Chain and wallet actions are disabled in this read-only view; you can still export the public recovery JSON below.</p>}
      <dl><dt>Local network</dt><dd>{trade.networkId}</dd><dt>Network genesis</dt><dd>{trade.genesisHash}</dd>
        <dt>Wallet chain</dt><dd>{trade.walletChain}</dd><dt>Escrow</dt><dd>{trade.escrow}</dd><dt>Terms SHA-256</dt><dd>{trade.id}</dd><dt>Principal</dt><dd>{trade.amountBaseUnits} lamports</dd>
        <dt>Seller</dt><dd>{trade.seller}</dd><dt>Buyer</dt><dd>{trade.buyer}</dd><dt>Finalized state</dt><dd>{trade.state}{trade.paidOut ? ' · paid out' : ''}</dd>
        <dt>Finalized chain time</dt><dd>{trade.chainTimeSeconds ?? 'Unavailable'}</dd><dt>Deadline</dt><dd>{utc(trade.deadlineSeconds) ?? 'Date out of range'} (chain second {trade.deadlineSeconds})</dd></dl>
      <div className="solana-actions" data-testid="solana-copy-actions">
        <button type="button" onClick={() => void copyWithFallback(copyScope, 'trade ID', trade.id)}>Copy trade ID</button>
        <button type="button" onClick={() => void copyWithFallback(copyScope, 'escrow PDA', trade.escrow)}>Copy escrow PDA</button>
      </div>
      {copyFeedback?.scope === copyScope && <p role="status" data-testid="solana-copy-status" data-copy-status={copyFeedback.status}>
        {copyFeedback.status === 'copied' ? `Copied ${copyFeedback.label}: ` : `Clipboard unavailable. Copy ${copyFeedback.label} manually: `}<code>{copyFeedback.value}</code></p>}
      {!mismatch && <ul data-testid="deadline-notes">{deadlineNotes(trade).map(note => <li key={note}>{note}</li>)}</ul>}
      {trade.restored && <p>Recovered into this fresh profile. Original transaction provenance is preserved.</p>}
      <button disabled={blocked} onClick={() => void request({ type: 'recovery.export', tradeId: trade.id })}>Export public recovery JSON</button>
      <p>Public file: original trade terms, wallet addresses and deployment identity. Keep an encrypted backup for your private profile and transaction journal.</p>
      {!mismatch && manualRisk(trade.id, trade.role, trade.manualRiskAcknowledged)}
      {!mismatch && watchOnly && <h3>Exits at the last finalized check</h3>}
      {!mismatch && !watchOnly && <>
      <button disabled={blocked || !trade.manualRiskAcknowledged} onClick={() => void request({ type: 'wallet.connect', tradeId: trade.id })}>Connect {trade.role} wallet</button>
      {trade.role === 'seller' && <label className="solana-check"><input type="checkbox" disabled={blocked || !trade.manualRiskAcknowledged || snapshot.wallet?.tradeId !== trade.id} checked={received[trade.id] === true} onChange={e => setReceived({ ...received, [trade.id]: e.target.checked })} />I checked my bank account and received the agreed fiat payment.</label>}
      <div className="solana-actions"><button {...describedBy(trade, 'release')} disabled={blocked || !trade.manualRiskAcknowledged || !trade.canRelease || !received[trade.id]} onClick={() => void prepare(trade, 'release')}>Review release</button>
        <button {...describedBy(trade, 'refund')} disabled={blocked || !trade.manualRiskAcknowledged || !trade.canRefund} onClick={() => void prepare(trade, 'refund')}>Review refund</button>
        <button {...describedBy(trade, 'payout')} disabled={blocked || !trade.manualRiskAcknowledged || !trade.canPayout} onClick={() => void prepare(trade, 'payout')}>Review separate payout</button></div>
      </>}
      {!mismatch && trade.exitReasons && <ul data-testid="exit-notes">{(['release', 'refund', 'payout'] as const).map(exit => <li key={exit} id={exitNoteId(trade, exit)} data-exit={exit} data-exit-reason={trade.exitReasons[exit]}>
        {watchOnly && watchExitState(exit, trade)}{(watchOnly ? watchExitNote : exitNote)(exit, trade.exitReasons[exit], trade)}{' '}{!watchOnly && localBlock(exit, trade, snapshot.wallet?.tradeId === trade.id, received[trade.id] === true)}</li>)}</ul>}
      {!mismatch && !watchOnly && trade.rentTopUpLamports !== null && <label>Maximum rent top-up (lamports; required: {trade.rentTopUpLamports})<input value={topUp[trade.id] ?? '0'} inputMode="numeric" onChange={e => setTopUp({ ...topUp, [trade.id]: e.target.value })} /></label>}
      {!mismatch && trade.payoutBlockedBy.length > 0 && <p>Payout condition: {trade.payoutBlockedBy.join(', ')}</p>}
      {!mismatch && trade.payoutRecipientBlock && <p data-payout-recipient-block={trade.payoutRecipientBlock.reason}>No payout was sent. The SOL is still in escrow for the fixed recipient <code>{trade.payoutRecipientBlock.recipient}</code>. {trade.payoutRecipientBlock.reason === 'recipient-executable'
        ? 'That address is a program account, so this payout cannot be delivered to it.'
        : `With this principal that wallet would still be ${trade.payoutRecipientBlock.shortfallLamports} lamports below the ${trade.payoutRecipientBlock.rentExemptMinimum} lamports the network requires it to hold. Once its own balance is at least ${trade.payoutRecipientBlock.rentExemptMinimum} lamports, review the payout again.`}</p>}
      {!mismatch && journal(trade.id, trade.journalVersion)}
      {!mismatch && <ul>{trade.intents.map(intent => <li key={intent.id}>{intent.action}: {intent.state} {intent.signature && <code>{intent.signature}</code>}
        {intent.signature && <button type="button" onClick={() => void copyWithFallback(copyScope, 'transaction signature', intent.signature!)}>Copy signature</button>}
        {intentDiagnostic(trade.intentDiagnostics, intent, watchOnly, trade.paidOut)}
        {!watchOnly && intent.canRebuild === true && intent.state === 'dropped' && ['release', 'refund', 'payout'].includes(intent.action) && <button disabled={blocked || !trade.manualRiskAcknowledged || (intent.action === 'release' && !received[trade.id])}
          onClick={() => void prepare(trade, intent.action as RecoveryAction, intent.identity ?? intent.id)}>Review a new {intent.action} after this definitive drop</button>}</li>)}</ul>}
      {!watchOnly && !mismatch && trade.canArchive === true && archiveControl('trade', trade.id, snapshot.tradeCapacity)}
      {!watchOnly && mismatch && trade.canRemoveMismatched === true && removeMismatchedControl('trade', trade.id, trade.recoveryExported === true)}
    </section>; })}
    {!watchOnly && snapshot?.review && <section aria-labelledby="solana-review-title" data-review-id={snapshot.review.id}><h2 id="solana-review-title">Review this exact transaction</h2>
      <dl>{snapshot.review.fields.map(field => <div key={field.label}><dt>{field.label}</dt><dd>{field.value}</dd></div>)}</dl>
      <p data-testid="review-seconds-left">{reviewCountdown(snapshot.review.expiresAtMs, now)}</p>
      <p>Your wallet signs only this message. The client records the transaction signature before one broadcast attempt.</p>
      <button disabled={busy} onClick={() => void request({ type: 'review.confirm', reviewId: snapshot.review!.id })}>Confirm and sign in wallet</button>
      <button onClick={() => void request({ type: 'review.cancel' })}>Cancel transaction review</button></section>}
    {failure && <p role="alert" data-error-code={failure.code ?? undefined} data-tone={failure.tone ?? undefined}>{failure.text}{failure.code && ' '}{failure.code && <code>{failure.code}</code>}</p>}
  </main>;
}
