/**
 * Versioned SPL funding proposal container, canonical hashing, PDA/ATA derivation verification, blockhash
 * expiration enforcement, and SPL transaction-preparation verification (L10-3).
 *
 * Keeps a distinct format, kind, and hash domain from native SOL proposals so native SOL proposal bytes and
 * hashes remain untouched. Enforces D5 Option A (original SPL Token only; refuses Token-2022 and wrapped SOL)
 * and C-L2 separation (state-only release/refund never bundled with permissionless payout_spl).
 */
import { sha256 } from '@noble/hashes/sha2.js';
import {
  createCoreError, createOperationId, encodeCapabilities, encodeSolanaTerms, type SolanaTermsInput,
} from '../../domain/index.ts';
import { parseStrictJsonBytes, type CoreErrorCode, type CoreResult } from '../../schemas/index.ts';
import {
  associatedTokenAddress, ATA_PROGRAM_ID, escrowAddress, programDataAddress, SPL_2022_PROGRAM_ID,
  SPL_PROGRAM_ID, SYSTEM_PROGRAM_ID, vaultAddress, WRAPPED_SOL_MINTS, type ProgramAddress,
} from './address.ts';
import { deepFreeze, isBoundSolanaTrade, type BoundSolanaTrade } from './bind.ts';
import {
  canonicalKey, concatBytes, decimalU64, decodeBase64, fail, failureCode, hex,
} from './codec.ts';
import { exactData } from './intent.ts';
import {
  decompileInstructions, decodeTransaction, MAX_TRANSACTION_BYTES, parseLegacyMessage,
} from './message.ts';
import {
  roleKey, verifyPlanMessage, type ExpectedEscrowState, type PlanShape, type SolanaAction, type SolanaRole,
} from './plan.ts';
import { BLOCKHASH_VALIDITY_BLOCKS } from './policy.ts';

export const SOLANA_SPL_FUNDING_PROPOSAL_FORMAT = 'p2p-offramp/solana-spl-funding-proposal/v1';
export const SOLANA_SPL_PROPOSAL_HASH_DOMAIN = 'p2p-offramp/solana-spl-funding-proposal-hash/v1';
export const SOLANA_SPL_PROPOSAL_VERSION = 1;
export const MAX_SOLANA_SPL_PROPOSAL_BYTES = 8_192;

const CORE_CAPABILITIES_HASH = hex(sha256(encodeCapabilities([])));
const MAX_MESSAGE_BASE64 = Math.ceil(MAX_TRANSACTION_BYTES / 3) * 4;
const MAX_TX_BASE64 = Math.ceil(MAX_TRANSACTION_BYTES / 3) * 4;
const HASH_PREFIX = concatBytes([new TextEncoder().encode(SOLANA_SPL_PROPOSAL_HASH_DOMAIN), Uint8Array.of(0)]);
const REGISTRY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TERMS_KEYS = Object.freeze([
  'acceptBeforeSeconds', 'amountBaseUnits', 'assetKind', 'buyer', 'capabilitiesHash', 'escrowExpirySeconds',
  'genesisHash', 'mint', 'orderId', 'privateAgreementHash', 'programId', 'revision', 'seller', 'sellerNonce',
  'tokenProgram',
]);
const PROPOSAL_KEYS = Object.freeze(['format', 'kind', 'version', 'asset', 'terms', 'sellerTokenAccount']);
const ASSET_KEYS = Object.freeze(['id', 'mint', 'tokenProgram', 'decimals']);
const DISC = Object.freeze({
  fundSpl: '7eaf579ec83b6a50',
  release: 'fdf90fce1c7fc1f1',
  refund: '0260b7fb3fd02e2e',
  payoutSpl: '890a23c66dc09e25',
});
const utf8 = new TextEncoder();

export interface SplSolanaFundingTerms extends Omit<SolanaTermsInput, 'assetKind' | 'mint' | 'tokenProgram'> {
  readonly assetKind: 'spl';
  readonly mint: string;
  readonly tokenProgram: typeof SPL_PROGRAM_ID;
}

