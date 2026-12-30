/**
 * Shared helpers for the Sepolia test-network kit (G25). Read-only JSON-RPC, chain identity constants with their
 * primary-source provenance, and artifact digests. Nothing here holds, prints or transmits a private key, and RPC
 * URLs (which may embed a provider API key) are never logged.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import fsPromises, { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { resolveTool } from '../lib/tool-path.mjs';
import { keccak256 } from '../../packages/wallet/src/evm-terms.ts';
import { SEPOLIA_NETWORK } from '../../apps/web/src/testnet/sepolia-network.ts';

/** Sepolia identity (provenance in apps/web/src/testnet/sepolia-network.ts). Checked against the node before any send. */
export const SEPOLIA = Object.freeze({ chainId: BigInt(SEPOLIA_NETWORK.chainIdentity), genesisHash: SEPOLIA_NETWORK.genesisHash });
export const EVM_DIR = fileURLToPath(new URL('../../contracts/evm/', import.meta.url));
/**
 * Deployment ids the kit accepts: the intersection of the G11 registry id, the G16 terms/trade-binding identifier and
 * the recovery profile grammar, so a recorded id is usable by every later tool. D3 leaves the naming rule for new ids
 * (for example `escrow-sepolia-v2`) to the owner; the kit enforces only this grammar and never reuses an id for a new
 * address (DEPLOYMENT_ID_REBOUND).
 */
export const isDeploymentId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);
/** The CLIs' default deployment id (the first Sepolia deployment). Library entry points require an explicit id. */
export const CLI_DEFAULT_DEPLOYMENT_ID = 'escrow-sepolia-v1';

/**
 * `parseArgs` (strict, as before) that also reports the first option given more than once as `repeated`, so a CLI can
 * refuse it (OPTION_REPEATED) instead of silently taking the last value, as parseArgs would.
 */
export function parseSingleOptions(config) {
  const { tokens, ...parsed } = parseArgs({ ...config, tokens: true });
  const names = tokens.filter(token => token.kind === 'option').map(token => token.name);
  return { ...parsed, repeated: names.find((name, index) => names.indexOf(name) !== index) };
}
export const ROOT = fileURLToPath(new URL('../../', import.meta.url));

export const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');
const run = promisify(execFile);

const FORGE_BASE_ENV = new Set(['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SystemRoot', 'USERPROFILE']);
function sanitizePath(searchPath) {
  return searchPath.split(delimiter).filter(entry => {
    if (!entry || !isAbsolute(entry)) return false;
    try {
      const info = statSync(entry);
      return info.isDirectory() && (info.mode & 0o002) === 0;
    } catch {
      return false;
    }
  }).join(delimiter);
}

/**
 * Environment for a Forge child: OS basics, the checked compiler path and SEPOLIA_RPC_URL (read by foundry.toml), plus `extra`,
 * which carries the one key that script reads and controlled per-run runtime settings. Ambient compiler/profile/config overrides and the other parties' private keys are dropped.
 */
export function forgeEnv(env, extra = {}) {
  const out = {};
  for (const [name, value] of Object.entries(env ?? {})) {
    if (typeof value !== 'string') continue;
    if (name === 'PATH') out.PATH = sanitizePath(value);
    else if (FORGE_BASE_ENV.has(name) || (name === 'FOUNDRY_SOLC' && value.length > 0) || name === 'SEPOLIA_RPC_URL') out[name] = value;
  }
  return { ...out, ...extra, FOUNDRY_CONFIG: resolve(EVM_DIR, 'foundry.toml'), FOUNDRY_PROFILE: 'default' };
}

export { isMain } from '../lib/is-main.mjs';

