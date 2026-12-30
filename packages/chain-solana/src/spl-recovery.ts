/**
 * Versioned SPL recovery document encoding/parsing/verification, original-recipient canonical ATA checks for
 * separate `payout_spl` execution, uncertain-signature/blockhash-expiry recovery classification, and journal
 * migration compatibility helpers.
 *
 * Pure and read-only: holds only public recovery data (no secrets, seeds, or signatures), enforces D5 Option A
 * (original SPL Token only; refuses Token-2022 and wrapped SOL) and D9/C-L2 (no automatic resend; state-only
 * release/refund never bundled with payout_spl; explicit confirmation required for journal migration).
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { createCoreError, createOperationId, encodeSolanaTerms, type SolanaTermsInput } from '../../domain/index.ts';
import {
  parseStrictJsonBytes, type AssetV1, type CoreErrorCode, type CoreResult, type DeploymentV1,
  type NetworkV1, type TradeBinding,
} from '../../schemas/index.ts';
import {
  associatedTokenAddress, ATA_PROGRAM_ID, escrowAddress, programDataAddress, SPL_2022_PROGRAM_ID,
  SPL_PROGRAM_ID, vaultAddress, WRAPPED_SOL_MINTS, type ProgramAddress,
} from './address.ts';
import {
  bindSolanaTrade, deepFreeze, isBoundSolanaTrade, type BoundSolanaTrade, type SolanaRegistryView,
} from './bind.ts';
import { canonicalKey, decimalU64, decodeBase64, equalBytes, fail, failureCode, hex } from './codec.ts';
import {
  exactData, isLegacySignedCancellation, isTerminal, parseSolanaIntent, UNKNOWN_ORIGIN,
  verifyIntentForTrade, type SolanaIntentRecord,
} from './intent.ts';
import {
  checkMigrationCapacity, type SolanaJournalSnapshot, type SolanaReservationEntry,
  type SolanaReservationIdentity,
} from './journal.ts';
import { decompileInstructions, encodeBase64, MAX_TRANSACTION_BYTES, parseLegacyMessage } from './message.ts';
import {
  classifyTokenAccount, planSplPayout, type RecipientTokenAccountView, type ShallowAccount, type SplPayoutPlan,
} from './payout.ts';
import { roleKey, verifyPlanMessage, type SolanaAction, type SolanaRole } from './plan.ts';
import { BLOCKHASH_VALIDITY_BLOCKS } from './policy.ts';
import { parseRecoveryDocument, SOLANA_RECOVERY_FORMAT, type SolanaRecoveryDocument } from './recovery.ts';
import {
  eligibleForRetirement, identityFromEntry, MAX_INTENTS_PER_TRADE, parseReservationEntries,
} from './reservation.ts';

export const SOLANA_SPL_RECOVERY_FORMAT = 'p2p-offramp/solana-spl-escrow-recovery/v1';
export const SOLANA_SPL_RECOVERY_VERSION = 1;
export const MAX_SPL_RECOVERY_DOCUMENT_BYTES = 8_192;

const PAYOUT_SPL_DISCRIMINATOR = '890a23c66dc09e25';
const MAX_MESSAGE_BASE64 = Math.ceil(MAX_TRANSACTION_BYTES / 3) * 4;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const PROFILE_ID = /^[0-9a-f]{32}$/;
const TERMS_KEYS = Object.freeze([
  'acceptBeforeSeconds', 'amountBaseUnits', 'assetKind', 'buyer', 'capabilitiesHash', 'escrowExpirySeconds',
  'genesisHash', 'mint', 'orderId', 'privateAgreementHash', 'programId', 'revision', 'seller', 'sellerNonce',
  'tokenProgram',
]);
const DOC_KEYS = Object.freeze([
  'format', 'version', 'network', 'terms', 'termsBytesBase64', 'termsHash', 'escrow', 'vault',
  'asset', 'roles', 'recipientAtas',
]);
const NETWORK_KEYS = Object.freeze([
  'networkId', 'environment', 'genesisHash', 'deploymentId', 'programId', 'programDataAddress',
  'programDataSha256', 'artifactSha256',
]);
const ASSET_KEYS = Object.freeze(['id', 'kind', 'mint', 'tokenProgram', 'decimals']);
const utf8 = new TextEncoder();

export interface SplSolanaRecoveryDocument {
  readonly format: typeof SOLANA_SPL_RECOVERY_FORMAT;
  readonly version: typeof SOLANA_SPL_RECOVERY_VERSION;
  readonly network: {
    readonly networkId: string;
    readonly environment: NetworkV1['environment'];
    readonly genesisHash: string;
    readonly deploymentId: string;
    readonly programId: string;
    readonly programDataAddress: string;
    readonly programDataSha256: string;
    readonly artifactSha256: string;
  };
  readonly terms: SolanaTermsInput;
  readonly termsBytesBase64: string;
  readonly termsHash: string;
  readonly escrow: ProgramAddress;
  readonly vault: ProgramAddress;
  readonly asset: {
    readonly id: string;
    readonly kind: 'spl';
    readonly mint: string;
    readonly tokenProgram: typeof SPL_PROGRAM_ID;
    readonly decimals: number;
  };
  readonly roles: { readonly seller: string; readonly buyer: string };
  readonly recipientAtas: { readonly buyer: ProgramAddress; readonly seller: ProgramAddress };
}

export interface OriginalRecipientAtaVerification {
  readonly outcome: 'released' | 'refunded';
  readonly recipient: string;
  readonly mint: string;
  readonly tokenProgram: typeof SPL_PROGRAM_ID;
  readonly expectedAta: ProgramAddress;
  readonly verified: true;
  readonly payoutPlan: SplPayoutPlan | null;
}

export interface VerifiedSplRecoveryPayoutMessage {
  readonly outcome: 'released' | 'refunded';
  readonly role: SolanaRole;
  readonly feePayer: string;
  readonly recipient: string;
  readonly destinationAta: string;
  readonly createAtaIdempotent: boolean;
  readonly blockhash: string;
  readonly messageSha256: string;
}

export interface SplRecoverySignatureStatus {
  readonly finalized: boolean;
  readonly slot: string;
  readonly err: string | null;
  readonly contextSlot: string;
}

export interface SplRecoveryChainEvidence {
  readonly finalizedBlockHeight: string;
  readonly finalizedSlot: string;
  readonly blockhashValidFinalized?: boolean;
  readonly blockhashValidProcessed?: boolean;
  readonly firstAvailableBlock?: string;
  readonly signatureStatus: SplRecoverySignatureStatus | null;
}

export type SplRecoveryIntentKind =
  | 'terminal-finalized'
  | 'terminal-failed'
  | 'terminal-dropped-rebuild-required'
  | 'terminal-cancelled'
  | 'local-unsigned-cancellable'
  | 'expired-unsigned-droppable'
  | 'foreign-unsigned-observe-only'
  | 'legacy-signed-reconcile-required'
  | 'finalized-landed-corroborate'
  | 'finalized-failed-reconcilable'
  | 'uncertain-await-finalization'
  | 'uncertain-within-blockhash-window'
  | 'uncertain-history-insufficient'
  | 'definitively-dropped-rebuild-required';

export interface SplRecoveryIntentClassification {
  readonly intentId: string;
  readonly action: SolanaAction;
  readonly recordState: SolanaIntentRecord['state'];
  readonly kind: SplRecoveryIntentKind;
  readonly automaticResendAllowed: false;
  readonly canCancelLocally: boolean;
  readonly requiresReconciliation: boolean;
  readonly requiresExplicitRebuild: boolean;
  readonly blockhashExpiredOnFinalizedHeight: boolean | null;
}

export type SplJournalMigrationBlocker =
  | 'already-v2'
  | 'port-unsupported'
  | 'revision-capacity-exceeded';

export interface SplPendingRebuildTarget {
  readonly action: SolanaAction;
  readonly intentId: string;
  readonly identity: SolanaReservationIdentity | null;
}

export interface SplJournalCompatibilityReport {
  readonly journalVersion: 1 | 2;
  readonly revision: number;
  readonly recordCount: number;
  readonly maxIntentsPerTrade: typeof MAX_INTENTS_PER_TRADE;
  readonly unresolvedCount: number;
  readonly legacySignedCancellationCount: number;
  readonly uncertainSignedCount: number;
  readonly foreignProfileRecordCount: number | null;
  readonly migrationEligible: boolean;
  readonly migrationBlockers: readonly SplJournalMigrationBlocker[];
  readonly requiresExplicitConfirmation: true;
  readonly rebuildReferenceMode: 'v1-intent-id' | 'v2-reservation-identity';
  readonly pendingRebuildTargets: readonly SplPendingRebuildTarget[];
  readonly retirementEligibleCount: number;
}

function result<T>(work: () => T): CoreResult<T> {
  try { return { ok: true, value: work() }; } catch (error) {
    const code: CoreErrorCode = failureCode(error, 'INVALID_INPUT');
    return { ok: false, error: createCoreError(code, { operationId: createOperationId(), readOnly: true }) };
  }
}

function registryId(input: unknown): string {
  if (typeof input !== 'string' || !ID_PATTERN.test(input) || input.includes('..')) return fail('INVALID_INPUT');
  return input;
}

function hex64(input: unknown): string {
  if (typeof input !== 'string' || !HEX64.test(input)) return fail('INVALID_INPUT');
  return input;
}

function assertOriginalSplProgram(input: unknown): typeof SPL_PROGRAM_ID {
  const key = canonicalKey(input, 'INVALID_INPUT');
  if (key === SPL_2022_PROGRAM_ID || key !== SPL_PROGRAM_ID) return fail('UNSUPPORTED_PROVIDER');
  return SPL_PROGRAM_ID;
}

function assertAllowedMint(input: unknown): string {
  const key = canonicalKey(input, 'INVALID_INPUT');
  if (WRAPPED_SOL_MINTS.includes(key)) return fail('UNSUPPORTED_PROVIDER');
  return key;
}

function parsePda(input: unknown): ProgramAddress {
  const raw = exactData(input, ['address', 'bump']);
  if (typeof raw.bump !== 'number' || !Number.isInteger(raw.bump) || raw.bump < 0 || raw.bump > 255) {
    return fail('INVALID_INPUT');
  }
  return Object.freeze({ address: canonicalKey(raw.address, 'INVALID_INPUT'), bump: raw.bump });
}

function assertSplTrade(trade: unknown): BoundSolanaTrade {
  if (!isBoundSolanaTrade(trade)) return fail('INVALID_INPUT');
  if (trade.terms.assetKind !== 'spl' || trade.asset.kind !== 'spl' || trade.vault === null) {
    return fail('INVALID_INPUT');
  }
  assertOriginalSplProgram(trade.terms.tokenProgram);
  assertAllowedMint(trade.terms.mint);
  return trade;
}

/** Creates a self-contained, public-only versioned SPL recovery document for a bound SPL trade. */
export function createSplRecoveryDocument(trade: BoundSolanaTrade): CoreResult<SplSolanaRecoveryDocument> {
  return result(() => {
    const bound = assertSplTrade(trade);
    const runtime = bound.deployment.runtime;
    if (runtime.kind !== 'solana-program' || runtime.upgradeAuthority !== null) {
      return fail('UNSUPPORTED_PROVIDER');
    }
    const mint = bound.terms.mint!;
    const buyerAta = associatedTokenAddress(bound.terms.buyer, mint);
    const sellerAta = associatedTokenAddress(bound.terms.seller, mint);
    const terms = Object.fromEntries(TERMS_KEYS.map(key => [key, bound.terms[key as keyof SolanaTermsInput]]));
    return parseSplRecoveryDocument({
      format: SOLANA_SPL_RECOVERY_FORMAT,
      version: SOLANA_SPL_RECOVERY_VERSION,
      network: {
        networkId: bound.network.id, environment: bound.network.environment,
        genesisHash: bound.network.genesisHash, deploymentId: bound.deployment.id,
        programId: bound.deployment.address, programDataAddress: bound.programDataAddress,
        programDataSha256: runtime.programDataSha256, artifactSha256: bound.deployment.artifactSha256,
      },
      terms,
      termsBytesBase64: encodeBase64(encodeSolanaTerms(bound.terms)),
      termsHash: bound.termsHash,
      escrow: { address: bound.escrow.address, bump: bound.escrow.bump },
      vault: { address: bound.vault!.address, bump: bound.vault!.bump },
      asset: {
        id: bound.asset.id, kind: 'spl', mint, tokenProgram: SPL_PROGRAM_ID, decimals: bound.asset.decimals,
      },
      roles: { seller: bound.terms.seller, buyer: bound.terms.buyer },
      recipientAtas: {
        buyer: { address: buyerAta.address, bump: buyerAta.bump },
        seller: { address: sellerAta.address, bump: sellerAta.bump },
      },
    });
  });
}

