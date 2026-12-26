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
async function readBounded(path,max) {
  // Referenced files and the bundled sidecars must stay the same regular file from path check through read.
  const initial = await lstat(path,{bigint:true});
  if (!initial.isFile() || initial.isSymbolicLink()) return refuseRecovery('INVALID_INPUT');
  if (initial.size > BigInt(max)) return refuseRecovery('LIMIT_EXCEEDED');
  const file = await open(path,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
  try {
    const sameFile = stat => stat.isFile() && stat.dev === initial.dev && stat.ino === initial.ino && stat.size === initial.size;
    if (!sameFile(await file.stat({bigint:true}))) return refuseRecovery('INVALID_INPUT');
    const bytes = Buffer.alloc(max+1); let size=0;
    for (;;) { const {bytesRead} = await file.read(bytes,size,bytes.length-size,null); if (!bytesRead) break; size+=bytesRead; if (size > max) return refuseRecovery('LIMIT_EXCEEDED'); }
    if (!sameFile(await file.stat({bigint:true})) || BigInt(size) !== initial.size) return refuseRecovery('INVALID_INPUT');
    return bytes.subarray(0,size);
  } finally { await file.close(); }
}
export async function runRecoveryCli(argv,config,directory=dirname(fileURLToPath(import.meta.url))) {
  if (!config) return refuseRecovery('TRUST_CONTEXT_REQUIRED');
  // Sidecars cannot replace the executable's original deployment or ABI pins.
  for (const [path,expected] of Object.entries(config.expected)) {
    const bytes = await readBounded(resolve(directory,path),2*1024*1024);
    if (bytes.length !== expected.bytes || sha(bytes) !== expected.sha256) return refuseRecovery('ASSET_MISMATCH');
  }
  const { values, positionals, tokens } = parseArgs({
    args: argv, allowPositionals: true, strict: true, tokens: true,
    options: {
      endpoint: { type: 'string' }, 'trade-id': { type: 'string' }, reference: { type: 'string' },
      item: { type: 'string' }, from: { type: 'string' },
      hash: { type: 'string' }, recipient: { type: 'string' }, token: { type: 'string' },
    },
  });
  const seenOptions = new Set();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seenOptions.has(token.name)) return refuseRecovery('INVALID_INPUT');
    seenOptions.add(token.name);
  }
  const [command] = positionals, verifying = command === 'verify-settlement' || command === 'verify-withdrawal';
  // A verification takes its hash explicitly, never from a reference file. A withdrawal names a recipient and asset, never a trade.
  if (verifying !== (values.hash !== undefined) || verifying && values.from !== undefined ||
      (command === 'verify-withdrawal') !== (values.recipient !== undefined) || (command === 'verify-withdrawal') !== (values.token !== undefined)) return refuseRecovery('INVALID_INPUT');
  if (command === 'verify-withdrawal') {
    if (positionals.length !== 1 || !values.endpoint || values['trade-id'] !== undefined || values.reference !== undefined || values.item !== undefined) return refuseRecovery('INVALID_INPUT');
    return verifyEvmWithdrawal({profile:config.profile,endpointId:values.endpoint,hash:values.hash,recipient:values.recipient,token:values.token});
  }
  if (positionals.length !== 1 || !['inspect','prepare-release','prepare-refund','prepare-withdraw','verify-settlement'].includes(command) || !values.endpoint ||
      Boolean(values['trade-id']) === Boolean(values.reference) || values.item !== undefined && !values.reference || command === 'inspect' && values.from !== undefined) return refuseRecovery('INVALID_INPUT');
  let binding;
  if (values.reference) {
    if (!/^(?:0|[1-9][0-9]?)$/.test(values.item ?? '')) return refuseRecovery('INVALID_INPUT');
    const exported = parseRecoveryReferenceExportBytes(new Uint8Array(await readBounded(values.reference,128*1024)));
    const item = exported.items[Number(values.item)]; if (!item) return refuseRecovery('INVALID_INPUT'); binding=item.binding;
  } else binding={chain:'evm',networkId:config.profile.networkId,deploymentId:config.profile.deploymentId,tradeId:values['trade-id']};
  const options={profile:config.profile,binding,endpointId:values.endpoint};
  if (command === 'verify-settlement') return verifyEvmSettlement({...options,hash:values.hash});
  return command === 'inspect' ? inspectEvmRecovery(options) : prepareEvmRecovery({...options,action:command.slice(8),from:values.from});
}
if (isMain(import.meta.url)) {
  try {
    const config = typeof __P2P_EVM_RECOVERY_CONFIG__ === 'undefined' ? null : __P2P_EVM_RECOVERY_CONFIG__;
    console.log(JSON.stringify({ok:true,value:await runRecoveryCli(process.argv.slice(2),config)}));
  } catch (error) { console.log(JSON.stringify({ok:false,error:{code:recoveryErrorCode(error)}})); process.exitCode=1; }
}