/** Toolchain pins, as recorded in contracts/evm/README.md (the kit test checks the README agrees). */
export const TOOLCHAIN = Object.freeze({
  forgeVersion: '1.5.1-v1.5.1', forgeCommit: 'b0a9dd9ceda36f63e2326ce530c10e6916f4b8a2',
  forgeSha256: 'a39fc1913b53dde6a35b603756f65d799e13817ef694107ec0d3704c20435cce',
  solcVersion: '0.8.30', solcSha256: 'f3e987dc6ecebd4bd350c48edcbc320b46cf9e3109bd3fc3d88f1acaf4c428f7',
});
export class KitError extends Error { constructor(code) { super(code); this.name = 'KitError'; this.code = code; } }

const MAX_TOOL_BINARY_BYTES = 512 * 1024 * 1024;
const sameFileStat = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

/**
 * Hash a regular non-symlink binary using O_NOFOLLOW | O_NONBLOCK and pre/post (dev, ino, size, mtime, ctime)
 * verification so symlinks, non-regular files, and TOCTOU replacements fail closed.
 */
export async function sha256File(filePath) {
  if (typeof filePath !== 'string' || !filePath) throw new KitError('TOOLCHAIN_MISSING');
  let initial;
  try { initial = await fsPromises.lstat(filePath, { bigint: true }); }
  catch (error) { throw new KitError(error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 'TOOLCHAIN_MISSING' : 'TOOLCHAIN_MISMATCH'); }
  if (initial.isSymbolicLink() || !initial.isFile() || initial.size < 1n || initial.size > BigInt(MAX_TOOL_BINARY_BYTES)) throw new KitError('TOOLCHAIN_MISMATCH');
  let handle;
  try { handle = await fsPromises.open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
  catch (error) { throw new KitError(error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 'TOOLCHAIN_MISSING' : 'TOOLCHAIN_MISMATCH'); }
  const buffer = Buffer.allocUnsafe(65536), hash = createHash('sha256');
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameFileStat(initial, opened)) throw new KitError('TOOLCHAIN_MISMATCH');
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, length);
      if (!bytesRead) break;
      length += bytesRead;
      if (BigInt(length) > opened.size) throw new KitError('TOOLCHAIN_MISMATCH');
      hash.update(buffer.subarray(0, bytesRead));
    }
    const after = await handle.stat({ bigint: true });
    if (BigInt(length) !== opened.size || !sameFileStat(opened, after)) throw new KitError('TOOLCHAIN_MISMATCH');
    return hash.digest('hex');
  } finally {
    buffer.fill(0);
    await handle.close();
  }
}

async function resolveForgePath(searchPath) {
  let candidate = null;
  try { candidate = resolveTool('forge', searchPath ?? ''); }
  catch { candidate = null; }
  for (const directory of String(searchPath ?? '').split(delimiter)) {
    if (!directory) continue;
    const entry = join(directory, 'forge');
    if (candidate !== null && entry === candidate) break;
    try {
      if (statSync(entry).isFile()) {
        accessSync(entry, constants.X_OK);
        throw new KitError('TOOLCHAIN_MISMATCH');
      }
    } catch (error) {
      if (error instanceof KitError) throw error;
    }
  }
  if (candidate === null) throw new KitError('TOOLCHAIN_MISSING');
  let resolved;
  try { resolved = await fsPromises.realpath(candidate); }
  catch (error) { throw new KitError(error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 'TOOLCHAIN_MISSING' : 'TOOLCHAIN_MISMATCH'); }
  let dirInfo, targetInfo;
  try {
    dirInfo = await fsPromises.lstat(dirname(resolved));
    targetInfo = await fsPromises.lstat(resolved);
  } catch (error) {
    throw new KitError(error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 'TOOLCHAIN_MISSING' : 'TOOLCHAIN_MISMATCH');
  }
  if (!dirInfo.isDirectory() || (dirInfo.mode & 0o002) !== 0 || targetInfo.isSymbolicLink() || !targetInfo.isFile() || (targetInfo.mode & 0o002) !== 0) {
    throw new KitError('TOOLCHAIN_MISMATCH');
  }
  return resolved;
}

