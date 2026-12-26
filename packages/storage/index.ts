/** Public storage composition boundary. Key material and crypto internals remain private. */
export { EncryptedVaultService } from './src/vault-service.ts';
export { EncryptedBackupService, BackupError } from './src/backup-service.ts';
export type { BackupExport } from './src/backup-service.ts';
export type { ProfileInventory, VaultStore } from './src/idb-vault-store.ts';
export { MigrationRegistry, RecordMigrationService, InternalMigrationResealer, MigrationError, MAX_MIGRATION_STEPS, MAX_IN_PLACE_CHANGES } from './src/migration-service.ts';
export type { ResealResult } from './src/migration-service.ts';
export type { RecordMigration, RecordSchema, MigrationPlan, MigrationChange, MigrationResult, MigrationResealRequest } from './src/migration-service.ts';
export type { ResealReceipt } from './src/vault-service.ts';
export { requestPersistentStorage } from './src/persistence.ts';
export type { StorageManagerPort, StoragePersistence } from './src/persistence.ts';

export { RetentionService, JournalNativeRetentionAuthority, RETENTION_REVIEW_AGE_MS, MAX_RETENTION_DELETES } from './src/retention-service.ts';
export type { RetentionPurpose, RetentionErrorCode, RetentionResult, RetentionCandidate, RetentionScope, NativeRetentionLease, NativeRetentionAuthority, RetentionPlan, RetentionConsent, RetentionDeleteReceipt, RetentionJournalPort, RetentionReconcilerPort, NativePayoutClosureLease, NativePayoutClosureAuthority, JournalRetentionOptions } from './src/retention-service.ts';
export { claimRecoverySlotLease, claimRecoverySlot, isRecoverySlotHeld, currentRecoverySlotEpoch } from './src/recovery-slot.ts';
export type { RecoverySlotLease } from './src/recovery-slot.ts';

