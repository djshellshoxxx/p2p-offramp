import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createLocalnetWalletDiscovery, type DiscoveredWallet, type Eip1193Provider,
  type LocalnetWalletDiscovery } from '../../../../packages/wallet/localnet.ts';
import { checkDisplayText } from '../ui/trade/display-text.ts';

interface Props {
  readonly disabled: boolean;
  readonly onActive: (active: boolean) => void;
  readonly onSelect: (provider: Eip1193Provider, name: string) => boolean;
}

interface SafeChoice {
  readonly handle: DiscoveredWallet['handle'];
  readonly id: string;
  readonly name: string;
  readonly rdns: string;
}

const LINE_SEPARATOR = /[\r\n\u2028\u2029]/;
const VALID_RDNS = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const MAX_RDNS_LENGTH = 255;

function readOwnEnumerableData(obj: unknown, key: string): { readonly ok: boolean; readonly value: unknown } {
  if (typeof obj !== 'object' || obj === null) return { ok: false, value: undefined };
  try {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc || !desc.enumerable || !Object.hasOwn(desc, 'value')) {
      return { ok: false, value: undefined };
    }
    return { ok: true, value: desc.value };
  } catch {
    return { ok: false, value: undefined };
  }
}

function extractSafeChoice(choice: unknown): SafeChoice | null {
  try {
    const handleSlot = readOwnEnumerableData(choice, 'handle');
    const infoSlot = readOwnEnumerableData(choice, 'info');
    if (!handleSlot.ok || !infoSlot.ok) return null;
    const idSlot = readOwnEnumerableData(handleSlot.value, 'id');
    const nameSlot = readOwnEnumerableData(infoSlot.value, 'name');
    const rdnsSlot = readOwnEnumerableData(infoSlot.value, 'rdns');
    if (!idSlot.ok || !nameSlot.ok || !rdnsSlot.ok) return null;
    const handleId = idSlot.value;
    const name = nameSlot.value;
    const rdns = rdnsSlot.value;
    if (
      typeof handleId !== 'string' ||
      handleId.trim().length === 0 ||
      LINE_SEPARATOR.test(handleId) ||
      typeof name !== 'string' ||
      name.trim().length === 0 ||
      LINE_SEPARATOR.test(name) ||
      typeof rdns !== 'string' ||
      rdns.length > MAX_RDNS_LENGTH ||
      !VALID_RDNS.test(rdns) ||
      !checkDisplayText(name).ok ||
      !checkDisplayText(rdns).ok
    ) {
      return null;
    }
    return Object.freeze({
      handle: handleSlot.value as DiscoveredWallet['handle'],
      id: handleId,
      name,
      rdns,
    });
  } catch {
    return null;
  }
}

/** Only a locked document owns these short-lived handles. Provider metadata never grants authority. */
export function LocalnetWalletPicker({ disabled, onActive, onSelect }: Props) {
  const id = useId(), round = useRef<LocalnetWalletDiscovery | null>(null);
  const find = useRef<HTMLButtonElement>(null), returnFocus = useRef(false);
  const searchingRef = useRef(false), choosingRef = useRef(false);
  const [choices, setChoices] = useState<readonly SafeChoice[]>([]);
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
    const hide = () => { if (document.visibilityState !== 'visible') close(); };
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
      setMessage('Looking for local wallets for three seconds…');
      onActive(true);
      if (round.current !== current || document.visibilityState !== 'visible') {
        if (round.current === current) close();
        return;
      }
      const result = await current.discover();
      if (round.current !== current) return;
      if (document.visibilityState !== 'visible') return close();
      if (!result || !result.ok || !Array.isArray(result.value)) {
        return close('Wallet search stopped. Check your test wallet and try again.');
      }
      const visible: SafeChoice[] = [];
      for (let i = 0; i < result.value.length; i++) {
        const safe = extractSafeChoice(result.value[i]);
        if (safe) visible.push(safe);
      }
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

  const choose = (choice: SafeChoice) => {
    const current = round.current;
    if (
      !current ||
      disabled ||
      searching ||
      searchingRef.current ||
      choosingRef.current ||
      document.visibilityState !== 'visible'
    ) return;
    choosingRef.current = true;
    let selected = false;
    try {
      if (!current.isCurrent(choice.handle)) return;
      const provider = current.select(choice.handle);
      if (provider && current === round.current && document.visibilityState === 'visible') {
        selected = onSelect(provider, choice.name);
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
      <li key={choice.id}>
        <button type="button" disabled={disabled} aria-describedby={id + index} onClick={() => choose(choice)}>
          Use <bdi>{choice.name}</bdi>
        </button>
        <span id={id + index}> Wallet {index + 1} · <bdi>{choice.rdns}</bdi> · unverified</span>
      </li>)}</ol>}
  </section>;
}
