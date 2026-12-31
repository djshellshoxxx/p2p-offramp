/**
 * Untrusted display-text checks for counterparty-supplied strings (payment instructions).
 *
 * Adapted from GhostPay `packages/address-safety/src/text.ts` (`sanitizeDisplayText`),
 * https://github.com/djshellshoxxx/GhostPay at edb0051eb89bd135c73733d9db14569aa000662d, same owner
 * (djshellshoxxx); reuse recorded in docs/REUSE.md. Adaptations for G16, which requires displays to use the exact
 * agreed bytes with no Unicode normalization after agreement:
 * - the text is never normalized or altered; mixed-script tokens are reported, not prefixed with a marker;
 * - LF (U+000A) is permitted so multi-line instructions survive; every other control character is refused;
 * - no ZWJ/emoji allowance: every default-ignorable code point is refused.
 * Same-script homoglyphs are not detected. React renders text as text; this check does not replace that.
 */
export type DisplayTextRejection =
  | 'not_a_string' | 'too_long' | 'bidi_control' | 'default_ignorable' | 'private_use'
  | 'tag_character' | 'control_character' | 'unpaired_surrogate';
export type DisplayTextResult =
  | { readonly ok: true; readonly text: string; readonly mixedScript: boolean }
  | { readonly ok: false; readonly reason: DisplayTextRejection };

/** G16 bounds payment instructions to 4 KiB of UTF-8, so 4096 UTF-16 units is never the binding limit for valid terms. */
export const MAX_DISPLAY_TEXT_UNITS = 4096;

const fnCall = Function.prototype.call.bind(Function.prototype.call) as <T, A extends unknown[], R>(
  fn: (this: T, ...args: A) => R,
  thisArg: T,
  ...args: A
) => R;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const regexpExec = RegExp.prototype.exec;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringSlice = String.prototype.slice;

const BIDI = /\p{Bidi_Control}/u;
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;
const PRIVATE = /\p{Co}/u;
const LATIN = /\p{Script=Latin}/u;
const LOOKALIKE_SCRIPT = /[\p{Script=Cyrillic}\p{Script=Greek}]/u;
const WHITESPACE = /\s/u;

function makeDesc(value: unknown, writable: boolean, enumerable: boolean, configurable: boolean): PropertyDescriptor {
  const desc = objectCreate(null) as {
    value: unknown;
    writable: boolean;
    enumerable: boolean;
    configurable: boolean;
  };
  desc.value = value;
  desc.writable = writable;
  desc.enumerable = enumerable;
  desc.configurable = configurable;
  return desc as PropertyDescriptor;
}

function rejected(reason: DisplayTextRejection): DisplayTextResult {
  const out = {} as Record<string, unknown>;
  objectDefineProperty(out, 'ok', makeDesc(false, false, true, false));
  objectDefineProperty(out, 'reason', makeDesc(reason, false, true, false));
  return objectFreeze(out) as unknown as DisplayTextResult;
}

function matches(pattern: RegExp, input: string): boolean {
  return fnCall(regexpExec, pattern, input) !== null;
}

function badCodePoint(cp: number, ch: string): DisplayTextRejection | null {
  if (matches(BIDI, ch)) return 'bidi_control';
  if (cp >= 0xe0000 && cp <= 0xe007f) return 'tag_character';
  if (matches(PRIVATE, ch)) return 'private_use';
  if (cp !== 0x0a && (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f))) return 'control_character';
  if (matches(IGNORABLE, ch)) return 'default_ignorable';
  return null;
}

/** Linear-time check. Returns the exact input on success, with a flag when a token mixes Latin with Cyrillic/Greek. */
export function checkDisplayText(input: unknown): DisplayTextResult {
  if (typeof input !== 'string') return rejected('not_a_string');
  const len = input.length;
  if (len > MAX_DISPLAY_TEXT_UNITS) return rejected('too_long');

  let mixedScript = false;
  let tokenHasLatin = false;
  let tokenHasLookalike = false;
  let i = 0;
  while (i < len) {
    const cu = fnCall(stringCharCodeAt, input, i);
    let cp: number;
    let step: number;
    if (cu >= 0xd800 && cu <= 0xdbff) {
      if (i + 1 >= len) return rejected('unpaired_surrogate');
      const low = fnCall(stringCharCodeAt, input, i + 1);
      if (low < 0xdc00 || low > 0xdfff) return rejected('unpaired_surrogate');
      cp = ((cu - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
      step = 2;
    } else if (cu >= 0xdc00 && cu <= 0xdfff) {
      return rejected('unpaired_surrogate');
    } else {
      cp = cu;
      step = 1;
    }

    const ch = fnCall(stringSlice, input, i, i + step);
    const bad = badCodePoint(cp, ch);
    if (bad !== null) return rejected(bad);

    if (matches(WHITESPACE, ch)) {
      tokenHasLatin = false;
      tokenHasLookalike = false;
    } else if (!mixedScript) {
      if (!tokenHasLatin && matches(LATIN, ch)) {
        tokenHasLatin = true;
      } else if (!tokenHasLookalike && matches(LOOKALIKE_SCRIPT, ch)) {
        tokenHasLookalike = true;
      }
      if (tokenHasLatin && tokenHasLookalike) mixedScript = true;
    }
    i += step;
  }

  const out = {} as Record<string, unknown>;
  objectDefineProperty(out, 'ok', makeDesc(true, false, true, false));
  objectDefineProperty(out, 'text', makeDesc(input, false, true, false));
  objectDefineProperty(out, 'mixedScript', makeDesc(mixedScript, false, true, false));
  return objectFreeze(out) as unknown as DisplayTextResult;
}