export interface SplSolanaFundingProposalDocument {
  readonly format: typeof SOLANA_SPL_FUNDING_PROPOSAL_FORMAT;
  readonly kind: 'spl-funding-proposal';
  readonly version: typeof SOLANA_SPL_PROPOSAL_VERSION;
  readonly asset: {
    readonly id: string;
    readonly mint: string;
    readonly tokenProgram: typeof SPL_PROGRAM_ID;
    readonly decimals: number;
  };
  readonly terms: SplSolanaFundingTerms;
  readonly sellerTokenAccount: string | null;
}

export interface SplDerivations {
  readonly programData: ProgramAddress;
  readonly escrow: ProgramAddress;
  readonly vault: ProgramAddress;
  readonly sellerCanonicalAta: ProgramAddress;
  readonly buyerCanonicalAta: ProgramAddress;
  readonly effectiveSellerTokenAccount: string;
  readonly sellerSourceIsCanonicalAta: boolean;
}

export interface ParsedSplFundingProposal {
  readonly document: SplSolanaFundingProposalDocument;
  readonly canonicalJson: string;
  readonly proposalSha256: string;
  readonly termsHash: string;
  readonly derivations: SplDerivations;
}

export interface ExpectedSplDerivations {
  readonly programData?: string | ProgramAddress;
  readonly escrow?: string | ProgramAddress;
  readonly vault?: string | ProgramAddress;
  readonly sellerCanonicalAta?: string | ProgramAddress;
  readonly buyerCanonicalAta?: string | ProgramAddress;
}

export interface SplBlockhashValidityInput {
  readonly blockhash: string;
  readonly blockhashSlot: string;
  readonly lastValidBlockHeight: string;
  readonly currentBlockHeight: string;
  readonly currentSlot?: string;
  readonly isBlockhashValid?: boolean;
  readonly finality: 'finalized';
}

export interface SplBlockhashValidityResult {
  readonly blockhash: string;
  readonly status: 'valid' | 'expired';
  readonly expired: boolean;
  readonly originalBlockHeight: string;
  readonly currentBlockHeight: string;
  readonly lastValidBlockHeight: string;
  readonly remainingBlocks: string;
}

export interface VerifyPreparedSplTransactionInput {
  readonly action: SolanaAction;
  readonly role: SolanaRole;
  readonly expectedEscrowState: ExpectedEscrowState;
  readonly message?: Uint8Array | string;
  readonly unsignedTransaction?: Uint8Array | string;
  readonly blockhash?: string;
  readonly blockhashWindow?: SplBlockhashValidityInput;
  readonly allowHistoricalCapabilities?: boolean;
}

export interface VerifiedSplPreparedTransaction {
  readonly action: SolanaAction;
  readonly role: SolanaRole;
  readonly feePayer: string;
  readonly expectedEscrowState: ExpectedEscrowState;
  readonly blockhash: string;
  readonly messageSha256: string;
  readonly shape: PlanShape;
  readonly instructionCount: number;
  readonly createAtaIdempotent: boolean;
  readonly sellerTokenAccount: string | null;
  readonly payoutRecipient: string | null;
  readonly payoutDestinationAta: string | null;
  readonly remainingValidBlocks: string | null;
}

function result<T>(work: () => T): CoreResult<T> {
  try { return { ok: true, value: work() }; } catch (error) {
    const code: CoreErrorCode = failureCode(error, 'INVALID_INPUT');
    return { ok: false, error: createCoreError(code, { operationId: createOperationId(), readOnly: true }) };
  }
}

function registryId(input: unknown): string {
  if (typeof input !== 'string' || !REGISTRY_ID.test(input) || input.includes('..')) return fail('INVALID_INPUT');
  return input;
}

function assertOriginalSplTokenProgram(input: unknown): typeof SPL_PROGRAM_ID {
  const key = canonicalKey(input, 'INVALID_INPUT');
  if (key === SPL_2022_PROGRAM_ID || key !== SPL_PROGRAM_ID) return fail('UNSUPPORTED_PROVIDER');
  return SPL_PROGRAM_ID;
}

