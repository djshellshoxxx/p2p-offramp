/**
 * Deterministic seeded property-based invariant suite for EVM Historical Recovery & Sepolia Kit Scripts.
 *
 * Production targets covered (8 modules, zero production edits, zero network, zero real keys):
 *   1. scripts/sepolia/lib.mjs
 *   2. scripts/sepolia/owner-release.mjs
 *   3. scripts/sepolia/verify-release.mjs
 *   4. scripts/sepolia/record-deployment.mjs
 *   5. scripts/sepolia/send.mjs
 *   6. scripts/sepolia/trade.mjs
 *   7. scripts/recovery/evm-recovery.mjs
 *   8. scripts/recovery/evm-cli.mjs
 *
 * Pure Tier A boundary note:
 *   `sendAsSeller` post-toolchain broadcast paths (`scripts/sepolia/send.mjs:72-101`) and
 *   `recordDeployment` post-toolchain build/verify paths (`scripts/sepolia/record-deployment.mjs:191-240`)
 *   invoke `verifiedForgePath` / `inspectToolchain` directly against the committed SHA-256 `TOOLCHAIN` pin
 *   (absent in CI), and `clearForgeCache` writes under repo `EVM_DIR/cache`. Those live-Forge paths remain
 *   exercised by the local Anvil/Forge harness (`scripts/test-sepolia-kit-local.mjs`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { secp256k1 } from '@noble/curves/secp256k1.js';

import {
  CLI_DEFAULT_DEPLOYMENT_ID,
  EVM_DIR,
  KitError,
  MAX_RPC_RESPONSE_BYTES,
  MAX_RPC_REVERT_BYTES,
  ROOT as SEPOLIA_ROOT,
  RpcError,
  SEPOLIA,
  TOOLCHAIN,
  chainIdentity,
  checkCleanSource,
  checkFoundryRecipe,
  forgeEnv,
  forgeKey,
  hexToBytes,
  isDeploymentId,
  isLoopbackUrl,
  keccakHex,
  leaksPrivateRpc,
  parseSingleOptions,
  rpcClient,
  sha256File,
  sha256Hex,
  verifiedForgePath,
  verifyToolchain,
} from '../../../scripts/sepolia/lib.mjs';
import {
  ABI_ASSET,
  CHANNEL,
  MAX_RELEASE_DAYS,
  REGISTRY_ASSET,
  RELEASE_ENVELOPE_FILE,
  RELEASE_MANIFEST_FILE,
  SIGNED_DEPLOYMENTS_FILE,
  SIGNED_DEPLOYMENTS_FORMAT,
  buildManifest,
  canonical,
  checkSignedDeployments,
  keyIdOf,
  keygen,
  nextSignedDeployments,
  parseSignedDeployments,
  previousPublicKey,
  publicJwk,
  readSignedDeployments,
  releaseAssets,
  signLedger,
  signManifest,
  signRelease,
  signedDeploymentIdentities,
  writeSignedRelease,
} from '../../../scripts/sepolia/owner-release.mjs';
import {
  TRUSTED_KEY_PATH,
  acceptSepoliaRelease,
  loadVerifiedRegistry,
  verifySepoliaRelease,
} from '../../../scripts/sepolia/verify-release.mjs';
import {
  PENDING_FILE,
  RecordError,
  checkPublicEndpoint,
  clearRecordedAttempt,
  inspectDeployment,
  mergeRegistryDraft,
  readRegistryDraft,
  recordDeployment,
  recordedDeploymentIds,
} from '../../../scripts/sepolia/record-deployment.mjs';
import {
  SendError,
  clearForgeCache,
  recordedTransactions,
  sellerKeyEnv,
  sendAsSeller,
} from '../../../scripts/sepolia/send.mjs';
import {
  NETWORK_ID as TRADE_NETWORK_ID,
  TradeError,
  acquireStateLock,
  runTrades,
  tradeStatePath,
} from '../../../scripts/sepolia/trade.mjs';
import {
  RECOVERY_FORMAT,
  RecoveryError,
  inspectEvmRecovery,
  loadArchivedRecoveryProfile,
  prepareEvmRecovery,
  recoveryErrorCode,
  refuseRecovery,
} from '../../../scripts/recovery/evm-recovery.mjs';
import { runRecoveryCli } from '../../../scripts/recovery/evm-cli.mjs';
import {
  ERROR_SIGNATURES,
  EVENT_SIGNATURES,
  FUNCTION_SIGNATURES,
  buildPendingWithdrawals,
  buildRefund,
  buildRelease,
  buildWithdraw,
  selectorOf,
  topicOf,
} from '../../../packages/wallet/src/evm-escrow.ts';
import { evmTermsHash } from '../../../packages/wallet/src/evm-terms.ts';
import { TESTNET_ACCEPTED_FILE } from '../scripts/testnet-trust.mjs';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const CANONICAL_ABI_BYTES = await readFile(resolve(ROOT, 'contracts/evm/abi/BasicEscrow.json'));
const FOUNDRY_TOML_BYTES = await readFile(resolve(ROOT, 'contracts/evm/foundry.toml'));
const LOCKFILE_BYTES = await readFile(resolve(ROOT, 'package-lock.json'));
const NOTICES_BYTES = await readFile(resolve(ROOT, 'THIRD_PARTY_NOTICES.md'));
const ZERO_ADDR = `0x${'0'.repeat(40)}`;
const ALLOWLIST_EMPTY = `0x${'20'.padStart(64, '0')}${'0'.repeat(64)}`;
const FIXED_NOW = 1_800_000_000;

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randHex(rng, bytes) {
  let out = '';
  for (let i = 0; i < bytes; i++) {
    out += Math.floor(rng() * 256).toString(16).padStart(2, '0');
  }
  return out;
}

function sha256Of(value) {
  return createHash('sha256').update(value).digest('hex');
}

function wordHex(value) {
  return BigInt(value).toString(16).padStart(64, '0');
}

function padAddrWord(address) {
  return `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;
}

function encodeGetTradeReturn({ seller, deadline, stateIndex, buyer, token, amount }) {
  return `0x${[seller, deadline, stateIndex, buyer, token, amount].map(wordHex).join('')}`;
}

// Independent standard Ethereum CREATE address vectors (sender 0x6ac7ea... at nonces 0..3, 127, 128, 65536).
const ETH_CREATE_SENDER = '0x6ac7ea33f8831ea9dcc53393aaa88b25a785dbf0';
const ETH_CREATE_VECTORS = Object.freeze(new Map([
  [0n, '0xcd234a471b72ba2f1ccf0a70fcaba648a5eecd8d'],
  [1n, '0x343c43a37d37dff08ae8c4a11544c718abb4fcf8'],
  [2n, '0xf778b86fa74e846c4f0a1fbd1335fe81c00a0c91'],
  [3n, '0xfffd933a0bc612844eaf0c6fe3e5b8e9b6c1d19c'],
  [127n, '0x06d9a77f5e4b311bae8d559db9cdb4df94104aa0'],
  [128n, '0x08e190dcb7b73f5fcdabb43e102215c83659a76d'],
  [65536n, '0xf666a819b370d38f44f2573464da3fba8479b917'],
]));

async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = resolve(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
}

async function withMockFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

function makeStreamResponse(chunks, { status = 200, ok = status >= 200 && status < 300, redirected = false, contentLength = null } = {}) {
  let idx = 0;
  const body = chunks === null
    ? null
    : {
        getReader() {
          return {
            async read() {
              if (idx >= chunks.length) return { done: true, value: undefined };
              return { done: false, value: chunks[idx++] };
            },
            async cancel() {},
          };
        },
        async cancel() {},
      };
  return {
    ok,
    status,
    redirected,
    headers: {
      get(name) {
        return name.toLowerCase() === 'content-length' ? contentLength : null;
      },
    },
    body,
  };
}

function makeJsonRpcFetch(dispatch) {
  return async (url, init) => {
    const req = JSON.parse(init.body);
    const out = await dispatch(req, { url, init });
    if (out instanceof Error) throw out;
    if (out && out.__rawResponse) return out.__rawResponse;
    const payload = out && Object.hasOwn(out, 'error')
      ? { jsonrpc: '2.0', id: req.id, error: out.error }
      : { jsonrpc: '2.0', id: req.id, result: out };
    const encoded = new TextEncoder().encode(JSON.stringify(payload));
    return makeStreamResponse([encoded], { status: 200, contentLength: String(encoded.byteLength) });
  };
}

const FIXED_GIT_ENV = Object.freeze({
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'PBT Tester',
  GIT_AUTHOR_EMAIL: 'pbt@example.invalid',
  GIT_COMMITTER_NAME: 'PBT Tester',
  GIT_COMMITTER_EMAIL: 'pbt@example.invalid',
  GIT_AUTHOR_DATE: '2027-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2027-01-01T00:00:00Z',
});

function gitRun(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: FIXED_GIT_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

const EFFECTIVE_RECIPE_VALID = Object.freeze({
  solc: TOOLCHAIN.solcVersion,
  src: 'src',
  test: 'test',
  script: 'script',
  out: 'out',
  libs: ['lib'],
  auto_detect_remappings: false,
  remappings: ['forge-std/=lib/forge-std/src/', '@openzeppelin/contracts/=lib/openzeppelin-contracts/contracts/'],
  libraries: [],
  evm_version: 'cancun',
  auto_detect_solc: false,
  optimizer: true,
  optimizer_runs: 200,
  optimizer_details: null,
  via_ir: false,
  use_literal_content: false,
  bytecode_hash: 'ipfs',
  cbor_metadata: true,
  revert_strings: null,
  additional_compiler_profiles: [],
  compilation_restrictions: [],
});

function makeSepoliaRegistryObj({
  genesisHash = SEPOLIA.genesisHash,
  deployments,
  endpointUrl = 'https://rpc.sepolia.example/v1',
  releaseId,
} = {}) {
  return {
    version: 1,
    releaseId: releaseId ?? `sepolia-testnet-${deployments.at(-1).address.slice(2, 10)}`,
    networks: [
      {
        id: 'sepolia',
        chain: 'evm',
        chainIdentity: SEPOLIA.chainId.toString(),
        genesisHash,
        endpoints: [{ id: 'sepolia-public', url: endpointUrl }],
        finality: { kind: 'evm-finalized-tag' },
        assets: [{ id: 'native', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' }],
        deployments,
        environment: 'testnet',
      },
    ],
  };
}

function makeDeploymentRecordObj({
  address,
  runtimeKeccak,
  artifactSha256,
  genesisHash = SEPOLIA.genesisHash,
  deployBlock = '100',
  deployBlockHash,
  txHash,
  deployer,
  finalizedAtRecording = true,
  sourceTreeClean = true,
} = {}) {
  return {
    format: 'p2p-offramp/deployment-record/v1',
    network: 'sepolia',
    environment: 'testnet',
    chainId: SEPOLIA.chainId.toString(),
    genesisIdentity: genesisHash,
    contract: 'BasicEscrow',
    contractAddress: address,
    authorityModel: 'immutable',
    codeDigest: { algorithm: 'keccak256', runtime: runtimeKeccak },
    artifactSha256,
    artifactDefinition: 'synthetic pbt fixture',
    toolchain: TOOLCHAIN,
    assetAllowlist: [],
    supportedAssetIds: ['native'],
    initializationTx: txHash,
    deployBlock,
    deployBlockHash,
    deployer,
    deployerVerified: true,
    finalizedAtRecording,
    crosschecked: false,
    sourceCommit: 'a'.repeat(40),
    sourceTreeClean,
    releaseEnabled: 0,
    reviewEvidence: null,
  };
}

async function seedSepoliaWorkspace(root, {
  registryObj,
  records,
  abiBytes = CANONICAL_ABI_BYTES,
  pubKeyObj = null,
} = {}) {
  const files = {
    'contracts/evm/foundry.toml': FOUNDRY_TOML_BYTES,
    'package-lock.json': LOCKFILE_BYTES,
    'THIRD_PARTY_NOTICES.md': NOTICES_BYTES,
    [REGISTRY_ASSET]: JSON.stringify(registryObj, null, 2) + '\n',
    [ABI_ASSET]: abiBytes,
  };
  for (const rec of records) {
    files[`docs/deployments/sepolia/BasicEscrow-${rec.contractAddress}.json`] = JSON.stringify(rec, null, 2) + '\n';
  }
  if (pubKeyObj) {
    files[TRUSTED_KEY_PATH] = JSON.stringify(pubKeyObj, null, 2) + '\n';
  }
  await writeTree(root, files);
}

// ============================================================================
// TEST 1: scripts/sepolia/lib.mjs
// ============================================================================
test('PBT: sepolia/lib.mjs ids, options, forgeEnv, sha256File, recipe/toolchain pins, cleanSource, leaksPrivateRpc, rpcClient & chainIdentity', async () => {
  const seed = 0x10710001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=sepolia-lib`;

  // 1. Constants, isDeploymentId, parseSingleOptions, keccakHex, hexToBytes, forgeKey, isLoopbackUrl.
  assert.equal(SEPOLIA.chainId, 11155111n, `${tag}: SEPOLIA chainId is 11155111n`);
  assert.equal(Object.isFrozen(SEPOLIA), true, `${tag}: SEPOLIA frozen`);
  assert.equal(CLI_DEFAULT_DEPLOYMENT_ID, 'escrow-sepolia-v1', `${tag}: CLI default deployment id`);
  assert.equal(SEPOLIA_ROOT, resolve(ROOT) + '/', `${tag}: ROOT resolves repo root`);

  for (const validId of ['a', 'escrow-sepolia-v1', 'A0_b-9', 'z'.repeat(64)]) {
    assert.equal(isDeploymentId(validId), true, `${tag} validId=${validId.slice(0, 12)}: accepted`);
  }
  for (const badId of ['', '-lead', '_lead', 'a/b', 'a.b', 'a'.repeat(65), null, 42]) {
    assert.equal(isDeploymentId(badId), false, `${tag} badId=${JSON.stringify(badId).slice(0, 16)}: rejected`);
  }

  const singleOk = parseSingleOptions({ args: ['--foo', '1', '--bar', '2'], options: { foo: { type: 'string' }, bar: { type: 'string' } } });
  assert.equal(singleOk.repeated, undefined, `${tag}: unique options report repeated=undefined`);
  assert.equal(singleOk.values.foo, '1', `${tag}: unique option value parsed`);
  const singleRep = parseSingleOptions({ args: ['--foo', '1', '--bar', '2', '--foo', '3', '--bar', '4'], options: { foo: { type: 'string' }, bar: { type: 'string' } } });
  assert.equal(singleRep.repeated, 'foo', `${tag}: first repeated option reported`);

  assert.deepEqual([...hexToBytes('0x0a1b')], [0x0a, 0x1b], `${tag}: hexToBytes parses 0x-prefixed`);
  assert.deepEqual([...hexToBytes('ff00')], [0xff, 0x00], `${tag}: hexToBytes parses bare hex`);
  assert.throws(() => hexToBytes('0xabc'), /^Error: INVALID_HEX$/, `${tag}: odd-length hex throws INVALID_HEX`);
  assert.throws(() => hexToBytes('0xzz'), /^Error: INVALID_HEX$/, `${tag}: non-hex throws INVALID_HEX`);
  assert.equal(keccakHex(new Uint8Array(0)), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470', `${tag}: keccakHex empty vector matches standard`);
  assert.equal(sha256Hex('abc'), sha256Of('abc'), `${tag}: sha256Hex matches node crypto`);

  const rawKey = randHex(rng, 32);
  assert.equal(forgeKey(rawKey.toUpperCase()), `0x${rawKey}`, `${tag}: forgeKey normalizes uppercase bare key`);
  assert.equal(forgeKey(`0X${rawKey.toUpperCase()}`), `0x${rawKey}`, `${tag}: forgeKey normalizes 0X-prefixed key`);
  for (const badKey of [undefined, '', '0x1234', rawKey.slice(0, 63), `${rawKey}0`, `0x${'g'.repeat(64)}`]) {
    assert.equal(forgeKey(badKey), undefined, `${tag} badKey=${String(badKey).slice(0, 12)}: undefined`);
  }

  for (const loop of ['http://127.0.0.1:8545', 'http://127.0.0.2:8545', 'http://localhost:8545', 'http://[::1]:8545']) {
    assert.equal(isLoopbackUrl(loop), true, `${tag} loop=${loop}: loopback true`);
  }
  for (const nonLoop of ['http://example.invalid:8545', 'http://127.0.0.1.evil.invalid', 'not-a-url', 'http://10.0.0.1:8545']) {
    assert.equal(isLoopbackUrl(nonLoop), false, `${tag} nonLoop=${nonLoop}: loopback false`);
  }

  // 2. checkFoundryRecipe: exact match passes; non-object/array/wrong solc/every individual key mutation fails!
  assert.doesNotThrow(() => checkFoundryRecipe(EFFECTIVE_RECIPE_VALID), `${tag}: valid EFFECTIVE_RECIPE passes`);
  for (const badCfg of [null, [], 'str', { ...EFFECTIVE_RECIPE_VALID, solc: '0.8.29' }]) {
    assert.throws(() => checkFoundryRecipe(badCfg), err => err instanceof KitError && err.code === 'TOOLCHAIN_MISMATCH', `${tag}: bad config/solc throws TOOLCHAIN_MISMATCH`);
  }
  for (const [k, mutatedVal] of [
    ['optimizer', false],
    ['optimizer_runs', 201],
    ['via_ir', true],
    ['evm_version', 'shanghai'],
    ['cbor_metadata', false],
    ['auto_detect_solc', true],
    ['auto_detect_remappings', true],
    ['bytecode_hash', 'none'],
    ['remappings', []],
    ['libs', ['other']],
  ]) {
    assert.throws(
      () => checkFoundryRecipe({ ...EFFECTIVE_RECIPE_VALID, [k]: mutatedVal }),
      err => err instanceof KitError && err.code === 'TOOLCHAIN_MISMATCH',
      `${tag} recipeKey=${k}: mutation throws TOOLCHAIN_MISMATCH`,
    );
  }

  // 3. leaksPrivateRpc: exhaustive credential / query / encoding / host-label / path-segment / bound matrix!
  const cleanPublic = 'https://rpc.sepolia.example/v1/public';
  const secretToken = `secretKey${randHex(rng, 8)}`;
  const secretHostLabel = `privhost${randHex(rng, 6)}`;
  assert.equal(leaksPrivateRpc(cleanPublic, ['https://rpc.sepolia.example/v1/public']), false, `${tag}: keyless matching host/path allowed`);
  assert.equal(leaksPrivateRpc(cleanPublic, [`https://alice:pwSecret@priv.example/v2/${secretToken}?apiKey=tok123`]), false, `${tag}: unrelated clean public endpoint does not leak`);
  assert.equal(leaksPrivateRpc('https://rpc.sepolia.example/shortseg1234567', ['https://priv.example/shortseg1234567']), false, `${tag}: 15-char path segment not key-like`);
  assert.equal(leaksPrivateRpc('https://rpc.sepolia.example/ok%25literal', ['https://priv.example/other']), false, `${tag}: valid %25 literal percent does not falsely refuse`);

  for (const [label, pubUrl, privUrls] of [
    ['username', 'https://rpc.example/alice/path', ['https://alice:pw@priv.example/v1']],
    ['password', 'https://rpc.example/pwSecret/path', ['https://alice:pwSecret@priv.example/v1']],
    ['short-query-val', 'https://rpc.example/x', ['https://priv.example/?k=x']],
    ['plus-as-space-query', 'https://rpc.example/a%20b', ['https://priv.example/?k=a+b']],
    ['space-as-plus-query', 'https://rpc.example/a+b', ['https://priv.example/?k=a%20b']],
    ['plus-as-pct2b-query', 'https://rpc.example/a%2Bb', ['https://priv.example/?k=a%2Bb']],
    ['plus-literal-as-space', 'https://rpc.example/foo%20bar', ['https://priv.example/?k=foo%2Bbar']],
    ['percent-encoded-path', `https://rpc.example/%${secretToken.charCodeAt(0).toString(16)}${secretToken.slice(1)}`, [`https://priv.example/${secretToken}`]],
    ['double-encoded-path', `https://rpc.example/%25${secretToken.charCodeAt(0).toString(16)}${secretToken.slice(1)}`, [`https://priv.example/${secretToken}`]],
    ['16-char-path-segment', `https://rpc.example/${secretToken}`, [`https://priv.example/${secretToken}`]],
    ['16-char-host-label-ci', `https://${secretHostLabel.toUpperCase()}.rpc.example/`, [`https://${secretHostLabel}.provider.example/`]],
    ['public-over-2048', `https://rpc.example/${'a'.repeat(2040)}`, []],
    ['public-malformed-escape', 'https://rpc.example/%ZZ', []],
    ['public-over-16-layers', `https://rpc.example/%25${'25'.repeat(17)}41`, []],
    ['private-over-8192', cleanPublic, [`https://priv.example/${'a'.repeat(8192)}`]],
    ['private-over-128-params', cleanPublic, [`https://priv.example/?${Array.from({ length: 130 }, (_, i) => `k${i}=v`).join('&')}`]],
  ]) {
    assert.equal(leaksPrivateRpc(pubUrl, privUrls), true, `${tag} leak=${label}: detected as leak`);
  }

  // 4. Filesystem-backed lib helpers: forgeEnv PATH sanitization, sha256File, synthetic verifyToolchain/verifiedForgePath, checkCleanSource!
  await withTempDir('pbt-sep-lib-', async base => {
    const safeDir = join(base, 'safe-bin');
    const worldDir = join(base, 'world-bin');
    await mkdir(safeDir, { recursive: true, mode: 0o755 });
    await mkdir(worldDir, { recursive: true, mode: 0o755 });
    await chmod(safeDir, 0o755);
    await chmod(worldDir, 0o777);

    const fe = forgeEnv(
      {
        PATH: `${safeDir}${delimiter}relative/bin${delimiter}${worldDir}${delimiter}/nonexistent-pbt-dir`,
        HOME: base,
        FOUNDRY_SOLC: '/abs/solc',
        SEPOLIA_RPC_URL: 'https://priv.example/',
        FOUNDRY_OPTIMIZER: 'false',
        SEPOLIA_BUYER_PRIVATE_KEY: '0x11',
        NON_STRING: 123,
      },
      { FOUNDRY_PROFILE: 'evil', FOUNDRY_CONFIG: '/tmp/evil.toml', CALL_TO: ZERO_ADDR },
    );
    assert.equal(fe.PATH, safeDir, `${tag}: forgeEnv strips relative, nonexistent, and world-writable PATH entries`);
    assert.equal(fe.HOME, base, `${tag}: forgeEnv preserves HOME`);
    assert.equal(fe.FOUNDRY_SOLC, '/abs/solc', `${tag}: forgeEnv preserves non-empty FOUNDRY_SOLC`);
    assert.equal(fe.SEPOLIA_RPC_URL, 'https://priv.example/', `${tag}: forgeEnv preserves SEPOLIA_RPC_URL`);
    assert.equal(fe.FOUNDRY_OPTIMIZER, undefined, `${tag}: forgeEnv drops ambient FOUNDRY_OPTIMIZER`);
    assert.equal(fe.SEPOLIA_BUYER_PRIVATE_KEY, undefined, `${tag}: forgeEnv drops buyer private key`);
    assert.equal(fe.NON_STRING, undefined, `${tag}: forgeEnv drops non-string env entries`);
    assert.equal(fe.CALL_TO, ZERO_ADDR, `${tag}: forgeEnv forwards extra keys`);
    assert.equal(fe.FOUNDRY_PROFILE, 'default', `${tag}: forgeEnv always pins FOUNDRY_PROFILE=default`);
    assert.equal(fe.FOUNDRY_CONFIG, resolve(EVM_DIR, 'foundry.toml'), `${tag}: forgeEnv always pins FOUNDRY_CONFIG`);

    // sha256File checks.
    const regularFile = join(base, 'reg.bin');
    const emptyFile = join(base, 'empty.bin');
    const symFile = join(base, 'sym.bin');
    await writeFile(regularFile, 'hello-toolchain\n');
    await writeFile(emptyFile, '');
    await symlink(regularFile, symFile);
    assert.equal(await sha256File(regularFile), sha256Of('hello-toolchain\n'), `${tag}: sha256File hashes regular file`);
    await assert.rejects(() => sha256File(''), err => err instanceof KitError && err.code === 'TOOLCHAIN_MISSING', `${tag}: sha256File empty path throws TOOLCHAIN_MISSING`);
    await assert.rejects(() => sha256File(join(base, 'missing.bin')), err => err instanceof KitError && err.code === 'TOOLCHAIN_MISSING', `${tag}: sha256File ENOENT throws TOOLCHAIN_MISSING`);
    await assert.rejects(() => sha256File(emptyFile), err => err instanceof KitError && err.code === 'TOOLCHAIN_MISMATCH', `${tag}: sha256File 0-byte throws TOOLCHAIN_MISMATCH`);
    await assert.rejects(() => sha256File(safeDir), err => err instanceof KitError && err.code === 'TOOLCHAIN_MISMATCH', `${tag}: sha256File directory throws TOOLCHAIN_MISMATCH`);
    await assert.rejects(() => sha256File(symFile), err => err instanceof KitError && err.code === 'TOOLCHAIN_MISMATCH', `${tag}: sha256File symlink throws TOOLCHAIN_MISMATCH`);

    // Synthetic executable forge + synthetic solc verifying verifyToolchain & verifiedForgePath end-to-end!
    const solcPath = join(safeDir, 'solc-0.8.30');
    await writeFile(solcPath, 'synthetic-solc-binary\n', { mode: 0o755 });
    await chmod(solcPath, 0o755);
    const solcHash = sha256Of('synthetic-solc-binary\n');
    const fakeForgePath = join(safeDir, 'forge');
    const fakeConfigBaseJson = JSON.stringify(EFFECTIVE_RECIPE_VALID).slice(0, -1);
    const fakeForgeScript = [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then',
      '  printf "forge Version: 1.5.1-v1.5.1\\nCommit SHA: b0a9dd9ceda36f63e2326ce530c10e6916f4b8a2\\n"',
      '  exit 0',
      'fi',
      'if [ "$1" = "config" ]; then',
      `  printf '%s,"solc":"%s"}\\n' '${fakeConfigBaseJson}' "\${FOUNDRY_SOLC:-0.8.30}"`,
      '  exit 0',
      'fi',
      'exit 1',
      '',
    ].join('\n');
    await writeFile(fakeForgePath, fakeForgeScript, { mode: 0o755 });
    await chmod(fakeForgePath, 0o755);
    const fakeForgeHash = sha256Of(fakeForgeScript);
    const customPin = Object.freeze({
      forgeVersion: '1.5.1-v1.5.1',
      forgeCommit: 'b0a9dd9ceda36f63e2326ce530c10e6916f4b8a2',
      forgeSha256: fakeForgeHash,
      solcVersion: '0.8.30',
      solcSha256: solcHash,
    });
    const baseToolEnv = { PATH: `${safeDir}${delimiter}/usr/bin${delimiter}/bin`, HOME: base, FOUNDRY_SOLC: solcPath };
    const tc = await verifyToolchain(baseToolEnv, customPin);
    assert.deepEqual(tc, customPin, `${tag}: synthetic verifyToolchain returns exact pinned toolchain`);
    assert.equal(await verifiedForgePath(baseToolEnv, customPin), fakeForgePath, `${tag}: verifiedForgePath returns exact resolved path`);

    // Toolchain refusal matrix: missing forge, wrong forgeSha256, wrong solcSha256, relative solc, symlink solc, world-writable solc/dirs/forge, wrong forgeVersion, wrong forgeCommit!
    await assert.rejects(() => verifyToolchain({ PATH: join(base, 'empty-dir'), HOME: base }, customPin), err => err instanceof KitError && err.code === 'TOOLCHAIN_MISSING', `${tag}: missing forge throws TOOLCHAIN_MISSING`);
    await assert.rejects(() => verifyToolchain(baseToolEnv, { ...customPin, forgeSha256: '0'.repeat(64) }), err => err instanceof KitError && err.code === 'TOOLCHAIN_MISMATCH', `${tag}: wrong forgeSha256 throws TOOLCHAIN_MISMATCH`);
    await assert.rejects(() => verifyToolchain(baseToolEnv, { ...customPin, solcSha256: '0'.repeat(64) }), err => err instanceof KitError && err.code === 'TOOLCHAIN_MISMATCH', `${tag}: wrong solcSha256 throws TOOLCHAIN_MISMATCH`);
    await assert.rejects(() => verifyToolchain({ ...baseToolEnv, FOUNDRY_SOLC: 'relative/solc' }, customPin), err => err instanceof KitError && err.code === 'TOOLCHAIN_MISMATCH', `${tag}: relative FOUNDRY_SOLC throws TOOLCHAIN_MISMATCH`);
    await assert.rejects(() => verifyToolchain(baseToolEnv, { ...customPin, forgeVersion: '9.9.9' }), err => err instanceof KitError && err.code === 'TOOLCHAIN_MISMATCH', `${tag}: mismatched forgeVersion throws TOOLCHAIN_MISMATCH`);
    await assert.rejects(() => verifyToolchain(baseToolEnv, { ...customPin, forgeCommit: '0'.repeat(40) }), err => err instanceof KitError && err.code === 'TOOLCHAIN_MISMATCH', `${tag}: mismatched forgeCommit throws TOOLCHAIN_MISMATCH`);

    const symSolc = join(safeDir, 'sym-solc');
    await symlink(solcPath, symSolc);
    await assert.rejects(() => verifyToolchain({ ...baseToolEnv, FOUNDRY_SOLC: symSolc }, customPin), err => err instanceof KitError && err.code === 'TOOLCHAIN_MISMATCH', `${tag}: symlink solc throws TOOLCHAIN_MISMATCH`);

    // checkSolcPath: direct world-writable parent dir AND symlinked parent resolving into world-writable dir!
    const worldSolc = join(worldDir, 'solc-0.8.30');
    await writeFile(worldSolc, 'synthetic-solc-binary\n', { mode: 0o755 });
    await chmod(worldSolc, 0o755);
    await assert.rejects(() => verifyToolchain({ ...baseToolEnv, FOUNDRY_SOLC: worldSolc }, customPin), err => err instanceof KitError && err.code === 'TOOLCHAIN_MISMATCH', `${tag}: solc in world-writable parent dir throws TOOLCHAIN_MISMATCH`);
    const symToWorldDir = join(base, 'sym-to-world-dir');
    await symlink(worldDir, symToWorldDir);
    await assert.rejects(() => verifyToolchain({ ...baseToolEnv, FOUNDRY_SOLC: join(symToWorldDir, 'solc-0.8.30') }, customPin), err => err instanceof KitError && err.code === 'TOOLCHAIN_MISMATCH', `${tag}: solc under symlinked dir pointing to world-writable dir throws TOOLCHAIN_MISMATCH`);

    await chmod(solcPath, 0o777);
    await assert.rejects(() => verifyToolchain(baseToolEnv, customPin), err => err instanceof KitError && err.code === 'TOOLCHAIN_MISMATCH', `${tag}: world-writable solc throws TOOLCHAIN_MISMATCH`);
    await chmod(solcPath, 0o755);

    await chmod(fakeForgePath, 0o757);
    await assert.rejects(() => verifyToolchain(baseToolEnv, customPin), err => err instanceof KitError && err.code === 'TOOLCHAIN_MISSING', `${tag}: direct world-writable forge rejected by resolveTool as TOOLCHAIN_MISSING`);
    await chmod(fakeForgePath, 0o755);

    // Symlink in safe PATH dir pointing into a world-writable target directory bypasses resolveTool's PATH dir check and hits resolveForgePath line 145!
    const symForgeBinDir = join(base, 'sym-forge-bin');
    await mkdir(symForgeBinDir, { recursive: true, mode: 0o755 });
    await chmod(symForgeBinDir, 0o755);
    const worldForgeTarget = join(worldDir, 'forge');
    await writeFile(worldForgeTarget, fakeForgeScript, { mode: 0o755 });
    await chmod(worldForgeTarget, 0o755);
    await symlink(worldForgeTarget, join(symForgeBinDir, 'forge'));
    await assert.rejects(
      () => verifyToolchain({ ...baseToolEnv, PATH: `${symForgeBinDir}${delimiter}/usr/bin${delimiter}/bin` }, customPin),
      err => err instanceof KitError && err.code === 'TOOLCHAIN_MISMATCH',
      `${tag}: forge symlink resolving into world-writable target dir throws TOOLCHAIN_MISMATCH`,
    );

    // Earlier world-writable executable forge inside a safe 0o755 dir preceding safeDir:
    // resolveTool skips the world-writable binary and picks safeDir/forge, forcing resolveForgePath:123-134 to catch the shadowing binary!
    const earlierDir = join(base, 'earlier-bin');
    await mkdir(earlierDir, { recursive: true, mode: 0o755 });
    await chmod(earlierDir, 0o755);
    const earlierForge = join(earlierDir, 'forge');
    await writeFile(earlierForge, '#!/bin/sh\necho bad\n', { mode: 0o777 });
    await chmod(earlierForge, 0o777);
    await assert.rejects(
      () => verifyToolchain({ ...baseToolEnv, PATH: `${earlierDir}${delimiter}${safeDir}` }, customPin),
      err => err instanceof KitError && err.code === 'TOOLCHAIN_MISMATCH',
      `${tag}: world-writable shadowing forge earlier on PATH caught by resolveForgePath loop`,
    );

    // checkCleanSource on temp git repo (including uninitialized submodule under contracts/evm/lib/ with clean git status)!
    const subSrc = join(base, 'sub-src');
    await mkdir(subSrc, { recursive: true });
    gitRun(subSrc, ['init', '-b', 'main']);
    await writeFile(join(subSrc, 'Lib.sol'), '// lib\n');
    gitRun(subSrc, ['add', '-A']);
    gitRun(subSrc, ['commit', '-m', 'sub init']);

    const repo = join(base, 'clean-repo');
    await mkdir(join(repo, 'contracts/evm/lib'), { recursive: true });
    gitRun(repo, ['init', '-b', 'main']);
    await writeFile(join(repo, 'contracts/evm/Basic.sol'), '// clean\n');
    gitRun(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subSrc, 'contracts/evm/lib/sub']);
    gitRun(repo, ['add', '-A']);
    gitRun(repo, ['commit', '-m', 'init']);
    const headSha = gitRun(repo, ['rev-parse', 'HEAD']);
    assert.equal(await checkCleanSource(repo), headSha, `${tag}: checkCleanSource returns HEAD on clean contracts/evm with initialized submodule`);

    // Deinitializing the submodule leaves `git status --porcelain -- contracts/evm` empty while `git submodule status` reports `-<sha>`, uniquely exercising the submodule guard!
    gitRun(repo, ['submodule', 'deinit', '-f', 'contracts/evm/lib/sub']);
    assert.equal(gitRun(repo, ['status', '--porcelain', '--untracked-files=all', '--', 'contracts/evm']), '', `${tag}: deinitialized submodule leaves git status clean`);
    await assert.rejects(() => checkCleanSource(repo), err => err instanceof KitError && err.code === 'DIRTY_SOURCE', `${tag}: uninitialized submodule under contracts/evm/lib throws DIRTY_SOURCE`);
    gitRun(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init']);

    await writeFile(join(repo, 'contracts/evm/untracked.sol'), '// dirty\n');
    await assert.rejects(() => checkCleanSource(repo), err => err instanceof KitError && err.code === 'DIRTY_SOURCE', `${tag}: untracked file under contracts/evm throws DIRTY_SOURCE`);
    await rm(join(repo, 'contracts/evm/untracked.sol'));
    await writeFile(join(repo, 'contracts/evm/Basic.sol'), '// modified\n');
    await assert.rejects(() => checkCleanSource(repo), err => err instanceof KitError && err.code === 'DIRTY_SOURCE', `${tag}: modified file under contracts/evm throws DIRTY_SOURCE`);
    const nonGit = join(base, 'non-git');
    await mkdir(nonGit, { recursive: true });
    await assert.rejects(() => checkCleanSource(nonGit), err => err instanceof KitError && err.code === 'SOURCE_STATUS_UNAVAILABLE', `${tag}: non-git dir throws SOURCE_STATUS_UNAVAILABLE`);
  });

  // 5. rpcClient & chainIdentity (mocked globalThis.fetch in try/finally).
  assert.throws(() => rpcClient(undefined), err => err instanceof RpcError && err.code === 'RPC_URL_MISSING', `${tag}: undefined RPC URL refused`);
  assert.throws(() => rpcClient('ws://127.0.0.1:8545'), err => err instanceof RpcError && err.code === 'RPC_URL_MISSING', `${tag}: ws:// RPC URL refused`);
  assert.throws(() => rpcClient('http://rpc.example.invalid/'), err => err instanceof RpcError && err.code === 'RPC_URL_INSECURE', `${tag}: non-loopback http:// RPC URL refused`);
  assert.throws(() => rpcClient('https://user:pass@rpc.example.invalid/'), err => err instanceof RpcError && err.code === 'RPC_URL_INVALID', `${tag}: credentialed RPC URL refused`);

  let seenInits = [];
  await withMockFetch(
    makeJsonRpcFetch((req, { init }) => {
      seenInits.push({ id: req.id, method: req.method, redirect: init.redirect, credentials: init.credentials });
      if (req.method === 'eth_chainId') return '0xaa36a7';
      if (req.method === 'eth_getBlockByNumber') return { hash: SEPOLIA.genesisHash };
      if (req.method === 'eth_call' && req.params[0] === 'revert-valid') return { error: { code: 3, message: 'reverted', data: '0x08C379A0' } };
      if (req.method === 'eth_call' && req.params[0] === 'revert-odd') return { error: { code: 3, message: 'reverted', data: '0x123' } };
      if (req.method === 'eth_call' && req.params[0] === 'revert-oversized') return { error: { code: 3, message: 'reverted', data: `0x${'aa'.repeat(MAX_RPC_REVERT_BYTES + 1)}` } };
      if (req.method === 'other_err') return { error: { code: 3, message: 'reverted', data: '0xdeadbeef' } };
      if (req.method === 'net_fail') return new TypeError('network down');
      if (req.method === 'http_502') return { __rawResponse: makeStreamResponse([], { status: 502, ok: false }) };
      if (req.method === 'redir') return { __rawResponse: makeStreamResponse([], { status: 200, ok: true, redirected: true }) };
      if (req.method === 'bad_cl') return { __rawResponse: makeStreamResponse([], { status: 200, contentLength: String(MAX_RPC_RESPONSE_BYTES + 1) }) };
      if (req.method === 'null_body') return { __rawResponse: makeStreamResponse(null, { status: 200 }) };
      if (req.method === 'stream_big') {
        const bigChunk = new Uint8Array(MAX_RPC_RESPONSE_BYTES + 1);
        return { __rawResponse: makeStreamResponse([bigChunk], { status: 200 }) };
      }
      if (req.method === 'wrong_id') {
        const buf = new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: req.id + 99, result: '0x1' }));
        return { __rawResponse: makeStreamResponse([buf], { status: 200 }) };
      }
      if (req.method === 'wrong_jsonrpc') {
        const buf = new TextEncoder().encode(JSON.stringify({ jsonrpc: '1.0', id: req.id, result: '0x1' }));
        return { __rawResponse: makeStreamResponse([buf], { status: 200 }) };
      }
      if (req.method === 'both_res_err') {
        const buf = new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0x1', error: { code: 1 } }));
        return { __rawResponse: makeStreamResponse([buf], { status: 200 }) };
      }
      if (req.method === 'bad_err_code') {
        const buf = new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: 'not-int' } }));
        return { __rawResponse: makeStreamResponse([buf], { status: 200 }) };
      }
      return '0x1';
    }),
    async () => {
      const rpc = rpcClient('http://127.0.0.1:8545');
      const ident = await chainIdentity(rpc);
      assert.deepEqual(ident, { chainId: SEPOLIA.chainId, genesisHash: SEPOLIA.genesisHash }, `${tag}: chainIdentity returns exact chainId & genesisHash`);
      assert.equal(seenInits[0].redirect, 'error', `${tag}: fetch sets redirect=error`);
      assert.equal(seenInits[0].credentials, 'omit', `${tag}: fetch sets credentials=omit`);
      assert.equal(seenInits[1].id, seenInits[0].id + 1, `${tag}: JSON-RPC id increments monotonically`);

      // Revert data opt-in strictly limited to eth_call + bounded even hex!
      await assert.rejects(
        () => rpc('eth_call', ['revert-valid'], { includeRevertData: true }),
        err => err instanceof RpcError && err.code === 'RPC_ERROR_3' && err.revertData === '0x08c379a0',
        `${tag}: includeRevertData attaches lowercased revertData on eth_call`,
      );
      await assert.rejects(
        () => rpc('eth_call', ['revert-valid'], { includeRevertData: false }),
        err => err instanceof RpcError && err.code === 'RPC_ERROR_3' && err.revertData === undefined,
        `${tag}: default drops revertData`,
      );
      await assert.rejects(
        () => rpc('other_err', [], { includeRevertData: true }),
        err => err instanceof RpcError && err.code === 'RPC_ERROR_3' && err.revertData === undefined,
        `${tag}: includeRevertData ignored for non-eth_call method`,
      );
      for (const badRev of ['revert-odd', 'revert-oversized']) {
        await assert.rejects(
          () => rpc('eth_call', [badRev], { includeRevertData: true }),
          err => err instanceof RpcError && err.code === 'RPC_ERROR_3' && err.revertData === undefined,
          `${tag} revert=${badRev}: invalid/oversized revertData dropped`,
        );
      }

      for (const [method, expectedCode] of [
        ['net_fail', 'RPC_UNREACHABLE'],
        ['http_502', 'RPC_HTTP_502'],
        ['redir', 'RPC_REDIRECTED'],
        ['bad_cl', 'RPC_RESPONSE_TOO_LARGE'],
        ['stream_big', 'RPC_RESPONSE_TOO_LARGE'],
        ['null_body', 'RPC_MALFORMED'],
        ['wrong_id', 'RPC_MALFORMED'],
        ['wrong_jsonrpc', 'RPC_MALFORMED'],
        ['both_res_err', 'RPC_MALFORMED'],
        ['bad_err_code', 'RPC_MALFORMED'],
      ]) {
        await assert.rejects(() => rpc(method), err => err instanceof RpcError && err.code === expectedCode, `${tag} rpc=${method}: throws ${expectedCode}`);
      }

      await assert.rejects(
        () => chainIdentity(async m => (m === 'eth_chainId' ? '0xaa36a7' : { hash: '0xshort' })),
        err => err instanceof RpcError && err.code === 'RPC_MALFORMED',
        `${tag}: malformed genesis hash in chainIdentity throws RPC_MALFORMED`,
      );
    },
  );
});

// ============================================================================
// TEST 2: scripts/sepolia/owner-release.mjs
// ============================================================================
test('PBT: sepolia/owner-release.mjs keygen, canonical signing, D3 continuity ledger, key rotation & exhaustive refusals', async () => {
  const seed = 0x10720001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=sepolia-owner-release`;

  // 1. canonical, keygen, publicJwk, keyIdOf, releaseAssets, previousPublicKey.
  assert.equal(canonical({ b: 1, a: [2, { y: null, x: true }] }), '{"a":[2,{"x":true,"y":null}],"b":1}', `${tag}: canonical sorts object keys recursively`);
  const k1 = keygen();
  const k2 = keygen();
  const kUnknown = keygen();
  assert.match(k1.keyId, /^[0-9a-f]{64}$/, `${tag}: keygen keyId is 64 lower hex`);
  assert.equal(keyIdOf(publicJwk(k1.privateJwk)), k1.keyId, `${tag}: keyIdOf matches keygen keyId`);
  assert.deepEqual(previousPublicKey({ keyId: k1.keyId, publicKey: k1.publicKey }), k1.publicKey, `${tag}: previousPublicKey validates matching record`);
  assert.throws(() => previousPublicKey({ keyId: k2.keyId, publicKey: k1.publicKey }), /^Error: PREVIOUS_KEY_INVALID$/, `${tag}: mismatched keyId throws PREVIOUS_KEY_INVALID`);
  assert.throws(() => previousPublicKey({ keyId: k1.keyId, publicKey: { ...k1.publicKey, crv: 'P-384' } }), /^Error: PREVIOUS_KEY_INVALID$/, `${tag}: non-P256 throws PREVIOUS_KEY_INVALID`);

  assert.throws(() => releaseAssets({ registry: 'not-u8', abi: new Uint8Array(1) }), /^Error: RELEASE_ASSETS_REQUIRED$/, `${tag}: non-Uint8Array registry refused`);
  assert.throws(() => releaseAssets({ registry: new Uint8Array(1), abi: null }), /^Error: RELEASE_ASSETS_REQUIRED$/, `${tag}: non-Uint8Array abi refused`);
  const sortedAssets = releaseAssets({ registry: new Uint8Array([1, 2]), abi: new Uint8Array([3]) });
  assert.deepEqual(sortedAssets.map(a => a.path), [ABI_ASSET, REGISTRY_ASSET], `${tag}: releaseAssets sorted ascending by path`);

  // 2. End-to-end signRelease -> writeSignedRelease -> sequence 2 add deployment -> key rotation sequence 3!
  await withTempDir('pbt-sep-owner-', async base => {
    const root = join(base, 'repo');
    const addr1 = `0x${randHex(rng, 20)}`;
    const addr2 = `0x${randHex(rng, 20)}`;
    const runtime1 = randHex(rng, 32);
    const runtime2 = randHex(rng, 32);
    const artifact1 = randHex(rng, 32);
    const artifact2 = randHex(rng, 32);
    const dep1 = { id: 'escrow-sepolia-v1', address: addr1, protocolVersion: 1, artifactSha256: artifact1, runtime: { kind: 'evm-code', keccak256: runtime1, upgradeable: false }, supportedAssetIds: ['native'] };
    const dep2 = { id: 'escrow-sepolia-v2', address: addr2, protocolVersion: 1, artifactSha256: artifact2, runtime: { kind: 'evm-code', keccak256: runtime2, upgradeable: false }, supportedAssetIds: ['native'] };
    const rec1 = makeDeploymentRecordObj({ address: addr1, runtimeKeccak: runtime1, artifactSha256: artifact1, txHash: `0x${randHex(rng, 32)}`, deployBlockHash: `0x${randHex(rng, 32)}`, deployer: `0x${randHex(rng, 20)}` });
    const rec2 = makeDeploymentRecordObj({ address: addr2, runtimeKeccak: runtime2, artifactSha256: artifact2, txHash: `0x${randHex(rng, 32)}`, deployBlockHash: `0x${randHex(rng, 32)}`, deployer: `0x${randHex(rng, 20)}` });
    const regV1 = makeSepoliaRegistryObj({ deployments: [dep1] });
    await seedSepoliaWorkspace(root, { registryObj: regV1, records: [rec1] });

    assert.deepEqual(await signedDeploymentIdentities(root), [], `${tag}: absent ledger returns empty identities`);

    // Validation refusals before first release: SEQUENCE_INVALID, DAYS_INVALID, ABI_MISSING, ABI_NOT_CANONICAL, REGISTRY_INVALID, REGISTRY_NOT_SEPOLIA, DEPLOYMENT_RECORD_MISSING, DEPLOYMENT_RECORD_MISMATCH, DEPLOYMENT_NOT_FINALIZED!
    for (const badSeq of [0, -1, 1.5, '1']) {
      await assert.rejects(() => signRelease({ privateJwk: k1.privateJwk, sequence: badSeq, now: FIXED_NOW, root, sourceCommit: 'a'.repeat(40) }), /^Error: SEQUENCE_INVALID$/, `${tag} seq=${badSeq}: SEQUENCE_INVALID`);
    }
    for (const badDays of [0, MAX_RELEASE_DAYS + 1, 1.5]) {
      await assert.rejects(() => signRelease({ privateJwk: k1.privateJwk, sequence: 1, days: badDays, now: FIXED_NOW, root, sourceCommit: 'a'.repeat(40) }), /^Error: DAYS_INVALID$/, `${tag} days=${badDays}: DAYS_INVALID`);
    }

    // Sequence > 1 without ledger -> SIGNED_DEPLOYMENTS_MISSING!
    await assert.rejects(() => signRelease({ privateJwk: k1.privateJwk, sequence: 2, now: FIXED_NOW, root, sourceCommit: 'a'.repeat(40) }), /^Error: SIGNED_DEPLOYMENTS_MISSING$/, `${tag}: seq>1 without ledger refused`);

    // ABI missing & non-canonical ABI!
    await rm(resolve(root, ABI_ASSET));
    await assert.rejects(() => signRelease({ privateJwk: k1.privateJwk, sequence: 1, now: FIXED_NOW, root, sourceCommit: 'a'.repeat(40) }), /^Error: ABI_MISSING$/, `${tag}: missing ABI throws ABI_MISSING`);
    await writeFile(resolve(root, ABI_ASSET), '[]\n');
    await assert.rejects(() => signRelease({ privateJwk: k1.privateJwk, sequence: 1, now: FIXED_NOW, root, sourceCommit: 'a'.repeat(40) }), /^Error: ABI_NOT_CANONICAL$/, `${tag}: non-canonical ABI throws ABI_NOT_CANONICAL`);
    await writeFile(resolve(root, ABI_ASSET), CANONICAL_ABI_BYTES);

    // Non-finalized, dirty, missing, and all 5 identity-field mismatches on deployment record (C1)!
    const rec1Path = resolve(root, `docs/deployments/sepolia/BasicEscrow-${addr1}.json`);
    await writeFile(rec1Path, JSON.stringify({ ...rec1, finalizedAtRecording: false }));
    await assert.rejects(() => signRelease({ privateJwk: k1.privateJwk, sequence: 1, now: FIXED_NOW, root, sourceCommit: 'a'.repeat(40) }), /^Error: DEPLOYMENT_NOT_FINALIZED$/, `${tag}: unfinalized record throws DEPLOYMENT_NOT_FINALIZED`);
    for (const [field, patched] of [
      ['sourceTreeClean', { ...rec1, sourceTreeClean: false }],
      ['contractAddress', { ...rec1, contractAddress: addr2 }],
      ['codeDigest.runtime', { ...rec1, codeDigest: { ...rec1.codeDigest, runtime: runtime2 } }],
      ['artifactSha256', { ...rec1, artifactSha256: artifact2 }],
      ['chainId', { ...rec1, chainId: '1' }],
      ['genesisIdentity', { ...rec1, genesisIdentity: `0x${'ee'.repeat(32)}` }],
    ]) {
      await writeFile(rec1Path, JSON.stringify(patched));
      await assert.rejects(() => signRelease({ privateJwk: k1.privateJwk, sequence: 1, now: FIXED_NOW, root, sourceCommit: 'a'.repeat(40) }), /^Error: DEPLOYMENT_RECORD_MISMATCH$/, `${tag} recMismatch=${field}: throws DEPLOYMENT_RECORD_MISMATCH`);
    }
    await rm(rec1Path);
    await assert.rejects(() => signRelease({ privateJwk: k1.privateJwk, sequence: 1, now: FIXED_NOW, root, sourceCommit: 'a'.repeat(40) }), /^Error: DEPLOYMENT_RECORD_MISSING$/, `${tag}: missing record throws DEPLOYMENT_RECORD_MISSING`);
    await writeFile(rec1Path, JSON.stringify(rec1));

    // Invalid registry JSON & non-Sepolia genesis!
    await writeFile(resolve(root, REGISTRY_ASSET), '{bad');
    await assert.rejects(() => signRelease({ privateJwk: k1.privateJwk, sequence: 1, now: FIXED_NOW, root, sourceCommit: 'a'.repeat(40) }), /^Error: REGISTRY_INVALID$/, `${tag}: bad registry throws REGISTRY_INVALID`);
    await writeFile(resolve(root, REGISTRY_ASSET), JSON.stringify(makeSepoliaRegistryObj({ genesisHash: `0x${'ff'.repeat(32)}`, deployments: [dep1] })));
    await assert.rejects(() => signRelease({ privateJwk: k1.privateJwk, sequence: 1, now: FIXED_NOW, root, sourceCommit: 'a'.repeat(40) }), /^Error: REGISTRY_NOT_SEPOLIA$/, `${tag}: wrong genesis throws REGISTRY_NOT_SEPOLIA`);
    await writeFile(resolve(root, REGISTRY_ASSET), JSON.stringify(regV1, null, 2) + '\n');

    // First valid release (seq 1)!
    const s1 = await signRelease({ privateJwk: k1.privateJwk, sequence: 1, days: 30, now: FIXED_NOW, root, sourceCommit: 'a'.repeat(40) });
    assert.equal(s1.summary.previousRelease, null, `${tag}: seq 1 has previousRelease=null`);
    assert.equal(s1.summary.networks[0].deployments[0].previouslySigned, false, `${tag}: seq 1 dep1 previouslySigned=false`);
    assert.equal(s1.envelope.keyId, k1.keyId, `${tag}: seq 1 envelope signed by k1`);
    await writeSignedRelease(root, s1);

    const idsAfterS1 = await signedDeploymentIdentities(root);
    assert.equal(idsAfterS1.length, 1, `${tag}: ledger lists 1 deployment after seq 1`);
    assert.equal(idsAfterS1[0].id, 'escrow-sepolia-v1', `${tag}: ledger names escrow-sepolia-v1`);

    // parseSignedDeployments strict refusal matrix!
    const validLedgerText = await readFile(resolve(root, SIGNED_DEPLOYMENTS_FILE), 'utf8');
    const validLedger = parseSignedDeployments(validLedgerText);
    assert.equal(validLedger.lastSequence, 1, `${tag}: parseSignedDeployments parses seq 1`);
    for (const [label, badText] of [
      ['bad-json', '{'],
      ['extra-key', JSON.stringify({ ...validLedger, extra: 1 })],
      ['bad-format', JSON.stringify({ ...validLedger, format: 'other' })],
      ['bad-channel', JSON.stringify({ ...validLedger, channel: 'mainnet' })],
      ['seq-0', JSON.stringify({ ...validLedger, lastSequence: 0 })],
      ['short-sig', JSON.stringify({ ...validLedger, signature: 'abc' })],
      ['firstSeq-gt-last', JSON.stringify({ ...validLedger, deployments: [{ ...validLedger.deployments[0], firstSequence: 2 }] })],
      ['dup-dep', JSON.stringify({ ...validLedger, deployments: [validLedger.deployments[0], validLedger.deployments[0]] })],
    ]) {
      assert.throws(() => parseSignedDeployments(badText), /^Error: SIGNED_DEPLOYMENTS_INVALID$/, `${tag} parseLedger=${label}: refused`);
    }

    // D3 checkSignedDeployments direct invariant matrix!
    assert.throws(() => checkSignedDeployments(validLedger, regV1, 1, validLedger.abiSha256), /^Error: SEQUENCE_NOT_INCREASING$/, `${tag}: non-increasing sequence refused`);
    assert.throws(() => checkSignedDeployments(validLedger, regV1, 2, '0'.repeat(64)), /^Error: ABI_CHANGED$/, `${tag}: ABI change with signed deployments refused`);
    const regDropped = makeSepoliaRegistryObj({ deployments: [dep2] });
    assert.throws(() => checkSignedDeployments(validLedger, regDropped, 2, validLedger.abiSha256), err => err.message === 'DEPLOYMENT_ID_DROPPED' && err.deploymentId === 'escrow-sepolia-v1', `${tag}: dropped signed deployment refused`);
    for (const [field, patch] of [
      ['address', { address: addr2 }],
      ['runtimeKeccak', { runtime: { ...dep1.runtime, keccak256: runtime2 } }],
      ['artifactSha256', { artifactSha256: artifact2 }],
    ]) {
      const regRebound = makeSepoliaRegistryObj({ deployments: [{ ...dep1, ...patch }] });
      assert.throws(() => checkSignedDeployments(validLedger, regRebound, 2, validLedger.abiSha256), err => err.message === 'DEPLOYMENT_ID_REBOUND' && err.deploymentId === 'escrow-sepolia-v1', `${tag} rebound=${field}: refused`);
    }

    // Sequence 2 adding dep2!
    const regV2 = makeSepoliaRegistryObj({ deployments: [dep1, dep2] });
    await seedSepoliaWorkspace(root, { registryObj: regV2, records: [rec1, rec2] });
    const s2 = await signRelease({ privateJwk: k1.privateJwk, sequence: 2, days: 14, now: FIXED_NOW + 60, root, sourceCommit: 'b'.repeat(40) });
    assert.equal(s2.summary.previousRelease.sequence, 1, `${tag}: seq 2 previousRelease is seq 1`);
    assert.equal(s2.summary.networks[0].deployments[0].previouslySigned, true, `${tag}: dep1 marked previouslySigned`);
    assert.equal(s2.summary.networks[0].deployments[1].previouslySigned, false, `${tag}: dep2 marked new`);
    await writeSignedRelease(root, s2);

    // readSignedDeployments tamper / staleness / key-rotation security checks!
    // Without previousPublicKeys, rotating to k2 refuses SIGNED_DEPLOYMENTS_UNTRUSTED!
    await assert.rejects(() => readSignedDeployments(root, { trustedKeys: [k2.publicKey], sequence: 3 }), /^Error: SIGNED_DEPLOYMENTS_UNTRUSTED$/, `${tag}: untrusted ledger key refused`);
    // With k1 as previousPublicKeys, succeeds because k1 ALSO signed committed release!
    const rotLedger = await readSignedDeployments(root, { trustedKeys: [k2.publicKey, k1.publicKey], sequence: 3 });
    assert.equal(rotLedger.lastSequence, 2, `${tag}: key rotation trusts ledger backed by committed release`);

    // Tampered ledger signature -> SIGNED_DEPLOYMENTS_INVALID!
    const savedLedger = await readFile(resolve(root, SIGNED_DEPLOYMENTS_FILE), 'utf8');
    const badSigLedger = { ...JSON.parse(savedLedger), signature: 'A'.repeat(86) };
    await writeFile(resolve(root, SIGNED_DEPLOYMENTS_FILE), JSON.stringify(badSigLedger));
    await assert.rejects(() => readSignedDeployments(root, { trustedKeys: [k1.publicKey], sequence: 3 }), /^Error: SIGNED_DEPLOYMENTS_INVALID$/, `${tag}: bad ledger signature throws SIGNED_DEPLOYMENTS_INVALID`);
    await writeFile(resolve(root, SIGNED_DEPLOYMENTS_FILE), savedLedger);

    // Committed envelope tampered (signature, keyId alone, manifestSha256 alone) -> PREVIOUS_KEY_UNTRUSTED (H3a)!
    const savedEnv = await readFile(resolve(root, RELEASE_ENVELOPE_FILE), 'utf8');
    const parsedEnv = JSON.parse(savedEnv);
    for (const [envField, patch] of [
      ['signature', { signature: 'B'.repeat(86) }],
      ['keyId', { keyId: '0'.repeat(64) }],
      ['manifestSha256', { manifestSha256: '0'.repeat(64) }],
    ]) {
      await writeFile(resolve(root, RELEASE_ENVELOPE_FILE), JSON.stringify({ ...parsedEnv, ...patch }));
      await assert.rejects(() => readSignedDeployments(root, { trustedKeys: [k2.publicKey, k1.publicKey], sequence: 3 }), /^Error: PREVIOUS_KEY_UNTRUSTED$/, `${tag} envTamper=${envField}: throws PREVIOUS_KEY_UNTRUSTED`);
    }
    await writeFile(resolve(root, RELEASE_ENVELOPE_FILE), savedEnv);

    // Committed manifest deleted while rotating key -> PREVIOUS_KEY_UNTRUSTED!
    const savedMan = await readFile(resolve(root, RELEASE_MANIFEST_FILE));
    await rm(resolve(root, RELEASE_MANIFEST_FILE));
    await assert.rejects(() => readSignedDeployments(root, { trustedKeys: [k2.publicKey, k1.publicKey], sequence: 3 }), /^Error: PREVIOUS_KEY_UNTRUSTED$/, `${tag}: previous key without committed manifest throws PREVIOUS_KEY_UNTRUSTED`);
    // Committed manifest modified -> SIGNED_DEPLOYMENTS_STALE!
    await writeFile(resolve(root, RELEASE_MANIFEST_FILE), Buffer.concat([savedMan, Buffer.from(' ')]));
    await assert.rejects(() => readSignedDeployments(root, { trustedKeys: [k1.publicKey], sequence: 3 }), /^Error: SIGNED_DEPLOYMENTS_STALE$/, `${tag}: committed manifest hash drift throws SIGNED_DEPLOYMENTS_STALE`);
    await writeFile(resolve(root, RELEASE_MANIFEST_FILE), savedMan);

    // Accepted file ahead of ledger OR mismatched digest at same sequence -> SIGNED_DEPLOYMENTS_STALE; corrupt accepted -> ACCEPTED_INVALID!
    await writeFile(resolve(root, TESTNET_ACCEPTED_FILE), '{bad');
    await assert.rejects(() => readSignedDeployments(root, { trustedKeys: [k1.publicKey], sequence: 3 }), /^Error: ACCEPTED_INVALID$/, `${tag}: corrupt accepted file throws ACCEPTED_INVALID`);
    await writeFile(resolve(root, TESTNET_ACCEPTED_FILE), JSON.stringify({ sequence: 3, manifestSha256: s2.envelope.manifestSha256 }));
    await assert.rejects(() => readSignedDeployments(root, { trustedKeys: [k1.publicKey], sequence: 4 }), /^Error: SIGNED_DEPLOYMENTS_STALE$/, `${tag}: accepted ahead of ledger throws SIGNED_DEPLOYMENTS_STALE`);
    await writeFile(resolve(root, TESTNET_ACCEPTED_FILE), JSON.stringify({ sequence: 2, manifestSha256: '0'.repeat(64) }));
    await assert.rejects(() => readSignedDeployments(root, { trustedKeys: [k1.publicKey], sequence: 3 }), /^Error: SIGNED_DEPLOYMENTS_STALE$/, `${tag}: accepted digest mismatch at same sequence throws SIGNED_DEPLOYMENTS_STALE`);
    await rm(resolve(root, TESTNET_ACCEPTED_FILE));

    // Deleted ledger while committed manifest exists -> SIGNED_DEPLOYMENTS_MISSING!
    await rm(resolve(root, SIGNED_DEPLOYMENTS_FILE));
    await assert.rejects(() => readSignedDeployments(root, { trustedKeys: [k1.publicKey], sequence: 1 }), /^Error: SIGNED_DEPLOYMENTS_MISSING$/, `${tag}: deleted ledger with committed manifest throws SIGNED_DEPLOYMENTS_MISSING`);
    // Deleted ledger AND deleted committed manifest while valid accepted file exists -> SIGNED_DEPLOYMENTS_MISSING (H3b)!
    await rm(resolve(root, RELEASE_MANIFEST_FILE));
    await writeFile(resolve(root, TESTNET_ACCEPTED_FILE), JSON.stringify({ sequence: 2, manifestSha256: s2.envelope.manifestSha256 }));
    await assert.rejects(() => readSignedDeployments(root, { trustedKeys: [k1.publicKey], sequence: 1 }), /^Error: SIGNED_DEPLOYMENTS_MISSING$/, `${tag}: deleted ledger + manifest with accepted file still throws SIGNED_DEPLOYMENTS_MISSING`);
    await rm(resolve(root, TESTNET_ACCEPTED_FILE));
    await writeFile(resolve(root, RELEASE_MANIFEST_FILE), savedMan);
    await writeFile(resolve(root, SIGNED_DEPLOYMENTS_FILE), savedLedger);

    // Complete key rotation to k2 at seq 3!
    const s3 = await signRelease({ privateJwk: k2.privateJwk, sequence: 3, days: 10, now: FIXED_NOW + 120, root, sourceCommit: 'c'.repeat(40), previousPublicKeys: [k1.publicKey] });
    assert.equal(s3.envelope.keyId, k2.keyId, `${tag}: rotated seq 3 envelope signed by k2`);
    assert.equal(s3.signedDeployments.keyId, k2.keyId, `${tag}: rotated seq 3 ledger signed by k2`);
    assert.equal(s3.summary.previousRelease.ledgerKeyId, k1.keyId, `${tag}: rotated summary records previous keyId k1`);
    // Direct buildManifest & signManifest & signLedger & nextSignedDeployments check.
    const mDirect = await buildManifest({ registry: new TextEncoder().encode(JSON.stringify(regV2)), abi: new Uint8Array(CANONICAL_ABI_BYTES), sequence: 4, days: 7, now: FIXED_NOW, root, sourceCommit: 'd'.repeat(40) });
    assert.equal(mDirect.channel, CHANNEL, `${tag}: buildManifest binds channel`);
    assert.equal(mDirect.expiresAt, FIXED_NOW + 7 * 86_400, `${tag}: buildManifest computes exact expiresAt`);
    const signedDirect = signManifest(kUnknown.privateJwk, mDirect);
    assert.equal(signedDirect.envelope.keyId, kUnknown.keyId, `${tag}: signManifest binds signer keyId`);
    const nextBody = nextSignedDeployments(s3.signedDeployments, regV2, { sequence: 4, manifestSha256: signedDirect.envelope.manifestSha256, abiSha256: sha256Of(CANONICAL_ABI_BYTES) });
    assert.equal(nextBody.format, SIGNED_DEPLOYMENTS_FORMAT, `${tag}: nextSignedDeployments format exact`);
    assert.equal(signLedger(kUnknown.privateJwk, nextBody).keyId, kUnknown.keyId, `${tag}: signLedger binds signer keyId`);

    // CLI owner-release.mjs keygen --out <dir>, overwrite refusal, unknown command exit 2, and repeated option (M5a)!
    const keyOut = join(base, 'cli-key');
    const cliOwner = resolve(ROOT, 'scripts/sepolia/owner-release.mjs');
    const cKey = spawnSync(process.execPath, ['--import', resolve(ROOT, 'scripts/test-support/register-tsx.mjs'), cliOwner, 'keygen', '--out', keyOut], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.equal(cKey.status, 0, `${tag}: owner-release keygen CLI exits 0: ${cKey.stderr}`);
    const keyOutJson = JSON.parse(cKey.stdout);
    assert.equal(keyIdOf(keyOutJson.publicKey), keyOutJson.keyId, `${tag}: CLI keygen prints consistent keyId/publicKey`);
    const privStat = await stat(join(keyOut, 'sepolia-release-key.private.jwk'));
    assert.equal(privStat.mode & 0o777, 0o600, `${tag}: CLI keygen writes mode 0600 private key`);
    const cOverwrite = spawnSync(process.execPath, ['--import', resolve(ROOT, 'scripts/test-support/register-tsx.mjs'), cliOwner, 'keygen', '--out', keyOut], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.notEqual(cOverwrite.status, 0, `${tag}: CLI keygen refuses to overwrite existing private key`);
    const cUsage = spawnSync(process.execPath, ['--import', resolve(ROOT, 'scripts/test-support/register-tsx.mjs'), cliOwner, 'badcmd'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.equal(cUsage.status, 2, `${tag}: CLI unknown command exits 2`);
    const cRepOwner = spawnSync(process.execPath, ['--import', resolve(ROOT, 'scripts/test-support/register-tsx.mjs'), cliOwner, 'keygen', '--out', keyOut, '--out', join(base, 'cli-key-2')], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.equal(cRepOwner.status, 1, `${tag}: owner-release CLI repeated option exits 1`);
    assert.equal(cRepOwner.stderr.includes('OPTION_REPEATED'), true, `${tag}: owner-release CLI prints OPTION_REPEATED`);
  });
});

// ============================================================================
// TEST 3: scripts/sepolia/verify-release.mjs
// ============================================================================
test('PBT: sepolia/verify-release.mjs verification, error-code mapping, deployment lookup, accept rollback floor & CLI', async () => {
  const seed = 0x10730001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=sepolia-verify-release`;

  await withTempDir('pbt-sep-verify-', async base => {
    const root = join(base, 'repo');
    const k1 = keygen();
    const addr1 = `0x${randHex(rng, 20)}`;
    const runtime1 = randHex(rng, 32);
    const artifact1 = randHex(rng, 32);
    const dep1 = { id: 'escrow-sepolia-v1', address: addr1, protocolVersion: 1, artifactSha256: artifact1, runtime: { kind: 'evm-code', keccak256: runtime1, upgradeable: false }, supportedAssetIds: ['native'] };
    const rec1 = makeDeploymentRecordObj({ address: addr1, runtimeKeccak: runtime1, artifactSha256: artifact1, txHash: `0x${randHex(rng, 32)}`, deployBlockHash: `0x${randHex(rng, 32)}`, deployer: `0x${randHex(rng, 20)}` });
    const regV1 = makeSepoliaRegistryObj({ deployments: [dep1] });
    await seedSepoliaWorkspace(root, { registryObj: regV1, records: [rec1], pubKeyObj: { keyId: k1.keyId, publicKey: k1.publicKey } });

    const fixedClock = () => FIXED_NOW + 20;

    // Missing release files -> RELEASE_MISSING!
    const missingRes = await loadVerifiedRegistry({ root, nowSeconds: fixedClock, pinnedKeyId: k1.keyId });
    assert.deepEqual(missingRes, { ok: false, error: { code: 'RELEASE_MISSING' } }, `${tag}: missing release maps MISSING -> RELEASE_MISSING`);

    // Sign and write sequence 2 release (so we can also test rollback with sequence 1).
    const s1 = await signRelease({ privateJwk: k1.privateJwk, sequence: 1, days: 30, now: FIXED_NOW, root, sourceCommit: 'a'.repeat(40) });
    await writeSignedRelease(root, s1);
    const s2 = await signRelease({ privateJwk: k1.privateJwk, sequence: 2, days: 30, now: FIXED_NOW + 10, root, sourceCommit: 'b'.repeat(40) });
    await writeSignedRelease(root, s2);

    // Unpinned keyId (null) -> KEY_UNPINNED; wrong pinnedKeyId -> KEY_UNTRUSTED; explicit highestSequence rollback floor (M4b)!
    const unpinned = await loadVerifiedRegistry({ root, nowSeconds: fixedClock, pinnedKeyId: null });
    assert.deepEqual(unpinned, { ok: false, error: { code: 'KEY_UNPINNED' } }, `${tag}: null pinnedKeyId refused fail-closed`);
    const wrongPin = await loadVerifiedRegistry({ root, nowSeconds: fixedClock, pinnedKeyId: '0'.repeat(64) });
    assert.deepEqual(wrongPin, { ok: false, error: { code: 'KEY_UNTRUSTED' } }, `${tag}: mismatched pinnedKeyId maps KEY_ID -> KEY_UNTRUSTED`);
    const hiSeqRollback = await loadVerifiedRegistry({ root, nowSeconds: fixedClock, pinnedKeyId: k1.keyId, highestSequence: 3 });
    assert.deepEqual(hiSeqRollback, { ok: false, error: { code: 'RELEASE_ROLLBACK' } }, `${tag}: explicit highestSequence=3 rejects sequence 2 with RELEASE_ROLLBACK`);

    // Validly signed manifest whose registry binds a non-Sepolia genesis -> maps NETWORK -> NETWORK_NOT_SEPOLIA (M4a)!
    const rootBadNet = join(base, 'repo-bad-net');
    const badGenesis = `0x${'ee'.repeat(32)}`;
    const regBadNet = makeSepoliaRegistryObj({ genesisHash: badGenesis, deployments: [dep1] });
    await seedSepoliaWorkspace(rootBadNet, { registryObj: regBadNet, records: [rec1], pubKeyObj: { keyId: k1.keyId, publicKey: k1.publicKey } });
    const badNetRegBytes = new TextEncoder().encode(JSON.stringify(regBadNet, null, 2) + '\n');
    const badNetManifest = await buildManifest({ registry: badNetRegBytes, abi: new Uint8Array(CANONICAL_ABI_BYTES), sequence: 1, days: 30, now: FIXED_NOW, root: rootBadNet, sourceCommit: 'a'.repeat(40) });
    const badNetSigned = signManifest(k1.privateJwk, badNetManifest);
    await mkdir(dirname(resolve(rootBadNet, RELEASE_MANIFEST_FILE)), { recursive: true });
    await writeFile(resolve(rootBadNet, RELEASE_MANIFEST_FILE), badNetSigned.manifestBytes);
    await writeFile(resolve(rootBadNet, RELEASE_ENVELOPE_FILE), JSON.stringify(badNetSigned.envelope, null, 2) + '\n');
    const badNetRes = await loadVerifiedRegistry({ root: rootBadNet, nowSeconds: fixedClock, pinnedKeyId: k1.keyId });
    assert.deepEqual(badNetRes, { ok: false, error: { code: 'NETWORK_NOT_SEPOLIA' } }, `${tag}: non-Sepolia genesis maps NETWORK -> NETWORK_NOT_SEPOLIA`);

    // Valid verifySepoliaRelease without & with deploymentId!
    const listOnly = await verifySepoliaRelease({ root, nowSeconds: fixedClock, pinnedKeyId: k1.keyId });
    assert.equal(listOnly.ok, true, `${tag}: verifySepoliaRelease without deploymentId passes`);
    assert.equal(listOnly.value.releaseEnabled, false, `${tag}: releaseEnabled remains false`);
    assert.equal(listOnly.value.sequence, 2, `${tag}: sequence 2 reported`);
    assert.deepEqual(listOnly.value.deployments, [{ id: 'escrow-sepolia-v1', address: addr1, runtimeKeccak: runtime1 }], `${tag}: exact deployment list returned`);

    const byId = await verifySepoliaRelease({ root, nowSeconds: fixedClock, pinnedKeyId: k1.keyId, deploymentId: 'escrow-sepolia-v1' });
    assert.equal(byId.ok, true, `${tag}: verifySepoliaRelease with valid deploymentId passes`);
    assert.equal(byId.value.escrow, addr1, `${tag}: escrow address returned`);
    assert.equal(byId.value.runtimeKeccak, runtime1, `${tag}: runtimeKeccak returned`);

    assert.deepEqual(
      await verifySepoliaRelease({ root, nowSeconds: fixedClock, pinnedKeyId: k1.keyId, deploymentId: '../bad' }),
      { ok: false, error: { code: 'DEPLOYMENT_ID_INVALID' } },
      `${tag}: invalid deploymentId grammar refused`,
    );
    assert.deepEqual(
      await verifySepoliaRelease({ root, nowSeconds: fixedClock, pinnedKeyId: k1.keyId, deploymentId: 'escrow-sepolia-v99' }),
      { ok: false, error: { code: 'DEPLOYMENT_UNKNOWN' } },
      `${tag}: unknown deploymentId refused`,
    );

    // acceptSepoliaRelease refuses unverified input, writes accepted file on verified input, and enforces rollback floor!
    await assert.rejects(() => acceptSepoliaRelease({ ok: false }, { root }), /^Error: NOT_VERIFIED$/, `${tag}: acceptSepoliaRelease rejects unverified result`);
    await acceptSepoliaRelease(byId, { root });
    const acceptedWritten = JSON.parse(await readFile(resolve(root, TESTNET_ACCEPTED_FILE), 'utf8'));
    assert.deepEqual(acceptedWritten, { sequence: 2, manifestSha256: s2.envelope.manifestSha256 }, `${tag}: accepted file records exact sequence & manifestSha256`);

    // Rolling back committed release to seq 1 after accepting seq 2 MUST fail!
    await writeSignedRelease(root, s1);
    const rolledBack = await loadVerifiedRegistry({ root, nowSeconds: fixedClock, pinnedKeyId: k1.keyId });
    assert.equal(rolledBack.ok, false, `${tag}: rollback to seq 1 refused after accepting seq 2`);
    assert.equal(rolledBack.error.code, 'RELEASE_ROLLBACK', `${tag}: rollback error code is RELEASE_ROLLBACK`);

    // Corrupt JSON in envelope -> RELEASE_UNREADABLE!
    await writeFile(resolve(root, RELEASE_ENVELOPE_FILE), '{corrupt');
    const corruptRes = await loadVerifiedRegistry({ root, nowSeconds: fixedClock, pinnedKeyId: k1.keyId });
    assert.deepEqual(corruptRes, { ok: false, error: { code: 'RELEASE_UNREADABLE' } }, `${tag}: corrupt JSON maps JSON -> RELEASE_UNREADABLE`);

    // CLI repeated option check!
    const cliVer = resolve(ROOT, 'scripts/sepolia/verify-release.mjs');
    const cRep = spawnSync(process.execPath, ['--import', resolve(ROOT, 'scripts/test-support/register-tsx.mjs'), cliVer, '--deployment-id', 'a', '--deployment-id', 'b'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.equal(cRep.status, 1, `${tag}: verify-release CLI exits 1 on repeated option`);
    assert.deepEqual(JSON.parse(cRep.stdout), { ok: false, error: { code: 'OPTION_REPEATED' } }, `${tag}: verify-release CLI reports OPTION_REPEATED`);
  });
});

// ============================================================================
// TEST 4: scripts/sepolia/record-deployment.mjs
// ============================================================================
test('PBT: sepolia/record-deployment.mjs endpoint check, inspectDeployment RLP/reorg/revert proofs, clearRecordedAttempt, draft merge & pre-build guards', async () => {
  const seed = 0x10740001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=sepolia-record-deployment`;

  // 1. checkPublicEndpoint valid & refusal matrix.
  assert.doesNotThrow(() => checkPublicEndpoint('https://rpc.sepolia.example/v1'), `${tag}: clean https public endpoint accepted`);
  for (const badEp of [null, '', 'http://rpc.sepolia.example/', 'https://user:pass@rpc.sepolia.example/', 'https://rpc.sepolia.example/?key=1', 'https://rpc.sepolia.example/#frag']) {
    assert.throws(() => checkPublicEndpoint(badEp), err => err instanceof RecordError && err.code === 'PUBLIC_ENDPOINT_INVALID', `${tag} ep=${String(badEp)}: PUBLIC_ENDPOINT_INVALID`);
  }

  // 2. inspectDeployment: independent Ethereum CREATE address vectors (M7) + full refusal matrix (H4)!
  const deployer = ETH_CREATE_SENDER;
  const runtimeHex = `0x6080604052${randHex(rng, 16)}`;
  const expectedRuntimeKeccak = keccakHex(hexToBytes(runtimeHex));
  const creationInput = `0x6080${randHex(rng, 16)}`;

  function makeDeployRpc({
    nonce = 0n,
    txHash = `0x${randHex(rng, 32)}`,
    blockNum = 0x64n,
    blockHash = `0x${randHex(rng, 32)}`,
    finalizedNum = 0x70n,
    finalizedHash = `0x${randHex(rng, 32)}`,
    chainIdHex = `0x${SEPOLIA.chainId.toString(16)}`,
    genesisHash = SEPOLIA.genesisHash,
    status = '0x1',
    contractAddress,
    codeHex = runtimeHex,
    allowlistHex = ALLOWLIST_EMPTY,
    txInput = creationInput,
    txFrom = deployer,
    txTo = null,
    receiptTo = null,
    badInitialAnchorHash = false,
    reorgAnchorOnSecond = false,
    reorgFinalizedOnRecheck = false,
    flipChainIdOnSecond = false,
  } = {}) {
    const derived = ETH_CREATE_VECTORS.get(nonce) ?? ETH_CREATE_VECTORS.get(0n);
    const addr = contractAddress === undefined ? (status === '0x0' ? null : derived) : contractAddress;
    let chainCalls = 0;
    let anchorCalls = 0;
    let finalizedCheckCalls = 0;
    const rpc = async (method, params = []) => {
      if (method === 'eth_chainId') {
        chainCalls++;
        return flipChainIdOnSecond && chainCalls > 1 ? '0x1' : chainIdHex;
      }
      if (method === 'eth_getBlockByNumber') {
        const blk = params[0];
        if (blk === '0x0') return { number: '0x0', hash: genesisHash };
        if (blk === 'finalized') return finalizedNum === null ? null : { number: `0x${finalizedNum.toString(16)}`, hash: finalizedHash };
        if (blk === `0x${blockNum.toString(16)}`) {
          anchorCalls++;
          const bad = badInitialAnchorHash || (reorgAnchorOnSecond && anchorCalls > 1);
          return { number: blk, hash: bad ? `0x${'ee'.repeat(32)}` : blockHash };
        }
        if (finalizedNum !== null && blk === `0x${finalizedNum.toString(16)}`) {
          finalizedCheckCalls++;
          return { number: blk, hash: reorgFinalizedOnRecheck && finalizedCheckCalls > 0 ? `0x${'dd'.repeat(32)}` : finalizedHash };
        }
        return null;
      }
      if (method === 'eth_getTransactionReceipt') {
        return {
          transactionHash: txHash,
          from: deployer,
          to: receiptTo,
          status,
          contractAddress: addr,
          blockNumber: `0x${blockNum.toString(16)}`,
          blockHash,
        };
      }
      if (method === 'eth_getTransactionByHash') {
        return {
          hash: txHash,
          from: txFrom,
          to: txTo,
          nonce: `0x${nonce.toString(16)}`,
          blockNumber: `0x${blockNum.toString(16)}`,
          blockHash,
          input: txInput,
        };
      }
      if (method === 'eth_getCode') return codeHex;
      if (method === 'eth_call') return allowlistHex;
      throw new Error(`unexpected ${method}`);
    };
    return { rpc, txHash, derived, blockNum, blockHash };
  }

  for (const [nonce, expectedAddr] of ETH_CREATE_VECTORS.entries()) {
    const f = makeDeployRpc({ nonce, contractAddress: expectedAddr });
    const proof = await inspectDeployment(f.rpc, f.txHash, SEPOLIA.genesisHash, creationInput);
    assert.equal(proof.address, expectedAddr, `${tag} nonce=${nonce}: matches independent Ethereum CREATE vector`);
    assert.equal(proof.runtimeKeccak, expectedRuntimeKeccak, `${tag} nonce=${nonce}: runtimeKeccak verified`);
    assert.equal(proof.allowlist, ALLOWLIST_EMPTY, `${tag} nonce=${nonce}: allowlist returned`);
    assert.equal(proof.finalizedBlock, 0x70n, `${tag} nonce=${nonce}: finalizedBlock verified`);
  }

  // Reverted deployment: Anvil null contractAddress & geth derived contractAddress both throw DEPLOY_REVERTED when code is empty!
  const revNull = makeDeployRpc({ status: '0x0', contractAddress: null, codeHex: '0x' });
  await assert.rejects(() => inspectDeployment(revNull.rpc, revNull.txHash, SEPOLIA.genesisHash), err => err instanceof RecordError && err.code === 'DEPLOY_REVERTED', `${tag}: reverted Anvil null contractAddress throws DEPLOY_REVERTED`);
  const revDerived = makeDeployRpc({ nonce: 3n, status: '0x0', contractAddress: ETH_CREATE_VECTORS.get(3n), codeHex: '0x' });
  await assert.rejects(() => inspectDeployment(revDerived.rpc, revDerived.txHash, SEPOLIA.genesisHash), err => err instanceof RecordError && err.code === 'DEPLOY_REVERTED', `${tag}: reverted geth derived contractAddress throws DEPLOY_REVERTED`);
  const revWithCode = makeDeployRpc({ status: '0x0', contractAddress: null, codeHex: runtimeHex });
  await assert.rejects(() => inspectDeployment(revWithCode.rpc, revWithCode.txHash, SEPOLIA.genesisHash), err => err instanceof RecordError && err.code === 'DEPLOYMENT_PROOF_INVALID', `${tag}: reverted tx with non-empty code throws DEPLOYMENT_PROOF_INVALID`);
  const revWrongAddr = makeDeployRpc({ status: '0x0', contractAddress: `0x${'22'.repeat(20)}`, codeHex: '0x' });
  await assert.rejects(() => inspectDeployment(revWrongAddr.rpc, revWrongAddr.txHash, SEPOLIA.genesisHash), err => err instanceof RecordError && err.code === 'DEPLOYMENT_PROOF_INVALID', `${tag}: reverted tx with wrong contractAddress throws DEPLOYMENT_PROOF_INVALID`);

  // Exhaustive inspectDeployment refusal matrix (including H4 txFrom & initial anchor hash checks)!
  for (const [label, opts, expCreation, expectedCode] of [
    ['wrong-chain', { chainIdHex: '0x1' }, undefined, 'WRONG_CHAIN'],
    ['wrong-genesis', { genesisHash: `0x${'ff'.repeat(32)}` }, undefined, 'WRONG_GENESIS'],
    ['bad-status', { status: '0x2' }, undefined, 'DEPLOYMENT_PROOF_INVALID'],
    ['zero-contract-addr', { contractAddress: ZERO_ADDR }, undefined, 'NOT_A_DEPLOYMENT'],
    ['null-contract-addr-ok', { contractAddress: null }, undefined, 'NOT_A_DEPLOYMENT'],
    ['receipt-to-nonnull', { receiptTo: deployer }, undefined, 'DEPLOYMENT_PROOF_INVALID'],
    ['tx-to-nonnull', { txTo: deployer }, undefined, 'DEPLOYMENT_PROOF_INVALID'],
    ['tx-from-mismatch', { txFrom: `0x${'44'.repeat(20)}` }, undefined, 'DEPLOYMENT_PROOF_INVALID'],
    ['initial-anchor-hash-mismatch', { badInitialAnchorHash: true }, undefined, 'DEPLOYMENT_PROOF_INVALID'],
    ['wrong-create-addr', { contractAddress: `0x${'99'.repeat(20)}` }, undefined, 'DEPLOYMENT_PROOF_INVALID'],
    ['nonce-ge-2p64', { nonce: 1n << 64n }, undefined, 'DEPLOYMENT_PROOF_INVALID'],
    ['creation-mismatch', {}, '0xdeadbeef', 'DEPLOYMENT_CREATION_MISMATCH'],
    ['no-code', { codeHex: '0x' }, undefined, 'NO_CODE'],
    ['reorg-anchor', { reorgAnchorOnSecond: true }, undefined, 'DEPLOYMENT_PROOF_INVALID'],
    ['reorg-finalized', { reorgFinalizedOnRecheck: true }, undefined, 'DEPLOYMENT_PROOF_INVALID'],
    ['chain-id-flip', { flipChainIdOnSecond: true }, undefined, 'DEPLOYMENT_PROOF_INVALID'],
  ]) {
    const f = makeDeployRpc(opts);
    await assert.rejects(
      () => inspectDeployment(f.rpc, f.txHash, SEPOLIA.genesisHash, expCreation),
      err => err instanceof RecordError && err.code === expectedCode,
      `${tag} inspect=${label}: throws ${expectedCode}`,
    );
  }
  await assert.rejects(() => inspectDeployment(async () => null, 'not-a-hash', SEPOLIA.genesisHash), err => err instanceof RecordError && err.code === 'TX_HASH_INVALID', `${tag}: bad txHash throws TX_HASH_INVALID`);
  await assert.rejects(
    () => inspectDeployment(async m => (m === 'eth_chainId' ? '0xaa36a7' : m === 'eth_getBlockByNumber' ? { hash: SEPOLIA.genesisHash } : null), `0x${randHex(rng, 32)}`, SEPOLIA.genesisHash),
    err => err instanceof RecordError && err.code === 'RECEIPT_MISSING',
    `${tag}: missing receipt throws RECEIPT_MISSING`,
  );

  // 3. clearRecordedAttempt, readRegistryDraft, recordedDeploymentIds, mergeRegistryDraft, and recordDeployment pre-build guards!
  await withTempDir('pbt-sep-rec-', async base => {
    const f = makeDeployRpc({ nonce: 2n, blockNum: 100n, finalizedNum: 110n });
    const record = makeDeploymentRecordObj({
      address: f.derived,
      runtimeKeccak: expectedRuntimeKeccak,
      artifactSha256: randHex(rng, 32),
      deployBlock: '100',
      deployBlockHash: f.blockHash,
      txHash: f.txHash,
      deployer,
    });
    const pendingPath = join(base, PENDING_FILE);

    // H5a: Record-vs-proof mismatch matrix preserves pendingPath and returns false!
    const validKnownPending = { tx: f.txHash, address: f.derived, chainId: record.chainId, from: deployer, nonce: '2' };
    for (const [label, badRecord] of [
      ['contractAddress', { ...record, contractAddress: `0x${'55'.repeat(20)}` }],
      ['deployer', { ...record, deployer: `0x${'66'.repeat(20)}` }],
      ['deployBlockHash', { ...record, deployBlockHash: `0x${'77'.repeat(32)}` }],
      ['deployBlock', { ...record, deployBlock: '101' }],
      ['runtime', { ...record, codeDigest: { ...record.codeDigest, runtime: '0'.repeat(64) } }],
    ]) {
      await writeFile(pendingPath, JSON.stringify(validKnownPending));
      assert.equal(await clearRecordedAttempt({ pendingPath, txHash: f.txHash, record: badRecord, rpc: f.rpc }), false, `${tag} clearRecMismatch=${label}: returns false`);
      assert.equal(JSON.parse(await readFile(pendingPath, 'utf8')).tx, f.txHash, `${tag} clearRecMismatch=${label}: pendingPath preserved`);
    }

    // H5b: Known pending field mismatch matrix preserves pendingPath and returns false!
    for (const [label, badPending] of [
      ['address', { ...validKnownPending, address: `0x${'55'.repeat(20)}` }],
      ['chainId', { ...validKnownPending, chainId: '1' }],
      ['from', { ...validKnownPending, from: `0x${'66'.repeat(20)}` }],
      ['nonce', { ...validKnownPending, nonce: '9' }],
    ]) {
      await writeFile(pendingPath, JSON.stringify(badPending));
      assert.equal(await clearRecordedAttempt({ pendingPath, txHash: f.txHash, record, rpc: f.rpc }), false, `${tag} clearKnownMismatch=${label}: returns false`);
      assert.equal(JSON.parse(await readFile(pendingPath, 'utf8')).tx, f.txHash, `${tag} clearKnownMismatch=${label}: pendingPath preserved`);
    }

    // Known attempt clears pre-finality!
    const fPreFin = makeDeployRpc({ nonce: 2n, txHash: f.txHash, blockNum: 100n, blockHash: f.blockHash, finalizedNum: 90n });
    await writeFile(pendingPath, JSON.stringify(validKnownPending));
    assert.equal(await clearRecordedAttempt({ pendingPath, txHash: f.txHash, record, rpc: fPreFin.rpc }), true, `${tag}: known attempt clears pre-finality`);

    // H5c: Unknown attempt (`broadcast-unknown`, tx: null) mismatch matrix preserves pendingPath even after finality!
    const unknownPending = { format: 'p2p-offramp/deployment-attempt/v1', state: 'broadcast-unknown', tx: null, chainId: record.chainId, from: deployer, nonce: '2' };
    for (const [label, badUnknown] of [
      ['chainId', { ...unknownPending, chainId: '1' }],
      ['from', { ...unknownPending, from: `0x${'66'.repeat(20)}` }],
      ['nonce', { ...unknownPending, nonce: '9' }],
    ]) {
      await writeFile(pendingPath, JSON.stringify(badUnknown));
      assert.equal(await clearRecordedAttempt({ pendingPath, txHash: f.txHash, record, rpc: f.rpc }), false, `${tag} clearUnknownMismatch=${label}: returns false`);
      assert.equal(JSON.parse(await readFile(pendingPath, 'utf8')).state, 'broadcast-unknown', `${tag} clearUnknownMismatch=${label}: pendingPath preserved`);
    }

    // Unknown attempt REFUSES pre-finality, CLEARS once finalized!
    await writeFile(pendingPath, JSON.stringify(unknownPending));
    assert.equal(await clearRecordedAttempt({ pendingPath, txHash: f.txHash, record, rpc: fPreFin.rpc }), false, `${tag}: unknown attempt preserved before finality`);
    assert.equal(await clearRecordedAttempt({ pendingPath, txHash: f.txHash, record, rpc: f.rpc }), true, `${tag}: unknown attempt cleared after finalized inclusion`);

    // Concurrent replacement of pending file during RPC read -> preserved (returns false)!
    await writeFile(pendingPath, JSON.stringify({ tx: f.txHash }));
    let swapped = false;
    const swappingRpc = async (m, p) => {
      if (!swapped && m === 'eth_getCode') {
        swapped = true;
        await writeFile(pendingPath, JSON.stringify({ tx: `0x${'ab'.repeat(32)}` }));
      }
      return f.rpc(m, p);
    };
    assert.equal(await clearRecordedAttempt({ pendingPath, txHash: f.txHash, record, rpc: swappingRpc }), false, `${tag}: concurrently replaced pending file is NOT removed`);
    assert.equal(JSON.parse(await readFile(pendingPath, 'utf8')).tx, `0x${'ab'.repeat(32)}`, `${tag}: replacement pending file kept intact`);

    // readRegistryDraft & recordedDeploymentIds & mergeRegistryDraft!
    const regPath = join(base, 'sepolia.registry.json');
    assert.equal(await readRegistryDraft(regPath), null, `${tag}: missing registry draft returns null`);
    assert.equal((await recordedDeploymentIds(regPath)).size, 0, `${tag}: missing draft yields empty id Set`);
    await writeFile(regPath, '{not-valid');
    await assert.rejects(() => readRegistryDraft(regPath), err => err instanceof RecordError && err.code === 'REGISTRY_INVALID', `${tag}: invalid registry draft throws REGISTRY_INVALID`);

    const net = {
      id: 'sepolia',
      chain: 'evm',
      chainIdentity: SEPOLIA.chainId.toString(),
      genesisHash: SEPOLIA.genesisHash,
      endpoints: [{ id: 'sepolia-public', url: 'https://rpc.sepolia.example/' }],
      finality: { kind: 'evm-finalized-tag' },
      assets: [{ id: 'native', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' }],
      environment: 'testnet',
    };
    const depA = { id: 'escrow-sepolia-v1', address: `0x${randHex(rng, 20)}`, protocolVersion: 1, artifactSha256: randHex(rng, 32), runtime: { kind: 'evm-code', keccak256: randHex(rng, 32), upgradeable: false }, supportedAssetIds: ['native'] };
    const depB = { id: 'escrow-sepolia-v2', address: `0x${randHex(rng, 20)}`, protocolVersion: 1, artifactSha256: randHex(rng, 32), runtime: { kind: 'evm-code', keccak256: randHex(rng, 32), upgradeable: false }, supportedAssetIds: ['native'] };
    const d1 = mergeRegistryDraft(null, net, depA);
    assert.equal(d1.releaseId, `sepolia-testnet-${depA.address.slice(2, 10)}`, `${tag}: mergeRegistryDraft sets releaseId from newest deployment`);
    const d1Re = mergeRegistryDraft(d1, net, depA);
    assert.equal(d1Re.networks[0].deployments.length, 1, `${tag}: re-recording identical deployment is idempotent`);
    const d2 = mergeRegistryDraft(d1, net, depB);
    assert.deepEqual(d2.networks[0].deployments.map(d => d.id), ['escrow-sepolia-v1', 'escrow-sepolia-v2'], `${tag}: second deployment appended preserving first`);
    await writeFile(regPath, JSON.stringify(d2, null, 2) + '\n');
    assert.deepEqual([...(await recordedDeploymentIds(regPath))], ['escrow-sepolia-v1', 'escrow-sepolia-v2'], `${tag}: recordedDeploymentIds extracts all draft ids`);

    // mergeRegistryDraft refusals: draft & signed ledger rebinding, address reuse, network mismatch!
    assert.throws(() => mergeRegistryDraft(d1, net, { ...depA, address: depB.address }), err => err instanceof RecordError && err.code === 'DEPLOYMENT_ID_REBOUND', `${tag}: draft id rebound throws DEPLOYMENT_ID_REBOUND`);
    assert.throws(() => mergeRegistryDraft(d1, net, { ...depB, address: depA.address }), err => err instanceof RecordError && err.code === 'DEPLOYMENT_ADDRESS_REUSED', `${tag}: draft address reuse throws DEPLOYMENT_ADDRESS_REUSED`);
    const signedLedgerEntries = [{ networkId: 'sepolia', id: depA.id, address: depA.address, runtimeKeccak: depA.runtime.keccak256, artifactSha256: depA.artifactSha256 }];
    assert.throws(() => mergeRegistryDraft(null, net, { ...depA, artifactSha256: randHex(rng, 32) }, signedLedgerEntries), err => err instanceof RecordError && err.code === 'DEPLOYMENT_ID_REBOUND', `${tag}: signed ledger id rebound refused`);
    assert.throws(() => mergeRegistryDraft(null, net, { ...depB, address: depA.address }, signedLedgerEntries), err => err instanceof RecordError && err.code === 'DEPLOYMENT_ADDRESS_REUSED', `${tag}: signed ledger address reuse refused`);
    assert.throws(() => mergeRegistryDraft(d1, { ...net, genesisHash: `0x${'ee'.repeat(32)}` }, depB), err => err instanceof RecordError && err.code === 'REGISTRY_NETWORK_MISMATCH', `${tag}: network mismatch refused`);

    // recordDeployment pre-build input, pending-marker, and checkCleanSource(root) guards (H6, zero forge execution!).
    const outDir = join(base, 'out');
    await mkdir(outDir, { recursive: true });
    await writeFile(join(outDir, PENDING_FILE), JSON.stringify({ tx: f.txHash, deploymentId: 'escrow-sepolia-v1' }));
    const privRpc = `https://priv.example/v2/secretToken${randHex(rng, 8)}`;
    for (const [label, opts, expectedCode] of [
      ['bad-endpoint', { publicEndpoint: 'http://bad.example/', deploymentId: 'escrow-sepolia-v1', txHash: f.txHash, rpcUrl: privRpc, outDir }, 'PUBLIC_ENDPOINT_INVALID'],
      ['bad-dep-id', { publicEndpoint: 'https://rpc.sepolia.example/', deploymentId: '../bad', txHash: f.txHash, rpcUrl: privRpc, outDir }, 'DEPLOYMENT_ID_INVALID'],
      ['pending-dep-mismatch', { publicEndpoint: 'https://rpc.sepolia.example/', deploymentId: 'escrow-sepolia-v2', txHash: f.txHash, rpcUrl: privRpc, outDir }, 'DEPLOYMENT_ID_MISMATCH'],
      ['leaked-private-rpc', { publicEndpoint: privRpc, deploymentId: 'escrow-sepolia-v1', txHash: f.txHash, rpcUrl: privRpc, outDir }, 'PUBLIC_ENDPOINT_IS_PRIVATE_RPC'],
      ['bad-tx-hash', { publicEndpoint: 'https://rpc.sepolia.example/', deploymentId: 'escrow-sepolia-v1', txHash: '0x123', rpcUrl: privRpc, outDir }, 'TX_HASH_INVALID'],
      ['bad-deployer', { publicEndpoint: 'https://rpc.sepolia.example/', deploymentId: 'escrow-sepolia-v1', txHash: f.txHash, expectedDeployer: '0xbad', rpcUrl: privRpc, outDir }, 'DEPLOYER_INVALID'],
    ]) {
      await assert.rejects(() => recordDeployment(opts), err => err instanceof RecordError && err.code === expectedCode, `${tag} preBuild=${label}: throws ${expectedCode}`);
    }

    // H6: recordDeployment enforces checkCleanSource(root) before inspectToolchain(env)!
    const dirtyRepo = join(base, 'dirty-rec-repo');
    await mkdir(join(dirtyRepo, 'contracts/evm'), { recursive: true });
    gitRun(dirtyRepo, ['init', '-b', 'main']);
    await writeFile(join(dirtyRepo, 'contracts/evm/Basic.sol'), '// clean\n');
    gitRun(dirtyRepo, ['add', '-A']);
    gitRun(dirtyRepo, ['commit', '-m', 'init']);
    await writeFile(join(dirtyRepo, 'contracts/evm/dirty.sol'), '// dirty\n');
    await assert.rejects(
      () => recordDeployment({
        publicEndpoint: 'https://rpc.sepolia.example/',
        deploymentId: 'escrow-sepolia-v1',
        txHash: f.txHash,
        rpcUrl: privRpc,
        outDir,
        root: dirtyRepo,
      }),
      err => err instanceof KitError && err.code === 'DIRTY_SOURCE',
      `${tag}: recordDeployment enforces checkCleanSource(root) pre-toolchain`,
    );

    // M5b: record-deployment.mjs CLI repeated option exits 1 with OPTION_REPEATED!
    const cliRec = resolve(ROOT, 'scripts/sepolia/record-deployment.mjs');
    const cRepRec = spawnSync(process.execPath, ['--import', resolve(ROOT, 'scripts/test-support/register-tsx.mjs'), cliRec, '--tx', '0x1', '--tx', '0x2'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.equal(cRepRec.status, 1, `${tag}: record-deployment CLI exits 1 on repeated option`);
    assert.deepEqual(JSON.parse(cRepRec.stderr), { ok: false, code: 'OPTION_REPEATED' }, `${tag}: record-deployment CLI outputs OPTION_REPEATED`);
  });
});

// ============================================================================
// TEST 5: scripts/sepolia/send.mjs
// ============================================================================
test('PBT: sepolia/send.mjs sellerKeyEnv, recordedTransactions, clearForgeCache & sendAsSeller pre-Forge guards', async () => {
  const seed = 0x10750001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=sepolia-send`;

  const keyA = randHex(rng, 32);
  const keyB = randHex(rng, 32);
  assert.equal(sellerKeyEnv({ SEPOLIA_SELLER_PRIVATE_KEY: keyA.toUpperCase(), SEPOLIA_DEPLOYER_PRIVATE_KEY: keyB }), `0x${keyA}`, `${tag}: sellerKeyEnv prefers SEPOLIA_SELLER_PRIVATE_KEY`);
  assert.equal(sellerKeyEnv({ SEPOLIA_DEPLOYER_PRIVATE_KEY: `0x${keyB}` }), `0x${keyB}`, `${tag}: sellerKeyEnv falls back to SEPOLIA_DEPLOYER_PRIVATE_KEY`);
  for (const badEnv of [{}, { SEPOLIA_SELLER_PRIVATE_KEY: '0xshort' }]) {
    assert.throws(() => sellerKeyEnv(badEnv), err => err instanceof SendError && err.code === 'SELLER_KEY_MISSING', `${tag}: invalid/missing key throws SendError(SELLER_KEY_MISSING)`);
  }

  await withTempDir('pbt-sep-send-', async base => {
    assert.deepEqual(await recordedTransactions(base, 'SendCall.s.sol'), [], `${tag}: missing run-latest.json returns []`);
    const runFile = join(base, 'SendCall.s.sol', SEPOLIA.chainId.toString(), 'run-latest.json');
    await mkdir(dirname(runFile), { recursive: true });
    const fakeTx = { hash: `0x${randHex(rng, 32)}`, transaction: { from: `0x${randHex(rng, 20)}` } };
    await writeFile(runFile, JSON.stringify({ transactions: [fakeTx] }));
    assert.deepEqual(await recordedTransactions(base, 'SendCall.s.sol'), [fakeTx], `${tag}: valid run-latest.json returns transactions array`);
    await writeFile(runFile, JSON.stringify({ transactions: 'not-array' }));
    await assert.rejects(() => recordedTransactions(base, 'SendCall.s.sol'), err => err instanceof SendError && err.code === 'BROADCAST_UNREADABLE', `${tag}: non-array transactions throws BROADCAST_UNREADABLE`);

    // clearForgeCache on a synthetic nonexistent script resolves cleanly without mutating real files.
    await assert.doesNotReject(() => clearForgeCache('__pbt_nonexistent_send_script__.s.sol'), `${tag}: clearForgeCache handles missing cache dir`);

    // sendAsSeller pre-Forge guards: SIMULATION_REVERTED, non-3 RPC error passthrough, GAS_LIMIT_UNREASONABLE, exact max boundary reaching verifiedForgePath!
    const call = { to: `0x${randHex(rng, 20)}`, data: '0x12345678', value: '0' };
    const seller = `0x${randHex(rng, 20)}`;
    const emptyEnv = { PATH: join(base, 'empty-bin'), SEPOLIA_SELLER_PRIVATE_KEY: `0x${keyA}` };
    await assert.rejects(
      () => sendAsSeller({ env: emptyEnv, rpc: async () => { throw new RpcError('RPC_ERROR_3'); }, call, seller }),
      err => err instanceof SendError && err.code === 'SIMULATION_REVERTED',
      `${tag}: RPC_ERROR_3 on eth_estimateGas maps to SIMULATION_REVERTED`,
    );
    await assert.rejects(
      () => sendAsSeller({ env: emptyEnv, rpc: async () => { throw new RpcError('RPC_HTTP_500'); }, call, seller }),
      err => err instanceof RpcError && err.code === 'RPC_HTTP_500',
      `${tag}: non-3 RPC error propagates untouched`,
    );
    // estimate = 1_658_334 -> 1_658_334 + 331_666 + 10_000 = 2_000_000 (passes gas check, hits TOOLCHAIN_MISSING);
    // estimate = 1_658_335 -> 1_658_335 + 331_667 + 10_000 = 2_000_002 > 2_000_000 (throws GAS_LIMIT_UNREASONABLE)!
    await assert.rejects(
      () => sendAsSeller({ env: emptyEnv, rpc: async () => '0x' + (1_658_335n).toString(16), call, seller }),
      err => err instanceof SendError && err.code === 'GAS_LIMIT_UNREASONABLE',
      `${tag}: gas > 2_000_000n throws GAS_LIMIT_UNREASONABLE`,
    );
    await assert.rejects(
      () => sendAsSeller({ env: emptyEnv, rpc: async () => '0x' + (1_658_334n).toString(16), call, seller }),
      err => err instanceof KitError && err.code === 'TOOLCHAIN_MISSING',
      `${tag}: gas === 2_000_000n passes gas check and reaches verifiedForgePath`,
    );
  });
});

// ============================================================================
// TEST 6: scripts/sepolia/trade.mjs
// ============================================================================
test('PBT: sepolia/trade.mjs locks, state paths, pre-send guards, offline negotiation/expiry, resume tamper & settled reconciliation', async () => {
  const seed = 0x10760001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=sepolia-trade`;

  assert.equal(TRADE_NETWORK_ID, 'sepolia', `${tag}: NETWORK_ID is sepolia`);

  // 1. tradeStatePath & acquireStateLock invariants.
  await withTempDir('pbt-sep-trade-', async base => {
    const root = join(base, 'repo');
    assert.equal(tradeStatePath(root, 'run-01'), resolve(root, 'docs/deployments/sepolia/trades/run-01.json'), `${tag}: valid run id resolves under trades dir`);
    assert.equal(tradeStatePath(root, 'a'.repeat(64)).endsWith(`${'a'.repeat(64)}.json`), true, `${tag}: 64-char run id accepted`);
    for (const badRun of ['', '-bad', 'Upper', '../escape', 'a/b', 'a'.repeat(65), null]) {
      assert.throws(() => tradeStatePath(root, badRun), err => err instanceof TradeError && err.code === 'RUN_ID_INVALID', `${tag} run=${String(badRun)}: RUN_ID_INVALID`);
    }

    const stateFile = join(base, 'state-lock-test.json');
    const lock1 = await acquireStateLock(stateFile);
    await assert.rejects(() => acquireStateLock(stateFile), err => err instanceof TradeError && err.code === 'STATE_LOCKED' && err.lockPath === `${stateFile}.lock`, `${tag}: concurrent lock throws STATE_LOCKED`);
    // Replacing lock token externally prevents lock1.release() from deleting the replacement lock!
    const replacement = JSON.stringify({ pid: 999999, startedAt: '2027-01-01T00:00:00Z', token: 'other-owner-token' });
    await writeFile(lock1.lockPath, replacement);
    await lock1.release();
    assert.equal(await readFile(lock1.lockPath, 'utf8'), replacement, `${tag}: release() preserves lock replaced by another token`);
    await rm(lock1.lockPath);
    const lock2 = await acquireStateLock(stateFile);
    await lock2.release();
    await assert.rejects(() => stat(lock2.lockPath), err => err && err.code === 'ENOENT', `${tag}: release() removes own lock file`);

    // 2. Setup signed Sepolia release fixture + deterministic seller & buyer keys!
    const k1 = keygen();
    const sellerKeyHex = randHex(rng, 32);
    const buyerKeyHex = randHex(rng, 32);
    const sellerAddr = `0x${keccakHex(secp256k1.getPublicKey(hexToBytes(sellerKeyHex), false).subarray(1)).slice(24)}`;
    const buyerAddr = `0x${keccakHex(secp256k1.getPublicKey(hexToBytes(buyerKeyHex), false).subarray(1)).slice(24)}`;
    const escrowAddr = `0x${randHex(rng, 20)}`;
    const runtimeBytesHex = `0x6080604052${randHex(rng, 16)}`;
    const runtimeKeccak = keccakHex(hexToBytes(runtimeBytesHex));
    const artifactSha = randHex(rng, 32);
    const depId = 'escrow-sepolia-v1';
    const dep1 = { id: depId, address: escrowAddr, protocolVersion: 1, artifactSha256: artifactSha, runtime: { kind: 'evm-code', keccak256: runtimeKeccak, upgradeable: false }, supportedAssetIds: ['native'] };
    const rec1 = makeDeploymentRecordObj({ address: escrowAddr, runtimeKeccak, artifactSha256: artifactSha, deployBlock: '100', deployBlockHash: `0x${randHex(rng, 32)}`, txHash: `0x${randHex(rng, 32)}`, deployer: sellerAddr });
    const regV1 = makeSepoliaRegistryObj({ deployments: [dep1] });
    await seedSepoliaWorkspace(root, { registryObj: regV1, records: [rec1], pubKeyObj: { keyId: k1.keyId, publicKey: k1.publicKey } });
    const signed = await signRelease({ privateJwk: k1.privateJwk, sequence: 1, days: 30, now: FIXED_NOW, root, sourceCommit: 'a'.repeat(40) });
    await writeSignedRelease(root, signed);

    // Pre-lock guards create NO lock file!
    const badStatePath = join(base, 'never-locked.json');
    await assert.rejects(() => runTrades({ root, run: 'Bad_Run', statePath: badStatePath, deploymentId: depId }), err => err instanceof TradeError && err.code === 'RUN_ID_INVALID', `${tag}: invalid run refused pre-lock`);
    await assert.rejects(() => runTrades({ root, run: 'ok-run', statePath: badStatePath, deploymentId: '../bad' }), err => err instanceof TradeError && err.code === 'DEPLOYMENT_ID_INVALID', `${tag}: invalid deploymentId refused pre-lock`);
    await assert.rejects(() => stat(`${badStatePath}.lock`), err => err && err.code === 'ENOENT', `${tag}: pre-lock refusal leaves no lock file`);

    // Helper for deterministic mocked JSON-RPC server over globalThis.fetch!
    const tradeIdOfSel = `0x${selectorOf(FUNCTION_SIGNATURES.tradeIdOf)}`;
    const getTradeSel = `0x${selectorOf(FUNCTION_SIGNATURES.getTrade)}`;
    const fundNativeSel = `0x${selectorOf(FUNCTION_SIGNATURES.fundNative)}`;
    const releaseSel = `0x${selectorOf(FUNCTION_SIGNATURES.release)}`;
    const refundSel = `0x${selectorOf(FUNCTION_SIGNATURES.refund)}`;
    const invalidStateRevert = `0x${selectorOf(ERROR_SIGNATURES.InvalidState)}${'0'.repeat(128)}`;
    const incorrectDepositRevert = `0x${selectorOf(ERROR_SIGNATURES.IncorrectDeposit)}${'0'.repeat(128)}`;
    const tradeIdUsedRevert = `0x${selectorOf(ERROR_SIGNATURES.TradeIdUsed)}${'0'.repeat(64)}`;
    const sellerNonceUsedRevert = `0x${selectorOf(ERROR_SIGNATURES.SellerNonceUsed)}${'0'.repeat(128)}`;
    const deadlineNotReachedRevert = `0x${selectorOf(ERROR_SIGNATURES.DeadlineNotReached)}${'0'.repeat(64)}`;
    const deadlinePassedRevert = `0x${selectorOf(ERROR_SIGNATURES.DeadlinePassed)}${'0'.repeat(64)}`;
    const baseEnv = {
      SEPOLIA_RPC_URL: 'http://127.0.0.1:8545',
      SEPOLIA_SELLER_PRIVATE_KEY: `0x${sellerKeyHex}`,
      SEPOLIA_BUYER_PRIVATE_KEY: `0x${buyerKeyHex}`,
    };

    const makeTradeMock = ({
      chainIdHex = `0x${SEPOLIA.chainId.toString(16)}`,
      genesisHash = SEPOLIA.genesisHash,
      codeHex = runtimeBytesHex,
      blockNum = 120n,
      blockTime = FIXED_NOW + 100,
      blockHash = `0x${'cc'.repeat(32)}`,
      finalizedNum = 130n,
      tradesById = new Map(),
      receipts = new Map(),
      balances = new Map(),
      blockTxs = new Map(),
      blockHashesByNum = new Map(),
      reorgRecheckHash = null,
      logChunkCalls = [],
      customEthCall = null,
    } = {}) => {
      const ctx = {
        blockNum,
        blockTime,
        blockHash,
        finalizedNum,
        tradesById,
        receipts,
        balances,
        blockTxs,
        blockHashesByNum,
        reorgRecheckHash,
        logChunkCalls,
      };
      const fetchFn = makeJsonRpcFetch(req => {
        const m = req.method;
        const p = req.params ?? [];
        if (m === 'eth_chainId') return chainIdHex;
        if (m === 'eth_getCode') return codeHex;
        if (m === 'eth_estimateGas') return '0x5208';
        if (m === 'eth_getBlockByNumber') {
          if (p[0] === '0x0') return { number: '0x0', hash: genesisHash, timestamp: '0x0' };
          if (p[0] === 'finalized') return { number: `0x${ctx.finalizedNum.toString(16)}`, hash: `0x${'dd'.repeat(32)}`, timestamp: `0x${ctx.blockTime.toString(16)}` };
          const isLatest = p[0] === 'latest';
          const num = isLatest ? ctx.blockNum : BigInt(p[0]);
          const txs = ctx.blockTxs.get(num.toString()) ?? [];
          let hash = ctx.blockHashesByNum.get(num.toString()) ?? ctx.blockHash;
          if (!isLatest && ctx.reorgRecheckHash && num === ctx.blockNum) hash = ctx.reorgRecheckHash;
          return { number: `0x${num.toString(16)}`, hash, timestamp: `0x${ctx.blockTime.toString(16)}`, transactions: txs };
        }
        if (m === 'eth_getLogs') {
          const tid = p[0]?.topics?.[1]?.slice(2);
          const fromB = BigInt(p[0].fromBlock);
          const toB = BigInt(p[0].toBlock);
          ctx.logChunkCalls.push({ tid, fromB, toB });
          const logs = ctx.tradesById.get(tid)?.logs ?? [];
          return logs.filter(l => {
            const bn = BigInt(l.blockNumber);
            return bn >= fromB && bn <= toB;
          });
        }
        if (m === 'eth_call') {
          if (customEthCall) {
            const override = customEthCall(p, ctx);
            if (override !== undefined) return override;
          }
          const data = p[0]?.data ?? '';
          if (data.startsWith(tradeIdOfSel)) return `0x${'0'.repeat(64)}`;
          if (data.startsWith(getTradeSel)) {
            const tid = data.slice(10, 74);
            const entry = ctx.tradesById.get(tid);
            if (!entry) return encodeGetTradeReturn({ seller: ZERO_ADDR, deadline: 0n, stateIndex: 0, buyer: ZERO_ADDR, token: ZERO_ADDR, amount: 0n });
            return entry.getTradeReturn;
          }
          if (data.startsWith(releaseSel) || data.startsWith(refundSel)) {
            return { error: { code: 3, message: 'execution reverted', data: invalidStateRevert } };
          }
        }
        if (m === 'eth_getTransactionReceipt') return ctx.receipts.get(p[0]) ?? null;
        if (m === 'eth_getBalance') {
          const key = `${p[0].toLowerCase()}@${BigInt(p[1]).toString()}`;
          return `0x${(ctx.balances.get(key) ?? 0n).toString(16)}`;
        }
        return '0x0';
      });
      return { ctx, fetchFn };
    };

    const tradeClock = () => FIXED_NOW + 100;

    // 2a. Pre-state validation guards: WRONG_CHAIN, WRONG_GENESIS, REGISTRY_NOT_VERIFIED_KEY_UNTRUSTED, ESCROW_CODE_MISMATCH, LOG_CHUNK_INVALID, SELLER_KEY_MISSING, BUYER_KEY_MISSING, BUYER_EQUALS_SELLER!
    for (const [label, mockPatch, runPatch, expectedCode] of [
      ['wrong-chain', { chainIdHex: '0x1' }, {}, 'WRONG_CHAIN'],
      ['wrong-genesis', { genesisHash: `0x${'ee'.repeat(32)}` }, {}, 'WRONG_GENESIS'],
      ['untrusted-registry', {}, { pinnedKeyId: '0'.repeat(64) }, 'REGISTRY_NOT_VERIFIED_KEY_UNTRUSTED'],
      ['escrow-code-mismatch', { codeHex: '0x6000' }, {}, 'ESCROW_CODE_MISMATCH'],
      ['log-chunk-0', {}, { logChunk: 0 }, 'LOG_CHUNK_INVALID'],
      ['missing-seller-key', {}, { env: { ...baseEnv, SEPOLIA_SELLER_PRIVATE_KEY: '' } }, 'SELLER_KEY_MISSING'],
      ['missing-buyer-key', {}, { env: { ...baseEnv, SEPOLIA_BUYER_PRIVATE_KEY: '' } }, 'BUYER_KEY_MISSING'],
      ['buyer-equals-seller', {}, { env: { ...baseEnv, SEPOLIA_BUYER_PRIVATE_KEY: baseEnv.SEPOLIA_SELLER_PRIVATE_KEY } }, 'BUYER_EQUALS_SELLER'],
    ]) {
      const m = makeTradeMock(mockPatch);
      await withMockFetch(m.fetchFn, async () => {
        await assert.rejects(
          () => runTrades({
            env: baseEnv,
            root,
            run: `guard-${label}`,
            statePath: join(base, `guard-${label}.json`),
            deploymentId: depId,
            nowSeconds: tradeClock,
            pinnedKeyId: k1.keyId,
            ...runPatch,
          }),
          err => (err instanceof TradeError || err instanceof SendError) && err.code === expectedCode,
          `${tag} tradeGuard=${label}: throws ${expectedCode}`,
        );
      });
    }

    // 2b. Full offline negotiation -> beforeFund advances chain time past acceptBefore -> both trades cleanly become expired-unfunded!
    const expStatePath = join(base, 'expired-run.json');
    const expMock = makeTradeMock({ blockNum: 120n, blockTime: FIXED_NOW + 100 });
    const decodeTradeIdFromCalldata = calldata => {
      const buf = hexToBytes(calldata.slice(10)); // skip 4-byte selector
      const baseOff = Number(BigInt(`0x${Buffer.from(buf.subarray(0, 32)).toString('hex')}`));
      const readWord = i => Buffer.from(buf.subarray(baseOff + i * 32, baseOff + (i + 1) * 32));
      const readStr = wordIdx => {
        const rel = Number(BigInt(`0x${readWord(wordIdx).toString('hex')}`));
        const len = Number(BigInt(`0x${Buffer.from(buf.subarray(baseOff + rel, baseOff + rel + 32)).toString('hex')}`));
        return new TextDecoder().decode(buf.subarray(baseOff + rel + 32, baseOff + rel + 32 + len));
      };
      const terms = {
        orderId: readWord(0).toString('hex'),
        revision: BigInt(`0x${readWord(1).toString('hex')}`).toString(),
        networkId: readStr(2),
        deploymentId: readStr(3),
        seller: `0x${readWord(4).subarray(12).toString('hex')}`,
        buyer: `0x${readWord(5).subarray(12).toString('hex')}`,
        assetKind: BigInt(`0x${readWord(6).toString('hex')}`) === 0n ? 'native' : 'erc20',
        asset: `0x${readWord(7).subarray(12).toString('hex')}`,
        amountBaseUnits: BigInt(`0x${readWord(8).toString('hex')}`).toString(),
        privateAgreementHash: readWord(9).toString('hex'),
        capabilitiesHash: readWord(10).toString('hex'),
        sellerNonce: readWord(11).toString('hex'),
        acceptBeforeSeconds: BigInt(`0x${readWord(12).toString('hex')}`).toString(),
        escrowExpirySeconds: BigInt(`0x${readWord(13).toString('hex')}`).toString(),
      };
      return evmTermsHash({ chainId: SEPOLIA.chainId.toString(), verifyingContract: escrowAddr }, terms);
    };

    const makeDynamicFetch = baseMock => makeJsonRpcFetch(req => {
      if (req.method === 'eth_call' && (req.params?.[0]?.data ?? '').startsWith(tradeIdOfSel)) {
        return `0x${decodeTradeIdFromCalldata(req.params[0].data)}`;
      }
      return baseMock.fetchFn(null, { body: JSON.stringify(req) }).then(r => ({ __rawResponse: r }));
    });

    const expResult = await withMockFetch(makeDynamicFetch(expMock), () =>
      runTrades({
        env: baseEnv,
        root,
        run: 'exp-run',
        statePath: expStatePath,
        deploymentId: depId,
        nowSeconds: tradeClock,
        pinnedKeyId: k1.keyId,
        beforeFund: async () => {
          expMock.ctx.blockNum += 1n;
          expMock.ctx.blockTime += 1000; // past acceptBeforeSeconds (now + 900) for each trade
        },
      }),
    );
    assert.deepEqual(expResult.state.trades.map(t => t.status), ['expired-unfunded', 'expired-unfunded'], `${tag}: both negotiated trades expire cleanly when chain clock passes acceptBefore`);
    assert.equal(expResult.state.registryTrust.verified, true, `${tag}: signed registry trust verified`);

    // L2: requireSignedRegistry: false works against an unsigned draft workspace and records verified=false!
    const unsignedRoot = join(base, 'unsigned-repo');
    await seedSepoliaWorkspace(unsignedRoot, { registryObj: regV1, records: [rec1] });
    const unsignedMock = makeTradeMock({ blockNum: 120n, blockTime: FIXED_NOW + 100 });
    const unsignedRes = await withMockFetch(makeDynamicFetch(unsignedMock), () =>
      runTrades({
        env: baseEnv,
        root: unsignedRoot,
        run: 'unsigned-run',
        statePath: join(base, 'unsigned-run.json'),
        deploymentId: depId,
        requireSignedRegistry: false,
        nowSeconds: tradeClock,
        beforeFund: async () => {
          unsignedMock.ctx.blockNum += 1n;
          unsignedMock.ctx.blockTime += 1000;
        },
      }),
    );
    assert.equal(unsignedRes.state.registryTrust.verified, false, `${tag}: requireSignedRegistry=false marks registryTrust.verified=false`);

    // 2c. Resume tamper refusal matrix (`STATE_MISMATCH`, C2) + attempt-history guard (`BROADCAST_RECONCILIATION_REQUIRED`, C4a)!
    const savedExpState = JSON.parse(await readFile(expStatePath, 'utf8'));
    for (const [label, mutator] of [
      ['wrong-escrow', s => { s.escrow = ZERO_ADDR; }],
      ['wrong-deploymentId', s => { s.deploymentId = 'escrow-sepolia-v2'; }],
      ['wrong-amountWei', s => { s.amountWei = '999'; }],
      ['duplicate-trade-label', s => { s.trades[1].label = 'release'; }],
      ['tampered-buyer-sig', s => { s.trades[0].acceptance.buyer = '00'.repeat(65); }],
      ['tampered-seller-sig', s => { s.trades[0].acceptance.seller = '00'.repeat(65); }],
      ['tampered-terms-seller', s => { s.trades[0].terms.seller = ZERO_ADDR; }],
      ['tampered-terms-buyer', s => { s.trades[0].terms.buyer = ZERO_ADDR; }],
      ['tampered-terms-deploymentId', s => { s.trades[0].terms.deploymentId = 'escrow-sepolia-v2'; }],
      ['tampered-tradeId', s => { s.trades[0].tradeId = 'ff'.repeat(32); }],
      ['tampered-privateAgreement', s => { s.trades[0].privateAgreement.fiatMinorUnits = '999'; }],
    ]) {
      const tampered = structuredClone(savedExpState);
      mutator(tampered);
      const badPath = join(base, `tamper-${label}.json`);
      await writeFile(badPath, JSON.stringify(tampered));
      await withMockFetch(makeDynamicFetch(expMock), async () => {
        await assert.rejects(
          () => runTrades({ env: baseEnv, root, run: 'exp-run', statePath: badPath, deploymentId: depId, nowSeconds: tradeClock, pinnedKeyId: k1.keyId }),
          err => err instanceof TradeError && err.code === 'STATE_MISMATCH',
          `${tag} resumeTamper=${label}: throws STATE_MISMATCH`,
        );
      });
    }

    // Absent trade with recorded attempt, unknown attempt kind, array attempts, non-array failedSends, or unaccounted legacy lastError -> BROADCAST_RECONCILIATION_REQUIRED!
    for (const [label, mutate] of [
      ['prior-fund-attempt', t => { t.attempts = { fund: { requestedAt: '2027-01-01T00:00:00Z', tx: null } }; }],
      ['unknown-attempt-kind', t => { t.attempts = { bogus: {} }; }],
      ['array-attempts', t => { t.attempts = []; }],
      ['non-array-failedSends', t => { t.attempts = {}; t.failedSends = ''; }],
      ['legacy-broadcast-uncertain', t => { delete t.attempts; t.lastError = { code: 'BROADCAST_UNCERTAIN', at: '2027-01-01T00:00:00Z' }; }],
    ]) {
      const rPath = join(base, `recon-${label}.json`);
      const rState = structuredClone(savedExpState);
      rState.trades[0].status = 'negotiated';
      mutate(rState.trades[0]);
      await writeFile(rPath, JSON.stringify(rState));
      await withMockFetch(makeDynamicFetch(expMock), async () => {
        await assert.rejects(
          () => runTrades({ env: baseEnv, root, run: 'exp-run', statePath: rPath, deploymentId: depId, nowSeconds: tradeClock, pinnedKeyId: k1.keyId }),
          err => err instanceof TradeError && err.code === 'BROADCAST_RECONCILIATION_REQUIRED',
          `${tag} recon=${label}: refuses with BROADCAST_RECONCILIATION_REQUIRED`,
        );
      });
    }

    // C3a: observe reorg guard (rechecked block hash drifts) -> OBSERVATION_REJECTED!
    const reorgObsPath = join(base, 'reorg-obs.json');
    const reorgObsState = structuredClone(savedExpState);
    reorgObsState.trades[0].status = 'negotiated';
    await writeFile(reorgObsPath, JSON.stringify(reorgObsState));
    const reorgObsMock = makeTradeMock({ blockNum: 120n, blockTime: FIXED_NOW + 100, reorgRecheckHash: `0x${'fe'.repeat(32)}` });
    await withMockFetch(makeDynamicFetch(reorgObsMock), async () => {
      await assert.rejects(
        () => runTrades({ env: baseEnv, root, run: 'exp-run', statePath: reorgObsPath, deploymentId: depId, nowSeconds: tradeClock, pinnedKeyId: k1.keyId }),
        err => err instanceof TradeError && err.code === 'OBSERVATION_REJECTED',
        `${tag}: observe reorg header drift throws OBSERVATION_REJECTED`,
      );
    });

    // L2a: fund 1-wei-short IncorrectDeposit control + sendRecorded TOOLCHAIN_MISSING rollback!
    const fundRollbackPath = join(base, 'fund-rollback.json');
    const fundRollbackState = structuredClone(savedExpState);
    fundRollbackState.trades[0].status = 'negotiated';
    fundRollbackState.trades[0].attempts = {};
    fundRollbackState.trades[0].checks = [];
    await writeFile(fundRollbackPath, JSON.stringify(fundRollbackState));
    const amountBig = BigInt(savedExpState.trades[0].terms.amountBaseUnits);
    const shortValHex = `0x${(amountBig - 1n).toString(16)}`;
    const fundRollbackMock = makeTradeMock({
      blockNum: 120n,
      blockTime: FIXED_NOW + 100,
      customEthCall: p => {
        const data = p[0]?.data ?? '';
        if (data.startsWith(fundNativeSel)) {
          if (p[0]?.value === shortValHex) return { error: { code: 3, message: 'reverted', data: incorrectDepositRevert } };
          return '0x';
        }
        return undefined;
      },
    });
    const noForgeDir = join(base, 'no-forge');
    await mkdir(noForgeDir, { recursive: true });
    await withMockFetch(makeDynamicFetch(fundRollbackMock), async () => {
      await assert.rejects(
        () => runTrades({ env: { ...baseEnv, PATH: noForgeDir }, root, run: 'exp-run', statePath: fundRollbackPath, deploymentId: depId, nowSeconds: tradeClock, pinnedKeyId: k1.keyId }),
        err => err instanceof KitError && err.code === 'TOOLCHAIN_MISSING',
        `${tag}: fund pre-broadcast TOOLCHAIN_MISSING propagates KitError`,
      );
    });
    const afterFundRollback = JSON.parse(await readFile(fundRollbackPath, 'utf8'));
    assert.equal(afterFundRollback.trades[0].attempts.fund, undefined, `${tag}: TOOLCHAIN_MISSING rolls back attempts.fund`);
    assert.equal(afterFundRollback.trades[0].fund, undefined, `${tag}: TOOLCHAIN_MISSING rolls back trade.fund`);
    assert.equal(afterFundRollback.trades[0].checks.some(c => c.includes('amount control (one wei short): reverts IncorrectDeposit')), true, `${tag}: 1-wei-short IncorrectDeposit control recorded`);

    // 2d. Terminal chain reconciliation: release trade -> 'released' (exact buyer balance rise + live replay probes + logChunk=2 paging), refund trade -> 'refunded' (inconclusive due to other tx), allFinalized: true!
    const settledState = structuredClone(savedExpState);
    settledState.trades[0].status = 'negotiated';
    settledState.trades[1].status = 'negotiated';
    const relTrade = settledState.trades[0];
    const refTrade = settledState.trades[1];
    const fundRelTx = `0x${randHex(rng, 32)}`;
    const setRelTx = `0x${randHex(rng, 32)}`;
    const fundRefTx = `0x${randHex(rng, 32)}`;
    const setRefTx = `0x${randHex(rng, 32)}`;
    const blkHash = `0x${'ab'.repeat(32)}`;

    const makeFundedLog = (trade, tx, bn, overrides = {}) => ({
      address: escrowAddr,
      topics: [
        `0x${topicOf(EVENT_SIGNATURES.Funded)}`,
        `0x${trade.tradeId}`,
        padAddrWord(overrides.seller ?? sellerAddr),
        padAddrWord(overrides.buyer ?? buyerAddr),
      ],
      data: `0x${[overrides.token ?? ZERO_ADDR, overrides.amount ?? amountBig, BigInt(overrides.deadline ?? trade.terms.escrowExpirySeconds)].map(wordHex).join('')}`,
      transactionHash: tx,
      blockNumber: bn,
      blockHash: blkHash,
    });
    const makeReleasedLog = (trade, tx, bn, overrides = {}) => ({
      address: escrowAddr,
      topics: [`0x${topicOf(EVENT_SIGNATURES.Released)}`, `0x${trade.tradeId}`, padAddrWord(overrides.buyer ?? buyerAddr)],
      data: `0x${[overrides.token ?? ZERO_ADDR, overrides.amount ?? amountBig].map(wordHex).join('')}`,
      transactionHash: tx,
      blockNumber: bn,
      blockHash: blkHash,
    });
    const makeRefundedLog = (trade, tx, bn, overrides = {}) => ({
      address: escrowAddr,
      topics: [`0x${topicOf(EVENT_SIGNATURES.Refunded)}`, `0x${trade.tradeId}`, padAddrWord(overrides.seller ?? sellerAddr), padAddrWord(sellerAddr)],
      data: `0x${[overrides.token ?? ZERO_ADDR, overrides.amount ?? amountBig].map(wordHex).join('')}`,
      transactionHash: tx,
      blockNumber: bn,
      blockHash: blkHash,
    });

    const buildSettledMock = (opts = {}) => {
      const { customEthCall: extraEthCall, ...restOpts } = opts;
      const m = makeTradeMock({
        blockNum: 125n,
        blockTime: FIXED_NOW + 120,
        blockHash: blkHash,
        finalizedNum: 130n,
        ...restOpts,
        customEthCall: p => {
          const data = p[0]?.data ?? '';
          if (p[1] !== 'latest' && data.startsWith(fundNativeSel)) {
            const callTid = decodeTradeIdFromCalldata(data);
            if (callTid === relTrade.tradeId || callTid === refTrade.tradeId) {
              return { error: { code: 3, message: 'reverted', data: tradeIdUsedRevert } };
            }
            return { error: { code: 3, message: 'reverted', data: sellerNonceUsedRevert } };
          }
          return extraEthCall?.(p);
        },
      });
      m.ctx.tradesById.set(relTrade.tradeId, {
        getTradeReturn: encodeGetTradeReturn({ seller: sellerAddr, deadline: BigInt(relTrade.terms.escrowExpirySeconds), stateIndex: 2, buyer: buyerAddr, token: ZERO_ADDR, amount: amountBig }),
        logs: [makeFundedLog(relTrade, fundRelTx, '0x79'), makeReleasedLog(relTrade, setRelTx, '0x7a')],
      });
      m.ctx.tradesById.set(refTrade.tradeId, {
        getTradeReturn: encodeGetTradeReturn({ seller: sellerAddr, deadline: BigInt(refTrade.terms.escrowExpirySeconds), stateIndex: 3, buyer: buyerAddr, token: ZERO_ADDR, amount: amountBig }),
        logs: [makeFundedLog(refTrade, fundRefTx, '0x7b'), makeRefundedLog(refTrade, setRefTx, '0x7c')],
      });
      for (const [h, bn] of [[fundRelTx, '0x79'], [setRelTx, '0x7a'], [fundRefTx, '0x7b'], [setRefTx, '0x7c']]) {
        m.ctx.receipts.set(h, { status: '0x1', from: sellerAddr, gasUsed: '0x5208', effectiveGasPrice: '0x1', blockNumber: bn, blockHash: blkHash });
      }
      m.ctx.balances.set(`${buyerAddr}@121`, 10n);
      m.ctx.balances.set(`${buyerAddr}@122`, 10n + amountBig);
      m.ctx.balances.set(`${sellerAddr}@123`, 50n);
      m.ctx.balances.set(`${sellerAddr}@124`, 50n);
      m.ctx.blockTxs.set('124', [{ hash: `0x${'ff'.repeat(32)}`, from: sellerAddr, to: buyerAddr }]);
      return m;
    };

    const settledMock = buildSettledMock();
    const settledPath = join(base, 'settled-run.json');
    await writeFile(settledPath, JSON.stringify(settledState));
    const settledRes = await withMockFetch(makeDynamicFetch(settledMock), () =>
      runTrades({ env: baseEnv, root, run: 'exp-run', statePath: settledPath, deploymentId: depId, logChunk: 2, nowSeconds: () => FIXED_NOW + 120, pinnedKeyId: k1.keyId }),
    );
    assert.deepEqual(settledRes.state.trades.map(t => t.status), ['released', 'refunded'], `${tag}: both trades reconcile to released & refunded`);
    assert.equal(settledRes.state.finality.allFinalized, true, `${tag}: allFinalized true when receipts <= finalized block`);
    assert.equal(settledRes.state.trades[0].checks.some(c => c.includes('buyer balance rose by exactly the principal')), true, `${tag}: exact buyer balance rise verified`);
    assert.equal(settledRes.state.trades[0].checks.some(c => c.includes('replay: funding the same terms again: reverts TradeIdUsed')), true, `${tag}: live TradeIdUsed replay revert probe verified`);
    assert.equal(settledRes.state.trades[0].checks.some(c => c.includes('replay: new terms reusing the seller nonce: reverts SellerNonceUsed')), true, `${tag}: live SellerNonceUsed replay revert probe verified`);
    assert.equal(settledRes.state.trades[1].checks.some(c => c.includes('balance check inconclusive')), true, `${tag}: concurrent tx in refund block recorded as inconclusive`);
    assert.equal(settledMock.ctx.logChunkCalls.length > 4, true, `${tag}: logChunk=2 pages eth_getLogs across multiple ranges`);

    // C4c: finality height comparison (`block <= finalized`) AND non-canonical receipt blockHash both yield allFinalized=false!
    const unfinMock = buildSettledMock({ finalizedNum: 123n });
    const unfinPath = join(base, 'unfin-run.json');
    await writeFile(unfinPath, JSON.stringify(settledState));
    const unfinRes = await withMockFetch(makeDynamicFetch(unfinMock), () =>
      runTrades({ env: baseEnv, root, run: 'exp-run', statePath: unfinPath, deploymentId: depId, nowSeconds: () => FIXED_NOW + 120, pinnedKeyId: k1.keyId }),
    );
    assert.equal(unfinRes.state.finality.allFinalized, false, `${tag}: allFinalized false when finalizedNum < settlement receipt block`);

    const nonCanonMock = buildSettledMock({ finalizedNum: 130n, blockHashesByNum: new Map([['122', `0x${'ef'.repeat(32)}`]]) });
    const nonCanonPath = join(base, 'noncanon-run.json');
    await writeFile(nonCanonPath, JSON.stringify(settledState));
    const nonCanonRes = await withMockFetch(makeDynamicFetch(nonCanonMock), () =>
      runTrades({ env: baseEnv, root, run: 'exp-run', statePath: nonCanonPath, deploymentId: depId, nowSeconds: () => FIXED_NOW + 120, pinnedKeyId: k1.keyId }),
    );
    assert.equal(nonCanonRes.state.finality.allFinalized, false, `${tag}: allFinalized false when receipt blockHash differs from canonical header`);

    // C3b / C3c / C3d / C3f: verifyFunded, balanceCheck, verifySettled & unexpected-settlement refusal matrix!
    for (const [label, mutateMock, expectedCode] of [
      ['escrow-terms-mismatch', m => {
        m.ctx.tradesById.get(relTrade.tradeId).getTradeReturn = encodeGetTradeReturn({ seller: sellerAddr, deadline: BigInt(relTrade.terms.escrowExpirySeconds), stateIndex: 2, buyer: buyerAddr, token: ZERO_ADDR, amount: amountBig + 1n });
      }, 'ESCROW_TERMS_MISMATCH'],
      ['funded-event-mismatch', m => {
        m.ctx.tradesById.get(relTrade.tradeId).logs[0] = makeFundedLog(relTrade, fundRelTx, '0x79', { amount: amountBig + 1n });
      }, 'FUNDED_EVENT_MISMATCH'],
      ['buyer-not-paid-exactly', m => {
        m.ctx.balances.set(`${buyerAddr}@122`, 10n + amountBig - 1n);
      }, 'BUYER_NOT_PAID_EXACTLY'],
      ['seller-not-refunded-exactly', m => {
        m.ctx.blockTxs.delete('124');
      }, 'SELLER_NOT_REFUNDED_EXACTLY'],
      ['released-to-wrong-buyer', m => {
        m.ctx.tradesById.get(relTrade.tradeId).logs[1] = makeReleasedLog(relTrade, setRelTx, '0x7a', { buyer: sellerAddr });
      }, 'RELEASED_TO_WRONG_BUYER'],
      ['refunded-to-wrong-seller', m => {
        m.ctx.tradesById.get(refTrade.tradeId).logs[1] = makeRefundedLog(refTrade, setRefTx, '0x7c', { seller: buyerAddr });
      }, 'REFUNDED_TO_WRONG_SELLER'],
      ['payout-deferred-unexpectedly', m => {
        m.ctx.tradesById.get(relTrade.tradeId).logs.push({
          address: escrowAddr,
          topics: [`0x${topicOf(EVENT_SIGNATURES.PayoutDeferred)}`, `0x${relTrade.tradeId}`, padAddrWord(buyerAddr)],
          data: `0x${[ZERO_ADDR, amountBig].map(wordHex).join('')}`,
          transactionHash: setRelTx,
          blockNumber: '0x7a',
          blockHash: blkHash,
        });
      }, 'PAYOUT_DEFERRED_UNEXPECTEDLY'],
      ['settlement-receipt-missing', m => {
        m.ctx.receipts.delete(setRelTx);
      }, 'SETTLEMENT_RECEIPT_MISSING'],
      ['refund-trade-released-unexpectedly', m => {
        m.ctx.tradesById.set(refTrade.tradeId, {
          getTradeReturn: encodeGetTradeReturn({ seller: sellerAddr, deadline: BigInt(refTrade.terms.escrowExpirySeconds), stateIndex: 2, buyer: buyerAddr, token: ZERO_ADDR, amount: amountBig }),
          logs: [makeFundedLog(refTrade, fundRefTx, '0x7b'), makeReleasedLog(refTrade, setRefTx, '0x7c')],
        });
      }, 'UNEXPECTED_SETTLEMENT'],
    ]) {
      const badMock = buildSettledMock();
      mutateMock(badMock);
      const badPath = join(base, `settle-err-${label}.json`);
      await writeFile(badPath, JSON.stringify(settledState));
      await withMockFetch(makeDynamicFetch(badMock), async () => {
        await assert.rejects(
          () => runTrades({ env: baseEnv, root, run: 'exp-run', statePath: badPath, deploymentId: depId, nowSeconds: () => FIXED_NOW + 120, pinnedKeyId: k1.keyId }),
          err => err instanceof TradeError && err.code === expectedCode,
          `${tag} settleErr=${label}: throws ${expectedCode}`,
        );
      });
    }

    // C3e: Terminal-state re-observation when chain reorgs!
    // (1) Recorded 'released' trade re-observed on chain as 'refunded' -> re-processed into 'refunded-after-release-deadline'!
    const reorgTermState = structuredClone(settledRes.state);
    reorgTermState.trades[0].checks = [];
    const reorgTermPath = join(base, 'reorg-term-refunded.json');
    await writeFile(reorgTermPath, JSON.stringify(reorgTermState));
    const reorgTermMock = buildSettledMock();
    reorgTermMock.ctx.tradesById.set(relTrade.tradeId, {
      getTradeReturn: encodeGetTradeReturn({ seller: sellerAddr, deadline: BigInt(relTrade.terms.escrowExpirySeconds), stateIndex: 3, buyer: buyerAddr, token: ZERO_ADDR, amount: amountBig }),
      logs: [makeFundedLog(relTrade, fundRelTx, '0x79'), makeRefundedLog(relTrade, setRelTx, '0x7a')],
    });
    const relFee = 0x5208n;
    reorgTermMock.ctx.balances.set(`${sellerAddr}@121`, 100_000n);
    reorgTermMock.ctx.balances.set(`${sellerAddr}@122`, 100_000n + amountBig - relFee);
    const reorgTermRes = await withMockFetch(makeDynamicFetch(reorgTermMock), () =>
      runTrades({ env: baseEnv, root, run: 'exp-run', statePath: reorgTermPath, deploymentId: depId, nowSeconds: () => FIXED_NOW + 120, pinnedKeyId: k1.keyId }),
    );
    assert.equal(reorgTermRes.state.trades[0].status, 'refunded-after-release-deadline', `${tag}: release trade refunded after deadline transitions to refunded-after-release-deadline`);
    assert.equal(reorgTermRes.state.trades[0].checks.some(c => c.includes('re-observed refunded for a trade recorded as released')), true, `${tag}: terminal state re-observation recorded on reorg`);

    // C4b / H2-R2: attemptHistory & sendRecorded guards (`trade.mjs:280,289,308`) on a FUNDED release trade (never shadowed by absent L478)!
    for (const [label, mutateFunded] of [
      ['prior-release-attempt', t => { t.attempts = { release: { requestedAt: '2027-01-01T00:00:00Z', tx: null } }; }],
      ['unknown-attempt-kind-funded', t => { t.attempts = { bogus: {} }; }],
      ['array-attempts-funded', t => { t.attempts = []; }],
      ['non-array-failedSends-funded', t => { t.attempts = {}; t.failedSends = ''; }],
    ]) {
      const fundedGuardState = structuredClone(settledState);
      mutateFunded(fundedGuardState.trades[0]);
      const fundedGuardPath = join(base, `funded-guard-${label}.json`);
      await writeFile(fundedGuardPath, JSON.stringify(fundedGuardState));
      const fundedGuardMock = buildSettledMock({
        customEthCall: p => {
          const data = p[0]?.data ?? '';
          if (data.startsWith(releaseSel) && data.slice(10, 74) === relTrade.tradeId) return '0x';
          return undefined;
        },
      });
      fundedGuardMock.ctx.tradesById.set(relTrade.tradeId, {
        getTradeReturn: encodeGetTradeReturn({ seller: sellerAddr, deadline: BigInt(relTrade.terms.escrowExpirySeconds), stateIndex: 1, buyer: buyerAddr, token: ZERO_ADDR, amount: amountBig }),
        logs: [makeFundedLog(relTrade, fundRelTx, '0x79')],
      });
      await withMockFetch(makeDynamicFetch(fundedGuardMock), async () => {
        await assert.rejects(
          () => runTrades({ env: { ...baseEnv, PATH: noForgeDir }, root, run: 'exp-run', statePath: fundedGuardPath, deploymentId: depId, nowSeconds: () => FIXED_NOW + 120, pinnedKeyId: k1.keyId }),
          err => err instanceof TradeError && err.code === 'BROADCAST_RECONCILIATION_REQUIRED',
          `${tag} fundedGuard=${label}: refuses with BROADCAST_RECONCILIATION_REQUIRED before sendAsSeller`,
        );
      });
    }

    // L2b: funded refund trade before deadline -> wait:false returns 'awaiting-deadline' (DeadlineNotReached); wait:true + advanceTime hits DeadlinePassed before TOOLCHAIN_MISSING!
    const awaitDeadlineState = structuredClone(settledState);
    awaitDeadlineState.trades[1].checks = [];
    const awaitDeadlinePath = join(base, 'await-deadline.json');
    await writeFile(awaitDeadlinePath, JSON.stringify(awaitDeadlineState));
    const awaitDeadlineMock = buildSettledMock({
      blockTime: FIXED_NOW + 120,
      customEthCall: p => {
        const data = p[0]?.data ?? '';
        if (data.startsWith(refundSel) && data.slice(10, 74) === refTrade.tradeId) {
          return { error: { code: 3, message: 'reverted', data: deadlineNotReachedRevert } };
        }
        return undefined;
      },
    });
    awaitDeadlineMock.ctx.tradesById.set(refTrade.tradeId, {
      getTradeReturn: encodeGetTradeReturn({ seller: sellerAddr, deadline: BigInt(refTrade.terms.escrowExpirySeconds), stateIndex: 1, buyer: buyerAddr, token: ZERO_ADDR, amount: amountBig }),
      logs: [makeFundedLog(refTrade, fundRefTx, '0x7b')],
    });
    const awaitRes = await withMockFetch(makeDynamicFetch(awaitDeadlineMock), () =>
      runTrades({ env: baseEnv, root, run: 'exp-run', statePath: awaitDeadlinePath, deploymentId: depId, wait: false, nowSeconds: () => FIXED_NOW + 120, pinnedKeyId: k1.keyId }),
    );
    assert.equal(awaitRes.state.trades[1].status, 'awaiting-deadline', `${tag}: funded refund trade before deadline with wait=false becomes awaiting-deadline`);
    assert.equal(awaitRes.state.trades[1].checks.some(c => c.includes('expiry control (before deadline): refund: reverts DeadlineNotReached')), true, `${tag}: DeadlineNotReached expiry control recorded`);

    const advDeadlinePath = join(base, 'advance-deadline.json');
    const advDeadlineState = structuredClone(settledState);
    advDeadlineState.trades[1].checks = [];
    await writeFile(advDeadlinePath, JSON.stringify(advDeadlineState));
    const advDeadlineMock = buildSettledMock({
      blockTime: FIXED_NOW + 120,
      customEthCall: p => {
        const data = p[0]?.data ?? '';
        if (data.slice(10, 74) !== refTrade.tradeId) return undefined;
        if (data.startsWith(refundSel) && p[1] === 'latest') {
          if (advDeadlineMock.ctx.blockTime < Number(refTrade.terms.escrowExpirySeconds)) {
            return { error: { code: 3, message: 'reverted', data: deadlineNotReachedRevert } };
          }
          return '0x';
        }
        if (data.startsWith(releaseSel) && p[1] === 'latest' && advDeadlineMock.ctx.blockTime >= Number(refTrade.terms.escrowExpirySeconds)) {
          return { error: { code: 3, message: 'reverted', data: deadlinePassedRevert } };
        }
        return undefined;
      },
    });
    advDeadlineMock.ctx.tradesById.set(refTrade.tradeId, {
      getTradeReturn: encodeGetTradeReturn({ seller: sellerAddr, deadline: BigInt(refTrade.terms.escrowExpirySeconds), stateIndex: 1, buyer: buyerAddr, token: ZERO_ADDR, amount: amountBig }),
      logs: [makeFundedLog(refTrade, fundRefTx, '0x7b')],
    });
    await withMockFetch(makeDynamicFetch(advDeadlineMock), async () => {
      await assert.rejects(
        () => runTrades({
          env: { ...baseEnv, PATH: noForgeDir },
          root,
          run: 'exp-run',
          statePath: advDeadlinePath,
          deploymentId: depId,
          wait: true,
          maxWaitSeconds: 20_000,
          advanceTime: async seconds => { advDeadlineMock.ctx.blockTime += seconds; },
          nowSeconds: () => FIXED_NOW + 120,
          pinnedKeyId: k1.keyId,
        }),
        err => err instanceof KitError && err.code === 'TOOLCHAIN_MISSING',
        `${tag}: advanceTime crosses deadline, checks DeadlinePassed, and rolls back TOOLCHAIN_MISSING`,
      );
    });
    const afterAdv = JSON.parse(await readFile(advDeadlinePath, 'utf8'));
    assert.equal(afterAdv.trades[1].checks.some(c => c.includes('expiry control (after deadline): release: reverts DeadlinePassed')), true, `${tag}: DeadlinePassed post-deadline control recorded`);

    // CLI repeated option check (M1: 30s timeout)!
    const cliTrade = resolve(ROOT, 'scripts/sepolia/trade.mjs');
    const cRep = spawnSync(process.execPath, ['--import', resolve(ROOT, 'scripts/test-support/register-tsx.mjs'), cliTrade, '--run', 'a', '--run', 'b'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.equal(cRep.status, 1, `${tag}: trade CLI exits 1 on repeated option`);
    assert.equal(JSON.parse(cRep.stderr).code, 'OPTION_REPEATED', `${tag}: trade CLI reports OPTION_REPEATED`);
  });
});

// ============================================================================
// TEST 7: scripts/recovery/evm-recovery.mjs
// ============================================================================
test('PBT: recovery/evm-recovery.mjs profile validation, inspectEvmRecovery integrity/reorg checks & prepareEvmRecovery exits', async () => {
  const seed = 0x10770001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=evm-recovery`;

  // 1. RecoveryError & WeakMap-backed recoveryErrorCode (spoofing plain object returns UNAVAILABLE!).
  const re = new RecoveryError('WRONG_CHAIN');
  assert.equal(recoveryErrorCode(re), 'WRONG_CHAIN', `${tag}: RecoveryError resolves exact WeakMap code`);
  assert.equal(recoveryErrorCode({ code: 'INVALID_INPUT' }), 'UNAVAILABLE', `${tag}: spoofed plain object returns UNAVAILABLE`);
  assert.equal(recoveryErrorCode(null), 'UNAVAILABLE', `${tag}: null returns UNAVAILABLE`);
  assert.throws(() => refuseRecovery('CONFLICT'), err => err instanceof RecoveryError && recoveryErrorCode(err) === 'CONFLICT', `${tag}: refuseRecovery throws RecoveryError`);

  // 2. Build valid archived recovery profile!
  const escrowAddr = `0x${randHex(rng, 20)}`;
  const seller = `0x${randHex(rng, 20)}`;
  const buyer = `0x${randHex(rng, 20)}`;
  const erc20Token = `0x${randHex(rng, 20)}`;
  const tradeId = randHex(rng, 32);
  const runtimeHex = '0x60806040';
  const runtimeKeccak = keccakHex(hexToBytes(runtimeHex));
  const genesisHash = `0x${randHex(rng, 32)}`;
  const makeRegistryForProfile = (patchNet = {}, patchDep = {}, releaseId = 'rel-pbt-1') => ({
    version: 1,
    releaseId,
    networks: [{
      id: 'sepolia',
      chain: 'evm',
      chainIdentity: '11155111',
      genesisHash,
      endpoints: [{ id: 'ep-loop', url: 'https://rpc.sepolia.example/v1' }],
      finality: { kind: 'evm-finalized-tag' },
      assets: [
        { id: 'native', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' },
        { id: 'usdc', kind: 'erc20', address: erc20Token, decimals: 6, transferPolicy: 'exact-transfer' },
      ],
      deployments: [{
        id: 'escrow-v1',
        address: escrowAddr,
        protocolVersion: 1,
        artifactSha256: randHex(rng, 32),
        runtime: { kind: 'evm-code', keccak256: runtimeKeccak, upgradeable: false },
        supportedAssetIds: ['native'],
        ...patchDep,
      }],
      environment: 'testnet',
      ...patchNet,
    }],
  });
  const makeProfile = (regObj = makeRegistryForProfile(), overrides = {}) => {
    const regBuf = Buffer.from(JSON.stringify(regObj));
    return {
      format: RECOVERY_FORMAT,
      release: {
        releaseId: regObj.releaseId,
        manifestSha256: randHex(rng, 32),
        sequence: 1,
        expiresAt: FIXED_NOW + 86_400,
        sourceCommit: 'a'.repeat(40),
      },
      registry: { path: 'registry/testnet/sepolia.registry.json', sha256: sha256Of(regBuf), bytes: regBuf.toString('base64url') },
      abi: { path: 'contracts/evm/abi/BasicEscrow.json', sha256: sha256Of(CANONICAL_ABI_BYTES), bytes: CANONICAL_ABI_BYTES.length },
      networkId: 'sepolia',
      deploymentId: 'escrow-v1',
      historicalOnly: true,
      releaseEnabled: false,
      ...overrides,
    };
  };

  const validProfile = makeProfile();
  const loaded = await loadArchivedRecoveryProfile(validProfile);
  assert.equal(loaded.profile.historicalOnly, true, `${tag}: valid profile loads with historicalOnly=true`);
  assert.equal(loaded.profile.releaseEnabled, false, `${tag}: valid profile loads with releaseEnabled=false`);
  assert.equal(Object.isFrozen(loaded.profile), true, `${tag}: loaded profile frozen`);

  // Exhaustive loadArchivedRecoveryProfile refusal matrix!
  class ProtoProfile {}
  const protoProfile = Object.assign(new ProtoProfile(), makeProfile());
  await assert.rejects(() => loadArchivedRecoveryProfile(protoProfile), err => recoveryErrorCode(err) === 'INVALID_INPUT', `${tag}: custom prototype refused`);

  const solanaRegObj = {
    version: 1,
    releaseId: 'rel-sol-1',
    networks: [{
      id: 'solana-devnet',
      chain: 'solana',
      chainIdentity: '11111111111111111111111111111111',
      genesisHash: '11111111111111111111111111111111',
      endpoints: [{ id: 'ep-sol', url: 'https://rpc.sol.example/v1' }],
      finality: { kind: 'solana-commitment', commitment: 'finalized' },
      assets: [{ id: 'native', kind: 'native', address: null, decimals: 9, transferPolicy: 'exact-transfer' }],
      deployments: [{
        id: 'escrow-v1',
        address: '11111111111111111111111111111111',
        protocolVersion: 1,
        artifactSha256: randHex(rng, 32),
        runtime: { kind: 'solana-program', programDataSha256: randHex(rng, 32), upgradeAuthority: null },
        supportedAssetIds: ['native'],
      }],
      environment: 'testnet',
    }],
  };

  for (const [label, prof, expectedCode] of [
    ['wrong-format', makeProfile(undefined, { format: 'bad' }), 'INVALID_INPUT'],
    ['historicalOnly-false', makeProfile(undefined, { historicalOnly: false }), 'INVALID_INPUT'],
    ['releaseEnabled-true', makeProfile(undefined, { releaseEnabled: true }), 'INVALID_INPUT'],
    ['extra-key', { ...makeProfile(), extra: 1 }, 'INVALID_INPUT'],
    ['getter-prop', Object.defineProperty(makeProfile(), 'historicalOnly', { enumerable: true, get: () => true }), 'INVALID_INPUT'],
    ['seq-0', { ...makeProfile(), release: { ...makeProfile().release, sequence: 0 } }, 'INVALID_INPUT'],
    ['abi-bytes-0', { ...makeProfile(), abi: { ...makeProfile().abi, bytes: 0 } }, 'INVALID_INPUT'],
    ['non-canonical-b64url', { ...makeProfile(), registry: { ...makeProfile().registry, bytes: 'AB' } }, 'INVALID_INPUT'],
    ['releaseId-mismatch', { ...makeProfile(), release: { ...makeProfile().release, releaseId: 'other-rel' } }, 'ASSET_MISMATCH'],
    ['mainnet-refused', makeProfile(makeRegistryForProfile({ environment: 'mainnet' })), 'UNSUPPORTED_PROVIDER'],
    ['solana-chain-refused', makeProfile(solanaRegObj, { networkId: 'solana-devnet' }), 'UNSUPPORTED_PROVIDER'],
    ['finality-not-finalized-tag', makeProfile(makeRegistryForProfile({ finality: { kind: 'confirmations', confirmations: 12 } })), 'INVALID_INPUT'],
    ['upgradeable-refused', makeProfile(makeRegistryForProfile({}, { runtime: { kind: 'evm-code', keccak256: runtimeKeccak, upgradeable: true } })), 'INVALID_INPUT'],
    ['unknown-deployment', makeProfile(undefined, { deploymentId: 'missing-dep' }), 'UNSUPPORTED_PROVIDER'],
  ]) {
    await assert.rejects(() => loadArchivedRecoveryProfile(prof), err => recoveryErrorCode(err) === expectedCode, `${tag} profile=${label}: throws ${expectedCode}`);
  }

  // 3. inspectEvmRecovery & prepareEvmRecovery with deterministic request mock!
  const binding = { chain: 'evm', networkId: 'sepolia', deploymentId: 'escrow-v1', tradeId };
  const pendingSel = buildPendingWithdrawals(escrowAddr, buyer, ZERO_ADDR).data.slice(0, 10);
  const makeRecoveryRpc = ({
    stateIndex = 1,
    deadline = 2000n,
    token = ZERO_ADDR,
    amount = 1000n,
    pendingCredit = 0n,
    finalizedHeight = 0x10n,
    finalizedHash = `0x${'11'.repeat(32)}`,
    finalizedTs = 0x500n,
    latestHeight = 0x11n,
    latestHash = `0x${'22'.repeat(32)}`,
    latestTs = 1500n,
    reorgFirstCheck = false,
    reorgSecondCheck = false,
    chainIdAfter = '0xaa36a7',
    genesisAfter = genesisHash,
    rawTradeOverride = null,
    rawPendingOverride = null,
  } = {}) => {
    let latestChecks = 0;
    let chainIdCalls = 0;
    let genesisCalls = 0;
    return async ({ method, params = [] }) => {
      if (method === 'eth_chainId') {
        chainIdCalls++;
        return chainIdCalls > 1 ? chainIdAfter : '0xaa36a7';
      }
      if (method === 'eth_getCode') return runtimeHex;
      if (method === 'eth_getBlockByNumber') {
        const blk = params[0];
        if (blk === '0x0') {
          genesisCalls++;
          return { number: '0x0', hash: genesisCalls > 1 ? genesisAfter : genesisHash, timestamp: '0x0' };
        }
        if (blk === 'finalized' || blk === `0x${finalizedHeight.toString(16)}`) {
          return { number: `0x${finalizedHeight.toString(16)}`, hash: finalizedHash, timestamp: `0x${finalizedTs.toString(16)}` };
        }
        if (blk === 'latest') {
          return { number: `0x${latestHeight.toString(16)}`, hash: latestHash, timestamp: `0x${latestTs.toString(16)}` };
        }
        if (blk === `0x${latestHeight.toString(16)}`) {
          latestChecks++;
          const bad = (reorgFirstCheck && latestChecks === 1) || (reorgSecondCheck && latestChecks === 2);
          return { number: blk, hash: bad ? `0x${'ff'.repeat(32)}` : latestHash, timestamp: `0x${latestTs.toString(16)}` };
        }
      }
      if (method === 'eth_call') {
        const data = params[0]?.data ?? '';
        if (data.startsWith(pendingSel)) {
          return rawPendingOverride ?? `0x${wordHex(pendingCredit)}`;
        }
        if (rawTradeOverride !== null) return rawTradeOverride;
        return stateIndex === 0
          ? encodeGetTradeReturn({ seller: ZERO_ADDR, deadline: 0n, stateIndex: 0, buyer: ZERO_ADDR, token: ZERO_ADDR, amount: 0n })
          : encodeGetTradeReturn({ seller, deadline, stateIndex, buyer, token, amount });
      }
      throw new Error(`unexpected ${method}`);
    };
  };

  // Valid snapshots across absent, funded, released (buyer credit), refunded (seller credit)!
  const snapAbsent = await inspectEvmRecovery({ profile: validProfile, binding, endpointId: 'ep-loop', request: makeRecoveryRpc({ stateIndex: 0 }) });
  assert.equal(snapAbsent.trade.state, 'absent', `${tag}: absent snapshot decoded`);
  assert.equal(snapAbsent.pendingWithdrawal, null, `${tag}: absent snapshot has null pendingWithdrawal`);

  const snapReleased = await inspectEvmRecovery({ profile: validProfile, binding, endpointId: 'ep-loop', request: makeRecoveryRpc({ stateIndex: 2, pendingCredit: 500n }) });
  assert.deepEqual(snapReleased.pendingWithdrawal, { recipient: buyer, token: ZERO_ADDR, amount: '500' }, `${tag}: released snapshot binds pendingWithdrawal to buyer`);

  const snapRefunded = await inspectEvmRecovery({ profile: validProfile, binding, endpointId: 'ep-loop', request: makeRecoveryRpc({ stateIndex: 3, pendingCredit: 700n }) });
  assert.deepEqual(snapRefunded.pendingWithdrawal, { recipient: seller, token: ZERO_ADDR, amount: '700' }, `${tag}: refunded snapshot binds pendingWithdrawal to seller`);

  // inspectEvmRecovery refusal matrix!
  const aborted = AbortSignal.abort();
  await assert.rejects(() => inspectEvmRecovery({ profile: validProfile, binding, endpointId: 'ep-loop', request: makeRecoveryRpc(), signal: aborted }), err => recoveryErrorCode(err) === 'CANCELLED', `${tag}: pre-aborted signal throws CANCELLED`);
  await assert.rejects(() => inspectEvmRecovery({ profile: validProfile, binding: { ...binding, deploymentId: 'other' }, endpointId: 'ep-loop', request: makeRecoveryRpc() }), err => recoveryErrorCode(err) === 'WRONG_CHAIN', `${tag}: binding deploymentId mismatch throws WRONG_CHAIN`);
  await assert.rejects(() => inspectEvmRecovery({ profile: validProfile, binding, endpointId: 'missing-ep', request: makeRecoveryRpc() }), err => recoveryErrorCode(err) === 'UNSUPPORTED_PROVIDER', `${tag}: unknown endpoint throws UNSUPPORTED_PROVIDER`);

  for (const [label, rpcOpts, expectedCode] of [
    ['anchor-height-behind-finalized', { latestHeight: 0x0fn }, 'INTEGRITY_FAILURE'],
    ['anchor-ts-behind-finalized', { latestTs: 0x400n }, 'INTEGRITY_FAILURE'],
    ['same-height-hash-mismatch', { latestHeight: 0x10n, latestHash: `0x${'99'.repeat(32)}`, latestTs: 0x500n }, 'INTEGRITY_FAILURE'],
    ['timestamp-ge-2p64', { latestTs: 1n << 64n }, 'INTEGRITY_FAILURE'],
    ['bad-raw-trade-len', { rawTradeOverride: '0x1234' }, 'INTEGRITY_FAILURE'],
    ['unsupported-erc20-asset', { token: erc20Token }, 'UNSUPPORTED_PROVIDER'],
    ['bad-pending-hex', { stateIndex: 2, rawPendingOverride: '0xshort' }, 'INTEGRITY_FAILURE'],
    ['reorg-first-anchor-recheck', { reorgFirstCheck: true }, 'INTEGRITY_FAILURE'],
    ['reorg-second-anchor-recheck', { reorgSecondCheck: true }, 'INTEGRITY_FAILURE'],
    ['chainId-drift', { chainIdAfter: '0x1' }, 'WRONG_CHAIN'],
    ['genesis-drift', { genesisAfter: `0x${'aa'.repeat(32)}` }, 'WRONG_CHAIN'],
  ]) {
    await assert.rejects(
      () => inspectEvmRecovery({ profile: validProfile, binding, endpointId: 'ep-loop', request: makeRecoveryRpc(rpcOpts) }),
      err => recoveryErrorCode(err) === expectedCode,
      `${tag} inspectMut=${label}: throws ${expectedCode}`,
    );
  }

  // prepareEvmRecovery: valid release, refund, withdraw + exact refusal matrix!
  const prepRel = await prepareEvmRecovery({ profile: validProfile, binding, endpointId: 'ep-loop', action: 'release', from: seller, request: makeRecoveryRpc({ stateIndex: 1, latestTs: 1999n, deadline: 2000n }) });
  assert.deepEqual(prepRel.transaction, { chainId: '0xaa36a7', from: seller, to: escrowAddr, data: buildRelease(escrowAddr, tradeId).data, value: '0x0' }, `${tag}: prepare release builds exact release calldata`);

  const prepRef = await prepareEvmRecovery({ profile: validProfile, binding, endpointId: 'ep-loop', action: 'refund', from: buyer, request: makeRecoveryRpc({ stateIndex: 1, latestTs: 2000n, deadline: 2000n }) });
  assert.deepEqual(prepRef.transaction, { chainId: '0xaa36a7', from: buyer, to: escrowAddr, data: buildRefund(escrowAddr, tradeId).data, value: '0x0' }, `${tag}: prepare refund at exact deadline builds exact refund calldata`);

  const prepWd = await prepareEvmRecovery({ profile: validProfile, binding, endpointId: 'ep-loop', action: 'withdraw', from: buyer, request: makeRecoveryRpc({ stateIndex: 2, pendingCredit: 500n }) });
  assert.deepEqual(prepWd.transaction, { chainId: '0xaa36a7', from: buyer, to: escrowAddr, data: buildWithdraw(escrowAddr, buyer, ZERO_ADDR).data, value: '0x0' }, `${tag}: prepare withdraw builds exact withdraw calldata`);

  for (const [label, opts, rpcOpts, expectedCode] of [
    ['zero-from', { action: 'release', from: ZERO_ADDR }, {}, 'INVALID_INPUT'],
    ['bad-action', { action: 'fund', from: seller }, {}, 'INVALID_INPUT'],
    ['release-wrong-caller', { action: 'release', from: buyer }, { stateIndex: 1, latestTs: 1500n, deadline: 2000n }, 'USER_REJECTED'],
    ['release-at-deadline', { action: 'release', from: seller }, { stateIndex: 1, latestTs: 2000n, deadline: 2000n }, 'CONFLICT'],
    ['refund-before-deadline', { action: 'refund', from: seller }, { stateIndex: 1, latestTs: 1999n, deadline: 2000n }, 'CONFLICT'],
    ['release-not-funded', { action: 'release', from: seller }, { stateIndex: 2 }, 'CONFLICT'],
    ['withdraw-zero-credit', { action: 'withdraw', from: buyer }, { stateIndex: 2, pendingCredit: 0n }, 'CONFLICT'],
    ['withdraw-while-funded', { action: 'withdraw', from: buyer }, { stateIndex: 1 }, 'CONFLICT'],
  ]) {
    await assert.rejects(
      () => prepareEvmRecovery({ profile: validProfile, binding, endpointId: 'ep-loop', ...opts, request: makeRecoveryRpc(rpcOpts) }),
      err => recoveryErrorCode(err) === expectedCode,
      `${tag} prepareMut=${label}: throws ${expectedCode}`,
    );
  }

  // M6: mid-read AbortController cancellation AND post-readRecovery signal?.aborted guard (`evm-recovery.mjs:154`)!
  const midAbort = new AbortController();
  const baseMidRpc = makeRecoveryRpc({ stateIndex: 1, latestTs: 1500n, deadline: 2000n });
  await assert.rejects(
    () => prepareEvmRecovery({
      profile: validProfile,
      binding,
      endpointId: 'ep-loop',
      action: 'release',
      from: seller,
      signal: midAbort.signal,
      request: async call => {
        if (call.method === 'eth_call') midAbort.abort();
        return baseMidRpc(call);
      },
    }),
    err => recoveryErrorCode(err) === 'CANCELLED',
    `${tag}: mid-read AbortController throws CANCELLED`,
  );

  // Uniquely exercise post-readRecovery `if (signal?.aborted)` (`evm-recovery.mjs:154`):
  // readRecovery receives no signal while prepareEvmRecovery holds postAbort.signal, which aborts on the final RPC return.
  const postAbort = new AbortController();
  const basePostRpc = makeRecoveryRpc({ stateIndex: 1, latestTs: 1500n, deadline: 2000n });
  let postLatestChecks = 0;
  let signalReads = 0;
  const postAbortOpts = {
    profile: validProfile,
    binding,
    endpointId: 'ep-loop',
    action: 'release',
    from: seller,
    get signal() {
      return ++signalReads === 1 ? postAbort.signal : undefined;
    },
    request: async call => {
      const res = await basePostRpc(call);
      if (call.method === 'eth_getBlockByNumber' && call.params?.[0] === '0x11' && ++postLatestChecks === 2) {
        postAbort.abort();
      }
      return res;
    },
  };
  await assert.rejects(
    () => prepareEvmRecovery(postAbortOpts),
    err => recoveryErrorCode(err) === 'CANCELLED',
    `${tag}: post-readRecovery signal.aborted throws CANCELLED`,
  );
});

// ============================================================================
// TEST 8: scripts/recovery/evm-cli.mjs
// ============================================================================
test('PBT: recovery/evm-cli.mjs sidecar integrity, strict parseArgs, --reference/--trade-id modes & standalone trust refusal', async () => {
  const seed = 0x10780001;
  const rng = mulberry32(seed);
  const tag = `seed=0x${seed.toString(16)} tag=evm-recovery-cli`;

  await withTempDir('pbt-evm-cli-', async base => {
    const escrowAddr = `0x${randHex(rng, 20)}`;
    const seller = `0x${randHex(rng, 20)}`;
    const buyer = `0x${randHex(rng, 20)}`;
    const tradeId = randHex(rng, 32);
    const tradeId2 = randHex(rng, 32);
    const runtimeHex = '0x60806040';
    const runtimeKeccak = keccakHex(hexToBytes(runtimeHex));
    const genesisHash = `0x${randHex(rng, 32)}`;
    const regObj = {
      version: 1,
      releaseId: 'rel-cli-1',
      networks: [{
        id: 'sepolia',
        chain: 'evm',
        chainIdentity: '11155111',
        genesisHash,
        endpoints: [{ id: 'ep-cli', url: 'https://rpc.sepolia.example/v1' }],
        finality: { kind: 'evm-finalized-tag' },
        assets: [{ id: 'native', kind: 'native', address: null, decimals: 18, transferPolicy: 'exact-transfer' }],
        deployments: [{
          id: 'escrow-cli',
          address: escrowAddr,
          protocolVersion: 1,
          artifactSha256: randHex(rng, 32),
          runtime: { kind: 'evm-code', keccak256: runtimeKeccak, upgradeable: false },
          supportedAssetIds: ['native'],
        }],
        environment: 'testnet',
      }],
    };
    const regBuf = Buffer.from(JSON.stringify(regObj));
    const profile = {
      format: RECOVERY_FORMAT,
      release: { releaseId: 'rel-cli-1', manifestSha256: randHex(rng, 32), sequence: 1, expiresAt: FIXED_NOW + 86_400, sourceCommit: 'a'.repeat(40) },
      registry: { path: 'registry/testnet/sepolia.registry.json', sha256: sha256Of(regBuf), bytes: regBuf.toString('base64url') },
      abi: { path: 'contracts/evm/abi/BasicEscrow.json', sha256: sha256Of(CANONICAL_ABI_BYTES), bytes: CANONICAL_ABI_BYTES.length },
      networkId: 'sepolia',
      deploymentId: 'escrow-cli',
      historicalOnly: true,
      releaseEnabled: false,
    };

    const sidecarPath = 'sidecar.json';
    const sidecarBytes = Buffer.from('{"sidecar":true}\n');
    await writeFile(join(base, sidecarPath), sidecarBytes);
    const config = {
      profile,
      expected: { [sidecarPath]: { bytes: sidecarBytes.length, sha256: sha256Of(sidecarBytes) } },
    };

    // Valid offline recovery reference export file with TWO items (index 0 and index 1) so --item 01 & --item 00 uniquely test grammar without OOB shadowing (H7a)!
    const refExportPath = join(base, 'recovery-refs.json');
    const refExportObj = {
      format: 'p2p-offramp/offline-recovery-references/v1',
      authority: 'unverified-offline-reference',
      localSnapshotRevision: 1,
      items: [
        {
          recordId: randHex(rng, 16),
          intentId: Buffer.from(randHex(rng, 32), 'hex').toString('base64url'),
          binding: { chain: 'evm', networkId: 'sepolia', deploymentId: 'escrow-cli', tradeId },
          account: seller,
          action: 'fund',
          storedState: 'confirmed',
          chainReference: `0x${randHex(rng, 32)}`,
          nonce: '0',
        },
        {
          recordId: randHex(rng, 16),
          intentId: Buffer.from(randHex(rng, 32), 'hex').toString('base64url'),
          binding: { chain: 'evm', networkId: 'sepolia', deploymentId: 'escrow-cli', tradeId: tradeId2 },
          account: buyer,
          action: 'refund',
          storedState: 'confirmed',
          chainReference: `0x${randHex(rng, 32)}`,
          nonce: '1',
        },
      ],
    };
    await writeFile(refExportPath, JSON.stringify(refExportObj, null, 2) + '\n');

    // 1. Missing config & sidecar tamper / symlink / oversize refusals!
    await assert.rejects(() => runRecoveryCli(['inspect'], null, base), err => recoveryErrorCode(err) === 'TRUST_CONTEXT_REQUIRED', `${tag}: null config throws TRUST_CONTEXT_REQUIRED`);

    // Same-length 1-byte SHA-256 flip on sidecar -> ASSET_MISMATCH!
    const flippedSidecar = Buffer.from(sidecarBytes);
    flippedSidecar[2] = flippedSidecar[2] === 0x73 ? 0x74 : 0x73;
    await writeFile(join(base, sidecarPath), flippedSidecar);
    await assert.rejects(() => runRecoveryCli(['inspect', '--endpoint', 'ep-cli', '--trade-id', tradeId], config, base), err => recoveryErrorCode(err) === 'ASSET_MISMATCH', `${tag}: same-length sidecar flip throws ASSET_MISMATCH`);
    await writeFile(join(base, sidecarPath), Buffer.concat([sidecarBytes, Buffer.from(' ')]));
    await assert.rejects(() => runRecoveryCli(['inspect', '--endpoint', 'ep-cli', '--trade-id', tradeId], config, base), err => recoveryErrorCode(err) === 'ASSET_MISMATCH', `${tag}: length-changed sidecar throws ASSET_MISMATCH`);
    await rm(join(base, sidecarPath));
    await symlink(refExportPath, join(base, sidecarPath));
    await assert.rejects(() => runRecoveryCli(['inspect', '--endpoint', 'ep-cli', '--trade-id', tradeId], config, base), err => recoveryErrorCode(err) === 'INVALID_INPUT', `${tag}: symlinked sidecar throws INVALID_INPUT`);
    await rm(join(base, sidecarPath));
    await writeFile(join(base, sidecarPath), Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
    await assert.rejects(() => runRecoveryCli(['inspect', '--endpoint', 'ep-cli', '--trade-id', tradeId], config, base), err => recoveryErrorCode(err) === 'LIMIT_EXCEEDED', `${tag}: >2MiB sidecar throws LIMIT_EXCEEDED`);
    await writeFile(join(base, sidecarPath), sidecarBytes);

    // 2. CLI argument grammar & reference-file refusal matrix!
    for (const [label, argv] of [
      ['repeated-endpoint', ['inspect', '--endpoint', 'ep-cli', '--endpoint', 'ep-cli', '--trade-id', tradeId]],
      ['zero-positionals', ['--endpoint', 'ep-cli', '--trade-id', tradeId]],
      ['two-positionals', ['inspect', 'extra', '--endpoint', 'ep-cli', '--trade-id', tradeId]],
      ['unknown-command', ['fund', '--endpoint', 'ep-cli', '--trade-id', tradeId]],
      ['missing-endpoint', ['inspect', '--trade-id', tradeId]],
      ['both-trade-id-and-ref', ['inspect', '--endpoint', 'ep-cli', '--trade-id', tradeId, '--reference', refExportPath, '--item', '0']],
      ['neither-trade-id-nor-ref', ['inspect', '--endpoint', 'ep-cli']],
      ['item-without-ref', ['inspect', '--endpoint', 'ep-cli', '--trade-id', tradeId, '--item', '0']],
      ['inspect-with-from', ['inspect', '--endpoint', 'ep-cli', '--trade-id', tradeId, '--from', seller]],
      ['ref-missing-item', ['inspect', '--endpoint', 'ep-cli', '--reference', refExportPath]],
      ['ref-leading-zero-00', ['inspect', '--endpoint', 'ep-cli', '--reference', refExportPath, '--item', '00']],
      ['ref-leading-zero-01', ['inspect', '--endpoint', 'ep-cli', '--reference', refExportPath, '--item', '01']],
      ['ref-oob-item', ['inspect', '--endpoint', 'ep-cli', '--reference', refExportPath, '--item', '2']],
    ]) {
      await assert.rejects(() => runRecoveryCli(argv, config, base), err => recoveryErrorCode(err) === 'INVALID_INPUT', `${tag} argv=${label}: throws INVALID_INPUT`);
    }

    const symRef = join(base, 'sym-ref.json');
    await symlink(refExportPath, symRef);
    await assert.rejects(() => runRecoveryCli(['inspect', '--endpoint', 'ep-cli', '--reference', symRef, '--item', '0'], config, base), err => recoveryErrorCode(err) === 'INVALID_INPUT', `${tag}: symlinked --reference throws INVALID_INPUT`);
    const bigRef = join(base, 'big-ref.json');
    await writeFile(bigRef, Buffer.alloc(128 * 1024 + 1, 0x20));
    await assert.rejects(() => runRecoveryCli(['inspect', '--endpoint', 'ep-cli', '--reference', bigRef, '--item', '0'], config, base), err => recoveryErrorCode(err) === 'LIMIT_EXCEEDED', `${tag}: >128KiB --reference throws LIMIT_EXCEEDED`);

    // 3. End-to-end runRecoveryCli with mocked RPC (`inspect`, `prepare-release`, `prepare-refund`, `prepare-withdraw`, plus valid `--item 1`, H7)!
    const pendingSel = `0x${selectorOf(FUNCTION_SIGNATURES.pendingWithdrawals)}`;
    let cliLatestTsHex = '0x5dc'; // 1500 (< 2000)
    let cliStateIndex = 1;
    let cliPendingCredit = 0n;
    const mockFetch = makeJsonRpcFetch(req => {
      if (req.method === 'eth_chainId') return '0xaa36a7';
      if (req.method === 'eth_getCode') return runtimeHex;
      if (req.method === 'eth_getBlockByNumber') {
        if (req.params[0] === '0x0') return { number: '0x0', hash: genesisHash, timestamp: '0x0' };
        if (req.params[0] === 'finalized' || req.params[0] === '0x10') return { number: '0x10', hash: `0x${'11'.repeat(32)}`, timestamp: '0x500' };
        return { number: '0x11', hash: `0x${'22'.repeat(32)}`, timestamp: cliLatestTsHex };
      }
      if (req.method === 'eth_call') {
        if ((req.params?.[0]?.data ?? '').startsWith(pendingSel)) return `0x${wordHex(cliPendingCredit)}`;
        return encodeGetTradeReturn({ seller, deadline: 2000n, stateIndex: cliStateIndex, buyer, token: ZERO_ADDR, amount: 1000n });
      }
      return '0x0';
    });
    await withMockFetch(mockFetch, async () => {
      const inspected = await runRecoveryCli(['inspect', '--endpoint', 'ep-cli', '--trade-id', tradeId], config, base);
      assert.equal(inspected.trade.state, 'funded', `${tag}: CLI inspect via --trade-id returns funded snapshot`);
      assert.equal(inspected.historicalOnly, true, `${tag}: CLI inspect returns historicalOnly=true`);

      const preparedRel = await runRecoveryCli(['prepare-release', '--endpoint', 'ep-cli', '--reference', refExportPath, '--item', '0', '--from', seller], config, base);
      assert.equal(preparedRel.transaction.data, buildRelease(escrowAddr, tradeId).data, `${tag}: CLI prepare-release via --reference --item 0 builds exact calldata`);

      cliLatestTsHex = '0x7d0'; // 2000 (=== deadline)
      const preparedRef = await runRecoveryCli(['prepare-refund', '--endpoint', 'ep-cli', '--reference', refExportPath, '--item', '1', '--from', buyer], config, base);
      assert.equal(preparedRef.transaction.data, buildRefund(escrowAddr, tradeId2).data, `${tag}: CLI prepare-refund via --reference --item 1 builds exact refund calldata`);

      cliStateIndex = 2; // released with deferred payout credit
      cliPendingCredit = 500n;
      const preparedWd = await runRecoveryCli(['prepare-withdraw', '--endpoint', 'ep-cli', '--trade-id', tradeId, '--from', buyer], config, base);
      assert.equal(preparedWd.transaction.data, buildWithdraw(escrowAddr, buyer, ZERO_ADDR).data, `${tag}: CLI prepare-withdraw builds exact withdraw calldata`);
    });

    // 4. Standalone CLI entry without baked config refuses with TRUST_CONTEXT_REQUIRED (M1: 30s timeout)!
    const cliEntry = resolve(ROOT, 'scripts/recovery/evm-cli.mjs');
    const cRaw = spawnSync(process.execPath, ['--import', resolve(ROOT, 'scripts/test-support/register-tsx.mjs'), cliEntry, 'inspect'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.equal(cRaw.status, 1, `${tag}: standalone evm-cli.mjs without baked config exits 1`);
    assert.deepEqual(JSON.parse(cRaw.stdout), { ok: false, error: { code: 'TRUST_CONTEXT_REQUIRED' } }, `${tag}: standalone evm-cli.mjs outputs TRUST_CONTEXT_REQUIRED`);
  });
});
