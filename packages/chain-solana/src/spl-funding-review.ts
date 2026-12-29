/**
 * Pure SPL-Token funding review projection for explicit app confirmation. Never widens native-SOL review and
 * grants no signing, confirmation, or funding authority. Original SPL Token (Tokenkeg) only: refuses Token-2022,
 * wrapped SOL, unpermitted mint freeze authorities, non-finalized observations, and native/SPL message confusion.
 */
import { parseIntentId } from '../../schemas/index.ts';
import {
  associatedTokenAddress, escrowAddress, SPL_2022_PROGRAM_ID, SPL_PROGRAM_ID, SYSTEM_PROGRAM_ID, vaultAddress,
  WRAPPED_SOL_MINTS,
} from './address.ts';
import { deepFreeze, isBoundSolanaTrade, type BoundSolanaTrade } from './bind.ts';
import {
  canonicalKey, decimalU64, decodeBase64, encodeBase58, equalBytes, fail, failureCode, fromHex32, hex, readU64,
} from './codec.ts';
import type { PreparedSolanaFunding } from './compose.ts';
import { exactData } from './intent.ts';
import { decodeMint, TOKEN_ACCOUNT_BYTES } from './layout.ts';
import {
  decompileInstructions, decodeTransaction, encodeBase64, MAX_TRANSACTION_BYTES, parseLegacyMessage,
  unsignedTransaction,
} from './message.ts';
import { classifyTokenAccount, type ShallowAccount } from './payout.ts';
import { verifyPlanMessage } from './plan.ts';
import {
  BLOCKHASH_VALIDITY_BLOCKS, freezeAuthorityPermitted, parseFreezeAuthorityPermits,
  type SolanaFreezeAuthorityPermit,
} from './policy.ts';

/** Finalized mint observation required before displaying an SPL funding review. */
export interface SplMintFinalizedObservation {
  readonly address: string;
  readonly tokenProgram: string;
  readonly decimals: number;
  readonly freezeAuthority: string | null;
  readonly finality: 'finalized';
}

/** Finalized seller source token-account observation required before displaying an SPL funding review. */
export interface SplSourceAccountFinalizedObservation {
  readonly address: string;
  readonly tokenProgram: string;
  readonly mint: string;
  readonly owner: string;
  readonly amountBaseUnits: string;
  readonly state: 'initialized' | 'frozen' | 'uninitialized';
  readonly delegated: boolean;
  readonly native: boolean;
  readonly closeAuthority: boolean;
  readonly finality: 'finalized';
}

/** Optional finalized block-height window observation to enforce blockhash validity during review. */
export interface SplBlockhashWindowObservation {
  readonly currentBlockHeight: string;
  readonly lastValidBlockHeight: string;
  readonly finality: 'finalized';
}

export interface SplFundingReviewContext {
  readonly mint: SplMintFinalizedObservation;
  readonly sourceAccount: SplSourceAccountFinalizedObservation;
  readonly blockhashWindow?: SplBlockhashWindowObservation;
  readonly freezeAuthorityPermits?: readonly SolanaFreezeAuthorityPermit[];
}

/** Decoded `fund_spl` instruction fields proven consistent with the bound trade and message bytes. */
export interface DecodedFundSplInstruction {
  readonly programId: string;
  readonly seller: string;
  readonly escrow: string;
  readonly mint: string;
  readonly sellerTokenAccount: string;
  readonly vault: string;
  readonly tokenProgram: typeof SPL_PROGRAM_ID;
  readonly systemProgram: typeof SYSTEM_PROGRAM_ID;
  readonly recentBlockhash: string;
  readonly amountBaseUnits: string;
  readonly revision: string;
  readonly acceptBeforeSeconds: string;
  readonly escrowExpirySeconds: string;
}

export type SplFreezeAuthorityReview =
  | {
    readonly state: 'none';
    readonly authority: null;
    readonly permitted: true;
    readonly riskDisclosure: null;
  }
  | {
    readonly state: 'present';
    readonly authority: string;
    readonly permitted: true;
    readonly riskDisclosure: string;
  };