/**
 * Strictly parses an SPL recovery document and recomputes every derived value:
 * G16 terms bytes & hash, ProgramData PDA, escrow PDA, vault PDA, and original buyer & seller canonical ATAs.
 */
export function parseSplRecoveryDocument(input: unknown): SplSolanaRecoveryDocument {
  const raw = exactData(input, DOC_KEYS);
  if (raw.format !== SOLANA_SPL_RECOVERY_FORMAT || raw.version !== SOLANA_SPL_RECOVERY_VERSION) {
    return fail('UNSUPPORTED_VERSION');
  }
  const net = exactData(raw.network, NETWORK_KEYS);
  const environment = ['local', 'testnet', 'mainnet'].includes(net.environment as string)
    ? net.environment as NetworkV1['environment'] : fail('INVALID_INPUT');
  const network = Object.freeze({
    networkId: registryId(net.networkId), environment,
    genesisHash: canonicalKey(net.genesisHash, 'INVALID_INPUT'),
    deploymentId: registryId(net.deploymentId),
    programId: canonicalKey(net.programId, 'INVALID_INPUT'),
    programDataAddress: canonicalKey(net.programDataAddress, 'INVALID_INPUT'),
    programDataSha256: hex64(net.programDataSha256),
    artifactSha256: hex64(net.artifactSha256),
  });

  const rawTerms = exactData(raw.terms, TERMS_KEYS);
  if (rawTerms.assetKind !== 'spl') return fail('INVALID_INPUT');
  assertOriginalSplProgram(rawTerms.tokenProgram);
  const mint = assertAllowedMint(rawTerms.mint);
  const terms = Object.freeze(
    Object.fromEntries(TERMS_KEYS.map(key => [key, rawTerms[key]])),
  ) as unknown as SolanaTermsInput;
  let bytes: Uint8Array;
  try { bytes = encodeSolanaTerms(terms); } catch { return fail('INVALID_INPUT'); }
  const storedBytes = decodeBase64(raw.termsBytesBase64, 1024);
  if (!equalBytes(storedBytes, bytes) || raw.termsHash !== hex(sha256(bytes))) {
    return fail('INTEGRITY_FAILURE');
  }

  const escrow = parsePda(raw.escrow);
  const vault = parsePda(raw.vault);
  const rawAsset = exactData(raw.asset, ASSET_KEYS);
  if (rawAsset.kind !== 'spl') return fail('INVALID_INPUT');
  assertOriginalSplProgram(rawAsset.tokenProgram);
  const assetMint = assertAllowedMint(rawAsset.mint);
  if (typeof rawAsset.decimals !== 'number' || !Number.isInteger(rawAsset.decimals) ||
      rawAsset.decimals < 0 || rawAsset.decimals > 18) return fail('INVALID_INPUT');
  const roles = exactData(raw.roles, ['seller', 'buyer']);
  const atasRaw = exactData(raw.recipientAtas, ['buyer', 'seller']);
  const buyerAta = parsePda(atasRaw.buyer);
  const sellerAta = parsePda(atasRaw.seller);

  const derivedProgramData = programDataAddress(network.programId);
  const derivedEscrow = escrowAddress(network.programId, terms.seller, terms.sellerNonce);
  const derivedVault = vaultAddress(network.programId, derivedEscrow.address);
  const derivedBuyerAta = associatedTokenAddress(terms.buyer, mint);
  const derivedSellerAta = associatedTokenAddress(terms.seller, mint);

  if (terms.genesisHash !== network.genesisHash || terms.programId !== network.programId ||
      derivedProgramData.address !== network.programDataAddress ||
      derivedEscrow.address !== escrow.address || derivedEscrow.bump !== escrow.bump ||
      derivedVault.address !== vault.address || derivedVault.bump !== vault.bump ||
      escrow.address === vault.address || assetMint !== mint ||
      roles.seller !== terms.seller || roles.buyer !== terms.buyer ||
      derivedBuyerAta.address !== buyerAta.address || derivedBuyerAta.bump !== buyerAta.bump ||
      derivedSellerAta.address !== sellerAta.address || derivedSellerAta.bump !== sellerAta.bump) {
    return fail('INTEGRITY_FAILURE');
  }

  return deepFreeze<SplSolanaRecoveryDocument>({
    format: SOLANA_SPL_RECOVERY_FORMAT, version: SOLANA_SPL_RECOVERY_VERSION, network, terms,
    termsBytesBase64: raw.termsBytesBase64 as string, termsHash: raw.termsHash as string,
    escrow, vault,
    asset: { id: registryId(rawAsset.id), kind: 'spl', mint, tokenProgram: SPL_PROGRAM_ID,
      decimals: rawAsset.decimals },
    roles: { seller: terms.seller, buyer: terms.buyer },
    recipientAtas: { buyer: buyerAta, seller: sellerAta },
  });
}

