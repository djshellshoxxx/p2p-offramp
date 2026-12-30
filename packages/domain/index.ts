/** Public diagnostic boundary; no storage, provider or private journal access is exported. */
export { createCoreError, createOperationId, normalizeError } from './src/errors.ts';
export type { CoreError, CoreErrorCode, CoreResult, RecoveryAction } from './src/errors.ts';
export { RegistryService } from './src/registry.ts';
export { encodePrivateAgreement, encodeCapabilities, encodeSolanaTerms, checkFundingWindow, sha256Hex, TermsError } from './src/trade-terms.ts';
export type { PrivateAgreementV1, CapabilityV1, SolanaTermsInput } from './src/trade-terms.ts';
export { reviewTermsBytes, reviewTermsDocument, TERMS_REVIEW_FORMAT, MAX_TERMS_REVIEW_BYTES } from './src/terms-review.ts';
export type { EvmTradeTermsV1, TermsReviewDocumentV1, TermsReviewRejection, RegistryLookup, ReviewedEvmTerms, TermsReviewResult } from './src/terms-review.ts';
export { createPrivacyViewReader } from './src/privacy-view.ts';
export type { PrivacyView, PrivacyViewReader, PrivacyTransportPort, PrivacyObservationPort, PrivacyObservationSnapshot, PrivacyCapabilityObservation, PrivacyIndicator, PrivacyRouteIndicator, PrivacyReason, VaultPrivacyState, MessagingPrivacyState, ProofPrivacyState } from './src/privacy-view.ts';
export { createJourneyProjection } from './src/journey-view.ts';
export type { JourneyStep, JourneyView, JourneyProjection, JourneyPaymentGuidanceObservation, JourneyPaymentGuidancePort } from './src/journey-view.ts';
export { createObservationDispatcher, OBSERVATION_TTL_MS, MAX_HINT_OBSERVERS } from './src/observation-dispatcher.ts';
export type { ObservationDispatcher, ObservationDispatcherOptions, ContextHintPublisher, ContextHintSnapshot } from './src/observation-dispatcher.ts';

export type { PrivacyEndpointConfiguration, PrivacyEndpointSnapshot, PrivacyEndpointPort, PrivacyEndpointOrigin, PrivacyEndpointDetails } from './src/privacy-view.ts';
export { buildTradeDraftDocument, draftDefaultsFromReviewed } from './src/trade-draft.ts';
export type { TradeDraftBuildOptions, TradeDraftBuildResult } from './src/trade-draft.ts';
export { deriveTradeStatus, recommendedFundingDeadline, BUYER_PAYMENT_CUTOFF_SECONDS, BUYER_MIN_PAYMENT_WINDOW_SECONDS, SELLER_FUNDING_CUTOFF_SECONDS, FUNDING_SUBMISSION_MARGIN_SECONDS, TRADE_STATUSES, TRADE_PROGRESS_STEPS, TRADE_STATUS_MODEL, settlementEvidenceFromDeferredPayout } from './src/trade-status.ts';
export type { TradeStatus, TradeStatusView, TradeStatusInput, TradeStatusReason, TradeNextAction, TradeEvidence, TradeProgress, TradeProgressStep,
  PaymentGuidance, ReleaseRequirement, ReleaseRequirementId, NegotiationState, PeerAcceptance, ChainObservationInput, PendingAction,
  SettlementEvidenceInput, SettlementView, SettlementCredit, SettlementDelivery } from './src/trade-status.ts';