/** Detached SPL funding display data, including explicit D5 disclosures and limits of proof. */
export interface SplSolanaFundingReview {
  readonly action: 'fund';
  readonly role: 'seller';
  readonly expectedEscrowState: 'absent';
  readonly effect: 'fund-fixed-spl-escrow-terms';
  readonly validation: 'data-consistency-only';
  readonly confirmationAuthority: false;
  readonly counterpartyAcceptance: 'not-established';
  readonly fundingOutcome: 'not-established';
  readonly network: { readonly id: string; readonly chain: 'solana'; readonly genesisHash: string };
  readonly deployment: {
    readonly id: string;
    readonly programId: string;
    readonly programDataAddress: string;
    readonly programDataSha256: string;
    readonly artifactSha256: string;
    readonly upgradeAuthority: null;
    readonly evidence: 'supplied-bound-trade';
  };
  readonly terms: {
    readonly hash: string;
    readonly orderId: string;
    readonly revision: string;
    readonly sellerNonce: string;
    readonly seller: string;
    readonly buyer: string;
    readonly capabilitiesHash: string;
    readonly privateAgreementHash: string;
    readonly acceptBeforeSeconds: string;
    readonly escrowExpirySeconds: string;
  };
  readonly principal: {
    readonly amountBaseUnits: string;
    readonly formattedAmount: string;
    readonly assetId: string;
    readonly assetKind: 'spl';
    readonly mint: string;
    readonly tokenProgram: typeof SPL_PROGRAM_ID;
    readonly decimals: number;
  };
  readonly escrow: { readonly address: string; readonly bump: number };
  readonly vault: {
    readonly address: string;
    readonly bump: number;
    readonly authority: string;
    readonly distinctFromEscrow: true;
    readonly tokenDestination: 'vault-pda';
  };
  readonly fundingSource: {
    readonly kind: 'spl-seller-token-account';
    readonly address: string;
    readonly owner: string;
    readonly mint: string;
    readonly tokenProgram: typeof SPL_PROGRAM_ID;
    readonly canonicalAta: string;
    readonly isCanonicalAta: boolean;
    readonly balanceBaseUnits: string;
    readonly formattedBalance: string;
    readonly state: 'initialized';
    readonly delegated: false;
    readonly finality: 'finalized';
  };
  readonly freezeAuthority: SplFreezeAuthorityReview;
  readonly recipientCanonicalAtas: { readonly buyer: string; readonly seller: string };
  readonly transaction: {
    readonly feePayer: string;
    readonly message: string;
    readonly unsignedTransaction: string;
    readonly blockhash: string;
    readonly lastValidBlockHeight: string;
    readonly currentBlockHeight: string | null;
    readonly remainingValidBlocks: string | null;
    readonly blockhashWindowStatus: 'within-window' | 'unverified-metadata';
    readonly lastValidBlockHeightEvidence: 'finalized-observation' | 'supplied-metadata';
  };
  readonly disclosures: {
    readonly solRequiredForFeesAndRent: true;
    readonly lockedRentAccounts: readonly ['escrow', 'vault'];
    readonly solFeesAndRentNote: string;
    readonly payoutDestinationRule: 'original-recipient-canonical-ata';
    readonly payoutCallerPaysUninitializedAtaRent: true;
    readonly payoutNote: string;
    readonly fundingAuthorityRule: 'finalized-on-chain-only';
    readonly freezeAuthorityRisk: string | null;
  };
  /** No SOL fee or rent estimate is fabricated here. */
  readonly costs: {
    readonly feeLamports: null;
    readonly escrowRentLamports: null;
    readonly vaultRentLamports: null;
    readonly totalSolDebitLamports: null;
  };
}

