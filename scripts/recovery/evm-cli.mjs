/** Portable Node entry point. Its original profile and artifact hashes are baked in by the trusted builder. */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseRecoveryReferenceExportBytes } from '../../packages/schemas/index.ts';
import { inspectEvmRecovery, prepareEvmRecovery, verifyEvmSettlement, verifyEvmWithdrawal, refuseRecovery, recoveryErrorCode } from './evm-recovery.mjs';
import { isMain } from '../sepolia/lib.mjs';
const sha = value => createHash('sha256').update(value).digest('hex');
const TRADE_ID = /^[0-9a-f]{64}$/;
const COMMANDS = ['inspect', 'prepare-release', 'prepare-refund', 'prepare-withdraw', 'verify-settlement', 'verify-withdrawal'];
const RECOVERY_CLI_USAGE = [
  'Usage:',
  '  node recover.mjs inspect --endpoint <id> (--trade-id <64-hex> | --reference <path> --item <index>)',
  '  node recover.mjs prepare-release --endpoint <id> (--trade-id <64-hex> | --reference <path> --item <index>) --from <0x-address>',
  '  node recover.mjs prepare-refund --endpoint <id> (--trade-id <64-hex> | --reference <path> --item <index>) --from <0x-address>',
  '  node recover.mjs prepare-withdraw --endpoint <id> (--trade-id <64-hex> | --reference <path> --item <index>) --from <0x-address>',
  '  node recover.mjs verify-settlement --endpoint <id> (--trade-id <64-hex> | --reference <path> --item <index>) --hash <0x-tx-hash>',
  '  node recover.mjs verify-withdrawal --endpoint <id> --hash <0x-tx-hash> --recipient <0x-address> --token <0x-address>',
  '',
  'Historical canonical-EVM recovery only. Prepares unsigned calls and verifies finalized transactions; never signs or sends.',
  'Options:',
  '  --endpoint <id>        Approved endpoint ID from registry.json',
  '  --trade-id <64-hex>    64 lowercase hex digits without a 0x prefix',
  '  --reference <path>     Private offline recovery reference JSON file (use with --item)',
  '  --item <index>         Zero-based index into the reference file\'s items array',
  '  --from <0x-address>    Nonzero 0x-prefixed 40-lowercase-hex caller address',
  '  --hash <0x-tx-hash>    0x-prefixed 64-lowercase-hex transaction hash',
  '  --recipient <0x-addr>  Nonzero 0x-prefixed 40-lowercase-hex recipient address',
  '  --token <0x-addr>      0x-prefixed 40-lowercase-hex token address (zero address for native)',
  '  -h, --help             Display this help text and exit',
].join('\n');

async function readBounded(path, max, invalidCode = 'INVALID_INPUT') {
  // Referenced files and the bundled sidecars must stay the same regular file from path check through read.
  const limitCode = invalidCode === 'ASSET_MISMATCH' ? 'ASSET_MISMATCH' : 'LIMIT_EXCEEDED';
  try {
    const initial = await lstat(path, { bigint: true });
    if (!initial.isFile() || initial.isSymbolicLink()) return refuseRecovery(invalidCode);
    if (initial.size > BigInt(max)) return refuseRecovery(limitCode);
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
    try {
      const sameFile = stat => stat.isFile() && stat.dev === initial.dev && stat.ino === initial.ino && stat.size === initial.size;
      if (!sameFile(await file.stat({ bigint: true }))) return refuseRecovery(invalidCode);
      const bytes = Buffer.alloc(max + 1); let size = 0;
      for (;;) {
        const { bytesRead } = await file.read(bytes, size, bytes.length - size, null);
        if (!bytesRead) break;
        size += bytesRead;
        if (size > max) return refuseRecovery(limitCode);
      }
      if (!sameFile(await file.stat({ bigint: true })) || BigInt(size) !== initial.size) return refuseRecovery(invalidCode);
      return bytes.subarray(0, size);
    } finally { await file.close(); }
  } catch (error) {
    const code = recoveryErrorCode(error);
    if (code === limitCode || code === invalidCode) throw error;
    return refuseRecovery(invalidCode);
  }
}