function assertAllowedSplMint(input: unknown): string {
  const key = canonicalKey(input, 'INVALID_INPUT');
  if (WRAPPED_SOL_MINTS.includes(key)) return fail('UNSUPPORTED_PROVIDER');
  return key;
}

function assertSplTrade(trade: unknown): BoundSolanaTrade {
  if (!isBoundSolanaTrade(trade)) return fail('INVALID_INPUT');
  if (trade.terms.assetKind !== 'spl' || trade.asset.kind !== 'spl' || trade.vault === null) {
    return fail('INVALID_INPUT');
  }
  assertOriginalSplTokenProgram(trade.terms.tokenProgram);
  const mint = assertAllowedSplMint(trade.terms.mint);
  if (trade.asset.address !== mint) return fail('INVALID_INPUT');
  return trade;
}

/** Canonical deterministic JSON representation of a validated SPL funding proposal document. */
function canonicalizeProposal(document: SplSolanaFundingProposalDocument): string {
  const orderedTerms = Object.fromEntries(
    TERMS_KEYS.map(key => [key, document.terms[key as keyof SplSolanaFundingTerms]]),
  );
  return JSON.stringify({
    format: document.format,
    kind: document.kind,
    version: document.version,
    asset: {
      id: document.asset.id,
      mint: document.asset.mint,
      tokenProgram: document.asset.tokenProgram,
      decimals: document.asset.decimals,
    },
    terms: orderedTerms,
    sellerTokenAccount: document.sellerTokenAccount,
  });
}

/** Domain-separated SHA-256 over canonical SPL proposal bytes (never collides with native SOL proposals). */
export function hashSplFundingProposalBytes(canonicalBytes: Uint8Array): string {
  if (!(canonicalBytes instanceof Uint8Array) || canonicalBytes.byteLength === 0) return fail('INVALID_INPUT');
  if (canonicalBytes.byteLength > MAX_SOLANA_SPL_PROPOSAL_BYTES) return fail('LIMIT_EXCEEDED');
  return hex(sha256(concatBytes([HASH_PREFIX, canonicalBytes])));
}

/** Derives all SPL PDAs and canonical original-SPL ATAs from validated SPL terms. */
export function deriveSplTradeAddresses(
  terms: SplSolanaFundingTerms, sellerTokenAccount: string | null = null,
): SplDerivations {
  assertOriginalSplTokenProgram(terms.tokenProgram);
  const mint = assertAllowedSplMint(terms.mint);
  const programData = programDataAddress(terms.programId);
  const escrow = escrowAddress(terms.programId, terms.seller, terms.sellerNonce);
  const vault = vaultAddress(terms.programId, escrow.address);
  if (escrow.address === vault.address) return fail('INTEGRITY_FAILURE');
  const sellerCanonicalAta = associatedTokenAddress(terms.seller, mint);
  const buyerCanonicalAta = associatedTokenAddress(terms.buyer, mint);
  const explicit = sellerTokenAccount === null ? null : canonicalKey(sellerTokenAccount, 'INVALID_INPUT');
  if (explicit !== null && (explicit === escrow.address || explicit === vault.address || explicit === mint)) {
    return fail('INVALID_INPUT');
  }
  const effectiveSellerTokenAccount = explicit ?? sellerCanonicalAta.address;
  return deepFreeze<SplDerivations>({
    programData, escrow, vault, sellerCanonicalAta, buyerCanonicalAta, effectiveSellerTokenAccount,
    sellerSourceIsCanonicalAta: effectiveSellerTokenAccount === sellerCanonicalAta.address,
  });
}