/** Strictly parses UTF-8 JSON bytes into a verified SPL recovery document. */
export function parseSplRecoveryDocumentBytes(bytes: Uint8Array): SplSolanaRecoveryDocument {
  if (!(bytes instanceof Uint8Array)) return fail('INVALID_INPUT');
  if (bytes.byteLength > MAX_SPL_RECOVERY_DOCUMENT_BYTES) return fail('LIMIT_EXCEEDED');
  let parsed: unknown;
  try { parsed = parseStrictJsonBytes(bytes, MAX_SPL_RECOVERY_DOCUMENT_BYTES); }
  catch (error) {
    const code = typeof error === 'object' && error !== null &&
      Object.getOwnPropertyDescriptor(error, 'code')?.value === 'LIMIT_EXCEEDED'
      ? 'LIMIT_EXCEEDED' : 'INVALID_INPUT';
    return fail(code);
  }
  return parseSplRecoveryDocument(parsed);
}

/** Canonically serializes a verified SPL recovery document into UTF-8 JSON bytes. */
export function encodeSplRecoveryDocument(document: SplSolanaRecoveryDocument): CoreResult<Uint8Array> {
  return result(() => {
    const verified = parseSplRecoveryDocument(document);
    const bytes = utf8.encode(JSON.stringify(verified));
    if (bytes.byteLength > MAX_SPL_RECOVERY_DOCUMENT_BYTES) return fail('LIMIT_EXCEEDED');
    return bytes;
  });
}

