import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  ABI_IDL_LIMITS,
  REQUIRED_EVM_ESCROW_EVENTS,
  REQUIRED_EVM_ESCROW_FUNCTIONS,
  REQUIRED_SOLANA_ESCROW_INSTRUCTIONS,
  canonicalJsonSha256,
  canonicalizeJson,
  computeArtifactDigests,
  parseStrictArtifactJson,
  verifyDeploymentArtifactIdentity,
  verifyEvmAbiIdentity,
  verifySolanaIdlIdentity,
} from '../index.ts';

const EVM_ABI_PATH = new URL('../../../contracts/evm/abi/BasicEscrow.json', import.meta.url);
const SOLANA_IDL_PATH = new URL('../../../contracts/solana/idl/basic_escrow.json', import.meta.url);

const rawEvmAbi = new Uint8Array(readFileSync(EVM_ABI_PATH));
const rawSolanaIdl = new Uint8Array(readFileSync(SOLANA_IDL_PATH));
const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = text => new TextEncoder().encode(text);

test('RFC 8785 canonicalization is deterministic across formatting and key order while rejecting invalid inputs', async () => {
  const pretty = encode('{\n  "z": 1,\n  "a": { "b": -0, "a": "café 🌍" },\n  "m": [true, false, null]\n}\n');
  const compact = encode('{"a":{"a":"café 🌍","b":0},"m":[true,false,null],"z":1}');
  assert.equal(canonicalizeJson(parseStrictArtifactJson(pretty)), '{"a":{"a":"café 🌍","b":0},"m":[true,false,null],"z":1}');

  const d1 = await computeArtifactDigests(pretty);
  const d2 = await computeArtifactDigests(compact);
  assert.equal(d1.ok, true);
  assert.equal(d2.ok, true);
  assert.notEqual(d1.value.rawSha256, d2.value.rawSha256);
  assert.equal(d1.value.canonicalSha256, d2.value.canonicalSha256);

  const direct = await canonicalJsonSha256({ z: 1, m: [true, false, null], a: { b: -0, a: 'café 🌍' } });
  assert.equal(direct.ok, true);
  assert.equal(direct.value, d1.value.canonicalSha256);

  // Reject duplicate keys, BOM, malformed UTF-8, prototype-polluting keys, lone surrogates, and getters.
  for (const [label, payload, expectedCode] of [
    ['duplicate key', encode('{"a":1,"a":2}'), 'DUPLICATE_KEY'],
    ['escaped duplicate key', encode('{"a":1,"\\u0061":2}'), 'DUPLICATE_KEY'],
    ['UTF-8 BOM', new Uint8Array([0xef, 0xbb, 0xbf, ...compact]), 'MALFORMED_JSON'],
    ['invalid UTF-8', new Uint8Array([0xff, 0x80]), 'MALFORMED_JSON'],
    ['__proto__ key', encode('{"__proto__":1}'), 'MALFORMED_JSON'],
    ['constructor key', encode('{"constructor":1}'), 'MALFORMED_JSON'],
  ]) {
    const res = await computeArtifactDigests(payload);
    assert.equal(res.ok, false, label);
    assert.equal(res.error.code, expectedCode, label);
  }

  let getterCalls = 0;
  const hostile = Object.defineProperty({}, 'a', { enumerable: true, get() { getterCalls++; return 1; } });
  const hostileRes = await canonicalJsonSha256(hostile);
  assert.equal(hostileRes.ok, false);
  assert.equal(hostileRes.error.code, 'INVALID_INPUT');
  assert.equal(getterCalls, 0);

  const loneSurrogate = await canonicalJsonSha256({ bad: '\ud800' });
  assert.equal(loneSurrogate.ok, false);
  assert.equal(loneSurrogate.error.code, 'INVALID_INPUT');

  const nonFinite = await canonicalJsonSha256({ bad: Number.NaN });
  assert.equal(nonFinite.ok, false);
  assert.equal(nonFinite.error.code, 'INVALID_INPUT');
});