const FUND_SPL_DISCRIMINATOR = '7eaf579ec83b6a50';
const FUND_SPL_DATA_BYTES = 8 + 192;
const VIEW_KEYS = Object.freeze([
  'intentId', 'action', 'role', 'feePayer', 'binding', 'programId', 'escrow',
  'expectedEscrowState', 'message', 'blockhash', 'lastValidBlockHeight', 'shape',
]);
const BINDING_KEYS = Object.freeze(['chain', 'networkId', 'deploymentId', 'tradeId']);
const MINT_KEYS = Object.freeze(['address', 'tokenProgram', 'decimals', 'freezeAuthority', 'finality']);
const SOURCE_KEYS = Object.freeze([
  'address', 'tokenProgram', 'mint', 'owner', 'amountBaseUnits', 'state', 'delegated',
  'native', 'closeAuthority', 'finality',
]);
const WINDOW_KEYS = Object.freeze(['currentBlockHeight', 'lastValidBlockHeight', 'finality']);
const CONTEXT_ALLOWED = Object.freeze(['mint', 'sourceAccount', 'blockhashWindow', 'freezeAuthorityPermits']);
const MAX_MESSAGE_BASE64 = Math.ceil(MAX_TRANSACTION_BYTES / 3) * 4;
const SOL_FEES_AND_RENT_NOTE =
  'Native SOL is still required from the seller to pay transaction fees and locked rent-exempt reserves on both ' +
  'the escrow state PDA and the SPL vault token account.';
const PAYOUT_NOTE =
  'After state-only release or refund finalizes, permissionless payout_spl transfers tokens only to the original ' +
  'recipient canonical ATA; if that ATA is uninitialized, the payout caller pays its creation rent in SOL.';

function freezeRiskNote(authority: string): string {
  return `Mint freeze authority ${authority} can freeze the escrow vault or recipient token account, blocking ` +
    'payout_spl until thawed; state-only release and refund remain unaffected.';
}

/** Exact BigInt decimal formatting of base units; never invents token names, tickers, or fiat values. */
export function formatSplBaseUnits(amountBaseUnits: string, decimals: number): string {
  const value = decimalU64(amountBaseUnits);
  if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    return fail('INVALID_INPUT');
  }
  if (decimals === 0) return value.toString();
  const scale = 10n ** BigInt(decimals);
  const whole = value / scale;
  const fraction = (value % scale).toString().padStart(decimals, '0');
  return `${whole.toString()}.${fraction}`;
}

function rejectUnsupportedTokenProgram(programId: unknown): typeof SPL_PROGRAM_ID {
  const key = canonicalKey(programId, 'INVALID_INPUT');
  if (key === SPL_2022_PROGRAM_ID || key !== SPL_PROGRAM_ID) return fail('UNSUPPORTED_PROVIDER');
  return SPL_PROGRAM_ID;
}

function rejectWrappedSolMint(mint: unknown): string {
  const key = canonicalKey(mint, 'INVALID_INPUT');
  if (WRAPPED_SOL_MINTS.includes(key)) return fail('UNSUPPORTED_PROVIDER');
  return key;
}

function assertSplTrade(trade: unknown): BoundSolanaTrade {
  if (!isBoundSolanaTrade(trade)) return fail('INVALID_INPUT');
  const { terms, asset, deployment } = trade;
  if (terms.assetKind !== 'spl' || asset.kind !== 'spl') return fail('INVALID_INPUT');
  if (deployment.runtime.kind !== 'solana-program' || deployment.runtime.upgradeAuthority !== null) {
    return fail('INVALID_INPUT');
  }
  rejectUnsupportedTokenProgram(terms.tokenProgram);
  const mint = rejectWrappedSolMint(terms.mint);
  if (asset.address !== mint || typeof asset.id !== 'string' || !Number.isInteger(asset.decimals) ||
      asset.decimals < 0 || asset.decimals > 18) return fail('INVALID_INPUT');
  fromHex32(deployment.artifactSha256);
  fromHex32(deployment.runtime.programDataSha256);
  const derivedEscrow = escrowAddress(terms.programId, terms.seller, terms.sellerNonce);
  const derivedVault = vaultAddress(terms.programId, derivedEscrow.address);
  if (derivedEscrow.address !== trade.escrow.address || derivedEscrow.bump !== trade.escrow.bump ||
      trade.vault === null || derivedVault.address !== trade.vault.address ||
      derivedVault.bump !== trade.vault.bump || derivedEscrow.address === derivedVault.address) {
    return fail('INVALID_INPUT');
  }
  return trade;
}