/** Builds a one-network, one-deployment registry view from an SPL recovery document alone. */
export function splRecoveryRegistry(document: SplSolanaRecoveryDocument): SolanaRegistryView {
  const doc = parseSplRecoveryDocument(document);
  const asset: AssetV1 = {
    id: doc.asset.id, kind: 'spl', address: doc.asset.mint, decimals: doc.asset.decimals,
    transferPolicy: 'exact-transfer',
  };
  const deployment: DeploymentV1 = deepFreeze({
    id: doc.network.deploymentId, address: doc.network.programId, protocolVersion: 1 as const,
    artifactSha256: doc.network.artifactSha256,
    runtime: { kind: 'solana-program' as const, programDataSha256: doc.network.programDataSha256,
      upgradeAuthority: null },
    supportedAssetIds: [doc.asset.id],
  });
  const network: NetworkV1 = deepFreeze({
    id: doc.network.networkId, chain: 'solana' as const, chainIdentity: doc.network.genesisHash,
    genesisHash: doc.network.genesisHash, endpoints: [],
    finality: { kind: 'solana-commitment' as const, commitment: 'finalized' as const },
    assets: [asset], deployments: [deployment], environment: doc.network.environment,
  });
  return Object.freeze({
    network: (id: string) => (id === network.id ? network : null),
    deployment: (networkId: string, id: string) =>
      (networkId === network.id && id === deployment.id ? deployment : null),
  });
}

export function splRecoveryBinding(document: SplSolanaRecoveryDocument): TradeBinding {
  const doc = parseSplRecoveryDocument(document);
  return Object.freeze({
    chain: 'solana' as const, networkId: doc.network.networkId,
    deploymentId: doc.network.deploymentId, tradeId: doc.termsHash,
  });
}

export function bindSplRecoveryTrade(document: SplSolanaRecoveryDocument): CoreResult<BoundSolanaTrade> {
  return result(() => {
    const doc = parseSplRecoveryDocument(document);
    const bound = bindSolanaTrade(splRecoveryRegistry(doc), splRecoveryBinding(doc), doc.terms);
    if (!bound.ok) return fail(bound.error.code);
    return bound.value;
  });
}