test('verifies committed contracts/evm/abi/BasicEscrow.json offline against raw, canonical, and DeploymentV1 digests', async () => {
  const digests = await computeArtifactDigests(rawEvmAbi);
  assert.equal(digests.ok, true);
  assert.equal(digests.value.rawSha256, sha256Hex(rawEvmAbi));

  const deployment = {
    id: 'escrow-sepolia-v1',
    address: '0x1111111111111111111111111111111111111111',
    protocolVersion: 1,
    artifactSha256: digests.value.rawSha256,
    runtime: { kind: 'evm-code', keccak256: 'a'.repeat(64), upgradeable: false },
    supportedAssetIds: ['native'],
  };

  const verified = await verifyDeploymentArtifactIdentity(rawEvmAbi, deployment, {
    expectedCanonicalSha256: digests.value.canonicalSha256,
  });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(verified.value.chain, 'evm');
  assert.equal(verified.value.protocolVersion, 1);
  assert.equal(verified.value.rawSha256, digests.value.rawSha256);
  assert.equal(verified.value.canonicalSha256, digests.value.canonicalSha256);
  assert.equal(verified.value.hasFallbackOrReceive, false);
  assert.equal(verified.value.immutableEscrowVerified, true);
  assert.equal(verified.value.digestBinding, 'both');
  assert.equal(verified.value.releaseEnabled, false);
  assert.equal(verified.value.functionSignatures.length, REQUIRED_EVM_ESCROW_FUNCTIONS.length);
  assert.equal(verified.value.eventSignatures.length, REQUIRED_EVM_ESCROW_EVENTS.length);
  assert.equal(verified.value.functionSelectors['release(bytes32)'], '0x67d42a8b');
  assert.equal(verified.value.functionSelectors['refund(bytes32)'], '0x7249fbb6');
  assert.equal(verified.value.functionSelectors['withdraw(address,address)'], '0xf940e385');
  assert.ok(Object.isFrozen(verified.value));
  assert.ok(Object.isFrozen(verified.value.functionSelectors));
});

