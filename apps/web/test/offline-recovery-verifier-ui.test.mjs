import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { setImmediate as turn } from 'node:timers/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { transformWithOxc } from 'vite';
import {
  computeArtifactDigests,
  DEPLOYMENT_ARCHIVE_FORMAT,
  OFFLINE_RECOVERY_BUNDLE_FORMAT,
} from '../../../packages/security/index.ts';
import {
  encodeCapabilities,
  encodePrivateAgreement,
  encodeSolanaTerms,
} from '../../../packages/domain/index.ts';
import {
  canonicalEnvelopeBytes,
  encodeBackup,
  encodeBase64url,
  MAX_RECOVERY_REFERENCE_EXPORT_BYTES,
  parseRecoveryReferences,
} from '../../../packages/schemas/index.ts';
import {
  OfflineRecoveryVerifierPanel,
  offlineRecoveryVerifierMessages as v,
  verifyOfflineRecoveryInput,
} from '../src/ui/OfflineRecoveryVerifierPanel.tsx';
import { RecoveryReferencesPanel } from '../src/ui/RecoveryReferencesPanel.tsx';
import { errorMessage } from '../src/ui/routes.ts';
import { recoveryReferenceMessages as m } from '../src/ui/recovery-reference-messages.ts';

const rawEvmAbi = new Uint8Array(readFileSync(new URL('../../../contracts/evm/abi/BasicEscrow.json', import.meta.url)));
const rawSolanaIdl = new Uint8Array(readFileSync(new URL('../../../contracts/solana/idl/basic_escrow.json', import.meta.url)));
const solanaIdlObj = JSON.parse(new TextDecoder().decode(rawSolanaIdl));

const SOLANA_GENESIS = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY';
const SELLER_SOL = '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy1111111111';
const BUYER_SOL = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const INTENT_ID = encodeBase64url(new Uint8Array(32).fill(7));

const encode = text => new Uint8Array(Buffer.from(text, 'utf8'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}
const toBase64Obj = bytes => ({ encoding: 'base64', data: Buffer.from(bytes).toString('base64') });

function makeSigner() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const exported = publicKey.export({ format: 'jwk' });
  const key = { kty: 'EC', crv: 'P-256', x: exported.x, y: exported.y, key_ops: ['verify'], ext: true };
  const keyId = sha(encode(canonical({ crv: key.crv, kty: key.kty, x: key.x, y: key.y })));
  return { privateKey, key, keyId };
}

