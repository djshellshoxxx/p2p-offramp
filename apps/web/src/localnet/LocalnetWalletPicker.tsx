import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createLocalnetWalletDiscovery, type DiscoveredWallet, type Eip1193Provider,
  type LocalnetWalletDiscovery } from '../../../../packages/wallet/localnet.ts';
import { checkDisplayText } from '../ui/trade/display-text.ts';

interface Props {
  readonly disabled: boolean;
  readonly onActive: (active: boolean) => void;
  readonly onSelect: (provider: Eip1193Provider, name: string) => boolean;
}

function isSafeChoice(choice: DiscoveredWallet): boolean {
  return (
    typeof choice === 'object' &&
    choice !== null &&
    typeof choice.handle === 'object' &&
    choice.handle !== null &&
    typeof choice.handle.id === 'string' &&
    choice.handle.id.length > 0 &&
    typeof choice.info === 'object' &&
    choice.info !== null &&
    typeof choice.info.name === 'string' &&
    choice.info.name.trim().length > 0 &&
    !choice.info.name.includes('\n') &&
    typeof choice.info.rdns === 'string' &&
    choice.info.rdns.trim().length > 0 &&
    !choice.info.rdns.includes('\n') &&
    checkDisplayText(choice.info.name).ok &&
    checkDisplayText(choice.info.rdns).ok
  );
}

/** Only a locked document owns these short-lived handles. Provider metadata never grants authority. */
export function LocalnetWalletPicker({ disabled, onActive, onSelect }: Props) {
  const id = useId(), round = useRef<LocalnetWalletDiscovery | null>(null);
  const find = useRef<HTMLButtonElement>(null), returnFocus = useRef(false);
  const searchingRef = useRef(false), choosingRef = useRef(false);
  const [choices, setChoices] = useState<readonly DiscoveredWallet[]>([]);
  const [searching, setSearching] = useState(false), [message, setMessage] = useState('');
  const dispose = useCallback(() => {
    const current = round.current;
    round.current = null;
    searchingRef.current = false;
    choosingRef.current = false;
    try {
      current?.dispose();
    } catch {
      /* Never let a provider cleanup failure block state reset. */
    } finally {
      try { onActive(false); } catch { /* Best-effort callback. */ }
    }
  }, [onActive]);
  const close = useCallback((status = '') => {
    dispose(); setChoices([]); setSearching(false); setMessage(status);
  }, [dispose]);
  useEffect(() => {
    const hide = () => { if (document.visibilityState === 'hidden') close(); };
    document.addEventListener('visibilitychange', hide);
    return () => { document.removeEventListener('visibilitychange', hide); dispose(); };
  }, [close, dispose]);
  useEffect(() => { if (disabled && (round.current || searchingRef.current)) close(); }, [disabled, close]);
  useEffect(() => {
    if (returnFocus.current && !searching) { returnFocus.current = false; find.current?.focus(); }
  }, [searching]);

  const search = async () => {
    if (disabled || searching || searchingRef.current || document.visibilityState !== 'visible') return;
    close();
    searchingRef.current = true;
    let current: LocalnetWalletDiscovery | null = null;
    try {
      current = createLocalnetWalletDiscovery();
      round.current = current;
      setSearching(true);
      onActive(true);
      setMessage('Looking for local wallets for three seconds…');
      const result = await current.discover();
      if (round.current !== current) return;
      if (document.visibilityState !== 'visible') return close();
      if (!result.ok) return close('Wallet search stopped. Check your test wallet and try again.');
      const visible = result.value.filter(isSafeChoice);
      if (!visible.length) return close('No compatible wallet announced itself. Check your test wallet and try again.');
      searchingRef.current = false;
      setChoices(visible);
      setSearching(false);
      setMessage('Wallet names and domains are unverified. Check your wallet independently before connecting.');
    } catch {
      if (!current || round.current === current) {
        close('Wallet search failed. Check your test wallet and try again.');
      }
    }
  };

  const choose = (choice: DiscoveredWallet) => {
    const current = round.current;
    if (
      !current ||
      disabled ||
      searching ||
      searchingRef.current ||
      choosingRef.current ||
      document.visibilityState !== 'visible' ||
      !isSafeChoice(choice) ||
      !current.isCurrent(choice.handle)
    ) return;
    choosingRef.current = true;
    let selected = false;
    try {
      const provider = current.select(choice.handle);
      if (provider && current === round.current && document.visibilityState === 'visible') {
        selected = onSelect(provider, choice.info.name);
      }
    } catch { /* Never display provider diagnostics. */ } finally {
      choosingRef.current = false;
    }
    if (current !== round.current) return;
    close(selected ? 'Wallet selected. Open a profile, then choose Connect wallet.' : 'Could not select this wallet. Check the current wallet and search again.');
    find.current?.focus();
  };

  return <section aria-label="Choose a local wallet" className="localnet-wallet-picker">
    <p className="helper">Find test wallets in this browser while your profile is locked. Searching and selecting a wallet do not request an account.</p>
    <div className="actions">
      <button ref={find} type="button" disabled={disabled || searching} onClick={() => void search()}>Find wallets</button>
      {(searching || choices.length > 0) && <button type="button" onClick={() => {
        close('Wallet search cancelled.');
        if (searching) returnFocus.current = true; else find.current?.focus();
      }}>Cancel search</button>}
    </div>
    <p role="status">{message}</p>
    {choices.length > 0 && <ol>{choices.map((choice, index) =>
      <li key={choice.handle.id}>
        <button type="button" disabled={disabled} aria-describedby={id + index} onClick={() => choose(choice)}>
          Use <bdi>{choice.info.name}</bdi>
        </button>
        <span id={id + index}> Wallet {index + 1} · <bdi>{choice.info.rdns}</bdi> · unverified</span>
      </li>)}</ol>}
  </section>;
}