function parseProposalObject(input: unknown): ParsedSplFundingProposal {
  const raw = exactData(input, PROPOSAL_KEYS);
  if (raw.format !== SOLANA_SPL_FUNDING_PROPOSAL_FORMAT || raw.version !== SOLANA_SPL_PROPOSAL_VERSION) {
    return fail('UNSUPPORTED_VERSION');
  }
  if (raw.kind !== 'spl-funding-proposal') return fail('INVALID_INPUT');
  const rawAsset = exactData(raw.asset, ASSET_KEYS);
  const assetId = registryId(rawAsset.id);
  const assetProgram = assertOriginalSplTokenProgram(rawAsset.tokenProgram);
  const assetMint = assertAllowedSplMint(rawAsset.mint);
  if (typeof rawAsset.decimals !== 'number' || !Number.isInteger(rawAsset.decimals) ||
      rawAsset.decimals < 0 || rawAsset.decimals > 18) return fail('INVALID_INPUT');

  const rawTerms = exactData(raw.terms, TERMS_KEYS);
  if (rawTerms.assetKind !== 'spl') return fail('INVALID_INPUT');
  const termsProgram = assertOriginalSplTokenProgram(rawTerms.tokenProgram);
  const termsMint = assertAllowedSplMint(rawTerms.mint);
  if (termsMint !== assetMint || termsProgram !== assetProgram) return fail('INVALID_INPUT');
  const terms = Object.freeze(
    Object.fromEntries(TERMS_KEYS.map(key => [key, rawTerms[key]])),
  ) as unknown as SplSolanaFundingTerms;
  let encodedTerms: Uint8Array;
  try { encodedTerms = encodeSolanaTerms(terms); } catch { return fail('INVALID_INPUT'); }
  const termsHash = hex(sha256(encodedTerms));
  const sellerTokenAccount = raw.sellerTokenAccount === null
    ? null : canonicalKey(raw.sellerTokenAccount, 'INVALID_INPUT');
  const derivations = deriveSplTradeAddresses(terms, sellerTokenAccount);
  if (terms.buyer === SYSTEM_PROGRAM_ID || terms.buyer === derivations.escrow.address ||
      terms.buyer === derivations.vault.address) {
    return fail('INVALID_INPUT');
  }

  const document: SplSolanaFundingProposalDocument = deepFreeze({
    format: SOLANA_SPL_FUNDING_PROPOSAL_FORMAT, kind: 'spl-funding-proposal', version: SOLANA_SPL_PROPOSAL_VERSION,
    asset: { id: assetId, mint: assetMint, tokenProgram: SPL_PROGRAM_ID, decimals: rawAsset.decimals },
    terms, sellerTokenAccount,
  });
  const canonicalJson = canonicalizeProposal(document);
  const canonicalBytes = utf8.encode(canonicalJson);
  if (canonicalBytes.byteLength > MAX_SOLANA_SPL_PROPOSAL_BYTES) return fail('LIMIT_EXCEEDED');
  const proposalSha256 = hashSplFundingProposalBytes(canonicalBytes);
  return deepFreeze<ParsedSplFundingProposal>({
    document, canonicalJson, proposalSha256, termsHash, derivations,
  });
}

/** Creates a versioned SPL funding proposal container from a locally bound SPL trade. */
export function createSplFundingProposal(
  trade: BoundSolanaTrade, sellerTokenAccount: string | null = null,
): CoreResult<ParsedSplFundingProposal> {
  return result(() => {
    const bound = assertSplTrade(trade);
    const orderedTerms = Object.fromEntries(
      TERMS_KEYS.map(key => [key, bound.terms[key as keyof SolanaTermsInput]]),
    );
    return parseProposalObject({
      format: SOLANA_SPL_FUNDING_PROPOSAL_FORMAT,
      kind: 'spl-funding-proposal',
      version: SOLANA_SPL_PROPOSAL_VERSION,
      asset: {
        id: bound.asset.id,
        mint: bound.terms.mint!,
        tokenProgram: SPL_PROGRAM_ID,
        decimals: bound.asset.decimals,
      },
      terms: orderedTerms,
      sellerTokenAccount,
    });
  });
}

/** Validates an untrusted object into a canonical SPL funding proposal. */
export function parseSplFundingProposal(input: unknown): CoreResult<ParsedSplFundingProposal> {
  return result(() => parseProposalObject(input));
}

