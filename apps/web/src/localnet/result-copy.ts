/**
 * Display-only copy for a command the controller refused with a code. It never grants, retries or gates an action.
 * Inline English on purpose: this screen is localnet-only and its copy is outside the locale catalog.
 */
export type ResultTone =
  /** The step may have happened. The only safe advice is to stop, refresh and read the records. */
  | 'unknown-outcome'
  /** The step did not proceed. One sentence says what to do next. */
  | 'action'
  /** No specific advice exists for this code. */
  | 'refused';
export interface ResultCopy {
  readonly tone: ResultTone;
  /** Sentence in front of the literal code, for the generic refusal only. */
  readonly lead?: string;
  readonly text: string;
}

const copy = (tone: ResultTone, text: string): ResultCopy => Object.freeze({ tone, text });
const unknown = (text: string): ResultCopy => copy('unknown-outcome', text);
const action = (text: string): ResultCopy => copy('action', text);

/** Controller codes whose uncertainty, or whose next step, this screen can state without guessing. */
const COPY: ReadonlyMap<string, ResultCopy> = new Map([
  // BROADCAST_UNKNOWN: the wallet request may have reached the network. RELAY_ACK_UNKNOWN: the relay did not acknowledge a
  // publish (take, offer, accept), so the peer may already hold it.
  ['BROADCAST_UNKNOWN', unknown('The wallet may already have sent this transaction, and the app could not confirm it either way. ' +
    'Do not repeat it. Refresh, then read Transaction recovery status on the trade and check your wallet history before doing anything else.')],
  ['RELAY_ACK_UNKNOWN', unknown('The relay did not confirm it received this message, so it may already have been delivered. ' +
    'Do not send it again. Refresh, then read Private negotiations, Transaction recovery status and your wallet history before doing anything else.')],
  ['REVIEW_EXPIRED', action('This wallet review expired. Reviews last 30 seconds. Cancel it if it is still open, prepare a new review, and confirm before the countdown ends.')],
  ['TIMEOUT', action('A step timed out waiting for the wallet or the network. Refresh, check your wallet for an open request and the trade\'s Transaction recovery status, then try again.')],
  ['BUSY', action('Another action is still running. Wait for it to finish, then try again.')],
  ['CHAT_UNAVAILABLE', action('Chat for this trade is not responding, so nothing was saved or sent. Try the message again later. ' +
    'Release, refund, withdrawal and receipt checks work directly on chain without chat.')],
  ['SIGNER_DELEGATED', action('This wallet account is delegated to a contract (EIP-7702), which new trade terms do not support. Nothing was signed. ' +
    'Remove the delegation in your wallet or use another account. Release and refund of an existing escrow are not affected.')],
  ['SIGNER_CONTRACT', action('This wallet account is a contract, which new trade terms do not support. Nothing was signed. ' +
    'Use an ordinary account. Release and refund of an existing escrow are not affected.')],
  ['SIGNER_CHECK_UNAVAILABLE', action('The type of this wallet account could not be read from the chain, so nothing was signed. ' +
    'Check your local node, then prepare a new review. Release and refund of an existing escrow are not affected.')],
  ['RECOVERY_SELECTION_REQUIRED', action('An earlier transaction of this trade is still unresolved, so no new one was prepared. ' +
    'Refresh, then read Transaction recovery status and your wallet history. Do not send the earlier transaction again.')],
  ['NONCE_HELD', action('An earlier transaction of this wallet account still holds its place in the order of transactions, so no new one was prepared. ' +
    'The profile stays open. Read Transaction recovery status and any hold note on each of your trades, refresh after more blocks were mined, then try again.')],
  ['WALLET_REQUIRED', action('Connect your wallet first. Use the wallet listed for your role, then try again.')],
  ['PEER_REACCEPTANCE_REQUIRED', action('Funding needs your peer\'s wallet acceptance of these exact terms to be rechecked first. ' +
    'Use Recheck and resume saved trade if it is offered, otherwise start a new negotiation from Local offers.')],
  ['TOKEN_ALLOWANCE_REQUIRED', action('The token allowance does not cover this trade yet. ' +
    'Review and confirm the exact token allowance, wait for it to finalize, refresh, then review funding.')],
  ['ACCEPTANCE_REQUIRED', action('Both wallets must have accepted these exact terms before this step. ' +
    'Refresh to load your peer\'s acceptance, or start a new negotiation if it never arrives.')],
  ['FIAT_RECEIPT_CONFIRMATION_REQUIRED', action('Release needs your own bank check. ' +
    'Only after you have checked your bank account and received the agreed fiat payment, tick the box on the trade and review release again.')],
  // A lock can interrupt a step after the relay or wallet already acted, so this copy claims nothing about what was done.
  ['LOCKED', action('The profile locked while this was running. ' +
    'Unlock it, reconnect your wallet, refresh, and check the trade\'s Transaction recovery status before trying again.')],
  // Ending is final here, so a negotiation whose cancel or reject could not be sent stays open. NEGOTIATION_DELIVERY_UNKNOWN
  // (ended here, delivery unconfirmed) has its own notice.
  ['NEGOTIATION_STILL_OPEN', action('The offer was withdrawn. Some takes are still open because the app could not send their cancel, ' +
    'so those buyers have not been told. Under Private negotiations, select each open one and use Cancel negotiation.')],
  ['NEGOTIATION_PARTLY_OPEN', action('The offer was withdrawn. At least one negotiation ended here, but the relay did not confirm delivery, ' +
    'so that buyer may still see it as open. Others are still open because the app could not send their cancel. ' +
    'Under Private negotiations, select each open one and use Cancel negotiation.')],
  ['AD_EDIT_STILL_OPEN', action('The updated offer was published. Some requests for the older version are still open because the app could not send their cancel, ' +
    'so those buyers have not been told. Under Private negotiations, select each open one and use Cancel negotiation.')],
  ['AD_EDIT_PARTLY_OPEN', action('The updated offer was published. At least one request for the older version ended here, but the relay did not confirm delivery, ' +
    'so that buyer may still see it as open. Others are still open because the app could not send their cancel. ' +
    'Under Private negotiations, select each open one and use Cancel negotiation.')],
  ['NEGOTIATION_END_NOT_SENT', action('This negotiation is still open. The relay connection was not free, so nothing was sent and your peer has not been told. ' +
    'Wait a moment, then end it again under Private negotiations.')],
  ['STALE_BLOCK', action('The local chain has no recent block. Mine a block on your local node, refresh, then try again.')],
  ['WITHDRAWAL_UNAVAILABLE', action('No finalized deferred credit is waiting to be withdrawn for this trade right now. Refresh chain state before trying again.')],
  ['DEFERRED_CREDIT_PENDING', action('This settled trade cannot be archived while deferred payout credit is waiting in the escrow or could not be read, and nothing was deleted. Connect the recipient wallet, refresh, and use Review withdrawal on the trade card first.')],
]);

const GENERIC: ResultCopy = Object.freeze({ tone: 'refused', lead: 'The operation was refused:',
  text: 'Review the current profile, wallet, and trade state before trying again.' });

/** Copy for one controller code. The caller prints the literal code in a `<code>` element beside it. */
export function resultCopy(code: string): ResultCopy { return COPY.get(code) ?? GENERIC; }
