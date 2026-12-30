/**
 * Direct tests for `checkMaintainedGovernance` (scripts/governance/check-all.mjs).
 *
 * Negative cases run against a temporary copy of docs/governance plus the files its records reference, so they
 * fail (or pass the packet stage) before any git evidence is needed. The positive case runs against the real
 * repository root and needs full history plus refs/remotes/origin/main (see evidence.mjs); where that is not
 * available it is skipped with the refusal code as the reason, never passed.
 *
 * PR 28 also asserted that a half pair, a missing pair and an unexpected extra packet are refused. The current
 * check-all.mjs has no packet inventory, so those two cases are `todo` below: they state the intent and flip to
 * passing, with no edit here, once the pairing check is ported.
 */
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkMaintainedGovernance } from '../governance/check-all.mjs';
import { EvidenceRefusal } from '../governance/evidence.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const GOVERNANCE = 'docs/governance';
const governance = name => `${GOVERNANCE}/${name}`;
/** git states under which the positive case cannot be answered; any other refusal is a real failure. */
const GIT_EVIDENCE_UNAVAILABLE = new Set(['MAIN_REF_UNAVAILABLE', 'SHALLOW_HISTORY', 'MAIN_ANCESTRY_UNAVAILABLE']);

const packets = (await readdir(join(repo, GOVERNANCE))).filter(name => name.endsWith('.json')).sort();
const decision = packets.find(name => name.endsWith('.decision.json') && packets.includes(name.replace('.decision.json', '.proposal.json')));
assert.ok(decision, 'the repository must hold at least one decision/proposal pair');
const proposal = decision.replace('.decision.json', '.proposal.json');

/** Every file the real records point to, read with the field names check.mjs uses. */
const referenced = new Set();
for (const name of packets) {
  const record = JSON.parse(await readFile(join(repo, GOVERNANCE, name), 'utf8'));
  for (const key of ['evidencePaths', 'affectedSpecs', 'testEvidencePaths']) for (const path of record[key] ?? []) referenced.add(path);
  for (const key of ['threatImpactPath', 'supersededBy']) if (typeof record[key] === 'string') referenced.add(record[key]);
}
const evidenceFile = [...referenced].filter(path => !path.startsWith(`${GOVERNANCE}/`)).sort()[0];
assert.ok(evidenceFile, 'at least one record must reference a file outside docs/governance');

/** A root holding every real packet and referenced file, but no evidence manifest. Removed after the test. */
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'p2p-governance-check-all-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const copy = async (from, to = from) => {
    await mkdir(dirname(join(root, to)), { recursive: true });
    await copyFile(join(repo, from), join(root, to));
  };
  for (const name of packets) await copy(governance(name));
  for (const path of referenced) await copy(path);
  await mkdir(join(root, GOVERNANCE), { recursive: true });
  return { root, copy, at: path => join(root, path) };
}

const refusal = code => error => error instanceof EvidenceRefusal && error.code === code;

test('control: the unmodified copy passes every packet and stops only at the evidence stage', async t => {
  const { root } = await fixture(t);
  // No manifest was copied, so this exact refusal proves the packet stage accepted every packet; the negative
  // cases below therefore fail because of their one mutation.
  await assert.rejects(checkMaintainedGovernance(root), refusal('MISSING_FILE'));
});

test('more than 32 packets is refused with GOVERNANCE_PACKET_LIMIT', async t => {
  const { root, at } = await fixture(t);
  // Packet bodies are never read once the limit trips, so empty objects are enough to reach it.
  for (let index = 0; packets.length + index <= 32; index++) await writeFile(at(governance(`limit-${index}.proposal.json`)), '{}');
  await assert.rejects(checkMaintainedGovernance(root), { message: 'GOVERNANCE_PACKET_LIMIT' });
});

test('more than 64 directory entries is refused with GOVERNANCE_PACKET_LIMIT', async t => {
  const { root, at } = await fixture(t);
  const present = (await readdir(at(GOVERNANCE))).length;
  for (let index = 0; present + index <= 64; index++) await writeFile(at(governance(`note-${index}.md`)), 'note\n');
  await assert.rejects(checkMaintainedGovernance(root), { message: 'GOVERNANCE_PACKET_LIMIT' });
});