function makeSignedSolanaFixture({ sequence = 1, epoch = 1, signer = makeSigner() } = {}) {
  const dep = {
    id: 'solana-escrow-v1',
    address: solanaIdlObj.address,
    protocolVersion: 1,
    artifactSha256: sha(rawSolanaIdl),
    runtime: { kind: 'solana-program', programDataSha256: 'c'.repeat(64), upgradeAuthority: null },
    supportedAssetIds: ['sol'],
  };
  const network = {
    id: 'solana-localnet',
    chain: 'solana',
    chainIdentity: SOLANA_GENESIS,
    genesisHash: SOLANA_GENESIS,
    endpoints: [{ id: 'local', url: 'http://127.0.0.1:8899/' }],
    finality: { kind: 'solana-commitment', commitment: 'finalized' },
    assets: [{ id: 'sol', kind: 'native', address: null, decimals: 9, transferPolicy: 'exact-transfer' }],
    deployments: [dep],
    environment: 'local',
  };
  const registryPath = 'registry/localnet/solana.registry.json';
  const releaseId = `rel-${sequence}`;
  const registryBytes = encode(canonical({ version: 1, releaseId, networks: [network] }));
  const artifactPath = 'contracts/solana/idl/basic_escrow.json';
  const manifestAssets = [
    [artifactPath, rawSolanaIdl],
    [registryPath, registryBytes],
  ]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: sha(bytes) }));

  const manifest = {
    format: 'p2p-offramp-release',
    version: 1,
    channel: 'solana-localnet',
    sequence,
    releaseId,
    sourceCommit: '1'.repeat(40),
    buildRecipeDigest: '2'.repeat(64),
    lockfileDigest: '3'.repeat(64),
    sbomDigest: '4'.repeat(64),
    createdAt: 10_000 + sequence * 10,
    expiresAt: 20_000 + sequence * 10,
    minStorageSchema: 1,
    maxStorageSchema: 1,
    assets: manifestAssets,
    deployments: [],
    predecessorDigest: null,
  };
  const manifestBytes = encode(canonical(manifest));
  const manifestEnvelope = {
    v: 1,
    keyId: signer.keyId,
    alg: 'ES256-P1363',
    manifestSha256: sha(manifestBytes),
    signature: sign(
      'sha256',
      Buffer.concat([Buffer.from('p2p-offramp/release/v1\n'), Buffer.from(manifestBytes)]),
      { key: signer.privateKey, dsaEncoding: 'ieee-p1363' },
    ).toString('base64url'),
  };

  const archiveJsonObj = {
    format: DEPLOYMENT_ARCHIVE_FORMAT,
    epoch,
    manifestBytes: toBase64Obj(manifestBytes),
    manifestEnvelope,
    registryPath,
    registryBytes: toBase64Obj(registryBytes),
    artifacts: [
      {
        path: artifactPath,
        networkId: 'solana-localnet',
        deploymentId: 'solana-escrow-v1',
        bytes: toBase64Obj(rawSolanaIdl),
      },
    ],
  };

  const trustRoot = {
    pinnedKeyId: signer.keyId,
    trustedKeys: [signer.key],
    expectedChannel: 'solana-localnet',
  };

  const privateAgreement = {
    v: 1,
    orderId: '1'.repeat(64),
    revision: '1',
    fiatCurrency: 'USD',
    fiatMinorUnits: '10000',
    fiatScale: 2,
    paymentInstructions: 'Bank transfer ref #42',
    capabilities: [],
    agreementSalt: '9'.repeat(64),
  };
  const terms = {
    genesisHash: SOLANA_GENESIS,
    programId: solanaIdlObj.address,
    orderId: privateAgreement.orderId,
    seller: SELLER_SOL,
    buyer: BUYER_SOL,
    assetKind: 'native',
    mint: null,
    tokenProgram: null,
    privateAgreementHash: sha(encodePrivateAgreement(privateAgreement)),
    capabilitiesHash: sha(encodeCapabilities(privateAgreement.capabilities)),
    sellerNonce: '2'.repeat(64),
    revision: privateAgreement.revision,
    amountBaseUnits: '1000000000',
    acceptBeforeSeconds: '1700000000',
    escrowExpirySeconds: '1700003600',
  };
  const termsHash = sha(encodeSolanaTerms(terms));
  const tradeBinding = {
    chain: 'solana',
    networkId: 'solana-localnet',
    deploymentId: 'solana-escrow-v1',
    tradeId: termsHash,
  };

  const envelope = {
    format: 'p2p-offramp-vault',
    version: 1,
    profileId: 'a'.repeat(32),
    keyId: 'b'.repeat(32),
    revision: 5,
    wrappedKey: {
      kdf: 'PBKDF2-SHA256',
      iterations: 600000,
      salt: encodeBase64url(new Uint8Array(32).fill(1)),
      cipher: 'AES-256-GCM',
      nonce: encodeBase64url(new Uint8Array(12).fill(2)),
      ciphertext: encodeBase64url(new Uint8Array(48).fill(3)),
    },
    snapshot: {
      nonce: encodeBase64url(new Uint8Array(12).fill(4)),
      ciphertext: encodeBase64url(new Uint8Array(4112).fill(5)),
    },
  };
  const envelopeSha256 = sha(canonicalEnvelopeBytes(envelope));
  const backupBytes = encodeBackup({ format: 'p2p-offramp-backup', version: 1, envelope, checksum: envelopeSha256 });
  const backupReceipt = {
    profileId: envelope.profileId,
    revision: envelope.revision,
    scope: 'complete-profile-v1',
    envelopeSha256,
    backupSha256: sha(backupBytes),
  };

  const recoveryReferencesText = JSON.stringify({
    format: 'p2p-offramp/offline-recovery-references/v1',
    authority: 'unverified-offline-reference',
    localSnapshotRevision: 4,
    items: [
      {
        recordId: 'f'.repeat(32),
        intentId: INTENT_ID,
        binding: tradeBinding,
        account: SELLER_SOL,
        action: 'release',
        storedState: 'finalized',
        chainReference: '1'.repeat(88),
        nonce: null,
      },
    ],
  });

  const bundleJsonObj = {
    format: OFFLINE_RECOVERY_BUNDLE_FORMAT,
    bundleVersion: 1,
    protocolVersion: 1,
    deploymentArchive: archiveJsonObj,
    tradeBinding,
    termsHash,
    expectedChainIdentity: SOLANA_GENESIS,
    expectedGenesisHash: SOLANA_GENESIS,
    expectedDeploymentAddress: solanaIdlObj.address,
    expectedRuntimeDigest: 'c'.repeat(64),
    expectedArtifactSha256: sha(rawSolanaIdl),
    walletAddress: SELLER_SOL,
    expectedRole: 'seller',
    terms,
    privateAgreement,
    backupBytes: toBase64Obj(backupBytes),
    backupReceipt,
    recoveryReferencesBytes: recoveryReferencesText,
  };

  const anchor = {
    channel: 'solana-localnet',
    keyId: signer.keyId,
    sequence,
    epoch,
    createdAt: manifest.createdAt,
    manifestSha256: sha(manifestBytes),
    registrySha256: sha(registryBytes),
    deployments: [
      {
        chain: 'solana',
        networkId: 'solana-localnet',
        chainIdentity: SOLANA_GENESIS,
        genesisHash: SOLANA_GENESIS,
        deploymentId: 'solana-escrow-v1',
        address: solanaIdlObj.address,
        protocolVersion: 1,
        runtimeKind: 'solana-program',
        runtimeDigest: 'c'.repeat(64),
        artifactSha256: sha(rawSolanaIdl),
      },
    ],
  };

  return { archiveJsonObj, bundleJsonObj, trustRoot, recoveryReferencesText, anchor, signer };
}

