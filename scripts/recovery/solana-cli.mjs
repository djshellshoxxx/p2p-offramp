/** Command line for the independent Solana recovery tool. No key, signature or send path exists behind it. */
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { MAX_RECOVERY_REFERENCE_EXPORT_BYTES } from '../../packages/schemas/src/recovery-reference.ts';
import { parseRecoveryReferenceExportBytes } from '../../packages/schemas/index.ts';
import { isMain } from '../lib/is-main.mjs';
import { inspectSolanaRecovery, MAX_SOLANA_DOCUMENT_BYTES, parseSolanaRecoveryBytes, planSolanaRecovery, refuseSolanaRecovery,
  SOLANA_EXITS, solanaRecoveryFailure } from './solana-recovery.mjs';

const COMMANDS = ['inspect', 'plan'];
const USAGE = [
  'Usage:',
  '  node solana-cli.mjs inspect --document <path> --rpc <url>',
  '  node solana-cli.mjs plan release --document <path> --rpc <url> --role seller --expect-program <base58>',
  '  node solana-cli.mjs plan refund --document <path> --rpc <url> --role seller --expect-program <base58>',
  '  node solana-cli.mjs plan payout --document <path> --rpc <url> --role <seller|buyer> --expect-program <base58>',
  '',
  'Reads one Solana escrow and prints unsigned messages for your own wallet. It never signs or sends.',
  'Options:',
  '  --document <path>                  Public recovery JSON exported by the app',
  '  --rpc <url>                        Your Solana RPC endpoint: https, or http on loopback only. There is no default',
  '  --role <seller|buyer>              Whose wallet signs and pays the network fee. It never changes the recipient',
  '  --expect-program <base58>          Escrow program ID from a source other than the document. Required for plan;',
  '                                     a document that names another program is refused',
  '  --reference <path> --item <index>  Optional offline recovery reference to cross-check (zero-based index)',
  '  --max-rent-top-up-lamports <n>     Payout of native SOL only: most the signer adds to the escrow rent reserve (default 0)',
  '  -h, --help                         Display this help text and exit',
].join('\n');

/** The file must stay the same regular file, within its bound, from path check through read. */
async function readBounded(path, max) {
  let file;
  try {
    const initial = await lstat(path, { bigint: true });
    if (!initial.isFile()) return refuseSolanaRecovery('INVALID_INPUT');
    if (initial.size > BigInt(max)) return refuseSolanaRecovery('LIMIT_EXCEEDED');
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
    const same = stat => stat.isFile() && stat.dev === initial.dev && stat.ino === initial.ino && stat.size === initial.size;
    if (!same(await file.stat({ bigint: true }))) return refuseSolanaRecovery('INVALID_INPUT');
    const bytes = Buffer.alloc(max + 1);
    let size = 0;
    for (;;) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > max) return refuseSolanaRecovery('LIMIT_EXCEEDED');
    }
    if (!same(await file.stat({ bigint: true })) || BigInt(size) !== initial.size) return refuseSolanaRecovery('INVALID_INPUT');
    return new Uint8Array(bytes.subarray(0, size));
  } catch (error) {
    return refuseSolanaRecovery(solanaRecoveryFailure(error).code === 'LIMIT_EXCEEDED' ? 'LIMIT_EXCEEDED' : 'INVALID_INPUT');
  } finally { await file?.close(); }
}

const string = { type: 'string' };
const OPTIONS = { document: string, rpc: string, role: string, 'expect-program': string, reference: string, item: string,
  'max-rent-top-up-lamports': string, help: { type: 'boolean', short: 'h' } };
function parse(argv) {
  let parsed;
  // The parser's own message can contain caller input.
  try { parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, tokens: true, options: OPTIONS }); }
  catch { return refuseSolanaRecovery('INVALID_INPUT'); }
  const names = parsed.tokens.filter(token => token.kind === 'option').map(token => token.name);
  if (new Set(names).size !== names.length || names.some(name => parsed.values[name] === '')) return refuseSolanaRecovery('INVALID_INPUT');
  return { values: parsed.values, positionals: parsed.positionals, names };
}

export async function runSolanaRecoveryCli(argv) {
  const { values, positionals, names } = parse(argv), [command, action] = positionals;
  if (values.help) {
    if (names.length !== 1 || positionals.length > 1 || command !== undefined && !COMMANDS.includes(command)) return refuseSolanaRecovery('INVALID_INPUT');
    return Object.freeze({ kind: 'help', usage: USAGE });
  }
  const planning = command === 'plan', topUp = values['max-rent-top-up-lamports'];
  if (!COMMANDS.includes(command) || positionals.length !== (planning ? 2 : 1) || planning && !SOLANA_EXITS.includes(action) ||
      !values.document || !values.rpc || planning !== (values.role !== undefined) || topUp !== undefined && action !== 'payout' ||
      (values.reference === undefined) !== (values.item === undefined)) return refuseSolanaRecovery('INVALID_INPUT');
  const document = parseSolanaRecoveryBytes(await readBounded(values.document, MAX_SOLANA_DOCUMENT_BYTES));
  let reference;
  if (values.reference !== undefined) {
    if (!/^(?:0|[1-9][0-9]?)$/.test(values.item)) return refuseSolanaRecovery('INVALID_INPUT');
    const bytes = await readBounded(values.reference, MAX_RECOVERY_REFERENCE_EXPORT_BYTES);
    try { reference = parseRecoveryReferenceExportBytes(bytes).items[Number(values.item)]; } catch { return refuseSolanaRecovery('INVALID_INPUT'); }
    if (!reference) return refuseSolanaRecovery('INVALID_INPUT');
  }
  const options = { document, rpcUrl: values.rpc, reference, expectProgram: values['expect-program'] };
  return planning ? planSolanaRecovery({ ...options, action, role: values.role, maxRentTopUpLamports: topUp }) : inspectSolanaRecovery(options);
}

if (isMain(import.meta.url)) {
  try {
    const value = await runSolanaRecoveryCli(process.argv.slice(2));
    console.log(value.kind === 'help' ? value.usage : JSON.stringify({ ok: true, value }, null, 2));
  } catch (error) { console.log(JSON.stringify({ ok: false, error: solanaRecoveryFailure(error) })); process.exitCode = 1; }
}
