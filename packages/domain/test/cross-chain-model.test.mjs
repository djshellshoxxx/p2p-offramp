import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CROSS_CHAIN_TX_RECORD_VERSION,
  EVM_ZERO_ADDRESS,
  SOLANA_SPL_TOKEN_PROGRAM_ID,
  SOLANA_TOKEN_2022_PROGRAM_ID,
  SOLANA_WRAPPED_SOL_MINTS,
  assetIdentityFromNetwork,
  canonicalAssetKey,
  chainIdentityFromNetwork,
  compareCanonicalTradeTerms,
  createEvmFinalityModel,
  createSolanaFinalityModel,
  evaluateEvmBlockFinality,
  evaluateSolanaSlotFinality,
  mapChainErrorSemantics,
  normalizeCrossChainTransactionRecord,
  normalizeEvmTradeTerms,
  normalizeSolanaTradeTerms,
  parseCanonicalAssetIdentity,
  parseCanonicalChainIdentity,
  sameCanonicalAsset,
  sameCanonicalChain,
  settlementModelForChain,
} from '../src/cross-chain-model.ts';
import { encodeBase64url } from '../../schemas/index.ts';

const SEPOLIA_GENESIS = '0x25a5cc106eea7138acab33231d7160d69cb777ee0c2c553fcddf5138993e6dd9';
const SOLANA_GENESIS = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY';
const SOL_PROGRAM = '7q2EChqznfQea58ZfUvBzRd97Bc28kwHaey1tYy7ADjq';
const SOL_MINT_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL_SELLER = '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy1111111111';
const SOL_BUYER = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const SOL_BLOCKHASH = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY';
const SOL_SIG = '1'.repeat(64);
const EVM_ESCROW = '0x1111111111111111111111111111111111111111';
const EVM_TOKEN = '0x2222222222222222222222222222222222222222';
const EVM_SELLER = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const EVM_BUYER = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const INTENT_ID = encodeBase64url(new Uint8Array(32).fill(9));

