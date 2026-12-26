/** Seller-directed native SOL terms. Pure construction: no RPC, wallet, storage, signing or acceptance claim. */
import { checkFundingWindow, encodeCapabilities, encodePrivateAgreement, encodeSolanaTerms, sha256Hex, TermsError,
  type PrivateAgreementV1 } from '../../../../packages/domain/index.ts';
import { checkDisplayText } from '../ui/trade/display-text.ts';
import { parseSolanaFundingProposal, SOLANA_FUNDING_PROPOSAL_FORMAT, type NativeSolanaFundingTerms } from './funding-proposal.ts';
import { fail } from './validation.ts';

export interface SolanaProposalInput {
  /** The seller address is unproven here; the wallet role-key check verifies it at connection. */
  readonly seller: string; readonly buyer: string;
  /** Lamports as a canonical decimal string. */
  readonly amountBaseUnits: string;
  /** Lengths in seconds, counted from the finalized chain time. */
  readonly acceptWindowSeconds: string; readonly escrowWindowSeconds: string;
  readonly fiatCurrency: string; readonly fiatMinorUnits: string; readonly fiatScale: number;
  readonly paymentInstructions: string;
}
export interface SolanaProposalDraft {
  /** Placeholder deadlines of zero bind the same escrow address for a chain-time read. Never output these terms. */
  readonly candidate: NativeSolanaFundingTerms; readonly candidateHash: string;
  readonly privateAgreement: PrivateAgreementV1;
  readonly acceptWindowSeconds: string; readonly escrowWindowSeconds: string;
}
export interface ComposedSolanaProposal {
  readonly proposalJson: string; readonly privateAgreementJson: string; readonly termsHash: string;
}
type RandomBytes = (length: number) => Uint8Array;
const U64 = (1n << 64n) - 1n;
const utf8 = new TextEncoder();

/** Report encoder refusals with their fixed codes instead of a generic failure. */
async function refusing<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) { if (error instanceof TermsError) return fail(error.code); throw error; }
}
async function hashAndClear(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  try { return await sha256Hex(bytes); } finally { bytes.fill(0); }
}

export function draftSolanaProposal(input: SolanaProposalInput, pins: { readonly genesisHash: string; readonly programId: string },
  randomBytes: RandomBytes = length => crypto.getRandomValues(new Uint8Array(length))): Promise<SolanaProposalDraft> {
  return refusing(async () => {
    const { seller, buyer, amountBaseUnits, acceptWindowSeconds, escrowWindowSeconds } = input;
    const random = (): string => {
      const bytes = randomBytes(32);
      if (bytes.length !== 32) return fail('UNAVAILABLE');
      return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    };
    const orderId = random(), sellerNonce = random(), agreementSalt = random();
    if (new Set([orderId, sellerNonce, agreementSalt]).size !== 3) return fail('UNAVAILABLE');
    const privateAgreement: PrivateAgreementV1 = Object.freeze({ v: 1, orderId, revision: '1', fiatCurrency: input.fiatCurrency,
      fiatMinorUnits: input.fiatMinorUnits, fiatScale: input.fiatScale, paymentInstructions: input.paymentInstructions,
      capabilities: Object.freeze([]), agreementSalt });
    const agreementBytes = encodePrivateAgreement(privateAgreement);
    if (!checkDisplayText(privateAgreement.paymentInstructions).ok) { agreementBytes.fill(0); return fail('UNSAFE_PAYMENT_TEXT'); }
    const privateAgreementHash = await hashAndClear(agreementBytes);
    const capabilitiesHash = await sha256Hex(encodeCapabilities([]));
    const candidate: NativeSolanaFundingTerms = Object.freeze({ genesisHash: pins.genesisHash, programId: pins.programId, orderId,
      seller, buyer, assetKind: 'native', mint: null, tokenProgram: null, privateAgreementHash, capabilitiesHash, sellerNonce,
      revision: '1', amountBaseUnits, acceptBeforeSeconds: '0', escrowExpirySeconds: '0' });
    return Object.freeze({ candidate, candidateHash: await sha256Hex(encodeSolanaTerms(candidate)), privateAgreement,
      acceptWindowSeconds, escrowWindowSeconds });
  });
}

/** Fix absolute chain-second deadlines, then return only what the strict import parser accepts. */
export function completeSolanaProposal(draft: SolanaProposalDraft, chainTimeSeconds: string, submitMarginSeconds: string):
  Promise<ComposedSolanaProposal & { readonly terms: NativeSolanaFundingTerms }> {
  return refusing(async () => {
    if (!/^(0|[1-9][0-9]{0,19})$/.test(chainTimeSeconds) || BigInt(chainTimeSeconds) > U64) return fail('UNAVAILABLE');
    const now = BigInt(chainTimeSeconds), accept = now + BigInt(draft.acceptWindowSeconds), expiry = now + BigInt(draft.escrowWindowSeconds);
    const acceptBeforeSeconds = accept.toString(), escrowExpirySeconds = expiry.toString();
    if (accept > expiry) return fail('UNFUNDABLE_WINDOW');
    try {
      // Same endpoints as the native funding plan: open at the read and still open after the submit margin.
      checkFundingWindow(acceptBeforeSeconds, escrowExpirySeconds, now.toString());
      checkFundingWindow(acceptBeforeSeconds, escrowExpirySeconds, (now + BigInt(submitMarginSeconds)).toString());
    } catch (error) { if (error instanceof TermsError) return fail('UNFUNDABLE_WINDOW'); throw error; }
    const proposalJson = JSON.stringify({ format: SOLANA_FUNDING_PROPOSAL_FORMAT,
      terms: { ...draft.candidate, acceptBeforeSeconds, escrowExpirySeconds } });
    const parsed = await parseSolanaFundingProposal(utf8.encode(proposalJson));
    return Object.freeze({ proposalJson, privateAgreementJson: JSON.stringify(draft.privateAgreement, null, 2) + '\n',
      termsHash: parsed.termsHash, terms: parsed.document.terms });
  });
}