/** Strictly decodes UTF-8 JSON bytes into a canonical SPL funding proposal (refuses native SOL proposals). */
export function parseSplFundingProposalBytes(bytes: Uint8Array): CoreResult<ParsedSplFundingProposal> {
  return result(() => {
    if (!(bytes instanceof Uint8Array)) return fail('INVALID_INPUT');
    if (bytes.byteLength > MAX_SOLANA_SPL_PROPOSAL_BYTES) return fail('LIMIT_EXCEEDED');
    let parsed: unknown;
    try { parsed = parseStrictJsonBytes(bytes, MAX_SOLANA_SPL_PROPOSAL_BYTES); }
    catch (error) {
      const code = typeof error === 'object' && error !== null &&
        Object.getOwnPropertyDescriptor(error, 'code')?.value === 'LIMIT_EXCEEDED'
        ? 'LIMIT_EXCEEDED' : 'INVALID_INPUT';
      return fail(code);
    }
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const format = Object.getOwnPropertyDescriptor(parsed, 'format')?.value;
      if (typeof format === 'string' && format !== SOLANA_SPL_FUNDING_PROPOSAL_FORMAT) {
        return fail('UNSUPPORTED_VERSION');
      }
    }
    return parseProposalObject(parsed);
  });
}

/** Encodes a validated SPL funding proposal into canonical UTF-8 JSON bytes. */
export function encodeSplFundingProposal(document: SplSolanaFundingProposalDocument): CoreResult<Uint8Array> {
  return result(() => utf8.encode(parseProposalObject(document).canonicalJson));
}

/** Verifies a parsed SPL proposal matches the bound trade and optional core-only funding policy. */
export function verifySplFundingProposalForTrade(
  proposal: ParsedSplFundingProposal, trade: BoundSolanaTrade,
  options: { readonly enforceCoreOnlyFunding?: boolean } = {},
): CoreResult<ParsedSplFundingProposal> {
  return result(() => {
    const bound = assertSplTrade(trade);
    const verified = parseProposalObject(proposal.document);
    if (verified.termsHash !== proposal.termsHash || verified.proposalSha256 !== proposal.proposalSha256) {
      return fail('INTEGRITY_FAILURE');
    }
    if (verified.document.terms.genesisHash !== bound.network.genesisHash ||
        verified.document.terms.programId !== bound.deployment.address) {
      return fail('WRONG_CHAIN');
    }
    if (verified.termsHash !== bound.termsHash || verified.document.asset.id !== bound.asset.id ||
        verified.document.asset.mint !== bound.terms.mint ||
        verified.document.asset.decimals !== bound.asset.decimals ||
        verified.derivations.escrow.address !== bound.escrow.address ||
        verified.derivations.escrow.bump !== bound.escrow.bump ||
        verified.derivations.vault.address !== bound.vault!.address ||
        verified.derivations.vault.bump !== bound.vault!.bump ||
        verified.derivations.programData.address !== bound.programDataAddress) {
      return fail('INTEGRITY_FAILURE');
    }
    if (options.enforceCoreOnlyFunding !== false &&
        verified.document.terms.capabilitiesHash !== CORE_CAPABILITIES_HASH) {
      return fail('UNSUPPORTED_PROVIDER');
    }
    return verified;
  });
}

function matchProgramAddress(actual: ProgramAddress, expected: string | ProgramAddress): void {
  if (typeof expected === 'string') {
    if (canonicalKey(expected, 'INVALID_INPUT') !== actual.address) fail('INTEGRITY_FAILURE');
    return;
  }
  const raw = exactData(expected, ['address', 'bump']);
  if (canonicalKey(raw.address, 'INVALID_INPUT') !== actual.address || raw.bump !== actual.bump) {
    fail('INTEGRITY_FAILURE');
  }
}

