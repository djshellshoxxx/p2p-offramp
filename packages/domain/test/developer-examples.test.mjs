import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { reviewEvmTerms, solanaTradeId } from '../../../docs/examples/review-terms.mjs';
import { describeLabel } from '../../../docs/examples/lifecycle-labels.mjs';
import { listReferences } from '../../../docs/examples/parse-recovery-reference.mjs';

const examples = new URL('../../../docs/examples/', import.meta.url), fixtures = new URL('./fixtures/', import.meta.url);
const run = (name, ...args) => promisify(execFile)(process.execPath, [fileURLToPath(new URL(name, examples)), ...args], { env: { PATH: process.env.PATH } });
const bytes = value => new TextEncoder().encode(JSON.stringify(value));
const reference = { format: 'p2p-offramp/offline-recovery-references/v1', authority: 'unverified-offline-reference', localSnapshotRevision: 7, items: [{
  recordId: 'a'.repeat(32), intentId: Buffer.alloc(32, 1).toString('base64url'), account: '1'.repeat(32), action: 'release', storedState: 'sent',
  binding: { chain: 'solana', networkId: 'solana-localnet', deploymentId: 'escrow-v1', tradeId: 'cd'.repeat(32) }, chainReference: '1'.repeat(64), nonce: null }] };

test('examples import only public package facades and no network client', async () => {
  const names = (await readdir(examples)).filter(name => name.endsWith('.mjs'));
  assert.deepEqual(names.sort(), ['lifecycle-labels.mjs', 'parse-recovery-reference.mjs', 'review-terms.mjs']);
  for (const name of names) {
    const source = await readFile(new URL(name, examples), 'utf8');
    const imports = [...source.matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/g)].map(match => match[1]);
    assert.ok(imports.length > 1, name);
    for (const path of imports) assert.match(path, /^(?:node:fs\/promises|\.\.\/\.\.\/scripts\/lib\/is-main\.mjs|\.\.\/\.\.\/packages\/(?:domain|schemas)\/index\.ts)$/, name);
    assert.doesNotMatch(source, /fetch\(|https?:/, name);
  }
});

test('review-terms runs, and refuses changed terms and an unpinned registry', async () => {
  assert.match((await run('review-terms.mjs')).stdout, /^1000000000000000000 base units \(18 decimals\) from 0x[0-9a-f]{40} to 0x[0-9a-f]{40} on local-evm\n$/);
  const scenario = JSON.parse(await readFile(new URL('local-evm-scenario/scenario.json', fixtures), 'utf8')), { terms, privateAgreementInput } = scenario.sets.erc20;
  const input = { registryBytes: new Uint8Array(await readFile(new URL('local-evm-scenario/registry.json', fixtures))), registrySha256: scenario.registrySha256 };
  const document = change => bytes({ format: 'p2p-offramp/local-terms-review/v1', terms: { ...terms, ...change }, privateAgreement: privateAgreementInput });
  assert.equal((await reviewEvmTerms({ ...input, documentBytes: document() })).asset.kind, 'erc20');
  await assert.rejects(reviewEvmTerms({ ...input, documentBytes: document({ privateAgreementHash: '0'.repeat(64) }) }), /AGREEMENT_HASH_MISMATCH/);
  await assert.rejects(reviewEvmTerms({ ...input, registrySha256: '0'.repeat(64), documentBytes: document() }), /INTEGRITY_FAILURE/);
});

test('the Solana trade ID matches the committed G16 vectors', async () => {
  const { solanaTerms } = JSON.parse(await readFile(new URL('g16-vectors.json', fixtures), 'utf8'));
  assert.equal(solanaTerms.length, 2);
  for (const { input, termsHash } of solanaTerms) assert.equal(await solanaTradeId(input), termsHash);
  assert.throws(() => solanaTradeId({ ...solanaTerms[0].input, amountBaseUnits: '0' }));
});

test('lifecycle-labels never reads an ambiguous label as unsent', async () => {
  assert.match((await run('lifecycle-labels.mjs')).stdout, /^unresolved: .*\nunresolved: .*\n$/);
  const label = { chain: 'solana', state: 'prepared', hasReference: false, sendMarkedAt: null, localOrigin: true };
  assert.match(describeLabel(label), /^not sent by this profile/);
  // The same record from a restored backup can predate a send.
  assert.match(describeLabel({ ...label, localOrigin: false }), /^unresolved/);
  assert.match(describeLabel({ ...label, state: 'finalized', hasReference: true }), /^closed: check the escrow/);
  assert.throws(() => describeLabel({ ...label, state: 'settled' }));
});

test('parse-recovery-reference lists hints and refuses a promoted or changed file', async t => {
  const [row] = listReferences(bytes(reference));
  assert.equal(row.tradeId, 'cd'.repeat(32));
  assert.equal(row.storedLabel, 'sent');
  assert.throws(() => listReferences(bytes({ ...reference, authority: 'verified' })));
  assert.throws(() => listReferences(bytes({ ...reference, extra: 1 })));
  const directory = await mkdtemp(join(tmpdir(), 'examples-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'export.json'), bytes(reference));
  assert.match((await run('parse-recovery-reference.mjs', join(directory, 'export.json'))).stdout, /escrow-v1/);
  await assert.rejects(run('parse-recovery-reference.mjs'), /Usage/);
});
