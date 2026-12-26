/**
 * Accessible, zero-dependency clipboard copy helper with explicit manual-selection fallback.
 * Intended strictly for public identifiers (trade IDs, escrow addresses, wallet accounts, tx hashes).
 * Never echoes copied values into status messages and refuses private-key markers fail-closed.
 */

export const CLIPBOARD_FALLBACK_MESSAGE = 'Clipboard unavailable — select and copy the value manually.';
export const CLIPBOARD_EMPTY_MESSAGE = 'Nothing available to copy.';
export const CLIPBOARD_SECRET_REFUSED_MESSAGE = 'Sensitive key material cannot be copied with this helper.';

export interface SelectableInputLike {
  focus?: () => void;
  select: () => void;
}

export interface SelectionLike {
  removeAllRanges: () => void;
  addRange: (range: Range) => void;
}

export interface ClipboardWriter {
  writeText: (value: string) => Promise<void>;
}

export interface CopyToClipboardOptions {
  /** Human-readable label announced in status feedback (e.g. "trade ID", "escrow address"). */
  readonly label?: string | undefined;
  /** Optional input/textarea/element to select automatically if clipboard API is unavailable. */
  readonly fallbackTarget?: SelectableInputLike | Node | null | undefined;
  /** Optional injected clipboard writer for testing; defaults to navigator.clipboard when omitted. */
  readonly clipboard?: ClipboardWriter | null | undefined;
  /** Optional injected selection helper for deterministic testing. */
  readonly selection?: SelectionLike | null | undefined;
  /** Optional injected Range factory for deterministic testing. */
  readonly createRange?: (() => Range) | undefined;
}

export type CopyResult =
  | { readonly ok: true; readonly fallback: false; readonly message: string; readonly selected: false }
  | { readonly ok: false; readonly fallback: true; readonly message: string; readonly selected: boolean };

const PEM_PRIVATE_KEY_RE = /-----BEGIN\s+[A-Z0-9\s-]*PRIVATE KEY-----/i;
const NOSTR_NSEC_RE = /\bnsec1[023456789acdefghjklmnpqrstuvwxyz]{20,}\b/i;
const EXTENDED_XPRV_RE = /\b[tx]prv[1-9A-HJ-NP-Za-km-z]{20,}\b/;

function containsPrivateKeyMarker(value: string): boolean {
  return PEM_PRIVATE_KEY_RE.test(value) || NOSTR_NSEC_RE.test(value) || EXTENDED_XPRV_RE.test(value);
}

function isSelectableInput(target: unknown): target is SelectableInputLike {
  return typeof target === 'object' && target !== null && typeof (target as SelectableInputLike).select === 'function';
}

function selectFallbackTarget(target: CopyToClipboardOptions['fallbackTarget'], options?: CopyToClipboardOptions): boolean {
  if (!target) return false;
  try {
    if (isSelectableInput(target)) {
      if (typeof target.focus === 'function') target.focus();
      target.select();
      return true;
    }
    const selection = options && 'selection' in options
      ? options.selection
      : (typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null);
    const createRange = options?.createRange
      ?? (typeof document !== 'undefined' && typeof document.createRange === 'function' ? () => document.createRange() : undefined);
    if (!selection || !createRange) return false;
    const range = createRange();
    range.selectNodeContents(target);
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  } catch {
    return false;
  }
}

/**
 * Copies a public value via navigator.clipboard.writeText when available.
 * If clipboard access is unavailable or rejected, selects the optional fallback target
 * and returns a clear manual-copy fallback status without throwing.
 */
export async function copyTextToClipboard(
  value: string,
  options?: CopyToClipboardOptions,
): Promise<CopyResult> {
  if (typeof value !== 'string' || value.length === 0) {
    return Object.freeze({ ok: false, fallback: true, message: CLIPBOARD_EMPTY_MESSAGE, selected: false });
  }
  if (containsPrivateKeyMarker(value)) {
    return Object.freeze({ ok: false, fallback: true, message: CLIPBOARD_SECRET_REFUSED_MESSAGE, selected: false });
  }

  const writer: ClipboardWriter | null =
    options && 'clipboard' in options
      ? (options.clipboard ?? null)
      : (typeof navigator !== 'undefined' &&
          navigator.clipboard &&
          typeof navigator.clipboard.writeText === 'function'
          ? navigator.clipboard
          : null);

  if (writer !== null) {
    try {
      await writer.writeText(value);
      const label = typeof options?.label === 'string' && options.label.trim() !== '' ? options.label.trim() : '';
      const message = label !== '' ? `Copied ${label}.` : 'Copied to clipboard.';
      return Object.freeze({ ok: true, fallback: false, message, selected: false });
    } catch {
      // Fall through to explicit manual selection fallback.
    }
  }

  const selected = selectFallbackTarget(options?.fallbackTarget, options);
  return Object.freeze({
    ok: false,
    fallback: true,
    message: CLIPBOARD_FALLBACK_MESSAGE,
    selected,
  });
}
