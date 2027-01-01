/**
 * Live integration test for packages/escrow-evm/scripts/{compile,evidence}.mjs
 * executed inside `npm run test:escrow` (`local-evm` CI job) where real pinned
 * solc 0.8.38 and anvil 1.7.1 are installed under packages/escrow-evm/node_modules.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileContracts, compileEscrow, compilerSettings } from '../../scripts/compile.mjs';
import { collectEscrowEvidence } from '../../scripts/evidence.mjs';

const evidenceScript = fileURLToPath(new URL('../../scripts/evidence.mjs', import.meta.url));
const HEX64 = /^[0-9a-f]{64}$/;

test('escrow-evm integration: live compileContracts, compileEscrow, collectEscrowEvidence, and evidence.mjs CLI match pinned toolchain', () => {
  const contracts = compileContracts();
  for (const name of ['BasicEscrow', 'TestToken', 'TestWallet', 'ForceEther']) {
    assert.equal(Object.hasOwn(contracts, name), true, `expected deployable contract ${name}`);
  }
  for (const abstractName of ['IERC20', 'EIP712', 'ReentrancyGuard']) {
    assert.equal(Object.hasOwn(contracts, abstractName), false, `abstract/interface ${abstractName} must be skipped`);
  }

  const artifact = compileEscrow();
  assert.match(artifact.compiler, /^0\.8\.38\+commit\.1835d247(?:\.|$)/);
  assert.equal(artifact.source, 'BasicEscrow.sol');
  assert.match(artifact.sourceSha256, HEX64);
  assert.match(artifact.bytecode, /^0x(?:[0-9a-fA-F]{2})+$/);
  assert.match(artifact.deployedBytecode, /^0x(?:[0-9a-fA-F]{2})+$/);

  const collected = collectEscrowEvidence();
  const cliOut = JSON.parse(execFileSync(process.execPath, [evidenceScript], { encoding: 'utf8', timeout: 60_000 }));
  assert.deepEqual(cliOut, collected);
  const preloadedOut = JSON.parse(
    execFileSync(process.execPath, ['--import', `${pathToFileURL(evidenceScript).href}?preload=1`, evidenceScript], {
      encoding: 'utf8',
      timeout: 60_000,
    }),
  );
  assert.deepEqual(preloadedOut, collected, 'query-preloaded module must not emit a duplicate JSON document');
  assert.equal(cliOut.localOnly, true);
  assert.equal(cliOut.releaseEnabled, false);
  assert.equal(cliOut.runtimeTemplateIsDeployedIdentity, false);
  assert.equal(cliOut.solcTmpOverride, '0.2.7');
  assert.deepEqual(cliOut.settings, compilerSettings);
  assert.match(cliOut.anvilVersion, /\bVersion: 1\.7\.1(?:\b|-)/);
  assert.match(cliOut.anvilVersion, /\b4072e48705af9d93e3c0f6e29e93b5e9a40caed8\b/);
  for (const field of ['anvilBinarySha256', 'dependencyLockSha256', 'sourceSha256', 'abiSha256', 'creationBytecodeSha256', 'runtimeTemplateSha256']) {
    assert.match(cliOut[field], HEX64, field);
  }
  for (const dep of ['solc', 'ethers', '@foundry-rs/anvil-linux-amd64', '@openzeppelin/contracts']) {
    assert.equal(typeof cliOut.dependencies[dep]?.version, 'string', dep);
    assert.equal(typeof cliOut.dependencies[dep]?.integrity, 'string', dep);
  }
});