test('a directory with no packet is refused with GOVERNANCE_PACKET_MISSING', async t => {
  const { root, at } = await fixture(t);
  await Promise.all(packets.map(name => rm(at(governance(name)))));
  await assert.rejects(checkMaintainedGovernance(root), { message: 'GOVERNANCE_PACKET_MISSING' });
});

test('a json file whose name is not <id>.decision|proposal.json is refused with GOVERNANCE_PACKET_INVALID', async t => {
  for (const name of ['Bad_Name.decision.json', 'qr-profile.json', 'qr-profile.decision.json.json', 'qr-profile.review.json']) {
    const { root, at } = await fixture(t);
    await writeFile(at(governance(name)), '{}');
    await assert.rejects(checkMaintainedGovernance(root), { message: 'GOVERNANCE_PACKET_INVALID' }, name);
  }
});

test('a directory or symlink named like a packet is refused with GOVERNANCE_PACKET_INVALID', async t => {
  const dir = await fixture(t);
  await mkdir(dir.at(governance('dir-packet.decision.json')));
  await assert.rejects(checkMaintainedGovernance(dir.root), { message: 'GOVERNANCE_PACKET_INVALID' }, 'directory');

  const link = await fixture(t);
  await symlink(link.at(governance(decision)), link.at(governance('link-packet.decision.json')));
  await assert.rejects(checkMaintainedGovernance(link.root), { message: 'GOVERNANCE_PACKET_INVALID' }, 'symlink');
});

test('a packet that fails its record check is refused with GOVERNANCE_PACKET_INVALID', async t => {
  const { root, at } = await fixture(t);
  await writeFile(at(governance(decision)), '{}');
  await assert.rejects(checkMaintainedGovernance(root), { message: 'GOVERNANCE_PACKET_INVALID' });
});

test('a packet whose referenced evidence file is gone is refused with GOVERNANCE_PACKET_INVALID', async t => {
  const { root, at } = await fixture(t);
  await rm(at(evidenceFile));
  await assert.rejects(checkMaintainedGovernance(root), { message: 'GOVERNANCE_PACKET_INVALID' });
});

// PR 28 intent. Not enforced by the current check-all.mjs (it checks each present packet on its own), so these
// are reported as todo until the pairing check is ported; they are not skipped, so a port turns them green.
const PAIRING = 'check-all.mjs has no decision/proposal pair inventory; owner decision needed to port it (PR 28)';
// Reports the message (or 'accepted') so a failing todo prints one short line instead of a stack.
const outcome = root => checkMaintainedGovernance(root).then(() => 'accepted', error => String(error.message).split(':')[0]);

test('a half pair (decision without proposal) is refused', { todo: PAIRING }, async t => {
  const { root, at } = await fixture(t);
  await rm(at(governance(proposal)));
  assert.match(await outcome(root), /^GOVERNANCE_PACKET_(MISSING|INVALID)$/);
});

test('an unexpected extra-x.decision.json is refused', { todo: PAIRING }, async t => {
  const { root, copy } = await fixture(t);
  await copy(governance(decision), governance('extra-x.decision.json'));
  assert.match(await outcome(root), /^GOVERNANCE_PACKET_(MISSING|INVALID)$/);
});

test('the real repository root passes, binds evidence to main and grants no authority', async t => {
  let result;
  try { result = await checkMaintainedGovernance(repo); }
  catch (error) {
    if (error instanceof EvidenceRefusal && GIT_EVIDENCE_UNAVAILABLE.has(error.code)) {
      t.skip(`git evidence unavailable (${error.code}): needs full history and refs/remotes/origin/main`);
      return;
    }
    throw error;
  }
  assert.equal(result.checked, packets.length);
  assert.equal(result.historical + result.pending <= result.checked, true);
  assert.equal(result.economicPreparationAllowed, false);
  assert.equal(result.authority, 'inert-record-only');
  assert.equal(result.evidence.mainAncestry, 'checked');
  assert.match(result.evidence.sourceCommit, /^[0-9a-f]{40}$/);
  assert.equal(result.evidence.rows, result.evidence.owned + result.evidence.bound);
  // Drift of non-owned files is reported, never a failure: stale is a sorted subset of the bound rows.
  assert.deepEqual(result.evidence.stale, [...result.evidence.stale].sort());
  assert.ok(result.evidence.stale.length <= result.evidence.bound);
});
