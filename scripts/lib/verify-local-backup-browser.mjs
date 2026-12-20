/** Compare a saved file with the last committed row in an unlocked local fixture. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export async function verifyLocalBackup(page, row, backup, passphrase) {
  const form = page.getByRole('form', { name: 'Authenticate a backup file against this profile', exact: true });
  const file = form.getByLabel('Backup file to authenticate', { exact: true });
  const password = form.getByLabel('Passphrase for this backup file', { exact: true });
  await file.setInputFiles({ name: 'local-check.backup', mimeType: 'application/octet-stream', buffer: backup });
  await password.fill(passphrase);
  await form.getByRole('button', { name: 'Verify this backup file', exact: true }).click();
  const receipt = page.getByTestId('local-backup-verification-result');
  await receipt.waitFor();
  assert.ok((await receipt.textContent()).includes(`Backup file authenticated against profile ${row.profileId}, revision ${row.revision}.`));
  assert.equal(await receipt.locator('code').textContent(), createHash('sha256').update(backup).digest('hex'));
  assert.equal(await file.inputValue(), '');
  assert.equal(await password.inputValue(), '');
}