const evmNetwork = Object.freeze({
  id: 'sepolia',
  chain: 'evm',
  chainIdentity: '11155111',
  genesisHash: SEPOLIA_GENESIS,
  endpoints: [{ id: 'rpc-1', url: 'https://rpc.example.invalid/' }],
  finality: { kind: 'evm-finalized-tag' },
  assets: [
    { id: 'eth', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' },
    { id: 'usdc', kind: 'erc20', address: EVM_TOKEN, decimals: 6, transferPolicy: 'exact-transfer' },
  ],
  deployments: [{
    id: 'escrow-sepolia-v1',
    address: EVM_ESCROW,
    protocolVersion: 1,
    artifactSha256: 'a'.repeat(64),
    runtime: { kind: 'evm-code', keccak256: 'b'.repeat(64), upgradeable: false },
    supportedAssetIds: ['eth', 'usdc'],
  }],
  environment: 'testnet',
});

const solNetwork = Object.freeze({
  id: 'solana-localnet',
  chain: 'solana',
  chainIdentity: SOLANA_GENESIS,
  genesisHash: SOLANA_GENESIS,
  endpoints: [{ id: 'sol-1', url: 'http://127.0.0.1:8899/' }],
  finality: { kind: 'solana-commitment', commitment: 'finalized' },
  assets: [
    { id: 'sol', kind: 'native', address: null, decimals: 9, transferPolicy: 'exact-transfer' },
    { id: 'usdc', kind: 'spl', address: SOL_MINT_USDC, decimals: 6, transferPolicy: 'exact-transfer' },
  ],
  deployments: [{
    id: 'solana-escrow-v1',
    address: SOL_PROGRAM,
    protocolVersion: 1,
    artifactSha256: 'c'.repeat(64),
    runtime: { kind: 'solana-program', programDataSha256: 'd'.repeat(64), upgradeAuthority: null },
    supportedAssetIds: ['sol', 'usdc'],
  }],
  environment: 'local',
});

test('canonical chain identity parses eip155:<positiveInt> and solana:<base58Genesis> and rejects malformed/ambiguous forms', () => {
  const evm = parseCanonicalChainIdentity('eip155:11155111');
  assert.equal(evm.ok, true);
  assert.equal(evm.value.chain, 'evm');
  assert.equal(evm.value.chainId, '11155111');
  assert.equal(evm.value.caip2, 'eip155:11155111');

  const sol = parseCanonicalChainIdentity(`solana:${SOLANA_GENESIS}`);
  assert.equal(sol.ok, true);
  assert.equal(sol.value.chain, 'solana');
  assert.equal(sol.value.genesisHash, SOLANA_GENESIS);

  const fromEvmNet = chainIdentityFromNetwork(evmNetwork);
  const fromSolNet = chainIdentityFromNetwork(solNetwork);
  assert.equal(fromEvmNet.ok, true);
  assert.equal(fromSolNet.ok, true);
  assert.equal(sameCanonicalChain(evm.value, fromEvmNet.value), true);
  assert.equal(sameCanonicalChain(sol.value, fromSolNet.value), true);
  assert.equal(sameCanonicalChain(fromEvmNet.value, fromSolNet.value), false);

  for (const invalid of [
    'eip155:0',
    'eip155:01',
    'eip155:-1',
    'eip155:1:extra',
    'solana:not-a-valid-32-byte-base58',
    'solana:00000000000000000000000000000000',
    'bitcoin:mainnet',
    '',
  ]) {
    const res = parseCanonicalChainIdentity(invalid);
    assert.equal(res.ok, false, invalid);
  }
});

test('canonical asset identity enforces native/erc20/spl boundaries and strictly refuses Token-2022, wrapped SOL, and cross-chain mixes', () => {
  const eth = assetIdentityFromNetwork(evmNetwork, 'eth');
  const evmUsdc = assetIdentityFromNetwork(evmNetwork, 'usdc');
  const nativeSol = assetIdentityFromNetwork(solNetwork, 'sol');
  const splUsdc = assetIdentityFromNetwork(solNetwork, 'usdc');
  assert.equal(eth.ok, true);
  assert.equal(evmUsdc.ok, true);
  assert.equal(nativeSol.ok, true);
  assert.equal(splUsdc.ok, true);
  assert.equal(canonicalAssetKey(eth.value), 'eip155:11155111/native');
  assert.equal(canonicalAssetKey(evmUsdc.value), `eip155:11155111/erc20:${EVM_TOKEN}`);
  assert.equal(canonicalAssetKey(nativeSol.value), `solana:${SOLANA_GENESIS}/native`);
  assert.equal(canonicalAssetKey(splUsdc.value), `solana:${SOLANA_GENESIS}/spl:${SOLANA_SPL_TOKEN_PROGRAM_ID}:${SOL_MINT_USDC}`);
  assert.equal(sameCanonicalAsset(evmUsdc.value, splUsdc.value), false);
  assert.equal(sameCanonicalAsset(splUsdc.value, splUsdc.value), true);

  // Refuse Token-2022 program strictly.
  const token2022 = parseCanonicalAssetIdentity({
    chain: 'solana',
    kind: 'spl',
    caip2: `solana:${SOLANA_GENESIS}`,
    assetId: 'usdc',
    mintAddress: SOL_MINT_USDC,
    tokenProgram: SOLANA_TOKEN_2022_PROGRAM_ID,
    decimals: 6,
    transferPolicy: 'exact-transfer',
  });
  assert.equal(token2022.ok, false);
  assert.equal(token2022.error.code, 'UNSUPPORTED_PROVIDER');

  // Refuse BOTH wrapped SOL mints strictly.
  for (const wsolMint of SOLANA_WRAPPED_SOL_MINTS) {
    const wsol = parseCanonicalAssetIdentity({
      chain: 'solana',
      kind: 'spl',
      caip2: `solana:${SOLANA_GENESIS}`,
      assetId: 'wsol',
      mintAddress: wsolMint,
      tokenProgram: SOLANA_SPL_TOKEN_PROGRAM_ID,
      decimals: 9,
      transferPolicy: 'exact-transfer',
    });
    assert.equal(wsol.ok, false);
    assert.equal(wsol.error.code, 'UNSUPPORTED_PROVIDER');
  }

  // Refuse cross-chain mixes & malformed addresses.
  const badAssets = [
    { chain: 'evm', kind: 'spl', caip2: 'eip155:11155111', assetId: 'bad', contractAddress: EVM_TOKEN, decimals: 6, transferPolicy: 'exact-transfer' },
    { chain: 'solana', kind: 'erc20', caip2: `solana:${SOLANA_GENESIS}`, assetId: 'bad', mintAddress: SOL_MINT_USDC, tokenProgram: SOLANA_SPL_TOKEN_PROGRAM_ID, decimals: 6, transferPolicy: 'exact-transfer' },
    { chain: 'evm', kind: 'native', caip2: `solana:${SOLANA_GENESIS}`, assetId: 'bad', contractAddress: null, decimals: 18, transferPolicy: 'exact-transfer' },
    { chain: 'evm', kind: 'erc20', caip2: 'eip155:11155111', assetId: 'bad', contractAddress: EVM_ZERO_ADDRESS, decimals: 6, transferPolicy: 'exact-transfer' },
    { chain: 'solana', kind: 'native', caip2: `solana:${SOLANA_GENESIS}`, assetId: 'bad', mintAddress: SOL_MINT_USDC, tokenProgram: null, decimals: 9, transferPolicy: 'exact-transfer' },
  ];
  for (const candidate of badAssets) {
    assert.equal(parseCanonicalAssetIdentity(candidate).ok, false);
  }
});

test('canonical trade terms normalization preserves chain-specific settlement models and deterministic comparison ordering', () => {
  const evmBase = {
    orderId: '1'.repeat(64),
    revision: '1',
    networkId: 'sepolia',
    deploymentId: 'escrow-sepolia-v1',
    seller: EVM_SELLER,
    buyer: EVM_BUYER,
    assetKind: 'erc20',
    asset: EVM_TOKEN,
    amountBaseUnits: '9000000',
    privateAgreementHash: '2'.repeat(64),
    capabilitiesHash: '3'.repeat(64),
    sellerNonce: '4'.repeat(64),
    acceptBeforeSeconds: '1700000000',
    escrowExpirySeconds: '1700003600',
  };
  const evm1 = normalizeEvmTradeTerms(evmBase, evmNetwork, evmNetwork.deployments[0]);
  const evm2 = normalizeEvmTradeTerms({ ...evmBase, amountBaseUnits: '10000000' }, evmNetwork, evmNetwork.deployments[0]);
  assert.equal(evm1.ok, true);
  assert.equal(evm2.ok, true);
  assert.equal(evm1.value.settlementModel, 'evm-single-step-with-pull-credit');
  assert.equal(evm1.value.tradeIdHashKind, 'eip712-keccak256');

  const solTerms = normalizeSolanaTradeTerms({
    genesisHash: SOLANA_GENESIS,
    programId: SOL_PROGRAM,
    orderId: '1'.repeat(64),
    seller: SOL_SELLER,
    buyer: SOL_BUYER,
    assetKind: 'spl',
    mint: SOL_MINT_USDC,
    tokenProgram: SOLANA_SPL_TOKEN_PROGRAM_ID,
    privateAgreementHash: '2'.repeat(64),
    capabilitiesHash: '3'.repeat(64),
    sellerNonce: '4'.repeat(64),
    revision: '1',
    amountBaseUnits: '9000000',
    acceptBeforeSeconds: '1700000000',
    escrowExpirySeconds: '1700003600',
  }, solNetwork, solNetwork.deployments[0]);
  assert.equal(solTerms.ok, true);
  assert.equal(solTerms.value.settlementModel, 'solana-two-step-decision-then-payout');
  assert.equal(solTerms.value.tradeIdHashKind, 'g16-sha256');

  // Reflexive equality.
  const eq = compareCanonicalTradeTerms(evm1.value, evm1.value);
  assert.equal(eq.equal, true);
  assert.equal(eq.ordering, 0);
  assert.deepEqual([...eq.differences], []);
  assert.equal(eq.sameChainAndDeployment, true);
  assert.equal(eq.sameEconomicTerms, true);

  // Numeric ordering: 9000000 < 10000000 (unlike lexicographic '9...' > '1...').
  const cmp12 = compareCanonicalTradeTerms(evm1.value, evm2.value);
  const cmp21 = compareCanonicalTradeTerms(evm2.value, evm1.value);
  assert.equal(cmp12.equal, false);
  assert.equal(cmp12.ordering, -1);
  assert.equal(cmp21.ordering, 1);
  assert.deepEqual([...cmp12.differences], ['amountBaseUnits']);
  assert.equal(cmp12.sameChainAndDeployment, true);
  assert.equal(cmp12.sameEconomicTerms, false);

  // Cross-chain comparison clearly distinguishes chains & deployments.
  const cross = compareCanonicalTradeTerms(evm1.value, solTerms.value);
  assert.equal(cross.equal, false);
  assert.equal(cross.sameChainAndDeployment, false);
  assert.ok(cross.differences.includes('chain'));
  assert.ok(cross.differences.includes('assetKey'));

  // Rejects Token-2022 inside Solana terms normalization.
  const badSolTerms = normalizeSolanaTradeTerms({
    genesisHash: SOLANA_GENESIS,
    programId: SOL_PROGRAM,
    orderId: '1'.repeat(64),
    seller: SOL_SELLER,
    buyer: SOL_BUYER,
    assetKind: 'spl',
    mint: SOL_MINT_USDC,
    tokenProgram: SOLANA_TOKEN_2022_PROGRAM_ID,
    privateAgreementHash: '2'.repeat(64),
    capabilitiesHash: '3'.repeat(64),
    sellerNonce: '4'.repeat(64),
    revision: '1',
    amountBaseUnits: '9000000',
    acceptBeforeSeconds: '1700000000',
    escrowExpirySeconds: '1700003600',
  }, solNetwork, solNetwork.deployments[0]);
  assert.equal(badSolTerms.ok, false);
  assert.equal(badSolTerms.error.code, 'UNSUPPORTED_PROVIDER');
});

test('explicit non-leaky settlement and finality models distinguish EVM pull-credit/parent-hash from Solana two-step-payout/slot-expiry', () => {
  const evmSettlement = settlementModelForChain('evm');
  const solSettlement = settlementModelForChain('solana');
  assert.equal(evmSettlement.kind, 'evm-single-step-with-pull-credit');
  assert.equal(evmSettlement.decisionMovesPrincipalImmediately, true);
  assert.equal(evmSettlement.failedPushDefersToPullCredit, true);
  assert.equal(evmSettlement.requiresSeparatePayoutStep, false);
  assert.equal(solSettlement.kind, 'solana-two-step-decision-then-payout');
  assert.equal(solSettlement.decisionMovesPrincipalImmediately, false);
  assert.equal(solSettlement.requiresSeparatePayoutStep, true);
  assert.equal(solSettlement.atomicDecisionAndPayoutForbidden, true);

  // EVM finality model & parent-hash reorg detection.
  const evmFin = createEvmFinalityModel(evmNetwork, { confirmationDepth: 6, dropAfterBlocks: 50 });
  assert.equal(evmFin.ok, true);
  assert.equal(createEvmFinalityModel(solNetwork, { confirmationDepth: 6, dropAfterBlocks: 50 }).ok, false);

  const h100 = `0x${'1'.repeat(64)}`;
  const h101 = `0x${'2'.repeat(64)}`;
  const hFork = `0x${'f'.repeat(64)}`;

  const pending = evaluateEvmBlockFinality(evmFin.value, {
    observedBlock: { number: '101', hash: h101, parentHash: h100 },
    latestBlockNumber: '103',
    finalizedBlockNumber: '90',
    priorBlock: { number: '100', hash: h100 },
    canonicalHashMatches: true,
  });
  assert.equal(pending.ok, true);
  assert.equal(pending.value.status, 'pending');
  assert.equal(pending.value.confirmations, '3');

  const confirmed = evaluateEvmBlockFinality(evmFin.value, {
    observedBlock: { number: '101', hash: h101, parentHash: h100 },
    latestBlockNumber: '106',
    finalizedBlockNumber: '95',
    priorBlock: { number: '100', hash: h100 },
    canonicalHashMatches: true,
  });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.value.status, 'confirmed');
  assert.equal(confirmed.value.confirmations, '6');

  const finalized = evaluateEvmBlockFinality(evmFin.value, {
    observedBlock: { number: '101', hash: h101, parentHash: h100 },
    latestBlockNumber: '140',
    finalizedBlockNumber: '108',
    priorBlock: { number: '100', hash: h100 },
    canonicalHashMatches: true,
  });
  assert.equal(finalized.ok, true);
  assert.equal(finalized.value.status, 'finalized');
  assert.equal(finalized.value.finalizedReached, true);

  const reorgedParent = evaluateEvmBlockFinality(evmFin.value, {
    observedBlock: { number: '101', hash: h101, parentHash: hFork },
    latestBlockNumber: '110',
    finalizedBlockNumber: '95',
    priorBlock: { number: '100', hash: h100 },
    canonicalHashMatches: true,
  });
  assert.equal(reorgedParent.ok, true);
  assert.equal(reorgedParent.value.status, 'reorged');
  assert.equal(reorgedParent.value.parentHashLinked, false);

  // Solana finality model & slot/blockhash expiry.
  const solFin = createSolanaFinalityModel(solNetwork);
  assert.equal(solFin.ok, true);
  // Reject unsafe releaseMarginSeconds below 182s Agave landing bound.
  assert.equal(createSolanaFinalityModel(solNetwork, { releaseMarginSeconds: '120' }).ok, false);

  const solFinalized = evaluateSolanaSlotFinality(solFin.value, {
    commitment: 'finalized',
    observedSlot: '500',
    currentBlockHeight: '420',
    lastValidBlockHeight: '450',
    priorFinalizedSlot: '490',
    signatureLanded: true,
  });
  assert.equal(solFinalized.ok, true);
  assert.equal(solFinalized.value.status, 'finalized');

  const solExpired = evaluateSolanaSlotFinality(solFin.value, {
    commitment: 'finalized',
    observedSlot: '650',
    currentBlockHeight: '451',
    lastValidBlockHeight: '450',
    priorFinalizedSlot: '500',
    signatureLanded: false,
  });
  assert.equal(solExpired.ok, true);
  assert.equal(solExpired.value.status, 'expired');
  assert.equal(solExpired.value.blockhashExpired, true);

  const solSlotReorg = evaluateSolanaSlotFinality(solFin.value, {
    commitment: 'finalized',
    observedSlot: '480',
    currentBlockHeight: '410',
    lastValidBlockHeight: '450',
    priorFinalizedSlot: '500',
    signatureLanded: true,
  });
  assert.equal(solSlotReorg.ok, true);
  assert.equal(solSlotReorg.value.status, 'reorged');
  assert.equal(solSlotReorg.value.slotMonotonic, false);
});