export { effectiveRate, MAX_RATE_DECIMALS, MAX_FIAT_SCALE_FOR_RATE } from './src/exchange-rate.ts';
export type { RateInput, EffectiveRate, RateResult } from './src/exchange-rate.ts';
export type { ChainObservationReader, ReconcileRequest } from './src/authority.ts';
export {
  PAYMENT_EVIDENCE_LIMITS, PAYMENT_EVIDENCE_NON_AUTHORITY, redactSensitivePii, evaluatePaymentDeadlineEligibility,
  createPaymentRiskAcknowledgment, verifyPaymentRiskAcknowledgment, createLocalPaymentEvidenceRecord,
  verifyLocalPaymentEvidenceRecord, buildPublicEvidenceSummary, evaluateOptionalPaymentProof,
  recoverManualSettlementState,
} from './src/payment-evidence.ts';
export type {
  Sha256DigestFn, PaymentEvidenceNonAuthority, ManualSettlementRole, PaymentDeadlineState,
  PaymentDeadlineEligibilityInput, PaymentDeadlineEligibility, PaymentRiskChecklist,
  CreatePaymentRiskAcknowledgmentInput, PaymentRiskAcknowledgment, LocalEvidenceKind,
  CreateLocalPaymentEvidenceInput, LocalPaymentEvidenceRecord, PublicPaymentEvidenceSummary,
  OptionalPaymentProofRequest, RawPaymentProofProviderOutput, OptionalPaymentProofProvider,
  AdvisoryProofVerdict, AdvisoryPaymentProofAssessment, AuthoritativeEscrowChainSnapshot,
  ManualSettlementPhase, SellerConfirmationChecklist, RecoverManualSettlementInput, RecoveredManualSettlementState,
} from './src/payment-evidence.ts';
export {
  WITHDRAW_FUNCTION_SELECTOR, expectedWithdrawCalldata, reconcileDeferredPayout, verifyUnsignedWithdrawalPlan,
} from './src/deferred-payout.ts';
export type {
  PayoutFinality, SettlementDisposition, DeferredSettlementEvent, AggregateCreditSnapshot, VerifiedWithdrawnReceipt,
  ReconcileDeferredPayoutInput, DeferredPayoutStatus, DeferredPayoutReason, DeferredPayoutReconciliation,
  UnsignedWithdrawalPlan, VerifyUnsignedWithdrawalPlanInput, VerifiedUnsignedWithdrawalPlan,
} from './src/deferred-payout.ts';
export {
  EVM_ZERO_ADDRESS, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_SPL_TOKEN_PROGRAM_ID, SOLANA_TOKEN_2022_PROGRAM_ID,
  SOLANA_WRAPPED_SOL_MINTS, CROSS_CHAIN_TX_RECORD_VERSION, SOLANA_MIN_LANDING_MARGIN_SECONDS,
  SOLANA_DEFAULT_FINALIZED_LAG_SLOTS, SOLANA_DEFAULT_BLOCKHASH_VALIDITY_BLOCKS, SOLANA_DEFAULT_RELEASE_MARGIN_SECONDS,
  parseCanonicalChainIdentity, chainIdentityFromNetwork, sameCanonicalChain, parseCanonicalAssetIdentity,
  assetIdentityFromNetwork, canonicalAssetKey, sameCanonicalAsset, normalizeEvmTradeTerms, normalizeSolanaTradeTerms,
  compareCanonicalTradeTerms, settlementModelForChain, createEvmFinalityModel, createSolanaFinalityModel,
  evaluateEvmBlockFinality, evaluateSolanaSlotFinality, normalizeCrossChainTransactionRecord, mapChainErrorSemantics,
} from './src/cross-chain-model.ts';
export type {
  EvmChainIdentity, SolanaChainIdentity, CanonicalChainIdentity, EvmNativeAssetIdentity, EvmErc20AssetIdentity,
  SolanaNativeAssetIdentity, SolanaSplAssetIdentity, CanonicalEvmAssetIdentity, CanonicalSolanaAssetIdentity,
  CanonicalAssetIdentity, CanonicalEvmTradeTerms, CanonicalSolanaTradeTerms, CanonicalTradeTerms, TradeTermsDiffField,
  TradeTermsComparison, EvmFinalityModel, SolanaFinalityModel, ChainFinalityModel, EvmSettlementModel,
  SolanaSettlementModel, ChainSettlementModel, EvmBlockHeaderRef, EvmBlockFinalityInput, EvmFinalityEvaluation,
  SolanaSlotFinalityInput, SolanaFinalityEvaluation, SolanaTxStoredStatus, CrossChainTxPhase, EvmTransactionRecordV1,
  SolanaTransactionRecordV1, CrossChainTransactionRecordV1, ErrorRetryability, ErrorSafetyClass, ErrorUserActionability,
  ChainCauseFamily, ChainErrorInput, CrossChainErrorSemantics,
} from './src/cross-chain-model.ts';