test('offline verifier authenticates signed recovery bundles, enforces D2 KEY_UNPINNED, detects tampering, and blocks rollbacks with zero network calls', async () => {
  const { bundleJsonObj, trustRoot, anchor, signer } = makeSignedSolanaFixture({ sequence: 2, epoch: 1 });
  const bundleText = JSON.stringify(bundleJsonObj);
  const trustRootText = JSON.stringify(trustRoot);

  // 1. Valid pinned offline verification.
  const verified = await verifyOfflineRecoveryInput({
    payloadText: bundleText,
    trustRootJson: trustRootText,
  });
  assert.equal(verified.kind, 'recovery-bundle');
  assert.equal(verified.status, 'verified');
  assert.equal(verified.code, 'OK');
  assert.equal(verified.offline, true);
  assert.equal(verified.networkCallsMade, 0);
  assert.equal(verified.releaseEnabled, false);
  assert.equal(verified.liveChainVerified, false);
  assert.equal(verified.signingAuthorityGranted, false);
  assert.equal(verified.bundleReport?.verified, true);

  // 2. D2 fail-closed: missing trust root returns UNPINNED / KEY_UNPINNED.
  const unpinned = await verifyOfflineRecoveryInput({ payloadText: bundleText });
  assert.equal(unpinned.status, 'unpinned');
  assert.equal(unpinned.code, 'KEY_UNPINNED');

  // 2b. D2 fail-closed: attacker-forged trustRoot embedded in wrapper or bundle payload JSON MUST NEVER verify.
  const wrappedEmbeddedBundle = JSON.stringify({ bundle: bundleJsonObj, trustRoot });
  const wrappedUnpinned = await verifyOfflineRecoveryInput({ payloadText: wrappedEmbeddedBundle });
  assert.equal(wrappedUnpinned.status, 'unpinned');
  assert.equal(wrappedUnpinned.code, 'KEY_UNPINNED');
  const flatEmbeddedBundle = JSON.stringify({ ...bundleJsonObj, trustRoot });
  const flatRejected = await verifyOfflineRecoveryInput({ payloadText: flatEmbeddedBundle });
  assert.notEqual(flatRejected.status, 'verified');

  // 3. Tampered bundle termsHash is refused offline.
  const tampered = structuredClone(bundleJsonObj);
  tampered.termsHash = '0'.repeat(64);
  const refusedTampered = await verifyOfflineRecoveryInput({
    payloadText: JSON.stringify(tampered),
    trustRootJson: trustRootText,
  });
  assert.equal(refusedTampered.status, 'refused');
  assert.equal(refusedTampered.code, 'TERMS_HASH_MISMATCH');

  // 4. Rollback protection against a higher-sequence previous trusted anchor.
  const newerFixture = makeSignedSolanaFixture({ sequence: 5, epoch: 2, signer });
  const rollback = await verifyOfflineRecoveryInput({
    payloadText: bundleText,
    trustRootJson: trustRootText,
    previousAnchorJson: JSON.stringify(newerFixture.anchor),
  });
  assert.equal(rollback.status, 'refused');
  assert.equal(rollback.code, 'ROLLBACK_DETECTED');

  // 5. Monotonic forward continuity passes with an older anchor.
  const olderFixture = makeSignedSolanaFixture({ sequence: 1, epoch: 1, signer });
  const forward = await verifyOfflineRecoveryInput({
    payloadText: bundleText,
    trustRootJson: trustRootText,
    previousAnchorJson: JSON.stringify(olderFixture.anchor),
  });
  assert.equal(forward.status, 'verified');
  assert.equal(forward.checks.find(c => c.id === 'registry-continuity')?.status, 'pass');
  assert.ok(anchor.sequence === 2);
});

