/** Bundles the read-only Solana recovery command into one file that needs only Node. It embeds no deployment and grants no trust. */
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { isMain } from '../lib/is-main.mjs';

export async function buildSolanaRecoveryPackage(outDir) {
  const directory = resolve(outDir), staging = await mkdtemp(resolve(tmpdir(), 'p2p-solana-recovery-build-'));
  try {
    await build({ configFile: false, logLevel: 'error', ssr: { noExternal: true },
      build: { ssr: fileURLToPath(new URL('./solana-cli.mjs', import.meta.url)), outDir: staging, emptyOutDir: true, target: 'node24', minify: false,
        sourcemap: false, rollupOptions: { output: { entryFileNames: 'solana-cli.mjs', codeSplitting: false } } } });
    await writeFile(resolve(staging, 'README.md'), await readFile(new URL('../../docs/recovery/CANONICAL-SOLANA.md', import.meta.url)));
    const files = [];
    for (const path of (await readdir(staging)).sort()) {
      const bytes = await readFile(resolve(staging, path));
      files.push({ path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
    await writeFile(resolve(staging, 'checksums.json'), JSON.stringify({ format: 'p2p-offramp/recovery-checksums/v1', files }, null, 2) + '\n');
    // Not recursive: an existing directory is refused, never replaced.
    await mkdir(directory);
    for (const path of await readdir(staging)) await cp(resolve(staging, path), resolve(directory, path), { errorOnExist: true, force: false });
    return { directory, files };
  } finally { await rm(staging, { recursive: true, force: true }); }
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    if (args.length !== 2 || args[0] !== '--out' || !args[1]) throw Error('usage');
    console.log(JSON.stringify({ ok: true, value: await buildSolanaRecoveryPackage(args[1]) }));
  } catch {
    console.error('Usage: node scripts/recovery/build-solana.mjs --out <new-directory>');
    process.exitCode = 1;
  }
}
