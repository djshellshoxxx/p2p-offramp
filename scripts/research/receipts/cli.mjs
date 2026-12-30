import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { types } from 'node:util';
import { admitReceipt, parseCanonical, MAX_RECEIPT_BYTES } from './receipt.mjs';
import { isMain } from '../../lib/is-main.mjs';

function readBounded(path, errorCode) {
  if (typeof path !== 'string' || !path.length || path.includes('\0')) throw new Error('EVIDENCE_ARGUMENTS');
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let fd;
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error(errorCode);
    fd = openSync(path, flags);
  } catch (err) {
    if (err instanceof Error && err.message === errorCode) throw err;
    if (err && typeof err === 'object' && err.code === 'ELOOP') throw new Error(errorCode);
    throw new Error('EVIDENCE_INPUT');
  }
  try {
    const metadata = fstatSync(fd);
    if (!metadata.isFile() || metadata.size > MAX_RECEIPT_BYTES) throw new Error(errorCode);
    const chunks = [];
    let total = 0;
    const buf = Buffer.alloc(65536);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_RECEIPT_BYTES) throw new Error(errorCode);
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

export function main(argv = process.argv.slice(2)) {
  try {
    const allowed = ['--receipt', '--root', '--repository', '--commit', '--policy', '--secret-env'];
    if (types.isProxy(argv) || !Array.isArray(argv) || argv.length < 9 || argv.length > 1 + allowed.length * 2) {
      throw new Error('EVIDENCE_ARGUMENTS');
    }
    const args = [];
    for (let i = 0; i < argv.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(argv, String(i));
      if (!desc || !Object.hasOwn(desc, 'value') || typeof desc.value !== 'string' || desc.value.includes('\0')) {
        throw new Error('EVIDENCE_ARGUMENTS');
      }
      args.push(desc.value);
    }
    if (args[0] !== 'verify' || (args.length - 1) % 2 !== 0) throw new Error('EVIDENCE_ARGUMENTS');
    const flags = new Map();
    for (let i = 1; i < args.length; i += 2) {
      if (!allowed.includes(args[i]) || flags.has(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('EVIDENCE_ARGUMENTS');
      flags.set(args[i], args[i + 1]);
    }
    if (['--receipt', '--root', '--repository', '--commit'].some(flag => !flags.has(flag))) throw new Error('EVIDENCE_ARGUMENTS');
    const secrets = [];
    if (flags.has('--secret-env')) {
      const names = flags.get('--secret-env').split(',');
      if (names.length > 256) throw new Error('EVIDENCE_SECRET_CONFIGURATION');
      const seen = new Set();
      for (const name of names) {
        if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || seen.has(name) || !Object.hasOwn(process.env, name)) {
          throw new Error('EVIDENCE_SECRET_CONFIGURATION');
        }
        const val = process.env[name];
        if (typeof val !== 'string' || !val.length) throw new Error('EVIDENCE_SECRET_CONFIGURATION');
        seen.add(name);
        secrets.push(val);
      }
    }
    let policy;
    if (flags.has('--policy')) {
      const policyBytes = readBounded(flags.get('--policy'), 'EVIDENCE_POLICY');
      try {
        policy = parseCanonical(policyBytes);
      } catch {
        throw new Error('EVIDENCE_POLICY');
      }
    }
    const result = admitReceipt(readBounded(flags.get('--receipt'), 'EVIDENCE_SCHEMA'), {
      root: flags.get('--root'),
      repository: flags.get('--repository'),
      commit: flags.get('--commit'),
      policy,
      secrets,
    });
    process.stdout.write(JSON.stringify(result) + '\n');
    return 0;
  } catch (error) {
    // Do not echo untrusted receipt values, file paths, process diagnostics or secrets.
    const code = error instanceof Error && typeof error.message === 'string' && /^EVIDENCE_[A-Z_]+$/.test(error.message)
      ? error.message
      : 'EVIDENCE_INPUT';
    process.stderr.write(code + '\n');
    return 1;
  }
}
if (isMain(import.meta.url)) process.exitCode = main();