test('offline verifier authenticates standalone deployment archives, EVM ABI, Solana IDL, and recovery references while refusing tampered or forbidden artifacts', async () => {
  const { archiveJsonObj, trustRoot, recoveryReferencesText } = makeSignedSolanaFixture();

  // Deployment archive verification + unpinned refusal.
  const archiveVerified = await verifyOfflineRecoveryInput({
    payloadText: JSON.stringify(archiveJsonObj),
    trustRootJson: JSON.stringify(trustRoot),
  });
  assert.equal(archiveVerified.kind, 'deployment-archive');
  assert.equal(archiveVerified.status, 'verified');
  assert.equal(archiveVerified.releaseEnabled, false);

  const archiveUnpinned = await verifyOfflineRecoveryInput({
    payloadText: JSON.stringify(archiveJsonObj),
  });
  assert.equal(archiveUnpinned.status, 'unpinned');
  assert.equal(archiveUnpinned.code, 'KEY_UNPINNED');

  // Embedded trustRoot inside a standalone deployment archive wrapper or payload MUST also be ignored (D2 fail-closed).
  const archiveWrappedUnpinned = await verifyOfflineRecoveryInput({
    payloadText: JSON.stringify({ archive: archiveJsonObj, trustRoot }),
  });
  assert.equal(archiveWrappedUnpinned.status, 'unpinned');
  assert.equal(archiveWrappedUnpinned.code, 'KEY_UNPINNED');
  const archiveEmbeddedUnpinned = await verifyOfflineRecoveryInput({
    payloadText: JSON.stringify({ ...archiveJsonObj, trustRoot }),
  });
  assert.equal(archiveEmbeddedUnpinned.status, 'unpinned');
  assert.equal(archiveEmbeddedUnpinned.code, 'KEY_UNPINNED');

  // Recovery references export validation (never claims signed authority).
  const refsValid = await verifyOfflineRecoveryInput({ payloadText: recoveryReferencesText });
  assert.equal(refsValid.kind, 'recovery-references');
  assert.equal(refsValid.status, 'unverified-reference');
  assert.equal(refsValid.code, 'UNVERIFIED_OFFLINE_REFERENCE');

  const refsTampered = await verifyOfflineRecoveryInput({
    payloadText: JSON.stringify({
      format: 'p2p-offramp/offline-recovery-references/v1',
      authority: 'forged-authority',
      localSnapshotRevision: 1,
      items: [],
    }),
  });
  assert.equal(refsTampered.status, 'refused');
  assert.equal(refsTampered.code, 'INVALID_RECOVERY_REFERENCES');

  // Real EVM BasicEscrow.json ABI identity verification.
  const evmAbiText = new TextDecoder().decode(rawEvmAbi);
  const evmDigests = await computeArtifactDigests(rawEvmAbi);
  assert.equal(evmDigests.ok, true);

  const evmUnpinned = await verifyOfflineRecoveryInput({ payloadText: evmAbiText });
  assert.equal(evmUnpinned.kind, 'evm-abi');
  assert.equal(evmUnpinned.status, 'unpinned');
  assert.equal(evmUnpinned.code, 'DIGEST_UNPINNED');
  assert.ok(evmUnpinned.facts.some(f => f.value === evmDigests.value.canonicalSha256));

  const evmVerified = await verifyOfflineRecoveryInput({
    payloadText: evmAbiText,
    expectedDigestHex: evmDigests.value.canonicalSha256,
    digestKind: 'canonical',
  });
  assert.equal(evmVerified.status, 'verified');
  assert.equal(evmVerified.code, 'OK');

  const evmBadDigest = await verifyOfflineRecoveryInput({
    payloadText: evmAbiText,
    expectedDigestHex: '0'.repeat(64),
    digestKind: 'raw',
  });
  assert.equal(evmBadDigest.status, 'refused');
  assert.equal(evmBadDigest.code, 'DIGEST_MISMATCH');

  // Injected arbitrator backdoor in ABI is refused even with a matching pin!
  const backdooredAbi = [
    ...JSON.parse(evmAbiText),
    { type: 'function', name: 'resolveDispute', inputs: [], outputs: [], stateMutability: 'nonpayable' },
  ];
  const backdooredText = JSON.stringify(backdooredAbi);
  const backdooredSha = sha(encode(backdooredText));
  const evmForbidden = await verifyOfflineRecoveryInput({
    payloadText: backdooredText,
    expectedDigestHex: backdooredSha,
    digestKind: 'raw',
  });
  assert.equal(evmForbidden.status, 'refused');
  assert.equal(evmForbidden.code, 'FORBIDDEN_CAPABILITY');

  // Real Solana basic_escrow.json IDL identity verification.
  const solanaIdlText = new TextDecoder().decode(rawSolanaIdl);
  const solDigests = await computeArtifactDigests(rawSolanaIdl);
  assert.equal(solDigests.ok, true);

  const solVerified = await verifyOfflineRecoveryInput({
    payloadText: solanaIdlText,
    expectedDigestHex: solDigests.value.rawSha256,
    digestKind: 'raw',
    expectedSolanaProgram: solanaIdlObj.address,
  });
  assert.equal(solVerified.kind, 'solana-idl');
  assert.equal(solVerified.status, 'verified');

  const solWrongProgram = await verifyOfflineRecoveryInput({
    payloadText: solanaIdlText,
    expectedDigestHex: solDigests.value.rawSha256,
    digestKind: 'raw',
    expectedSolanaProgram: SELLER_SOL,
  });
  assert.equal(solWrongProgram.status, 'refused');
  assert.equal(solWrongProgram.code, 'PROGRAM_ADDRESS_MISMATCH');

  // Prototype-polluting or malformed JSON fails closed.
  const protoBad = await verifyOfflineRecoveryInput({ payloadText: '{"__proto__":{"polluted":1}}' });
  assert.equal(protoBad.status, 'refused');
  assert.equal(protoBad.code, 'MALFORMED_JSON');
});