/** Converts an SPL recovery document to the base `recovery.ts` document for shared exit/message helpers. */
export function toBaseRecoveryDocument(document: SplSolanaRecoveryDocument): SolanaRecoveryDocument {
  const doc = parseSplRecoveryDocument(document);
  return parseRecoveryDocument({
    format: SOLANA_RECOVERY_FORMAT,
    network: { ...doc.network },
    terms: { ...doc.terms },
    termsBytesBase64: doc.termsBytesBase64,
    termsHash: doc.termsHash,
    escrow: { ...doc.escrow },
    vault: { ...doc.vault },
    roles: { ...doc.roles },
    asset: { id: doc.asset.id, kind: 'spl', mint: doc.asset.mint, decimals: doc.asset.decimals },
  });
}

/** Upgrades and validates an SPL base `recovery.ts` document into a full `SplSolanaRecoveryDocument`. */
export function fromBaseRecoveryDocument(
  document: SolanaRecoveryDocument,
): CoreResult<SplSolanaRecoveryDocument> {
  return result(() => {
    const base = parseRecoveryDocument(document);
    if (base.asset.kind !== 'spl' || base.vault === null || base.terms.assetKind !== 'spl') {
      return fail('INVALID_INPUT');
    }
    assertOriginalSplProgram(base.terms.tokenProgram);
    const mint = assertAllowedMint(base.asset.mint);
    const buyerAta = associatedTokenAddress(base.roles.buyer, mint);
    const sellerAta = associatedTokenAddress(base.roles.seller, mint);
    return parseSplRecoveryDocument({
      format: SOLANA_SPL_RECOVERY_FORMAT, version: SOLANA_SPL_RECOVERY_VERSION,
      network: { ...base.network }, terms: { ...base.terms },
      termsBytesBase64: base.termsBytesBase64, termsHash: base.termsHash,
      escrow: { ...base.escrow }, vault: { ...base.vault },
      asset: { id: base.asset.id, kind: 'spl', mint, tokenProgram: SPL_PROGRAM_ID, decimals: base.asset.decimals },
      roles: { ...base.roles },
      recipientAtas: {
        buyer: { address: buyerAta.address, bump: buyerAta.bump },
        seller: { address: sellerAta.address, bump: sellerAta.bump },
      },
    });
  });
}

/**
 * Verifies a candidate destination ATA for separate `payout_spl` execution against the recovery document's
 * original buyer (after release) or original seller (after refund), optionally planning readiness/blockers.
 */
export function verifyOriginalRecipientAta(
  document: SplSolanaRecoveryDocument,
  outcome: 'released' | 'refunded',
  candidateDestinationAta: string,
  options: {
    readonly recipientView?: RecipientTokenAccountView;
    readonly recipientAccount?: ShallowAccount | null;
    readonly custodyBlockedBy?: readonly 'vault-frozen'[];
    readonly ataRentLamports?: string | null;
  } = {},
): CoreResult<OriginalRecipientAtaVerification> {
  return result(() => {
    const doc = parseSplRecoveryDocument(document);
    if (outcome !== 'released' && outcome !== 'refunded') return fail('INVALID_INPUT');
    const recipient = outcome === 'released' ? doc.roles.buyer : doc.roles.seller;
    const expectedAta = associatedTokenAddress(recipient, doc.asset.mint);
    const storedAta = outcome === 'released' ? doc.recipientAtas.buyer : doc.recipientAtas.seller;
    if (expectedAta.address !== storedAta.address || expectedAta.bump !== storedAta.bump) {
      return fail('INTEGRITY_FAILURE');
    }
    const candidate = canonicalKey(candidateDestinationAta, 'INVALID_INPUT');
    if (candidate !== expectedAta.address) return fail('UNAUTHORIZED');

    let payoutPlan: SplPayoutPlan | null = null;
    const hasView = options.recipientView !== undefined;
    const hasAccount = options.recipientAccount !== undefined;
    if (hasView && hasAccount) return fail('INVALID_INPUT');
    if (hasView || hasAccount) {
      const view = hasView ? options.recipientView! : classifyTokenAccount(options.recipientAccount ?? null);
      const planned = planSplPayout({
        recipient, mint: doc.asset.mint, destination: expectedAta.address, view,
        custodyBlockedBy: options.custodyBlockedBy ?? [], rentLamports: options.ataRentLamports ?? null,
      });
      if (!planned.ok) return fail(planned.error.code);
      payoutPlan = planned.value;
    }

    return deepFreeze<OriginalRecipientAtaVerification>({
      outcome, recipient, mint: doc.asset.mint, tokenProgram: SPL_PROGRAM_ID,
      expectedAta, verified: true, payoutPlan,
    });
  });
}