/** Verifies raw legacy message bytes carry exactly one `fund_spl` instruction matching the bound trade. */
export function decodeFundSplMessage(trade: BoundSolanaTrade, message: Uint8Array): DecodedFundSplInstruction {
  const bound = assertSplTrade(trade);
  const { terms } = bound;
  const parsed = parseLegacyMessage(message);
  if (parsed.header.numRequiredSignatures !== 1 || parsed.accountKeys[0] !== terms.seller) {
    return fail('INVALID_INPUT');
  }
  const instructions = decompileInstructions(parsed);
  if (instructions.length !== 1) return fail('INVALID_INPUT');
  const ix = instructions[0]!;
  if (ix.programId !== terms.programId || ix.accounts.length !== 7 || ix.data.length !== FUND_SPL_DATA_BYTES) {
    return fail('INVALID_INPUT');
  }
  if (hex(ix.data.subarray(0, 8)) !== FUND_SPL_DISCRIMINATOR) return fail('INVALID_INPUT');
  const metas = ix.accounts;
  const tokenProgram = rejectUnsupportedTokenProgram(metas[5]!.pubkey);
  const mint = rejectWrappedSolMint(metas[2]!.pubkey);
  const source = canonicalKey(metas[3]!.pubkey, 'INVALID_INPUT');
  const expected: readonly [string, boolean, boolean][] = [
    [terms.seller, true, true],
    [bound.escrow.address, false, true],
    [terms.mint!, false, false],
    [source, false, true],
    [bound.vault!.address, false, true],
    [SPL_PROGRAM_ID, false, false],
    [SYSTEM_PROGRAM_ID, false, false],
  ];
  for (let index = 0; index < expected.length; index++) {
    const [pubkey, isSigner, isWritable] = expected[index]!;
    const actual = metas[index]!;
    if (actual.pubkey !== pubkey || actual.isSigner !== isSigner || actual.isWritable !== isWritable) {
      return fail('INVALID_INPUT');
    }
  }
  if (source === bound.escrow.address || source === bound.vault!.address || source === mint) {
    return fail('INVALID_INPUT');
  }
  // Cross-check every FundArgs field encoded in instruction bytes [8..200).
  const data = ix.data;
  if (!equalBytes(data.subarray(8, 40), fromHex32(terms.orderId)) ||
      encodeBase58(data.subarray(40, 72)) !== terms.buyer ||
      !equalBytes(data.subarray(72, 104), fromHex32(terms.privateAgreementHash)) ||
      !equalBytes(data.subarray(104, 136), fromHex32(terms.capabilitiesHash)) ||
      !equalBytes(data.subarray(136, 168), fromHex32(terms.sellerNonce))) {
    return fail('INVALID_INPUT');
  }
  const revision = readU64(data, 168).toString();
  const amountBaseUnits = readU64(data, 176).toString();
  const acceptBeforeSeconds = readU64(data, 184).toString();
  const escrowExpirySeconds = readU64(data, 192).toString();
  if (revision !== terms.revision || amountBaseUnits !== terms.amountBaseUnits ||
      acceptBeforeSeconds !== terms.acceptBeforeSeconds || escrowExpirySeconds !== terms.escrowExpirySeconds) {
    return fail('INVALID_INPUT');
  }
  // Canonical rebuild proof through the single maintained message verifier.
  const checked = verifyPlanMessage(bound, 'fund', 'absent', terms.seller, message);
  if (checked.action !== 'fund' || checked.sellerTokenAccount !== source) return fail('INVALID_INPUT');
  return Object.freeze({
    programId: terms.programId, seller: terms.seller, escrow: bound.escrow.address, mint,
    sellerTokenAccount: source, vault: bound.vault!.address, tokenProgram, systemProgram: SYSTEM_PROGRAM_ID,
    recentBlockhash: parsed.recentBlockhash, amountBaseUnits, revision, acceptBeforeSeconds, escrowExpirySeconds,
  });
}

