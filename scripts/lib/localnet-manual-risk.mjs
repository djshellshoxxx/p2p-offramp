import assert from 'node:assert/strict';

/** Synthetic controller tests explicitly accept the same disclosure and role as the human-facing click. */
export function confirmManualRisk(review, role) {
  const termsHash = review.fields.find(field => field.label === 'Trade ID')?.value;
  assert.match(termsHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(review.manualRisk, { disclosureVersion: 'manual-v1', termsHash, role });
  return { type: 'review.confirm', reviewId: review.id, manualRisk: { ...review.manualRisk,
    sellerWithholdingAcknowledged: true, railReversibilityAcknowledged: true, deadlineRiskAcknowledged: true } };
}