/** Verifies an unsigned separate `payout_spl` message strictly pays the original recipient's canonical ATA. */
export function verifySplRecoveryPayoutMessage(
  document: SplSolanaRecoveryDocument,
  trade: BoundSolanaTrade,
  outcome: 'released' | 'refunded',
  role: SolanaRole,
  messageInput: Uint8Array | string,
  expectedBlockhash?: string,
): CoreResult<VerifiedSplRecoveryPayoutMessage> {
  return result(() => {
    const doc = parseSplRecoveryDocument(document);
    const bound = assertSplTrade(trade);
    if (outcome !== 'released' && outcome !== 'refunded') return fail('INVALID_INPUT');
    if (role !== 'seller' && role !== 'buyer') return fail('INVALID_INPUT');
    if (bound.termsHash !== doc.termsHash || bound.escrow.address !== doc.escrow.address ||
        bound.vault!.address !== doc.vault.address || bound.deployment.address !== doc.network.programId ||
        bound.network.genesisHash !== doc.network.genesisHash || bound.terms.mint !== doc.asset.mint) {
      return fail('WRONG_CHAIN');
    }
    const feePayer = roleKey(bound, role);
    const message = typeof messageInput === 'string'
      ? decodeBase64(messageInput, MAX_MESSAGE_BASE64)
      : messageInput instanceof Uint8Array ? Uint8Array.from(messageInput) : fail('INVALID_INPUT');
    const parsed = parseLegacyMessage(message);
    if (expectedBlockhash !== undefined &&
        canonicalKey(expectedBlockhash, 'INVALID_INPUT') !== parsed.recentBlockhash) {
      return fail('INVALID_INPUT');
    }
    const instructions = decompileInstructions(parsed);
    const recipient = outcome === 'released' ? doc.roles.buyer : doc.roles.seller;
    const expectedAta = associatedTokenAddress(recipient, doc.asset.mint).address;
    if (instructions.length !== 1 && instructions.length !== 2) return fail('INVALID_INPUT');
    let createAtaIdempotent = false;
    if (instructions.length === 2) {
      const ataIx = instructions[0]!;
      if (ataIx.programId !== ATA_PROGRAM_ID || ataIx.data.length !== 1 || ataIx.data[0] !== 1 ||
          ataIx.accounts.length !== 6 || ataIx.accounts[1]!.pubkey !== expectedAta ||
          ataIx.accounts[2]!.pubkey !== recipient || ataIx.accounts[3]!.pubkey !== doc.asset.mint ||
          ataIx.accounts[5]!.pubkey !== SPL_PROGRAM_ID) {
        return fail('INVALID_INPUT');
      }
      createAtaIdempotent = true;
    }
    const payoutIx = instructions[instructions.length - 1]!;
    if (payoutIx.programId !== doc.network.programId || payoutIx.data.length !== 8 ||
        hex(payoutIx.data.subarray(0, 8)) !== PAYOUT_SPL_DISCRIMINATOR || payoutIx.accounts.length !== 5 ||
        payoutIx.accounts[0]!.pubkey !== doc.escrow.address || payoutIx.accounts[1]!.pubkey !== doc.vault.address ||
        payoutIx.accounts[2]!.pubkey !== doc.asset.mint || payoutIx.accounts[3]!.pubkey !== expectedAta ||
        payoutIx.accounts[4]!.pubkey !== SPL_PROGRAM_ID) {
      return fail('UNAUTHORIZED');
    }
    const shape = verifyPlanMessage(bound, 'payout', outcome, feePayer, message);
    if (shape.action !== 'payout' || shape.outcome !== outcome || shape.createAta !== createAtaIdempotent) {
      return fail('INVALID_INPUT');
    }
    return Object.freeze({
      outcome, role, feePayer, recipient, destinationAta: expectedAta, createAtaIdempotent,
      blockhash: parsed.recentBlockhash, messageSha256: hex(sha256(message)),
    });
  });
}

function parseEvidence(input: unknown, record: SolanaIntentRecord): SplRecoveryChainEvidence {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail('INVALID_INPUT');
  const allowed = [
    'finalizedBlockHeight', 'finalizedSlot', 'blockhashValidFinalized', 'blockhashValidProcessed',
    'firstAvailableBlock', 'signatureStatus',
  ];
  const keys = Reflect.ownKeys(input);
  if (keys.some(key => typeof key !== 'string' || !allowed.includes(key))) return fail('INVALID_INPUT');
  if (!keys.includes('finalizedBlockHeight') || !keys.includes('finalizedSlot') ||
      !keys.includes('signatureStatus')) {
    return fail('INVALID_INPUT');
  }
  const raw = exactData(input, keys as string[]);
  const finalizedBlockHeight = decimalU64(raw.finalizedBlockHeight);
  const finalizedSlot = decimalU64(raw.finalizedSlot);
  const lastValid = decimalU64(record.lastValidBlockHeight);
  const age = BigInt(BLOCKHASH_VALIDITY_BLOCKS);
  if (lastValid >= age && finalizedBlockHeight < lastValid - age) return fail('INTEGRITY_FAILURE');
  if (finalizedSlot < decimalU64(record.blockhashSlot)) return fail('INTEGRITY_FAILURE');

  let signatureStatus: SplRecoverySignatureStatus | null = null;
  if (raw.signatureStatus !== null) {
    const st = exactData(raw.signatureStatus, ['finalized', 'slot', 'err', 'contextSlot']);
    if (typeof st.finalized !== 'boolean') return fail('INVALID_INPUT');
    const slot = decimalU64(st.slot);
    const contextSlot = decimalU64(st.contextSlot);
    if (slot > contextSlot || slot <= decimalU64(record.blockhashSlot)) return fail('INTEGRITY_FAILURE');
    if (st.err !== null && typeof st.err !== 'string') return fail('INVALID_INPUT');
    signatureStatus = Object.freeze({
      finalized: st.finalized, slot: slot.toString(), err: st.err as string | null,
      contextSlot: contextSlot.toString(),
    });
  }

  const optionalBool = (value: unknown): boolean | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== 'boolean') return fail('INVALID_INPUT');
    return value;
  };
  const firstAvailableBlock = raw.firstAvailableBlock === undefined
    ? undefined : decimalU64(raw.firstAvailableBlock).toString();
  const blockhashValidFinalized = optionalBool(raw.blockhashValidFinalized);
  const blockhashValidProcessed = optionalBool(raw.blockhashValidProcessed);
  return Object.freeze({
    finalizedBlockHeight: finalizedBlockHeight.toString(),
    finalizedSlot: finalizedSlot.toString(),
    ...(blockhashValidFinalized === undefined ? {} : { blockhashValidFinalized }),
    ...(blockhashValidProcessed === undefined ? {} : { blockhashValidProcessed }),
    ...(firstAvailableBlock === undefined ? {} : { firstAvailableBlock }),
    signatureStatus,
  });
}