function parseCliArgs(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true, strict: true, tokens: true,
      options: {
        endpoint: { type: 'string' }, 'trade-id': { type: 'string' }, reference: { type: 'string' },
        item: { type: 'string' }, from: { type: 'string' },
        hash: { type: 'string' }, recipient: { type: 'string' }, token: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch {
    // Argument-parser errors are input refusals. The underlying message can contain caller input.
    return refuseRecovery('INVALID_INPUT');
  }
  const seenOptions = new Set();
  for (const token of parsed.tokens) {
    if (token.kind !== 'option') continue;
    if (seenOptions.has(token.name)) return refuseRecovery('INVALID_INPUT');
    seenOptions.add(token.name);
  }
  if (parsed.values.help) {
    if (seenOptions.size !== 1 || parsed.positionals.length > 1 || (parsed.positionals.length === 1 && !COMMANDS.includes(parsed.positionals[0]))) {
      return refuseRecovery('INVALID_INPUT');
    }
    return { help: true };
  }
  return { help: false, values: parsed.values, positionals: parsed.positionals };
}

export async function runRecoveryCli(argv, config, directory = dirname(fileURLToPath(import.meta.url))) {
  let parsed = null;
  try { parsed = parseCliArgs(argv); } catch { /* defer non-help input refusals until trust context and sidecars are checked */ }
  if (parsed?.help) return Object.freeze({ kind: 'help', usage: RECOVERY_CLI_USAGE });
  if (!config) return refuseRecovery('TRUST_CONTEXT_REQUIRED');
  // Sidecars cannot replace the executable's original deployment or ABI pins.
  for (const [path, expected] of Object.entries(config.expected)) {
    const bytes = await readBounded(resolve(directory, path), 2 * 1024 * 1024, 'ASSET_MISMATCH');
    if (bytes.length !== expected.bytes || sha(bytes) !== expected.sha256) return refuseRecovery('ASSET_MISMATCH');
  }
  if (!parsed) return refuseRecovery('INVALID_INPUT');
  const { values, positionals } = parsed;
  const [command] = positionals, verifying = command === 'verify-settlement' || command === 'verify-withdrawal';
  // A verification takes its hash explicitly, never from a reference file. A withdrawal names a recipient and asset, never a trade.
  if (verifying !== (values.hash !== undefined) || verifying && values.from !== undefined ||
      (command === 'verify-withdrawal') !== (values.recipient !== undefined) || (command === 'verify-withdrawal') !== (values.token !== undefined)) return refuseRecovery('INVALID_INPUT');
  if (command === 'verify-withdrawal') {
    if (positionals.length !== 1 || !values.endpoint || values['trade-id'] !== undefined || values.reference !== undefined || values.item !== undefined) return refuseRecovery('INVALID_INPUT');
    return verifyEvmWithdrawal({ profile: config.profile, endpointId: values.endpoint, hash: values.hash, recipient: values.recipient, token: values.token });
  }
  if (positionals.length !== 1 || !COMMANDS.includes(command) || !values.endpoint ||
      (values['trade-id'] !== undefined) === (values.reference !== undefined) || values.reference === '' || values.item !== undefined && values.reference === undefined ||
      command === 'inspect' && values.from !== undefined) return refuseRecovery('INVALID_INPUT');
  let binding;
  if (values.reference !== undefined) {
    if (!/^(?:0|[1-9][0-9]?)$/.test(values.item ?? '')) return refuseRecovery('INVALID_INPUT');
    const rawReference = await readBounded(values.reference, 128 * 1024);
    let exported;
    try { exported = parseRecoveryReferenceExportBytes(new Uint8Array(rawReference)); }
    catch { return refuseRecovery('INVALID_INPUT'); }
    const item = exported.items[Number(values.item)]; if (!item) return refuseRecovery('INVALID_INPUT'); binding = item.binding;
  } else {
    if (!TRADE_ID.test(values['trade-id'])) return refuseRecovery('INVALID_INPUT');
    binding = { chain: 'evm', networkId: config.profile.networkId, deploymentId: config.profile.deploymentId, tradeId: values['trade-id'] };
  }
  const options = { profile: config.profile, binding, endpointId: values.endpoint };
  if (command === 'verify-settlement') return verifyEvmSettlement({ ...options, hash: values.hash });
  return command === 'inspect' ? inspectEvmRecovery(options) : prepareEvmRecovery({ ...options, action: command.slice(8), from: values.from });
}
if (isMain(import.meta.url)) {
  try {
    const config = typeof __P2P_EVM_RECOVERY_CONFIG__ === 'undefined' ? null : __P2P_EVM_RECOVERY_CONFIG__;
    const value = await runRecoveryCli(process.argv.slice(2), config);
    if (value?.kind === 'help') console.log(value.usage);
    else console.log(JSON.stringify({ ok: true, value }));
  } catch (error) { console.log(JSON.stringify({ ok: false, error: { code: recoveryErrorCode(error) } })); process.exitCode = 1; }
}
