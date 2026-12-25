/** Explicit local funding and recovery facade. App imports are confined to the separate Solana localnet profile. */
export { createSolanaEscrowClient } from './src/compose.ts';
export type { SolanaEscrowClient, SolanaSubmission, PreparedSolanaAction, PreparedSolanaFunding } from './src/compose.ts';
export type { PreparedSolanaJournalMigration, SolanaJournalState, RebuildOption } from './src/compose.ts';
export { solanaPayoutBlock } from './src/compose.ts';
export type { SolanaPayoutRecipients } from './src/compose.ts';
export type { SolanaIntentDiagnostic } from './src/compose.ts';
export type { SolanaPayoutRecipientBlock } from './src/plan.ts';
export type { SolanaReservationIdentity, SolanaReservationRef } from './src/journal.ts';
export { SolanaVaultJournal } from './src/vaultjournal.ts';
export { projectNativeFundingReview } from './src/funding-review.ts';
export { createRecoveryDocument, parseRecoveryDocument, recoveryBinding, recoveryExits } from './src/recovery.ts';
export type { SolanaRecoveryDocument } from './src/recovery.ts';
export type { BoundSolanaTrade } from './src/bind.ts';
export type { SolanaWalletPort, SolanaWalletSession } from './src/wallet.ts';
export type { SolanaEscrowSnapshot, SolanaReadMethod, SolanaReadRpc } from './src/reader.ts';
export { isSolanaSendRpc } from './src/submit.ts';
export type { SolanaSendOptions, SolanaSendRpc } from './src/submit.ts';
export type { SolanaIntentRecord } from './src/intent.ts';
export { encodeBase64, unsignedTransaction } from './src/message.ts';
export { decodeBase64 } from './src/codec.ts';
/** Document-only recovery (contracts/solana/RECOVERY.md, steps 1 to 4): no app registry, journal, wallet or send port. */
export { bindRecoveryTrade, buildRecoveryMessage, recoveryRegistry, SOLANA_RECOVERY_FORMAT } from './src/recovery.ts';
export type { RecoveryExit, RecoveryExits, RecoveryExitState } from './src/recovery.ts';
export { SolanaChainReader } from './src/reader.ts';
export type { SolanaReaderOptions, SolanaReadRequest } from './src/reader.ts';
export type { SolanaPayoutPlan, SolanaPayoutReadiness } from './src/reader.ts';
export { readTrustedSnapshot } from './src/plan.ts';
export type { FundOptions, PayoutOptions, SolanaMargins, SolanaMessagePlan, SolanaRole } from './src/plan.ts';
/** Types a host needs to call createSolanaEscrowClient. */
export type { SolanaEscrowClientOptions } from './src/compose.ts';
export type { SolanaRegistryView } from './src/bind.ts';
export type { SolanaJournalPort } from './src/journal.ts';
export type { SolanaClockPort } from './src/submit.ts';
/** Advisory SPL funding-source, proposal/preparation, review, recovery and peer-port contracts (pure/read-only). */
export { assessSplFundingSource } from './src/spl-funding-source.ts';
export type {
  SplFundingSourceRead, SplFundingSourceBlocker, SplFundingPolicyGap, SplFundingSourceAssessment,
} from './src/spl-funding-source.ts';
export {
  SOLANA_SPL_FUNDING_PROPOSAL_FORMAT, SOLANA_SPL_PROPOSAL_HASH_DOMAIN, SOLANA_SPL_PROPOSAL_VERSION,
  MAX_SOLANA_SPL_PROPOSAL_BYTES, hashSplFundingProposalBytes, deriveSplTradeAddresses, createSplFundingProposal,
  parseSplFundingProposal, parseSplFundingProposalBytes, encodeSplFundingProposal, verifySplFundingProposalForTrade,
  verifySplDerivations, checkSplBlockhashValidity, assertSplBlockhashValid, verifyPreparedSplTransaction,
} from './src/spl-funding-contract.ts';
export type {
  SplSolanaFundingTerms, SplSolanaFundingProposalDocument, SplDerivations, ParsedSplFundingProposal,
  ExpectedSplDerivations, SplBlockhashValidityInput, SplBlockhashValidityResult, VerifyPreparedSplTransactionInput,
  VerifiedSplPreparedTransaction,
} from './src/spl-funding-contract.ts';
export {
  formatSplBaseUnits, decodeFundSplMessage, decodeUnsignedFundSplTransaction, splMintObservationFromRaw,
  splSourceObservationFromAccount, projectSplFundingReview,
} from './src/spl-funding-review.ts';
export type {
  SplMintFinalizedObservation, SplSourceAccountFinalizedObservation, SplBlockhashWindowObservation,
  SplFundingReviewContext, DecodedFundSplInstruction, SplFreezeAuthorityReview, SplSolanaFundingReview,
} from './src/spl-funding-review.ts';
export {
  SOLANA_SPL_RECOVERY_FORMAT, SOLANA_SPL_RECOVERY_VERSION, MAX_SPL_RECOVERY_DOCUMENT_BYTES,
  createSplRecoveryDocument, parseSplRecoveryDocument, parseSplRecoveryDocumentBytes, encodeSplRecoveryDocument,
  splRecoveryRegistry, splRecoveryBinding, bindSplRecoveryTrade, toBaseRecoveryDocument, fromBaseRecoveryDocument,
  verifyOriginalRecipientAta, verifySplRecoveryPayoutMessage, classifySplRecoveryIntent, assessSplJournalCompatibility,
} from './src/spl-recovery.ts';
export type {
  SplSolanaRecoveryDocument, OriginalRecipientAtaVerification, VerifiedSplRecoveryPayoutMessage,
  SplRecoverySignatureStatus, SplRecoveryChainEvidence, SplRecoveryIntentKind, SplRecoveryIntentClassification,
  SplJournalMigrationBlocker, SplPendingRebuildTarget, SplJournalCompatibilityReport,
} from './src/spl-recovery.ts';
export {
  SOLANA_PEER_ENVELOPE_FORMAT, SOLANA_PEER_ENVELOPE_VERSION, SOLANA_PEER_SIGNATURE_BYTES,
  MAX_SOLANA_PEER_ENVELOPE_BYTES, MAX_SOLANA_OFFER_TERMS_BYTES, MAX_SOLANA_MESSAGE_LIFETIME_SECONDS,
  SOLANA_PEER_ACCEPT_HORIZON_SECONDS, SOLANA_BOTH_VERIFIED_LABEL, isSolanaPeerVerifiedEvidence,
  parseSolanaPeerAcceptanceWire, parseSolanaPeerEnvelope, encodeSolanaPeerEnvelope, verifySolanaPeerEnvelope,
  createSolanaPeerAcceptancePorts, solanaPeerRoleLabel, summarizeSolanaPeerAcceptanceStatus,
} from './src/peer-port-contract.ts';
export type {
  SolanaPeerMessageType, SolanaPeerAcceptanceCode, SolanaPeerPortResult, SolanaPeerAcceptanceWire,
  SolanaPeerOfferBody, SolanaPeerAcceptBody, SolanaPeerEnvelopeV2, SolanaPeerVerificationRequest,
  SolanaPeerVerifiedEvidence, SolanaPeerReplayAdmission, SolanaPeerReplayStatusView, SolanaTradeRef,
  SolanaPeerVerifierPort, SolanaPeerReplayPort, SolanaPeerPortOptions, SolanaPeerPorts,
  AuthenticatedSolanaEnvelopeContext, SolanaPeerRoleStatusView, SolanaPeerAcceptanceState, SolanaPeerAcceptanceStatus,
} from './src/peer-port-contract.ts';