/**
 * Classifies one SPL journal intent for recovery under D9 rules: never authorizes automatic resend,
 * distinguishes local vs foreign unsigned preparations, requires reconciliation for legacy signed cancellations,
 * and requires full finalized expiry + history evidence before classifying a signed intent as definitively dropped.
 */
export function classifySplRecoveryIntent(
  recordInput: unknown,
  trade: BoundSolanaTrade,
  options: { readonly currentProfileId?: string; readonly evidence?: SplRecoveryChainEvidence } = {},
): CoreResult<SplRecoveryIntentClassification> {
  return result(() => {
    const bound = assertSplTrade(trade);
    const record = parseSolanaIntent(recordInput);
    verifyIntentForTrade(record, bound);

    let currentProfileId: string | null = null;
    if (options.currentProfileId !== undefined) {
      if (typeof options.currentProfileId !== 'string' || !PROFILE_ID.test(options.currentProfileId) ||
          options.currentProfileId === UNKNOWN_ORIGIN) {
        return fail('INVALID_INPUT');
      }
      currentProfileId = options.currentProfileId;
    }

    const evidence = options.evidence === undefined ? null : parseEvidence(options.evidence, record);
    const expiredHeight = evidence === null
      ? null : BigInt(evidence.finalizedBlockHeight) > BigInt(record.lastValidBlockHeight);

    const build = (
      kind: SplRecoveryIntentKind,
      flags: { canCancelLocally: boolean; requiresReconciliation: boolean; requiresExplicitRebuild: boolean },
    ): SplRecoveryIntentClassification => Object.freeze({
      intentId: record.intentId, action: record.action, recordState: record.state, kind,
      automaticResendAllowed: false as const, blockhashExpiredOnFinalizedHeight: expiredHeight, ...flags,
    });

    if (isTerminal(record)) {
      if (record.state === 'finalized') {
        return build('terminal-finalized', {
          canCancelLocally: false, requiresReconciliation: false, requiresExplicitRebuild: false,
        });
      }
      if (record.state === 'failed') {
        return build('terminal-failed', {
          canCancelLocally: false, requiresReconciliation: false, requiresExplicitRebuild: false,
        });
      }
      if (record.state === 'dropped') {
        return build('terminal-dropped-rebuild-required', {
          canCancelLocally: false, requiresReconciliation: false, requiresExplicitRebuild: true,
        });
      }
      return build('terminal-cancelled', {
        canCancelLocally: false, requiresReconciliation: false, requiresExplicitRebuild: false,
      });
    }

    if (isLegacySignedCancellation(record)) {
      return build('legacy-signed-reconcile-required', {
        canCancelLocally: false, requiresReconciliation: true, requiresExplicitRebuild: false,
      });
    }

    if (record.state === 'prepared') {
      const local = currentProfileId !== null && record.originProfileId === currentProfileId;
      if (expiredHeight === true) {
        return build('expired-unsigned-droppable', {
          canCancelLocally: local, requiresReconciliation: !local, requiresExplicitRebuild: false,
        });
      }
      if (local) {
        return build('local-unsigned-cancellable', {
          canCancelLocally: true, requiresReconciliation: false, requiresExplicitRebuild: false,
        });
      }
      return build('foreign-unsigned-observe-only', {
        canCancelLocally: false, requiresReconciliation: true, requiresExplicitRebuild: false,
      });
    }

    // Signed, sendMarked, sent, or unknown: signature exists and outcome is uncertain until reconciled.
    if (evidence === null) {
      return build('uncertain-within-blockhash-window', {
        canCancelLocally: false, requiresReconciliation: true, requiresExplicitRebuild: false,
      });
    }
    if (evidence.signatureStatus !== null) {
      if (!evidence.signatureStatus.finalized) {
        return build('uncertain-await-finalization', {
          canCancelLocally: false, requiresReconciliation: true, requiresExplicitRebuild: false,
        });
      }
      return evidence.signatureStatus.err === null
        ? build('finalized-landed-corroborate', {
          canCancelLocally: false, requiresReconciliation: true, requiresExplicitRebuild: false,
        })
        : build('finalized-failed-reconcilable', {
          canCancelLocally: false, requiresReconciliation: true, requiresExplicitRebuild: false,
        });
    }
    if (!expiredHeight) {
      return build('uncertain-within-blockhash-window', {
        canCancelLocally: false, requiresReconciliation: true, requiresExplicitRebuild: false,
      });
    }
    // Definitive drop requires finalized + processed invalid blockhash AND unbroken RPC history to blockhashSlot.
    const historyCovers = evidence.firstAvailableBlock !== undefined &&
      BigInt(evidence.firstAvailableBlock) <= BigInt(record.blockhashSlot);
    const blockhashConfirmedInvalid = evidence.blockhashValidFinalized === false &&
      evidence.blockhashValidProcessed === false;
    if (historyCovers && blockhashConfirmedInvalid) {
      return build('definitively-dropped-rebuild-required', {
        canCancelLocally: false, requiresReconciliation: true, requiresExplicitRebuild: true,
      });
    }
    return build('uncertain-history-insufficient', {
      canCancelLocally: false, requiresReconciliation: true, requiresExplicitRebuild: false,
    });
  });
}