/** Recomputes and verifies every SPL PDA and canonical ATA against a bound trade and optional expectations. */
export function verifySplDerivations(
  trade: BoundSolanaTrade, expected: ExpectedSplDerivations = {},
): CoreResult<SplDerivations> {
  return result(() => {
    const bound = assertSplTrade(trade);
    const derived = deriveSplTradeAddresses(bound.terms as SplSolanaFundingTerms, null);
    if (derived.escrow.address !== bound.escrow.address || derived.escrow.bump !== bound.escrow.bump ||
        derived.vault.address !== bound.vault!.address || derived.vault.bump !== bound.vault!.bump ||
        derived.programData.address !== bound.programDataAddress) {
      return fail('INTEGRITY_FAILURE');
    }
    if (typeof expected !== 'object' || expected === null || Array.isArray(expected)) return fail('INVALID_INPUT');
    const allowed = ['programData', 'escrow', 'vault', 'sellerCanonicalAta', 'buyerCanonicalAta'];
    const keys = Reflect.ownKeys(expected);
    if (keys.some(key => typeof key !== 'string' || !allowed.includes(key))) return fail('INVALID_INPUT');
    const captured = exactData(expected, keys as string[]);
    if (captured.programData !== undefined) {
      matchProgramAddress(derived.programData, captured.programData as string | ProgramAddress);
    }
    if (captured.escrow !== undefined) {
      matchProgramAddress(derived.escrow, captured.escrow as string | ProgramAddress);
    }
    if (captured.vault !== undefined) {
      matchProgramAddress(derived.vault, captured.vault as string | ProgramAddress);
    }
    if (captured.sellerCanonicalAta !== undefined) {
      matchProgramAddress(derived.sellerCanonicalAta, captured.sellerCanonicalAta as string | ProgramAddress);
    }
    if (captured.buyerCanonicalAta !== undefined) {
      matchProgramAddress(derived.buyerCanonicalAta, captured.buyerCanonicalAta as string | ProgramAddress);
    }
    return derived;
  });
}

function evalBlockhashValidity(input: unknown): SplBlockhashValidityResult {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail('INVALID_INPUT');
  const allowed = [
    'blockhash', 'blockhashSlot', 'lastValidBlockHeight', 'currentBlockHeight',
    'currentSlot', 'isBlockhashValid', 'finality',
  ];
  const keys = Reflect.ownKeys(input);
  if (keys.some(key => typeof key !== 'string' || !allowed.includes(key))) return fail('INVALID_INPUT');
  for (const required of ['blockhash', 'blockhashSlot', 'lastValidBlockHeight', 'currentBlockHeight', 'finality']) {
    if (!keys.includes(required)) return fail('INVALID_INPUT');
  }
  const raw = exactData(input, keys as string[]);
  if (raw.finality !== 'finalized') return fail('INVALID_INPUT');
  const blockhash = canonicalKey(raw.blockhash, 'INVALID_INPUT');
  const blockhashSlot = decimalU64(raw.blockhashSlot);
  const lastValid = decimalU64(raw.lastValidBlockHeight);
  const current = decimalU64(raw.currentBlockHeight);
  const age = BigInt(BLOCKHASH_VALIDITY_BLOCKS);
  if (lastValid < age) return fail('INVALID_INPUT');
  const original = lastValid - age;
  if (current < original) return fail('INTEGRITY_FAILURE');
  if (raw.currentSlot !== undefined) {
    const slot = decimalU64(raw.currentSlot);
    if (slot < blockhashSlot) return fail('INTEGRITY_FAILURE');
  }
  if (raw.isBlockhashValid !== undefined && typeof raw.isBlockhashValid !== 'boolean') {
    return fail('INVALID_INPUT');
  }
  const expired = current > lastValid || raw.isBlockhashValid === false;
  return Object.freeze({
    blockhash, status: expired ? 'expired' : 'valid', expired,
    originalBlockHeight: original.toString(), currentBlockHeight: current.toString(),
    lastValidBlockHeight: lastValid.toString(),
    remainingBlocks: expired ? '0' : (lastValid - current).toString(),
  });
}

/** Evaluates finalized blockhash validity against Agave MAX_PROCESSING_AGE (150 blocks). */
export function checkSplBlockhashValidity(
  input: SplBlockhashValidityInput,
): CoreResult<SplBlockhashValidityResult> {
  return result(() => evalBlockhashValidity(input));
}

/** Enforces that a prepared transaction's finalized blockhash window has not expired (`EXPIRED` on expiry). */
export function assertSplBlockhashValid(
  input: SplBlockhashValidityInput,
): CoreResult<SplBlockhashValidityResult> {
  return result(() => {
    const checked = evalBlockhashValidity(input);
    if (checked.expired) return fail('EXPIRED');
    return checked;
  });
}