async function checkSolcPath(solcPath) {
  if (typeof solcPath !== 'string' || !solcPath || !isAbsolute(solcPath)) throw new KitError('TOOLCHAIN_MISMATCH');
  let dirInfo, realDirInfo, fileInfo;
  try {
    dirInfo = await fsPromises.lstat(dirname(solcPath));
    realDirInfo = await fsPromises.lstat(await fsPromises.realpath(dirname(solcPath)));
  } catch (error) {
    throw new KitError(error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 'TOOLCHAIN_MISSING' : 'TOOLCHAIN_MISMATCH');
  }
  if (!dirInfo.isDirectory() || (dirInfo.mode & 0o002) !== 0 || !realDirInfo.isDirectory() || (realDirInfo.mode & 0o002) !== 0) {
    throw new KitError('TOOLCHAIN_MISMATCH');
  }
  try { fileInfo = await fsPromises.lstat(solcPath); }
  catch (error) { throw new KitError(error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 'TOOLCHAIN_MISSING' : 'TOOLCHAIN_MISMATCH'); }
  if (fileInfo.isSymbolicLink() || !fileInfo.isFile() || (fileInfo.mode & 0o002) !== 0) {
    throw new KitError('TOOLCHAIN_MISMATCH');
  }
}

/** Compiler-affecting effective settings, including values otherwise inherited from global config.
 * This is the pinned deployment recipe; an unusual local setup fails rather than silently changing artifact identity.
 */
const EFFECTIVE_RECIPE = Object.freeze({
  src: 'src', test: 'test', script: 'script', out: 'out', libs: ['lib'],
  auto_detect_remappings: false,
  remappings: ['forge-std/=lib/forge-std/src/', '@openzeppelin/contracts/=lib/openzeppelin-contracts/contracts/'],
  libraries: [], evm_version: 'cancun', auto_detect_solc: false, optimizer: true, optimizer_runs: 200,
  optimizer_details: null, via_ir: false, use_literal_content: false, bytecode_hash: 'ipfs', cbor_metadata: true,
  revert_strings: null, additional_compiler_profiles: [], compilation_restrictions: [],
});
export function checkFoundryRecipe(config, solc = TOOLCHAIN.solcVersion) {
  if (typeof config !== 'object' || config === null || Array.isArray(config) || config.solc !== solc ||
      Object.entries(EFFECTIVE_RECIPE).some(([key, value]) => JSON.stringify(config[key]) !== JSON.stringify(value))) throw new KitError('TOOLCHAIN_MISMATCH');
}

async function runToolchainChecks(env = process.env, pin = TOOLCHAIN) {
  const childEnv = forgeEnv(env);
  const forgePath = await resolveForgePath(childEnv.PATH);
  if (await sha256File(forgePath) !== pin.forgeSha256) throw new KitError('TOOLCHAIN_MISMATCH');
  const solcOverride = typeof env?.FOUNDRY_SOLC === 'string' && env.FOUNDRY_SOLC.length > 0 ? env.FOUNDRY_SOLC : undefined;
  const solcPath = solcOverride ?? resolve(env?.HOME || homedir(), '.svm', pin.solcVersion, `solc-${pin.solcVersion}`);
  await checkSolcPath(solcPath);
  if (await sha256File(solcPath) !== pin.solcSha256) throw new KitError('TOOLCHAIN_MISMATCH');
  let version;
  try { version = (await run(forgePath, ['--version'], { env: childEnv })).stdout; } catch { throw new KitError('TOOLCHAIN_MISMATCH'); }
  const forgeVersion = /forge Version: (\S+)/.exec(version)?.[1], forgeCommit = /Commit SHA: ([0-9a-f]{40})/.exec(version)?.[1];
  if (forgeVersion !== pin.forgeVersion || forgeCommit !== pin.forgeCommit) throw new KitError('TOOLCHAIN_MISMATCH');
  let config;
  try { config = JSON.parse((await run(forgePath, ['config', '--json'], { cwd: EVM_DIR, env: childEnv })).stdout); }
  catch { throw new KitError('TOOLCHAIN_MISMATCH'); }
  checkFoundryRecipe(config, solcOverride ?? pin.solcVersion);
  return {
    forgePath,
    toolchain: { forgeVersion, forgeCommit, forgeSha256: pin.forgeSha256, solcVersion: pin.solcVersion, solcSha256: pin.solcSha256 },
  };
}