function findPendingRebuildTargets(
  records: readonly SolanaIntentRecord[],
  reservations: readonly SolanaReservationEntry[],
  version: 1 | 2,
): readonly SplPendingRebuildTarget[] {
  const successors = new Set(records.map(record => record.replacementOf).filter((id): id is string => id !== null));
  const actions: readonly SolanaAction[] = ['fund', 'release', 'refund', 'payout'];
  const targets: SplPendingRebuildTarget[] = [];
  for (const action of actions) {
    const latest = records.filter(record => record.action === action)
      .sort((a, b) => a.createdAt - b.createdAt || (a.intentId < b.intentId ? -1 : a.intentId > b.intentId ? 1 : 0))
      .at(-1);
    if (!latest || latest.state !== 'dropped' || successors.has(latest.intentId)) continue;
    const entry = version === 2 ? reservations.find(candidate => candidate.intent === latest) : undefined;
    targets.push(Object.freeze({
      action, intentId: latest.intentId, identity: entry ? identityFromEntry(entry) : null,
    }));
  }
  return Object.freeze(targets);
}

/**
 * Assesses a v1 or v2 Solana journal snapshot for SPL recovery and explicit v1->v2 migration compatibility.
 * Never performs silent migration; validates every record against the bound SPL trade and checks capacity.
 */
export function assessSplJournalCompatibility(
  snapshot: SolanaJournalSnapshot,
  trade: BoundSolanaTrade,
  options: { readonly portSupportsMigration?: boolean; readonly currentProfileId?: string } = {},
): CoreResult<SplJournalCompatibilityReport> {
  return result(() => {
    const bound = assertSplTrade(trade);
    if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot)) return fail('INVALID_INPUT');
    let currentProfileId: string | null = null;
    if (options.currentProfileId !== undefined) {
      if (typeof options.currentProfileId !== 'string' || !PROFILE_ID.test(options.currentProfileId) ||
          options.currentProfileId === UNKNOWN_ORIGIN) {
        return fail('INVALID_INPUT');
      }
      currentProfileId = options.currentProfileId;
    }

    const versionProp = Object.getOwnPropertyDescriptor(snapshot, 'version')?.value;
    if (versionProp !== undefined && versionProp !== 2) return fail('UNSUPPORTED_VERSION');

    let journalVersion: 1 | 2;
    let revision: number;
    let records: readonly SolanaIntentRecord[];
    let reservations: readonly SolanaReservationEntry[];

    if (versionProp === 2) {
      const raw = exactData(snapshot, ['version', 'revision', 'entries']);
      if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 0) {
        return fail('INTEGRITY_FAILURE');
      }
      revision = raw.revision;
      journalVersion = 2;
      reservations = parseReservationEntries(raw.entries, bound.binding, revision);
      records = Object.freeze(reservations.map(entry => entry.intent));
      for (const record of records) verifyIntentForTrade(record, bound);
    } else {
      const raw = exactData(snapshot, ['revision', 'records']);
      if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 0) {
        return fail('INTEGRITY_FAILURE');
      }
      if (!Array.isArray(raw.records) || raw.records.length > MAX_INTENTS_PER_TRADE) {
        return fail('INTEGRITY_FAILURE');
      }
      revision = raw.revision;
      journalVersion = 1;
      const parsed: SolanaIntentRecord[] = [];
      const ids = new Set<string>();
      for (const item of raw.records) {
        const record = parseSolanaIntent(item);
        verifyIntentForTrade(record, bound);
        if (ids.has(record.intentId)) return fail('INTEGRITY_FAILURE');
        ids.add(record.intentId);
        parsed.push(record);
      }
      records = Object.freeze(parsed);
      reservations = Object.freeze([]);
    }

    const unresolvedCount = records.filter(record => !isTerminal(record)).length;
    const legacySignedCancellationCount = records.filter(record => isLegacySignedCancellation(record)).length;
    const uncertainSignedCount = records.filter(record =>
      ['signed', 'sendMarked', 'sent', 'unknown'].includes(record.state) || isLegacySignedCancellation(record),
    ).length;
    const foreignProfileRecordCount = currentProfileId === null
      ? null : records.filter(record => record.originProfileId !== currentProfileId).length;

    const blockers: SplJournalMigrationBlocker[] = [];
    if (journalVersion === 2) {
      blockers.push('already-v2');
    } else {
      if (options.portSupportsMigration !== true) blockers.push('port-unsupported');
      try { checkMigrationCapacity(revision, records); }
      catch { blockers.push('revision-capacity-exceeded'); }
    }

    const retirementEligibleCount = journalVersion === 2 && currentProfileId !== null
      ? reservations.filter(entry => eligibleForRetirement(reservations, entry, currentProfileId)).length : 0;

    return deepFreeze<SplJournalCompatibilityReport>({
      journalVersion, revision, recordCount: records.length, maxIntentsPerTrade: MAX_INTENTS_PER_TRADE,
      unresolvedCount, legacySignedCancellationCount, uncertainSignedCount, foreignProfileRecordCount,
      migrationEligible: blockers.length === 0, migrationBlockers: blockers,
      requiresExplicitConfirmation: true,
      rebuildReferenceMode: journalVersion === 2 ? 'v2-reservation-identity' : 'v1-intent-id',
      pendingRebuildTargets: findPendingRebuildTargets(records, reservations, journalVersion),
      retirementEligibleCount,
    });
  });
}