test('versioned cross-chain transaction record normalizer validates v1 EVM and Solana records and rejects cross-chain/unsupported inputs', () => {
  const evmRecord = normalizeCrossChainTransactionRecord({
    schemaVersion: CROSS_CHAIN_TX_RECORD_VERSION,
    chain: 'evm',
    caip2: 'eip155:11155111',
    binding: { chain: 'evm', networkId: 'sepolia', deploymentId: 'escrow-sepolia-v1', tradeId: 'a'.repeat(64) },
    intentId: INTENT_ID,
    account: EVM_SELLER,
    action: 'withdraw',
    chainSpecificStatus: 'finalized',
    txHash: `0x${'5'.repeat(64)}`,
    nonce: '4',
    blockNumber: '120',
    blockHash: `0x${'6'.repeat(64)}`,
    parentHash: `0x${'7'.repeat(64)}`,
    confirmations: 32,
    createdAt: 1000,
    updatedAt: 1050,
  });
  assert.equal(evmRecord.ok, true);
  assert.equal(evmRecord.value.lifecyclePhase, 'finalized');
  assert.equal(evmRecord.value.settlementModel, 'evm-single-step-with-pull-credit');

  const solRecord = normalizeCrossChainTransactionRecord({
    schemaVersion: CROSS_CHAIN_TX_RECORD_VERSION,
    chain: 'solana',
    caip2: `solana:${SOLANA_GENESIS}`,
    binding: { chain: 'solana', networkId: 'solana-localnet', deploymentId: 'solana-escrow-v1', tradeId: 'b'.repeat(64) },
    intentId: INTENT_ID,
    account: SOL_BUYER,
    action: 'payout',
    chainSpecificStatus: 'sendMarked',
    signature: SOL_SIG,
    blockhash: SOL_BLOCKHASH,
    blockhashSlot: '500',
    lastValidBlockHeight: '650',
    finalizedSlot: null,
    createdAt: 2000,
    updatedAt: 2010,
  });
  assert.equal(solRecord.ok, true);
  assert.equal(solRecord.value.lifecyclePhase, 'uncertain-broadcast');
  assert.equal(solRecord.value.settlementModel, 'solana-two-step-decision-then-payout');

  // Unsupported version -> UNSUPPORTED_VERSION.
  const badVer = normalizeCrossChainTransactionRecord({ schemaVersion: 2, chain: 'evm' });
  assert.equal(badVer.ok, false);
  assert.equal(badVer.error.code, 'UNSUPPORTED_VERSION');

  // Disallowed cross-chain actions: payout on EVM, withdraw on Solana.
  assert.equal(normalizeCrossChainTransactionRecord({
    schemaVersion: 1,
    chain: 'evm',
    caip2: 'eip155:11155111',
    binding: { chain: 'evm', networkId: 'sepolia', deploymentId: 'escrow-sepolia-v1', tradeId: 'a'.repeat(64) },
    intentId: INTENT_ID,
    account: EVM_SELLER,
    action: 'payout',
    chainSpecificStatus: 'prepared',
    txHash: null,
    nonce: null,
    blockNumber: null,
    blockHash: null,
    parentHash: null,
    confirmations: null,
    createdAt: 1000,
    updatedAt: 1000,
  }).ok, false);

  assert.equal(normalizeCrossChainTransactionRecord({
    schemaVersion: 1,
    chain: 'solana',
    caip2: `solana:${SOLANA_GENESIS}`,
    binding: { chain: 'solana', networkId: 'solana-localnet', deploymentId: 'solana-escrow-v1', tradeId: 'b'.repeat(64) },
    intentId: INTENT_ID,
    account: SOL_BUYER,
    action: 'withdraw',
    chainSpecificStatus: 'prepared',
    signature: null,
    blockhash: SOL_BLOCKHASH,
    blockhashSlot: null,
    lastValidBlockHeight: '650',
    finalizedSlot: null,
    createdAt: 2000,
    updatedAt: 2000,
  }).ok, false);
});