/** Verifies the toolchain against the committed pin and returns `{ forgePath, toolchain }` from a single check. */
export async function inspectToolchain(env = process.env) {
  return runToolchainChecks(env, TOOLCHAIN);
}

export async function verifyToolchain(env = process.env, pin = TOOLCHAIN) {
  return (await runToolchainChecks(env, pin)).toolchain;
}

/** The forge on PATH and the solc Foundry will use must be the pinned ones; returns what was checked, for the record. */
export async function checkToolchain(env = process.env) {
  return verifyToolchain(env, TOOLCHAIN);
}

/** Verifies the pinned toolchain and returns the verified absolute `forge` binary path. */
export async function verifiedForgePath(env = process.env, pin = TOOLCHAIN) {
  return (await runToolchainChecks(env, pin)).forgePath;
}

/**
 * The contract sources must be exactly the committed ones, so the recorded sourceCommit is what was built: no modified,
 * staged or untracked file under contracts/evm (build outputs are git-ignored) and no submodule off its pinned commit.
 */
export async function checkCleanSource(root = ROOT) {
  let status, submodules;
  try {
    status = (await run('git', ['status', '--porcelain', '--untracked-files=all', '--', 'contracts/evm'], { cwd: root })).stdout;
    submodules = (await run('git', ['submodule', 'status'], { cwd: root })).stdout.split('\n').filter(line => line.includes(' contracts/evm/lib/'));
  } catch { throw new KitError('SOURCE_STATUS_UNAVAILABLE'); }
  if (status.trim() !== '' || submodules.some(line => /^[-+U]/.test(line))) throw new KitError('DIRTY_SOURCE');
  return (await run('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();
}
export const keccakHex = bytes => Buffer.from(keccak256(bytes)).toString('hex');
export const hexToBytes = hex => { const clean = hex.startsWith('0x') ? hex.slice(2) : hex; if (!/^(?:[0-9a-f]{2})*$/i.test(clean)) throw new Error('INVALID_HEX'); return Uint8Array.from(Buffer.from(clean, 'hex')); };

/** A secp256k1 key as Forge's vm.envUint reads it (0x-prefixed lowercase hex), or undefined when malformed. */
export const forgeKey = value => /^(0x)?[0-9a-f]{64}$/i.test(value ?? '') ? `0x${value.replace(/^0x/i, '').toLowerCase()}` : undefined;

/**
 * The registry's public endpoint is signed and shipped in the testnet bundle, so it must carry no credential of the
 * private RPC URLs: their userinfo, query values, or any long (key-like) host label or path segment. Keyless URLs may repeat.
 * Every nonempty query value is conservatively sensitive, including short/repeated values. Empty values are inert.
 * Limits are local publication safeguards, not RPC wire limits; an uninspectable oversized URL refuses publication.
 */
const MAX_ENDPOINT_DECODE_LAYERS = 16;
/** Percent-escape hex digits are case-insensitive (RFC 3986 section 2.1): compare them in one canonical case. */
const upperEscapes = text => text.replace(/%[0-9a-f]{2}/gi, escape => escape.toUpperCase());
/** Decodes each run of well-formed %XX escapes; a run that is not valid UTF-8, and any other text, stays literal. Never throws. */
const decodeEscapeRuns = text => text.replace(/(?:%[0-9a-f]{2})+/gi, run => { try { return decodeURIComponent(run); } catch { return run; } });
export function leaksPrivateRpc(publicEndpoint, privateUrls) {
  const endpoint = String(publicEndpoint ?? '');
  if (endpoint.length > 2048) return true;
  // Every decoding layer down to a fixed point is inspected, so repeated encoding cannot hide a credential.
  // The endpoint as given must be well formed; a malformed escape there refuses publication as uninspectable.
  let first; try { first = decodeURIComponent(endpoint); } catch { return true; }
  const layers = [endpoint];
  for (let current = endpoint, next = first; next !== current;) {
    if (layers.length > MAX_ENDPOINT_DECODE_LAYERS) return true; // Nested past the bound: uninspectable.
    layers.push(next); current = next;
    // Deeper layers decode only well-formed escape runs: a literal '%' produced by a valid %25 stays literal text
    // instead of making an inspected endpoint uninspectable.
    next = decodeEscapeRuns(current);
  }
  const haystacks = layers.map(layer => [layer, upperEscapes(layer), layer.toLowerCase()]);
  const contains = (part, caseInsensitive = false) => {
    if (!part) return false;
    const variants = new Set([part, encodeURIComponent(part)]);
    try { variants.add(decodeURIComponent(part)); } catch { /* Malformed percent text remains literal. */ }
    // Form encoding: '+' and space are the same character in a query value, so check both spellings.
    for (const value of [...variants]) for (const form of [value.replaceAll(' ', '+'), value.replaceAll('+', ' '), value.replaceAll('+', '%2B')]) variants.add(form);
    return [...variants].some(value => {
      const canonical = upperEscapes(value), lower = value.toLowerCase();
      return haystacks.some(([layer, upper, folded]) => layer.includes(value) || upper.includes(canonical) || (caseInsensitive && folded.includes(lower)));
    });
  };
  return privateUrls.some(value => {
    if (typeof value !== 'string' || !value) return false;
    if (value.length > 8192) return true;
    let secret; try { secret = new URL(value); } catch { return false; }
    const credentials = [secret.username, secret.password, secret.search.slice(1)].filter(part => part.length > 0);
    let values = 0;
    for (const part of secret.searchParams.values()) {
      if (++values > 128) return true;
      if (contains(part)) return true;
    }
    // Raw (not form-decoded) query values, exactly as an operator would copy them.
    for (const pair of secret.search.slice(1).split('&')) {
      if (++values > 256) return true;
      if (contains(pair.slice(pair.indexOf('=') + 1))) return true;
    }
    // DNS labels are case-insensitive and URL parsing lowercases/punycodes them: match host labels ignoring case,
    // including the label exactly as written in the private string.
    const rawHost = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?([^/?#:]*)/i.exec(value)?.[1] ?? '';
    const hostLabels = [...secret.hostname.split('.'), ...rawHost.split('.')].filter(part => part.length >= 16);
    if (hostLabels.some(part => contains(part, true))) return true;
    const keyLike = secret.pathname.split('/').filter(part => part.length >= 16);
    return [...credentials, ...keyLike].some(part => contains(part));
  });
}

/** True for a plain-HTTP URL whose host is loopback (local anvil); anything else must use HTTPS. */
export function isLoopbackUrl(url) {
  let host; try { host = new URL(url).hostname; } catch { return false; }
  return host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

export class RpcError extends Error { constructor(code) { super(`RPC ${code}`); this.name = 'RpcError'; this.code = code; } }

/** Local tool transport bound; paged logs must fit one bounded response. */
export const MAX_RPC_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_RPC_REVERT_BYTES = 65_536;
/** Minimal bounded JSON-RPC client. Fixed errors never echo the URL or response body. */
export function rpcClient(url, { timeoutMs = 20_000 } = {}) {
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new RpcError('RPC_URL_MISSING');
  if (url.startsWith('http://') && !isLoopbackUrl(url)) throw new RpcError('RPC_URL_INSECURE');
  let parsed;
  try { parsed = new URL(url); } catch { throw new RpcError('RPC_URL_MISSING'); }
  if (parsed.username || parsed.password) throw new RpcError('RPC_URL_INVALID');
  let sequence = 0;
  return async function rpc(method, params = [], { includeRevertData = false } = {}) {
    const id = ++sequence;
    let response, reader;
    try {
      response = await fetch(url, { method: 'POST', redirect: 'error', credentials: 'omit',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }), signal: AbortSignal.timeout(timeoutMs) });
    } catch { throw new RpcError('RPC_UNREACHABLE'); }
    if (response.redirected || !response.ok) {
      if (response.body) void response.body.cancel().catch(() => undefined);
      throw new RpcError(response.redirected ? 'RPC_REDIRECTED' : `RPC_HTTP_${response.status}`);
    }
    let body;
    try {
      const declared = response.headers.get('content-length');
      if (declared !== null && (!/^(0|[1-9][0-9]*)$/.test(declared) || Number(declared) > MAX_RPC_RESPONSE_BYTES)) throw new RpcError('RPC_RESPONSE_TOO_LARGE');
      if (!response.body) throw new RpcError('RPC_MALFORMED');
      reader = response.body.getReader();
      const chunks = []; let size = 0, reads = 0;
      for (;;) {
        if (++reads > 65536) throw new RpcError('RPC_RESPONSE_TOO_LARGE');
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > MAX_RPC_RESPONSE_BYTES) throw new RpcError('RPC_RESPONSE_TOO_LARGE');
        chunks.push(next.value);
      }
      const bytes = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch (error) {
      throw error instanceof RpcError ? error : new RpcError('RPC_MALFORMED');
    } finally { if (reader) void reader.cancel().catch(() => undefined); else if (response.body) void response.body.cancel().catch(() => undefined); }
    if (typeof body !== 'object' || body === null || Array.isArray(body) || body.jsonrpc !== '2.0' || body.id !== id ||
        Object.hasOwn(body, 'error') === Object.hasOwn(body, 'result')) throw new RpcError('RPC_MALFORMED');
    if (Object.hasOwn(body, 'error')) {
      if (typeof body.error !== 'object' || body.error === null || !Number.isSafeInteger(body.error.code)) throw new RpcError('RPC_MALFORMED');
      const error = new RpcError(`RPC_ERROR_${body.error.code}`);
      // Control probes need custom-error bytes, never the provider's message, nested data or arbitrary fields.
      // This opt-in is limited to eth_call and a bounded, even-length hexadecimal value.
      const data = body.error.data;
      if (includeRevertData && method === 'eth_call' && typeof data === 'string' && data.length <= 2 + MAX_RPC_REVERT_BYTES * 2 && /^0x(?:[0-9a-f]{2})*$/i.test(data)) {
        Object.defineProperty(error, 'revertData', { value: data.toLowerCase(), enumerable: true });
      }
      throw error;
    }
    return body.result;
  };
}

/** Chain id and genesis hash as reported by the node. */
export async function chainIdentity(rpc) {
  const chainId = BigInt(await rpc('eth_chainId'));
  const genesis = await rpc('eth_getBlockByNumber', ['0x0', false]);
  if (typeof genesis?.hash !== 'string' || !/^0x[0-9a-f]{64}$/.test(genesis.hash)) throw new RpcError('RPC_MALFORMED');
  return { chainId, genesisHash: genesis.hash };
}

/** Pinned-toolchain BasicEscrow artifact: creation and runtime bytecode as built by `forge build`. */
export async function escrowArtifact() {
  const artifact = JSON.parse(await readFile(new URL('../../contracts/evm/out/BasicEscrow.sol/BasicEscrow.json', import.meta.url), 'utf8'));
  const creation = hexToBytes(artifact.bytecode.object), runtime = hexToBytes(artifact.deployedBytecode.object);
  if (creation.length === 0 || runtime.length === 0) throw new Error('ARTIFACT_EMPTY');
  return { creation, runtime, creationSha256: sha256Hex(creation), runtimeKeccak: keccakHex(runtime) };
}