function extractMessageBytes(raw: Record<string, unknown>): Uint8Array {
  const hasMessage = raw.message !== undefined;
  const hasWire = raw.unsignedTransaction !== undefined;
  if (hasMessage === hasWire) return fail('INVALID_INPUT');
  if (hasMessage) {
    return typeof raw.message === 'string'
      ? decodeBase64(raw.message, MAX_MESSAGE_BASE64)
      : raw.message instanceof Uint8Array ? Uint8Array.from(raw.message) : fail('INVALID_INPUT');
  }
  const wire = typeof raw.unsignedTransaction === 'string'
    ? decodeBase64(raw.unsignedTransaction, MAX_TX_BASE64)
    : raw.unsignedTransaction instanceof Uint8Array
      ? Uint8Array.from(raw.unsignedTransaction) : fail('INVALID_INPUT');
  const decoded = decodeTransaction(wire);
  if (decoded.signatures.length !== 1 || !decoded.signatures[0]!.every(byte => byte === 0)) {
    return fail('INVALID_INPUT');
  }
  return decoded.message;
}

/**
 * Verifies a prepared unsigned SPL transaction (`fund_spl`, `release`, `refund`, or `payout_spl`).
 * Enforces D5 Option A (original SPL Token only), C-L2 (no bundled release/refund + payout), canonical
 * recipient ATA for `payout_spl`, core-only capability hash on funding, and optional blockhash expiry.
 */
