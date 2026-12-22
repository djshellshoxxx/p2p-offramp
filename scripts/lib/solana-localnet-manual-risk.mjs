/** Test-only user actions. No source or runtime defaults to accepted risk. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { decodeBase64url, parseStrictJsonBytes } from '../../packages/schemas/index.ts';

export async function acknowledgeSolanaRisk(controller, selection) {
  const snapshot = controller.snapshot(), funding = 'proposalId' in selection;
  const view = funding ? snapshot.proposals.find(p => p.id === selection.proposalId)
    : snapshot.trades.find(t => t.id === selection.tradeId);
  assert.ok(view, 'explicitly select retained terms to acknowledge');
  if (view.manualRiskAcknowledged) return;
  const termsHash = funding ? view.binding.tradeId : view.id, role = funding ? 'seller' : view.role;
  const acknowledged = await controller.dispatch({ type: 'manualRisk.acknowledge', acknowledgement: {
    termsHash, role, disclosureVersion: 'manual-v1', sellerWithholdingAcknowledged: true,
    railReversibilityAcknowledged: true, deadlineRiskAcknowledged: true } });
  assert.equal(acknowledged.ok, true, acknowledged.code);
}
export async function acknowledgeAndConnect(controller, selection) {
  await acknowledgeSolanaRisk(controller, selection);
  return controller.dispatch({ type: 'proposalId' in selection ? 'funding.wallet.connect' : 'wallet.connect', ...selection });
}

export async function acknowledgeSolanaRiskInBrowser(section) {
  const risk = section.locator('[data-manual-risk]');
  await risk.waitFor();
  if (await risk.getAttribute('data-manual-risk') === 'acknowledged') return;
  const acknowledge = risk.getByRole('button', { name: 'Acknowledge settlement risks', exact: true });
  const checks = risk.getByRole('checkbox');
  assert.equal(await checks.count(), 3);
  for (let i = 0; i < 3; i++) {
    assert.equal(await acknowledge.isDisabled(), true);
    assert.equal(await checks.nth(i).isChecked(), false);
    await checks.nth(i).check();
  }
  await acknowledge.click();
  await section.locator('[data-manual-risk="acknowledged"]').waitFor();
}

/** Independently inspect the encrypted row before each synthetic external signer invocation. */
export function assertSolanaRiskRecord(snapshot, profileId, termsHash, role) {
  const id = createHash('sha256').update('p2p-offramp/solana-local-manual-risk/v1:manual-v1:' +
    profileId + ':' + role + ':' + termsHash).digest('hex').slice(0, 32);
  const record = snapshot.records.find(r => r.id === id);
  assert.ok(record, 'risk acknowledgement must be durable before the wallet prompt');
  assert.equal(record.kind, 'preference'); assert.equal(record.schemaVersion, 1);
  const consent = parseStrictJsonBytes(decodeBase64url(record.payload, 1, 1024), 1024);
  const { acceptedAtLocalMs } = consent;
  assert.ok(Number.isSafeInteger(acceptedAtLocalMs) && acceptedAtLocalMs >= 0);
  assert.deepEqual({ ...consent }, { version: 1, termsHash, role, disclosureVersion: 'manual-v1',
    sellerWithholdingAcknowledged: true, railReversibilityAcknowledged: true, deadlineRiskAcknowledged: true,
    acceptedAtLocalMs });
}