test('OfflineRecoveryVerifierPanel and RecoveryReferencesPanel render cleanly with zero network or render-time clipboard access', () => {
  const decode = html => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');
  const priorNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const priorFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, get() { throw Error('UNEXPECTED_NAVIGATOR_READ'); } });
  Object.defineProperty(globalThis, 'fetch', { configurable: true, get() { throw Error('UNEXPECTED_FETCH_READ'); } });
  try {
    const standalone = renderToStaticMarkup(createElement(OfflineRecoveryVerifierPanel, { defaultOpen: true }));
    const standaloneText = decode(standalone);
    assert.ok(standaloneText.includes(v.title));
    assert.ok(standaloneText.includes(v.verifyButton));
    assert.ok(standaloneText.includes(v.payloadLabel));
    assert.doesNotMatch(standalone, /\sstyle=/);

    const defaultLocked = renderToStaticMarkup(createElement(RecoveryReferencesPanel, { services: null }));
    const defaultLockedText = decode(defaultLocked);
    assert.equal(defaultLockedText.includes(v.title), false, 'default RecoveryReferencesPanel excludes release-manifest verifier unless composed');
    assert.doesNotMatch(defaultLocked, /<button|<input|<textarea/);

    const lockedCombined = renderToStaticMarkup(createElement(RecoveryReferencesPanel, { services: null, VerifierPanel: OfflineRecoveryVerifierPanel }));
    const lockedText = decode(lockedCombined);
    assert.ok(lockedText.includes(v.title));
    assert.ok(lockedText.includes(v.toggleSummary));
    assert.doesNotMatch(lockedCombined, /<button|<input|<textarea/);

    const unlockedServices = {
      subscribe: () => () => {},
      getSnapshot: () => ({ state: 'unlocked' }),
      selectionScope: () => 1,
      current: { state: 'unlocked' },
      listRecoveryReferences: async () => ({ ok: false, error: { code: 'UNAVAILABLE', messageKey: 'runtime.error.unavailable' } }),
    };
    // RecoveryReferencesPanel passes lockedSnapshot as useSyncExternalStore's server snapshot,
    // so SSR keeps private controls hidden while exposing the composed offline verifier disclosure summary.
    const ssrCombined = renderToStaticMarkup(createElement(RecoveryReferencesPanel, { services: unlockedServices, VerifierPanel: OfflineRecoveryVerifierPanel }));
    const ssrText = decode(ssrCombined);
    assert.ok(ssrText.includes(v.title));
    assert.ok(ssrText.includes(v.toggleSummary));
    assert.doesNotMatch(ssrCombined, /\sstyle=/);
  } finally {
    if (priorNav) Object.defineProperty(globalThis, 'navigator', priorNav);
    else delete globalThis.navigator;
    if (priorFetch) Object.defineProperty(globalThis, 'fetch', priorFetch);
    else delete globalThis.fetch;
  }
});