export function verifyPreparedSplTransaction(
  trade: BoundSolanaTrade, input: VerifyPreparedSplTransactionInput,
): CoreResult<VerifiedSplPreparedTransaction> {
  return result(() => {
    const bound = assertSplTrade(trade);
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail('INVALID_INPUT');
    const allowed = [
      'action', 'role', 'expectedEscrowState', 'message', 'unsignedTransaction',
      'blockhash', 'blockhashWindow', 'allowHistoricalCapabilities',
    ];
    const keys = Reflect.ownKeys(input);
    if (keys.some(key => typeof key !== 'string' || !allowed.includes(key))) return fail('INVALID_INPUT');
    if (!keys.includes('action') || !keys.includes('role') || !keys.includes('expectedEscrowState')) {
      return fail('INVALID_INPUT');
    }
    const raw = exactData(input, keys as string[]);
    const action = raw.action as SolanaAction;
    const role = raw.role as SolanaRole;
    const expected = raw.expectedEscrowState as ExpectedEscrowState;
    if (!['fund', 'release', 'refund', 'payout'].includes(action)) return fail('INVALID_INPUT');
    if (role !== 'seller' && role !== 'buyer') return fail('INVALID_INPUT');
    if (action !== 'payout' && role !== 'seller') return fail('UNAUTHORIZED');
    if (action === 'fund' && expected !== 'absent') return fail('INVALID_INPUT');
    if ((action === 'release' || action === 'refund') && expected !== 'funded') return fail('INVALID_INPUT');
    if (action === 'payout' && expected !== 'released' && expected !== 'refunded') return fail('INVALID_INPUT');
    if (raw.allowHistoricalCapabilities !== undefined && typeof raw.allowHistoricalCapabilities !== 'boolean') {
      return fail('INVALID_INPUT');
    }
    if (action === 'fund' && raw.allowHistoricalCapabilities !== true &&
        bound.terms.capabilitiesHash !== CORE_CAPABILITIES_HASH) {
      return fail('UNSUPPORTED_PROVIDER');
    }

    const feePayer = roleKey(bound, role);
    const messageBytes = extractMessageBytes(raw);
    const parsed = parseLegacyMessage(messageBytes);
    const instructions = decompileInstructions(parsed);
    const programId = bound.terms.programId;

    let payoutRecipient: string | null = null;
    let payoutDestinationAta: string | null = null;
    let createAtaIdempotent = false;
    let sellerTokenAccount: string | null = null;

    if (action === 'fund') {
      if (instructions.length !== 1) return fail('INVALID_INPUT');
      const ix = instructions[0]!;
      if (ix.programId !== programId || ix.data.length !== 200 ||
          hex(ix.data.subarray(0, 8)) !== DISC.fundSpl || ix.accounts.length !== 7) {
        return fail('INVALID_INPUT');
      }
      assertOriginalSplTokenProgram(ix.accounts[5]!.pubkey);
      sellerTokenAccount = canonicalKey(ix.accounts[3]!.pubkey, 'INVALID_INPUT');
    } else if (action === 'release' || action === 'refund') {
      // C-L2: release and refund MUST be state-only, single-instruction transactions (never bundled with payout).
      if (instructions.length !== 1) return fail('INVALID_INPUT');
      const ix = instructions[0]!;
      const expectedDisc = action === 'release' ? DISC.release : DISC.refund;
      if (ix.programId !== programId || ix.data.length !== 8 ||
          hex(ix.data.subarray(0, 8)) !== expectedDisc) {
        return fail('INVALID_INPUT');
      }
    } else {
      const outcome = expected as 'released' | 'refunded';
      payoutRecipient = outcome === 'released' ? bound.terms.buyer : bound.terms.seller;
      payoutDestinationAta = associatedTokenAddress(payoutRecipient, bound.terms.mint!).address;
      if (instructions.length !== 1 && instructions.length !== 2) return fail('INVALID_INPUT');
      if (instructions.length === 2) {
        const ataIx = instructions[0]!;
        if (ataIx.programId !== ATA_PROGRAM_ID || ataIx.data.length !== 1 || ataIx.data[0] !== 1 ||
            ataIx.accounts.length !== 6 || ataIx.accounts[1]!.pubkey !== payoutDestinationAta ||
            ataIx.accounts[2]!.pubkey !== payoutRecipient || ataIx.accounts[3]!.pubkey !== bound.terms.mint!) {
          return fail('INVALID_INPUT');
        }
        assertOriginalSplTokenProgram(ataIx.accounts[5]!.pubkey);
        createAtaIdempotent = true;
      }
      const payoutIx = instructions[instructions.length - 1]!;
      if (payoutIx.programId !== programId || payoutIx.data.length !== 8 ||
          hex(payoutIx.data.subarray(0, 8)) !== DISC.payoutSpl || payoutIx.accounts.length !== 5 ||
          payoutIx.accounts[0]!.pubkey !== bound.escrow.address ||
          payoutIx.accounts[1]!.pubkey !== bound.vault!.address ||
          payoutIx.accounts[2]!.pubkey !== bound.terms.mint! ||
          payoutIx.accounts[3]!.pubkey !== payoutDestinationAta) {
        return fail('INVALID_INPUT');
      }
      assertOriginalSplTokenProgram(payoutIx.accounts[4]!.pubkey);
    }

    // Full byte-for-byte canonical check through the single maintained plan message verifier.
    const shape = verifyPlanMessage(bound, action, expected, feePayer, messageBytes);
    if (shape.action === 'payout' && shape.rentTopUpLamports !== null) return fail('INVALID_INPUT');
    if (raw.blockhash !== undefined && canonicalKey(raw.blockhash, 'INVALID_INPUT') !== parsed.recentBlockhash) {
      return fail('INVALID_INPUT');
    }

    let remainingValidBlocks: string | null = null;
    if (raw.blockhashWindow !== undefined) {
      const validity = evalBlockhashValidity(raw.blockhashWindow);
      if (validity.blockhash !== parsed.recentBlockhash) return fail('INVALID_INPUT');
      if (validity.expired) return fail('EXPIRED');
      remainingValidBlocks = validity.remainingBlocks;
    }

    return deepFreeze<VerifiedSplPreparedTransaction>({
      action, role, feePayer, expectedEscrowState: expected, blockhash: parsed.recentBlockhash,
      messageSha256: hex(sha256(messageBytes)), shape, instructionCount: instructions.length,
      createAtaIdempotent, sellerTokenAccount, payoutRecipient, payoutDestinationAta, remainingValidBlocks,
    });
  });
}