/** Verifies an unsigned single-signature wire transaction carries a valid `fund_spl` message. */
export function decodeUnsignedFundSplTransaction(
  trade: BoundSolanaTrade, wire: Uint8Array,
): DecodedFundSplInstruction {
  const bound = assertSplTrade(trade);
  const decoded = decodeTransaction(wire);
  if (decoded.signatures.length !== 1 || !decoded.signatures[0]!.every(byte => byte === 0)) {
    return fail('INVALID_INPUT');
  }
  return decodeFundSplMessage(bound, decoded.message);
}

/** Builds a finalized mint observation directly from raw SPL Mint bytes (original SPL Token only). */
export function splMintObservationFromRaw(
  address: string, tokenProgram: string, rawBytes: Uint8Array, finality: 'finalized',
): SplMintFinalizedObservation {
  if (finality !== 'finalized') return fail('INVALID_INPUT');
  const program = rejectUnsupportedTokenProgram(tokenProgram);
  const mint = rejectWrappedSolMint(address);
  if (!(rawBytes instanceof Uint8Array)) return fail('INVALID_INPUT');
  const decoded = decodeMint(rawBytes);
  return Object.freeze({
    address: mint, tokenProgram: program, decimals: decoded.decimals,
    freezeAuthority: decoded.freezeAuthority, finality: 'finalized',
  });
}

/** Builds a finalized seller source-account observation from a finalized `ShallowAccount`. */
export function splSourceObservationFromAccount(
  address: string, account: ShallowAccount | null, finality: 'finalized',
): SplSourceAccountFinalizedObservation {
  if (finality !== 'finalized') return fail('INVALID_INPUT');
  const key = canonicalKey(address, 'INVALID_INPUT');
  if (account !== null && account.owner === SPL_2022_PROGRAM_ID) return fail('UNSUPPORTED_PROVIDER');
  const classified = classifyTokenAccount(account);
  if (classified.kind !== 'token') return fail('INVALID_INPUT');
  if (account === null || account.dataLength !== TOKEN_ACCOUNT_BYTES) return fail('INVALID_INPUT');
  const program = rejectUnsupportedTokenProgram(account.owner);
  return Object.freeze({
    address: key, tokenProgram: program, mint: classified.mint, owner: classified.owner,
    amountBaseUnits: classified.amount, state: classified.state, delegated: classified.delegated,
    native: classified.native, closeAuthority: classified.closeAuthority, finality: 'finalized',
  });
}

function captureContext(input: unknown): Record<string, unknown> {
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail('INVALID_INPUT');
    const prototype: unknown = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null) return fail('INVALID_INPUT');
    const keys = Reflect.ownKeys(input);
    if (keys.some(key => typeof key !== 'string' || !CONTEXT_ALLOWED.includes(key))) return fail('INVALID_INPUT');
    if (!keys.includes('mint') || !keys.includes('sourceAccount')) return fail('INVALID_INPUT');
    return exactData(input, keys as string[]);
  } catch (error) { return fail(failureCode(error, 'INVALID_INPUT')); }
}

/**
 * Pure SPL funding review projection. Validates data consistency only (never the per-client private capability),
 * checks the bound SPL trade, unsigned `fund_spl` message bytes, finalized mint and source token account,
 * freeze-authority permit policy, and optional finalized blockhash validity window.
 */