test('OfflineRecoveryVerifierPanel interactive verification refuses tampered JSON and supports clipboard fallback for verification reports', async () => {
  const { recoveryReferencesText } = makeSignedSolanaFixture();
  const source = await readFile(new URL('../src/ui/OfflineRecoveryVerifierPanel.tsx', import.meta.url), 'utf8');
  const body = source
    .slice(source.indexOf('export function OfflineRecoveryVerifierPanel('))
    .replace(/^export /gm, '');
  const emitted = (await transformWithOxc(body, 'OfflineRecoveryVerifierPanel.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } })).code;

  const nodes = (node, predicate) =>
    Array.isArray(node)
      ? node.flatMap(child => nodes(child, predicate))
      : !node || typeof node !== 'object'
        ? []
        : [...(predicate(node) ? [node] : []), ...nodes(node.props?.children, predicate)];
  const words = node =>
    Array.isArray(node) ? node.map(words).join('') : typeof node === 'string' ? node : node?.props ? words(node.props.children) : '';

  async function runVerifierUi({ payload, clipboardMode }) {
    const states = [], refs = [], clipboardWrites = [];
    let stateAt = 0, refAt = 0, dirty = false, focused = 0, selected = 0;
    const navigatorMock =
      clipboardMode === 'missing'
        ? undefined
        : { clipboard: { async writeText(text) { clipboardWrites.push(text); } } };

    const context = {
      offlineRecoveryVerifierMessages: v,
      OFFLINE_VERIFIER_MAX_INPUT_BYTES: 2 * 1024 * 1024,
      verifyOfflineRecoveryInput,
      Fragment: 'fragment',
      React: { Fragment: 'fragment' },
      queueMicrotask(cb) { cb(); },
      ...(navigatorMock ? { navigator: navigatorMock } : {}),
      useId: () => 'verifier-test',
      useEffect() {},
      useRef(initial) { const at = refAt++; return refs[at] ??= { current: initial }; },
      useState(initial) {
        const at = stateAt++;
        if (!(at in states)) states[at] = initial;
        return [states[at], value => {
          const next = typeof value === 'function' ? value(states[at]) : value;
          if (!Object.is(next, states[at])) { states[at] = next; dirty = true; }
        }];
      },
      jsx(type, props, ...children) {
        if (props?.ref) {
          props.ref.current = type === 'textarea'
            ? { focus() { focused++; }, select() { selected++; } }
            : { focus() {} };
        }
        return { type, props: { ...props, children } };
      },
    };
    runInNewContext(`${emitted}\nglobalThis.Panel = OfflineRecoveryVerifierPanel;`, context);
    const render = () => {
      let root;
      for (let i = 0; i < 6; i++) {
        dirty = false; stateAt = refAt = 0;
        root = context.Panel({ defaultOpen: true });
        if (!dirty) return root;
      }
      return root;
    };

    const payloadTextarea = nodes(render(), n => n.type === 'textarea' && n.props.id === 'verifier-test-payload')[0];
    assert.ok(payloadTextarea);
    payloadTextarea.props.onChange({ currentTarget: { value: payload } });
    const form = nodes(render(), n => n.type === 'form')[0];
    await form.props.onSubmit({ preventDefault() {} });
    await turn();
    const afterVerify = render();
    const resultSection = nodes(afterVerify, n => n.props?.['data-testid'] === 'offline-verifier-result')[0];
    assert.ok(resultSection, 'verification result region rendered');

    const copyBtn = nodes(afterVerify, n => n.type === 'button' && words(n) === v.copyReportButton)[0];
    assert.ok(copyBtn, 'copy report button rendered');
    await copyBtn.props.onClick();
    await turn();
    const afterCopy = render();
    const copyStatus = nodes(afterCopy, n => n.props?.['data-testid'] === 'offline-verifier-copy-notice').map(words);
    return {
      status: resultSection.props['data-verifier-status'],
      clipboardWrites,
      copyStatus,
      focused,
      selected,
    };
  }

  const validRun = await runVerifierUi({ payload: recoveryReferencesText, clipboardMode: 'ok' });
  assert.equal(validRun.status, 'unverified-reference');
  assert.equal(validRun.clipboardWrites.length, 1);
  assert.match(validRun.clipboardWrites[0], /"releaseEnabled": false/);
  assert.deepEqual(validRun.copyStatus, [v.copiedReport]);

  const tamperedRun = await runVerifierUi({ payload: '{"broken":', clipboardMode: 'missing' });
  assert.equal(tamperedRun.status, 'refused');
  assert.equal(tamperedRun.clipboardWrites.length, 0);
  assert.equal(tamperedRun.focused, 1);
  assert.equal(tamperedRun.selected, 1);
  assert.deepEqual(tamperedRun.copyStatus, [v.copyFallbackReport]);
});

test('RecoveryReferencesPanel Copy JSON button verifies revision, copies to clipboard, and falls back gracefully when clipboard is unavailable or rejects', async t => {
  const source = await readFile(new URL('../src/ui/RecoveryReferencesPanel.tsx', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('const noSubscribe =')).replace(/^export /gm, '');
  const emitted = (await transformWithOxc(body, 'RecoveryReferencesPanel.tsx', { lang: 'tsx', jsx: { runtime: 'classic', pragma: 'jsx' } })).code;

  const page = parseRecoveryReferences({
    authority: 'unverified-offline-reference',
    revision: 9,
    offset: 0,
    nextOffset: null,
    totalJournalRecords: 1,
    unsupported: 0,
    items: [
      {
        recordId: '2'.repeat(32),
        intentId: Buffer.alloc(32, 2).toString('base64url'),
        binding: { chain: 'evm', networkId: 'evm:1', deploymentId: 'escrow-v1', tradeId: 'trade-copy-1' },
        account: `0x${'34'.repeat(20)}`,
        action: 'refund',
        storedState: 'finalized',
        chainReference: null,
        nonce: '2',
      },
    ],
  });

  const nodes = (node, predicate) =>
    Array.isArray(node)
      ? node.flatMap(child => nodes(child, predicate))
      : !node || typeof node !== 'object'
        ? []
        : [...(predicate(node) ? [node] : []), ...nodes(node.props?.children, predicate)];
  const words = node =>
    Array.isArray(node) ? node.map(words).join('') : typeof node === 'string' ? node : node?.props ? words(node.props.children) : '';

  async function runCopyScenario({ clipboardMode, recheckResult }) {
    const states = [], refs = [], effects = [], calls = [], clipboardWrites = [];
    let stateAt = 0, refAt = 0, effectAt = 0, dirty = false, active = true, focused = 0, selected = 0;
    const status = { state: 'unlocked' };
    const services = {
      get current() { return status; },
      getSnapshot: () => status,
      selectionScope: () => 1,
      subscribe: () => () => {},
      async listRecoveryReferences(offset, expectedRevision, signal) {
        calls.push({ offset, expectedRevision, signal });
        if (calls.length === 1) return { ok: true, value: structuredClone(page) };
        return recheckResult ?? { ok: true, value: structuredClone(page) };
      },
    };
    const document = { body: { append() {} }, activeElement: null, createElement() { return { remove() {}, click() {} }; } };
    document.activeElement = document.body;
    const navigatorMock =
      clipboardMode === 'missing'
        ? undefined
        : clipboardMode === 'reject'
          ? { clipboard: { async writeText() { throw new Error('PRIVATE_CLIPBOARD_DENIED'); } } }
          : { clipboard: { async writeText(text) { clipboardWrites.push(text); } } };

    function effect(callback, dependencies, layout) {
      const at = effectAt++, previous = effects[at];
      if (!previous || dependencies.some((value, index) => !Object.is(value, previous.dependencies[index]))) {
        effects[at] = { callback, dependencies, layout, pending: true, stop: previous?.stop };
      }
    }
    const context = {
      m, errorMessage, MAX_RECOVERY_REFERENCE_EXPORT_BYTES, AbortController, Uint8Array, Blob, TextEncoder, document,
      URL: { createObjectURL: () => 'blob:1', revokeObjectURL() {} },
      setTimeout(cb) { cb(); },
      ...(navigatorMock ? { navigator: navigatorMock } : {}),
      useSyncExternalStore(_sub, snapshot) { return snapshot(); },
      useState(initial) {
        const at = stateAt++;
        if (!(at in states)) states[at] = initial;
        return [states[at], value => {
          if (!active) return;
          const next = typeof value === 'function' ? value(states[at]) : value;
          if (!Object.is(next, states[at])) { states[at] = next; dirty = true; }
        }];
      },
      useRef(initial) { const at = refAt++; return refs[at] ??= { current: initial }; },
      useLayoutEffect(cb, deps) { effect(cb, deps, true); },
      useEffect(cb, deps) { effect(cb, deps, false); },
      React: { Fragment: 'fragment' },
      jsx(type, props, ...children) {
        if (props?.ref) {
          props.ref.current = type === 'textarea'
            ? { focus() { focused++; }, select() { selected++; } }
            : { focus() {} };
        }
        return { type, props: { ...props, children } };
      },
    };
    runInNewContext(`${emitted}\nglobalThis.Panel = RecoveryReferencesPanel;`, context);
    function render() {
      let root;
      for (let i = 0; i < 10; i++) {
        dirty = false; stateAt = refAt = effectAt = 0;
        root = context.Panel({ services });
        for (const layout of [true, false]) {
          for (const item of effects) if (item.pending && item.layout === layout) {
            item.pending = false; item.stop?.(); item.stop = item.callback();
          }
        }
        if (!dirty) return root;
      }
      assert.fail('component did not settle');
    }
    t.after(() => { if (active) { for (const item of effects) item.stop?.(); active = false; } });

    const click = label => {
      const btn = nodes(render(), node => node.type === 'button' && words(node) === label)[0];
      assert.ok(btn, `button exists: ${label}`);
      btn.props.onClick({ currentTarget: btn });
    };

    click(m.load); await turn();
    for (const index of [0, 1]) {
      const checkbox = nodes(render(), node => node.type === 'input' && node.props.type === 'checkbox')[index];
      checkbox.props.onChange({ currentTarget: { checked: true } });
    }
    click(m.preview);
    const previewValue = nodes(render(), node => node.type === 'textarea')[0].props.value;
    click('Copy previewed JSON'); await turn();
    const root = render();
    const statuses = nodes(root, node => node.props?.role === 'status').map(words);
    const alerts = nodes(root, node => node.props?.role === 'alert').map(words);
    return { calls, clipboardWrites, previewValue, statuses, alerts, focused, selected, root };
  }

  // 1. Working clipboard copies exact preview text after revision-pinned recheck.
  const okCopy = await runCopyScenario({ clipboardMode: 'ok' });
  assert.deepEqual(okCopy.calls.map(c => c.expectedRevision), [null, 9]);
  assert.deepEqual(okCopy.clipboardWrites, [okCopy.previewValue]);
  assert.ok(okCopy.statuses.some(s => /Copied previewed recovery references/i.test(s)));

  // 2. Missing clipboard selects textarea and surfaces manual fallback notice.
  const missingCopy = await runCopyScenario({ clipboardMode: 'missing' });
  assert.equal(missingCopy.clipboardWrites.length, 0);
  assert.equal(missingCopy.focused, 1);
  assert.equal(missingCopy.selected, 1);
  assert.ok(missingCopy.statuses.some(s => /Clipboard access is unavailable/i.test(s)));

  // 3. Rejecting clipboard falls back cleanly without leaking browser exception text.
  const rejectCopy = await runCopyScenario({ clipboardMode: 'reject' });
  assert.equal(rejectCopy.selected, 1);
  assert.ok(rejectCopy.statuses.some(s => /Clipboard access is unavailable/i.test(s)));
  assert.equal(rejectCopy.statuses.join(' ').includes('PRIVATE_CLIPBOARD_DENIED'), false);

  // 4. Stale durable revision refuses copy and discards preview.
  const staleCopy = await runCopyScenario({
    clipboardMode: 'ok',
    recheckResult: { ok: false, error: { code: 'CONFLICT', messageKey: 'runtime.error.conflict' } },
  });
  assert.equal(staleCopy.clipboardWrites.length, 0);
  assert.equal(staleCopy.alerts.length, 1);
  assert.equal(nodes(staleCopy.root, node => node.type === 'textarea').length, 0);
});

test('recovery references v2 are detected, name their unresolved submissions, and are refused when a warning was removed', async () => {
  const { recoveryReferencesText } = makeSignedSolanaFixture(), v1 = JSON.parse(recoveryReferencesText);
  const item = { ...v1.items[0], storedState: 'sent' };
  const entry = { recordId: item.recordId, intentId: item.intentId, chain: 'solana', action: item.action, storedState: 'sent',
    chainReference: item.chainReference, sendMarker: 'recorded', mayHaveBeenSent: true, resend: 'never' };
  const v2 = (items, unresolvedSubmissions) => JSON.stringify({ ...v1, format: 'p2p-offramp/offline-recovery-references/v2', items,
    evidenceScope: 'listed-items-only', unresolvedSubmissions });
  const verify = payloadText => verifyOfflineRecoveryInput({ payloadText });
  const fact = outcome => outcome.facts.find(row => row.label === 'Unresolved submissions')?.value;

  const pending = await verify(v2([item], [entry]));
  assert.deepEqual([pending.kind, pending.status, pending.code], ['recovery-references', 'unverified-reference', 'UNVERIFIED_OFFLINE_REFERENCE']);
  assert.equal(fact(pending), '1 (listed items only)');
  assert.ok(pending.warnings.some(text => /may have been sent/.test(text) && /Do not send/.test(text)));
  const none = await verify(v2(v1.items, []));
  assert.equal(none.status, 'unverified-reference'); assert.equal(fact(none), '0 (listed items only)');
  // Neither an empty list nor an old file says that nothing is pending.
  const old = await verify(recoveryReferencesText);
  assert.equal(fact(old), 'Not recorded in this file');
  for (const outcome of [none, old]) assert.ok(outcome.warnings.some(text => /does not mean that nothing is pending/.test(text)));

  assert.equal((await verify(v2([item], []))).code, 'INVALID_RECOVERY_REFERENCES');
  assert.equal((await verify(recoveryReferencesText.replace('references/v1', 'references/v3'))).code, 'UNRECOGNIZED_FORMAT');
});