test('EVM ABI verifier rejects digest mismatch, missing/extra/mutated functions, fallback/receive, and admin/upgrade/arbitrator backdoors', async () => {
  const baseAbi = JSON.parse(new TextDecoder().decode(rawEvmAbi));
  const rawSha = sha256Hex(rawEvmAbi);

  // Fails closed when no digest expectation is provided.
  const noDigest = await verifyEvmAbiIdentity(rawEvmAbi, {});
  assert.equal(noDigest.ok, false);
  assert.equal(noDigest.error.code, 'INVALID_INPUT');

  // Wrong digest fails closed.
  const badDigest = await verifyEvmAbiIdentity(rawEvmAbi, { expectedRawSha256: '0'.repeat(64) });
  assert.equal(badDigest.ok, false);
  assert.equal(badDigest.error.code, 'DIGEST_MISMATCH');

  const checkMutated = async (mutator, expectedCode) => {
    const cloned = structuredClone(baseAbi);
    mutator(cloned);
    const bytes = encode(JSON.stringify(cloned));
    const res = await verifyEvmAbiIdentity(bytes, { expectedRawSha256: sha256Hex(bytes) });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, expectedCode);
  };

  // Missing required escrow function.
  await checkMutated(abi => {
    const idx = abi.findIndex(item => item.type === 'function' && item.name === 'refund');
    abi.splice(idx, 1);
  }, 'MISSING_REQUIRED_SIGNATURE');

  // Mutated function signature (extra parameter on release).
  await checkMutated(abi => {
    const fn = abi.find(item => item.type === 'function' && item.name === 'release');
    fn.inputs.push({ name: 'overrideRecipient', type: 'address', internalType: 'address' });
  }, 'UNEXPECTED_SIGNATURE');

  // Mutated stateMutability (making release payable).
  await checkMutated(abi => {
    const fn = abi.find(item => item.type === 'function' && item.name === 'release');
    fn.stateMutability = 'payable';
  }, 'UNEXPECTED_SIGNATURE');

  // Extra benign-looking unknown function.
  await checkMutated(abi => {
    abi.push({ type: 'function', name: 'extraHelper', inputs: [], outputs: [], stateMutability: 'view' });
  }, 'UNEXPECTED_SIGNATURE');

  // Receive / fallback handlers forbidden in immutable BasicEscrow.
  await checkMutated(abi => {
    abi.push({ type: 'receive', stateMutability: 'payable' });
  }, 'FORBIDDEN_CAPABILITY');
  await checkMutated(abi => {
    abi.push({ type: 'fallback', stateMutability: 'payable' });
  }, 'FORBIDDEN_CAPABILITY');

  // Privileged admin / upgrade / arbitrator / pause / sweep functions forbidden.
  for (const backdoorName of ['upgradeTo', 'setOwner', 'arbitrate', 'pause', 'sweep', 'resolveDispute', 'changeAdmin']) {
    await checkMutated(abi => {
      abi.push({ type: 'function', name: backdoorName, inputs: [], outputs: [], stateMutability: 'nonpayable' });
    }, 'FORBIDDEN_CAPABILITY');
  }

  // Malformed ABI entry (tuple without components).
  await checkMutated(abi => {
    const fn = abi.find(item => item.type === 'function' && item.name === 'getTrade');
    delete fn.outputs[0].components;
  }, 'INVALID_ABI_ENTRY');

  // Upgradeable deployment rejected even if ABI bytes match.
  const badDep = await verifyEvmAbiIdentity(rawEvmAbi, {
    deployment: {
      id: 'bad',
      address: '0x1111111111111111111111111111111111111111',
      protocolVersion: 1,
      artifactSha256: rawSha,
      runtime: { kind: 'evm-code', keccak256: 'a'.repeat(64), upgradeable: true },
      supportedAssetIds: ['native'],
    },
  });
  assert.equal(badDep.ok, false);
  assert.equal(badDep.error.code, 'INVALID_INPUT');
});

test('verifies committed contracts/solana/idl/basic_escrow.json offline against program address, discriminators, and DeploymentV1', async () => {
  const idlObj = JSON.parse(new TextDecoder().decode(rawSolanaIdl));
  const digests = await computeArtifactDigests(rawSolanaIdl);
  assert.equal(digests.ok, true);

  const deployment = {
    id: 'solana-escrow-v1',
    address: idlObj.address,
    protocolVersion: 1,
    artifactSha256: digests.value.rawSha256,
    runtime: { kind: 'solana-program', programDataSha256: 'b'.repeat(64), upgradeAuthority: null },
    supportedAssetIds: ['sol'],
  };

  const verified = await verifyDeploymentArtifactIdentity(rawSolanaIdl, deployment, {
    expectedCanonicalSha256: digests.value.canonicalSha256,
  });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(verified.value.chain, 'solana');
  assert.equal(verified.value.programAddress, idlObj.address);
  assert.equal(verified.value.programName, 'basic_escrow');
  assert.deepEqual([...verified.value.instructions], [...REQUIRED_SOLANA_ESCROW_INSTRUCTIONS]);
  assert.equal(verified.value.immutableEscrowVerified, true);
  assert.equal(verified.value.releaseEnabled, false);
  assert.ok(verified.value.accounts.includes('EscrowV1'));
  assert.equal(verified.value.instructionDiscriminators.fund_native, 'ecf06fea0be6652b');
});