test('typed error-semantics mapper maps EVM and Solana errors uniformly while preserving chain causes and send-started safety', () => {
  // EVM wallet wrong chain (EIP-1193 4901).
  const evmWrongChain = mapChainErrorSemantics({ chain: 'evm', phase: 'prepare', code: 4901 });
  assert.equal(evmWrongChain.coreError.code, 'WRONG_CHAIN');
  assert.equal(evmWrongChain.chainCause.family, 'evm-wallet');
  assert.equal(evmWrongChain.chainCause.code, 'EIP1193_4901');
  assert.equal(evmWrongChain.safetyClass, 'integrity-or-chain-mismatch');
  assert.equal(evmWrongChain.userActionability, 'user-switch-network');
  assert.equal(evmWrongChain.preservesChainCause, true);

  // EVM BasicEscrow WithdrawalFailed.
  const evmWithdrawFail = mapChainErrorSemantics({ chain: 'evm', phase: 'prepare', contractErrorName: 'WithdrawalFailed' });
  assert.equal(evmWithdrawFail.coreError.code, 'CONFLICT');
  assert.equal(evmWithdrawFail.chainCause.family, 'evm-contract');
  assert.equal(evmWithdrawFail.chainCause.code, 'WithdrawalFailed');
  assert.equal(evmWithdrawFail.userActionability, 'user-manual-payout-or-withdraw');

  // Solana Anchor 6016 (DestinationFrozen) by numeric code.
  const solFrozen = mapChainErrorSemantics({ chain: 'solana', phase: 'prepare', programErrorCode: 6016 });
  assert.equal(solFrozen.coreError.code, 'CONFLICT');
  assert.equal(solFrozen.chainCause.family, 'solana-program');
  assert.equal(solFrozen.chainCause.code, 'DestinationFrozen');
  assert.equal(solFrozen.userActionability, 'user-manual-payout-or-withdraw');

  // Solana BlockhashNotFound requires rebuild & re-sign.
  const solBlockhash = mapChainErrorSemantics({ chain: 'solana', phase: 'prepare', code: 'BlockhashNotFound' });
  assert.equal(solBlockhash.coreError.code, 'EXPIRED');
  assert.equal(solBlockhash.retryability, 'rebuild-and-resign-required');
  assert.equal(solBlockhash.chainCause.family, 'solana-rpc');
  assert.equal(solBlockhash.chainCause.code, 'BlockhashNotFound');

  // G12/G13 send-started safety: ALWAYS BROADCAST_UNKNOWN + reconcile-before-retry while preserving chainCause!
  const uncertainSend = mapChainErrorSemantics({ chain: 'solana', phase: 'send-started', code: 'BlockhashNotFound' });
  assert.equal(uncertainSend.coreError.code, 'BROADCAST_UNKNOWN');
  assert.equal(uncertainSend.coreError.retryable, false);
  assert.equal(uncertainSend.retryability, 'reconcile-before-retry');
  assert.equal(uncertainSend.safetyClass, 'broadcast-uncertain-funds-may-move');
  assert.equal(uncertainSend.userActionability, 'user-reconcile-chain');
  assert.equal(uncertainSend.chainCause.code, 'BlockhashNotFound');

  // Unknown arbitrary string never leaks into chainCause.code.
  const secretLeak = mapChainErrorSemantics({ chain: 'evm', phase: 'read', code: 'SECRET_RPC_TOKEN=xyz123' });
  assert.equal(secretLeak.chainCause.code, 'UNKNOWN');
  assert.equal(secretLeak.coreError.code, 'UNAVAILABLE');
  assert.equal(secretLeak.retryability, 'safe-to-retry-read');

  // Hostile getter inputs never execute accessors.
  let getterHits = 0;
  const hostileTx = Object.defineProperty({ schemaVersion: 1, chain: 'evm' }, 'account', {
    enumerable: true,
    get() { getterHits++; return EVM_SELLER; },
  });
  assert.equal(normalizeCrossChainTransactionRecord(hostileTx).ok, false);
  assert.equal(getterHits, 0);
});
