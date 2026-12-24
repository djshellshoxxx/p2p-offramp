/** Check a finished static directory against an independently retained local build inventory. */
import { createHash } from 'node:crypto';
import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { scanBuild } from '../apps/web/scripts/build.mjs';
import { isMain } from './lib/is-main.mjs';

const inventoryName = 'local-build-evidence.json';

const MODES = { default: { syntheticDemo: false, publicDemo: false, testnet: false }, demo: { syntheticDemo: true, publicDemo: false, testnet: false },
  'pages-demo': { syntheticDemo: true, publicDemo: true, testnet: false }, testnet: { syntheticDemo: false, publicDemo: false, testnet: true } };
const USAGE = 'Usage: node scripts/verify-web-artifact.mjs [--default|--demo|--pages-demo|--testnet] DIRECTORY RETAINED_EVIDENCE_FILE';

/** The scan mode is the operator's choice. A retained reference can only be checked against it, never select it. */
export async function verifyWebArtifact(directory, referenceFile, options = {}) {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) throw new Error('UNSUPPORTED_VERIFY_MODE');
  const { mode = 'default' } = options;
  if (typeof mode !== 'string' || !Object.hasOwn(MODES, mode)) throw new Error('UNSUPPORTED_VERIFY_MODE');
  const flags = MODES[mode];
  const root = await realpath(directory);
  const referencePath = await realpath(referenceFile);
  const fromRoot = relative(root, referencePath);
  if (fromRoot !== '..' && !fromRoot.startsWith('..' + sep) && !isAbsolute(fromRoot)) {
    throw new Error('INDEPENDENT_EVIDENCE_REQUIRED');
  }
  // Map only a missing inventory to an integrity failure; other stat errors are real failures and propagate.
  let copiedInventory;
  try {
    copiedInventory = await stat(join(root, inventoryName));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (!copiedInventory?.isFile()) throw new Error('ARTIFACT_INTEGRITY_MISMATCH');
  // One handle for the identity check and the read, so the reference cannot be swapped between them.
  const handle = await open(referencePath, 'r');
  let bytes;
  try {
    const referenceStat = await handle.stat();
    if (!referenceStat.isFile()) throw new Error('INVALID_LOCAL_BUILD_EVIDENCE');
    if (referenceStat.dev === copiedInventory.dev && referenceStat.ino === copiedInventory.ino) {
      throw new Error('INDEPENDENT_EVIDENCE_REQUIRED');
    }
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  const expected = JSON.parse(bytes);
  if (expected?.version !== 1 || expected.ReleaseEnabled !== 0 || expected.signedRelease !== false ||
      expected.releaseAcceptance !== false || typeof expected.syntheticDemo !== 'boolean' ||
      typeof expected.testnet !== 'boolean' || (expected.publicDemo !== undefined && typeof expected.publicDemo !== 'boolean') ||
      (expected.syntheticDemo && expected.testnet) || !Array.isArray(expected.assets)) {
    throw new Error('INVALID_LOCAL_BUILD_EVIDENCE');
  }
  if (expected.syntheticDemo !== flags.syntheticDemo || (expected.publicDemo ?? false) !== flags.publicDemo || expected.testnet !== flags.testnet) throw new Error('BUILD_MODE_MISMATCH');
  const actual = await scanBuild(root, flags);
  // buildWeb writes this inventory after hashing its payload. Check its bytes separately.
  const inventory = actual.assets.find(asset => asset.path === inventoryName);
  const referenceSha256 = createHash('sha256').update(bytes).digest('hex');
  const payload = actual.assets.filter(asset => asset.path !== inventoryName);
  if (inventory?.sha256 !== referenceSha256 || !isDeepStrictEqual(payload, expected.assets)) {
    throw new Error('ARTIFACT_INTEGRITY_MISMATCH');
  }
  return { mode, verifiedAssets: payload.length, referenceSha256, syntheticDemo: actual.syntheticDemo, publicDemo: actual.publicDemo, testnet: actual.testnet };
}

export function parseVerifyArgs(argv) {
  const flags = argv.filter(arg => arg.startsWith('-'));
  const positional = argv.filter(arg => !arg.startsWith('-'));
  const modes = flags.filter(flag => ['--default', '--demo', '--pages-demo', '--testnet'].includes(flag)).map(flag => flag.slice(2));
  if (flags.length > 1 || modes.length !== flags.length || positional.length !== 2) {
    throw Object.assign(new Error(USAGE), { code: 'USAGE' });
  }
  return { directory: positional[0], referenceFile: positional[1], mode: modes[0] ?? 'default' };
}

if (isMain(import.meta.url)) {
  try {
    const { directory, referenceFile, mode } = parseVerifyArgs(process.argv.slice(2));
    console.log(JSON.stringify(await verifyWebArtifact(directory, referenceFile, { mode })));
  } catch (error) {
    console.error(error.message);
    // 2: malformed invocation; 1: the artifact or its reference failed verification.
    process.exitCode = error?.code === 'USAGE' ? 2 : 1;
  }
}