test('Solana Anchor IDL verifier rejects wrong program address, forged discriminators, admin/upgrade/arbitrator instructions, and Token-2022', async () => {
  const baseIdl = JSON.parse(new TextDecoder().decode(rawSolanaIdl));
  const rawSha = sha256Hex(rawSolanaIdl);

  // Program address mismatch.
  const wrongProg = await verifySolanaIdlIdentity(rawSolanaIdl, {
    expectedProgramAddress: '11111111111111111111111111111112',
    expectedRawSha256: rawSha,
  });
  assert.equal(wrongProg.ok, false);
  assert.equal(wrongProg.error.code, 'PROGRAM_ADDRESS_MISMATCH');

  const checkMutated = async (mutator, expectedCode) => {
    const cloned = structuredClone(baseIdl);
    mutator(cloned);
    const bytes = encode(JSON.stringify(cloned));
    const res = await verifySolanaIdlIdentity(bytes, {
      expectedProgramAddress: cloned.address,
      expectedRawSha256: sha256Hex(bytes),
    });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, expectedCode);
  };

  // Missing required instruction.
  await checkMutated(idl => {
    idl.instructions = idl.instructions.filter(ix => ix.name !== 'payout_spl');
  }, 'MISSING_REQUIRED_SIGNATURE');

  // Forged 8-byte Anchor discriminator.
  await checkMutated(idl => {
    const ix = idl.instructions.find(item => item.name === 'release');
    ix.discriminator[0] ^= 0xff;
  }, 'INVALID_IDL_ENTRY');

  // Forbidden admin / upgrade / arbitrator instructions.
  for (const name of ['upgrade_program', 'set_admin', 'arbitrator_release', 'pause_escrow', 'force_refund', 'set_authority']) {
    await checkMutated(idl => {
      idl.instructions.push({
        name,
        discriminator: [...createHash('sha256').update(`global:${name}`).digest().subarray(0, 8)],
        accounts: [],
        args: [],
      });
    }, 'FORBIDDEN_CAPABILITY');
  }

  // Extra non-privileged unknown instruction.
  await checkMutated(idl => {
    idl.instructions.push({
      name: 'custom_helper',
      discriminator: [...createHash('sha256').update('global:custom_helper').digest().subarray(0, 8)],
      accounts: [],
      args: [],
    });
  }, 'UNEXPECTED_SIGNATURE');

  // Privileged account injected into release instruction.
  await checkMutated(idl => {
    const ix = idl.instructions.find(item => item.name === 'release');
    ix.accounts.push({ name: 'arbitrator', signer: true });
  }, 'FORBIDDEN_CAPABILITY');

  // Token-2022 program ID injected into fund_spl.
  await checkMutated(idl => {
    const ix = idl.instructions.find(item => item.name === 'fund_spl');
    const tp = ix.accounts.find(a => a.name === 'token_program');
    tp.address = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
  }, 'FORBIDDEN_CAPABILITY');

  // Signer added to permissionless refund instruction.
  await checkMutated(idl => {
    const ix = idl.instructions.find(item => item.name === 'refund');
    ix.accounts.push({ name: 'caller', signer: true });
  }, 'FORBIDDEN_CAPABILITY');
});

test('ABI/IDL verifier snapshots caller bytes before async SHA-256 and enforces size cap', async () => {
  const mutableCopy = new Uint8Array(rawEvmAbi);
  const expected = sha256Hex(rawEvmAbi);
  let releaseHash;
  const held = new Promise(resolve => { releaseHash = resolve; });

  const promise = verifyEvmAbiIdentity(mutableCopy, {
    expectedRawSha256: expected,
    sha256: async bytes => {
      await held;
      return globalThis.crypto.subtle.digest('SHA-256', bytes);
    },
  });
  // Mutate caller buffer immediately after calling verifier (before hash settles).
  mutableCopy.fill(0);
  releaseHash();

  const result = await promise;
  assert.equal(result.ok, true);
  assert.equal(result.value.rawSha256, expected);

  // Oversized buffer fails closed with LIMIT_EXCEEDED.
  const oversized = new Uint8Array(ABI_IDL_LIMITS.artifactBytes + 1);
  const bigRes = await verifyEvmAbiIdentity(oversized, { expectedRawSha256: '0'.repeat(64) });
  assert.equal(bigRes.ok, false);
  assert.equal(bigRes.error.code, 'LIMIT_EXCEEDED');
});
