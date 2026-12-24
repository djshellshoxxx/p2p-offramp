/**
 * Plain-English reading of the relay state and of a missing wallet, for the localnet screen. Display only.
 *
 * The snapshot carries the relay pool state as a raw token: idle, connecting, open, backoff, blocked, failed or banned
 * (packages/relay/src/pool.ts), `closed` before a pool exists, or `degraded` when the controller reports an open relay
 * with a feed that is behind. Without a sentence, a dead relay looks like an empty market. These notes never carry
 * relay-supplied text: an unknown token reads as not connected and is never echoed.
 */

const NOT_CONNECTED = 'Relay not connected: offers cannot load.';

/** One sentence for the session status line. */
export function relayStatusNote(state: string): string {
  switch (state) {
    case 'open': return 'The relay is connected. Offers and messages can arrive.';
    case 'degraded': return 'The relay is connected, but some updates were missed. Offers and messages may be incomplete.';
    case 'connecting': return 'Connecting to the relay. Offers and messages cannot load yet.';
    case 'idle': return 'Not connected to the relay yet. Offers and messages cannot load.';
    case 'closed': return 'No relay connection yet. It opens when a profile is unlocked.';
    case 'backoff': return 'The relay connection dropped. Trying again shortly. Offers and messages cannot load until it is back.';
    case 'blocked': return 'The relay connection is blocked by this app\'s network policy. Offers and messages cannot load.';
    case 'failed': return 'The relay connection failed after several tries. Offers and messages cannot load. Check the local relay, then reload.';
    case 'banned': return 'This relay was disconnected for sending invalid data. Offers and messages cannot load from it.';
    default: return 'The relay state is unknown. Offers and messages may not load.';
  }
}

/** The line that replaces "No current verified offers." when the empty list may only mean the relay is down. Null while the relay is open. */
export function relayOffersNote(state: string): string | null {
  switch (state) {
    case 'open': return null;
    case 'degraded': return 'The relay is connected, but some updates were missed. The offers below may be incomplete.';
    case 'connecting': return `${NOT_CONNECTED} Connecting now.`;
    case 'backoff': return `${NOT_CONNECTED} The connection dropped and will be retried.`;
    case 'blocked': return `${NOT_CONNECTED} This app's network policy blocks the relay.`;
    case 'failed': return `${NOT_CONNECTED} The connection failed after several tries. Check the local relay, then reload.`;
    case 'banned': return `${NOT_CONNECTED} The relay was disconnected for sending invalid data.`;
    default: return NOT_CONNECTED;
  }
}

/** Why Publish sell offer and Request private terms are off. Null once an account is connected. */
export function walletNote(account: string | null | undefined): string | null {
  return account ? null : 'No wallet account is connected. Use Connect wallet above to publish a sell offer or request private terms.';
}