export function projectSplFundingReview(
  trade: BoundSolanaTrade, prepared: PreparedSolanaFunding, contextInput: SplFundingReviewContext,
): SplSolanaFundingReview {
  try {
    const bound = assertSplTrade(trade);
    const { terms, asset, deployment } = bound;
    if (deployment.runtime.kind !== 'solana-program') return fail('INVALID_INPUT');
    const programDataSha256 = deployment.runtime.programDataSha256;
    const mintAddress = terms.mint!;
    const view = exactData(prepared, VIEW_KEYS);
    const binding = exactData(view.binding, BINDING_KEYS);
    const shape = exactData(view.shape, ['action', 'sellerTokenAccount']);
    if (BINDING_KEYS.some(key => binding[key] !== bound.binding[key as keyof typeof bound.binding]) ||
        view.action !== 'fund' || view.role !== 'seller' || view.expectedEscrowState !== 'absent' ||
        view.feePayer !== terms.seller || view.programId !== terms.programId ||
        view.escrow !== bound.escrow.address || shape.action !== 'fund' ||
        typeof shape.sellerTokenAccount !== 'string') {
      return fail('INVALID_INPUT');
    }
    parseIntentId(view.intentId);
    const lastValidHeight = decimalU64(view.lastValidBlockHeight);
    const declaredSource = canonicalKey(shape.sellerTokenAccount, 'INVALID_INPUT');
    const messageBytes = decodeBase64(view.message, MAX_MESSAGE_BASE64);
    const decoded = decodeFundSplMessage(bound, messageBytes);
    if (decoded.recentBlockhash !== view.blockhash || decoded.sellerTokenAccount !== declaredSource) {
      return fail('INVALID_INPUT');
    }

    const ctx = captureContext(contextInput);
    const rawMint = exactData(ctx.mint, MINT_KEYS);
    if (rawMint.finality !== 'finalized') return fail('INVALID_INPUT');
    rejectUnsupportedTokenProgram(rawMint.tokenProgram);
    const observedMint = rejectWrappedSolMint(rawMint.address);
    if (observedMint !== mintAddress || rawMint.decimals !== asset.decimals) return fail('INVALID_INPUT');
    const freezeAuthority = rawMint.freezeAuthority === null
      ? null : canonicalKey(rawMint.freezeAuthority, 'INVALID_INPUT');
    let permits;
    try { permits = parseFreezeAuthorityPermits(ctx.freezeAuthorityPermits); }
    catch { return fail('INVALID_INPUT'); }
    if (!freezeAuthorityPermitted(permits, mintAddress, freezeAuthority)) {
      return fail('UNSUPPORTED_PROVIDER');
    }

    const rawSource = exactData(ctx.sourceAccount, SOURCE_KEYS);
    if (rawSource.finality !== 'finalized') return fail('INVALID_INPUT');
    rejectUnsupportedTokenProgram(rawSource.tokenProgram);
    const sourceAddress = canonicalKey(rawSource.address, 'INVALID_INPUT');
    const sourceMint = rejectWrappedSolMint(rawSource.mint);
    const sourceOwner = canonicalKey(rawSource.owner, 'INVALID_INPUT');
    const sourceBalance = decimalU64(rawSource.amountBaseUnits);
    const principalAmount = decimalU64(terms.amountBaseUnits);
    if (sourceAddress !== decoded.sellerTokenAccount || sourceMint !== mintAddress || sourceOwner !== terms.seller ||
        rawSource.state !== 'initialized' || rawSource.delegated !== false || rawSource.native !== false ||
        rawSource.closeAuthority !== false || sourceBalance < principalAmount) {
      return fail('INVALID_INPUT');
    }

    let currentBlockHeight: string | null = null;
    let remainingValidBlocks: string | null = null;
    let blockhashWindowStatus: 'within-window' | 'unverified-metadata' = 'unverified-metadata';
    let lastValidBlockHeightEvidence: 'finalized-observation' | 'supplied-metadata' = 'supplied-metadata';
    if (ctx.blockhashWindow !== undefined) {
      const win = exactData(ctx.blockhashWindow, WINDOW_KEYS);
      if (win.finality !== 'finalized') return fail('INVALID_INPUT');
      const current = decimalU64(win.currentBlockHeight);
      const observedLastValid = decimalU64(win.lastValidBlockHeight);
      if (observedLastValid !== lastValidHeight) return fail('INVALID_INPUT');
      if (current > lastValidHeight) return fail('EXPIRED');
      const remaining = lastValidHeight - current;
      if (remaining > BigInt(BLOCKHASH_VALIDITY_BLOCKS)) return fail('INVALID_INPUT');
      currentBlockHeight = current.toString();
      remainingValidBlocks = remaining.toString();
      blockhashWindowStatus = 'within-window';
      lastValidBlockHeightEvidence = 'finalized-observation';
    }

    const sellerCanonicalAta = associatedTokenAddress(terms.seller, mintAddress).address;
    const buyerCanonicalAta = associatedTokenAddress(terms.buyer, mintAddress).address;
    const freezeReview: SplFreezeAuthorityReview = freezeAuthority === null
      ? { state: 'none', authority: null, permitted: true, riskDisclosure: null }
      : { state: 'present', authority: freezeAuthority, permitted: true,
        riskDisclosure: freezeRiskNote(freezeAuthority) };

    return deepFreeze<SplSolanaFundingReview>({
      action: 'fund', role: 'seller', expectedEscrowState: 'absent', effect: 'fund-fixed-spl-escrow-terms',
      validation: 'data-consistency-only', confirmationAuthority: false,
      counterpartyAcceptance: 'not-established', fundingOutcome: 'not-established',
      network: { id: bound.binding.networkId, chain: 'solana', genesisHash: terms.genesisHash },
      deployment: {
        id: bound.binding.deploymentId, programId: terms.programId, programDataAddress: bound.programDataAddress,
        programDataSha256, artifactSha256: deployment.artifactSha256,
        upgradeAuthority: null, evidence: 'supplied-bound-trade',
      },
      terms: {
        hash: bound.termsHash, orderId: terms.orderId, revision: terms.revision, sellerNonce: terms.sellerNonce,
        seller: terms.seller, buyer: terms.buyer, capabilitiesHash: terms.capabilitiesHash,
        privateAgreementHash: terms.privateAgreementHash, acceptBeforeSeconds: terms.acceptBeforeSeconds,
        escrowExpirySeconds: terms.escrowExpirySeconds,
      },
      principal: {
        amountBaseUnits: terms.amountBaseUnits,
        formattedAmount: formatSplBaseUnits(terms.amountBaseUnits, asset.decimals),
        assetId: asset.id, assetKind: 'spl', mint: mintAddress, tokenProgram: SPL_PROGRAM_ID,
        decimals: asset.decimals,
      },
      escrow: { address: bound.escrow.address, bump: bound.escrow.bump },
      vault: {
        address: bound.vault!.address, bump: bound.vault!.bump, authority: bound.escrow.address,
        distinctFromEscrow: true, tokenDestination: 'vault-pda',
      },
      fundingSource: {
        kind: 'spl-seller-token-account', address: sourceAddress, owner: sourceOwner, mint: mintAddress,
        tokenProgram: SPL_PROGRAM_ID, canonicalAta: sellerCanonicalAta,
        isCanonicalAta: sourceAddress === sellerCanonicalAta, balanceBaseUnits: sourceBalance.toString(),
        formattedBalance: formatSplBaseUnits(sourceBalance.toString(), asset.decimals),
        state: 'initialized', delegated: false, finality: 'finalized',
      },
      freezeAuthority: freezeReview,
      recipientCanonicalAtas: { buyer: buyerCanonicalAta, seller: sellerCanonicalAta },
      transaction: {
        feePayer: terms.seller, message: view.message as string,
        unsignedTransaction: encodeBase64(unsignedTransaction(messageBytes)),
        blockhash: decoded.recentBlockhash, lastValidBlockHeight: lastValidHeight.toString(),
        currentBlockHeight, remainingValidBlocks, blockhashWindowStatus, lastValidBlockHeightEvidence,
      },
      disclosures: {
        solRequiredForFeesAndRent: true, lockedRentAccounts: ['escrow', 'vault'],
        solFeesAndRentNote: SOL_FEES_AND_RENT_NOTE,
        payoutDestinationRule: 'original-recipient-canonical-ata',
        payoutCallerPaysUninitializedAtaRent: true, payoutNote: PAYOUT_NOTE,
        fundingAuthorityRule: 'finalized-on-chain-only', freezeAuthorityRisk: freezeReview.riskDisclosure,
      },
      costs: { feeLamports: null, escrowRentLamports: null, vaultRentLamports: null, totalSolDebitLamports: null },
    });
  } catch (error) { return fail(failureCode(error, 'INVALID_INPUT')); }
}
