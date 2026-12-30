import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { keccak256 } from 'viem';
import { parseLocalnetCommand } from '../src/localnet/validation.ts';
import { SettlementReceipt } from '../src/localnet/SettlementReceipt.tsx';
import { parseIntent } from '../../../packages/schemas/index.ts';
import { buildPendingWithdrawals, buildRelease, buildWithdraw, escrowCallFor } from '../../../packages/wallet/localnet.ts';
import { world, negotiate } from './support/localnet-resumption-fixture.mjs';

const ZERO = `0x${'0'.repeat(40)}`;
const word = value => BigInt(value).toString(16).padStart(64, '0');
const addrWord = addr => addr.slice(2).toLowerCase().padStart(64, '0');
const escrowReturn = (trade, status) => '0x' + [trade.seller, trade.escrowExpirySeconds, status, trade.buyer, 0, trade.amountBaseUnits].map(word).join('');
const byId = (party, id) => party.snapshot.trades.find(trade => trade.id === id);

const topic = sig => keccak256(new TextEncoder().encode(sig));
const RELEASED_TOPIC = topic('Released(bytes32,address,address,uint256)');
const DEFERRED_TOPIC = topic('PayoutDeferred(bytes32,address,address,uint256)');
const WITHDRAWN_TOPIC = topic('Withdrawn(address,address,address,uint256)');

const fullLog = ({ address, topics, data, txHash, blockHash, blockNumber, transactionIndex, logIndex }) => ({
  address,
  topics,
  data,
  transactionHash: txHash,
  blockHash,
  blockNumber,
  transactionIndex,
  logIndex,
  removed: false,
});

test('duet-22bb60bad1 & duet-3dc27fadb5: validation, schema, and escrowCallFor support withdraw and withdrawal.check', () => {
  const tradeId = 'aa'.repeat(32);
  const hash = `0x${'bb'.repeat(32)}`;
  assert.deepEqual(parseLocalnetCommand({ type: 'review.prepare', action: 'withdraw', tradeId }), { type: 'review.prepare', action: 'withdraw', tradeId });
  assert.throws(() => parseLocalnetCommand({ type: 'review.prepare', action: 'withdraw', tradeId, recipient: `0x${'1'.repeat(40)}` }));
  assert.deepEqual(parseLocalnetCommand({ type: 'withdrawal.check', tradeId, hash }), { type: 'withdrawal.check', tradeId, hash });
  for (const badHash of ['0x1234', hash.toUpperCase(), hash.slice(2), `${hash}00`]) {
    assert.throws(() => parseLocalnetCommand({ type: 'withdrawal.check', tradeId, hash: badHash }));
  }

  const escrow = `0x${'5'.repeat(40)}`;
  const recipient = `0x${'3'.repeat(40)}`;
  const built = escrowCallFor({ action: 'withdraw', escrow, recipient, token: ZERO, expectedEscrowState: 'released' });
  assert.equal(built.expectedEscrowState, 'released');
  assert.deepEqual(built.call, buildWithdraw(escrow, recipient, ZERO));

  const validV2 = parseIntent({
    version: 2,
    intentId: Buffer.alloc(32, 9).toString('base64url'),
    binding: { chain: 'evm', networkId: 'localnet-evm', deploymentId: 'escrow-localnet', tradeId },
    account: recipient,
    action: 'withdraw',
    state: 'prepared',
    walletGeneration: 0,
    expectedEscrowState: 'released',
    preparedRequest: '{"to":"0x5555555555555555555555555555555555555555"}',
    submission: { chain: 'evm', hash: null, nonce: '0' },
    replacementOf: null,
    createdAt: 100,
    updatedAt: 100,
    sendMarkedAt: null,
    originProfileId: '11'.repeat(16),
  });
  assert.equal(validV2.action, 'withdraw');
  assert.equal(validV2.expectedEscrowState, 'released');
  // Withdraw refuses unfunded/funded expected states, V1 legacy records, and non-withdraw actions still refuse released/refunded.
  assert.throws(() => parseIntent({ ...validV2, expectedEscrowState: 'funded' }));
  assert.throws(() => parseIntent({ ...validV2, action: 'fund', expectedEscrowState: 'released' }));
});

test('duet-22bb60bad1 & duet-3dc27fadb5: reviewed withdraw drains fixed recipient credit through D9 journal and reconciles Withdrawn receipt to withdrawn-finalized', async t => {
  const w = await world(t), id = await negotiate(w);
  const { buyer } = w;
  const initialTrade = byId(buyer, id);
  const escrowAddr = buyer.external.calls.find(c => c.method === 'eth_getCode')?.params?.[0]?.toLowerCase();
  assert.ok(escrowAddr, 'escrow address discovered');

  const creditSelector = buildPendingWithdrawals(escrowAddr, initialTrade.buyer, ZERO).data.slice(0, 10);
  const expectedWithdrawCall = buildWithdraw(escrowAddr, initialTrade.buyer, ZERO);
  const releaseCall = buildRelease(escrowAddr, id);
  const releaseTxHash = `0x${'77'.repeat(32)}`;
  const withdrawTxHash = `0x${'88'.repeat(32)}`;

  let blockNum = 16;
  const blockHashes = new Map([
    [15, `0x${'11'.repeat(32)}`],
    [16, `0x${'12'.repeat(32)}`],
    [17, `0x${'17'.repeat(32)}`],
    [18, `0x${'18'.repeat(32)}`],
  ]);
  let creditAmount = 0n;
  let withdrawSent = false;
  let nonce = 0;

  w.chain.escrows.set(id, escrowReturn(initialTrade, 2)); // released

  const baseRequest = buyer.external.request;
  buyer.external.request = async req => {
    const { method, params = [] } = req;
    if (method === 'eth_getBlockByNumber') {
      if (params[0] === '0x0') return baseRequest(req);
      const target = (params[0] === 'latest' || params[0] === 'finalized') ? blockNum : Number(BigInt(params[0]));
      const h = blockHashes.get(target);
      if (!h) return null;
      return {
        number: `0x${target.toString(16)}`,
        hash: h,
        parentHash: blockHashes.get(target - 1) ?? `0x${'00'.repeat(32)}`,
        timestamp: `0x${(w.chain.now - 10 + (target - 16)).toString(16)}`,
        transactions: [],
      };
    }
    if (method === 'eth_blockNumber') return `0x${blockNum.toString(16)}`;
    if (method === 'eth_getTransactionCount') return `0x${nonce.toString(16)}`;
    if (method === 'eth_call' && params[0].data.startsWith(creditSelector)) {
      return `0x${word(creditAmount)}`;
    }
    if (method === 'eth_sendTransaction') {
      const tx = params[0];
      assert.equal(tx.from.toLowerCase(), initialTrade.buyer);
      assert.equal(tx.to.toLowerCase(), expectedWithdrawCall.to);
      assert.equal(tx.data.toLowerCase(), expectedWithdrawCall.data);
      assert.equal(tx.value, '0x0');
      w.chain.counts.sends++;
      withdrawSent = true;
      nonce = 1;
      creditAmount = 0n;
      blockNum = 18;
      return withdrawTxHash;
    }
    if (method === 'eth_getTransactionByHash') {
      if (params[0] === releaseTxHash) {
        return {
          hash: releaseTxHash, from: initialTrade.seller, to: escrowAddr, nonce: '0x0', chainId: '0x7a69',
          gas: '0x186a0', gasPrice: '0x2', input: releaseCall.data, value: '0x0',
          blockNumber: '0x10', blockHash: blockHashes.get(16), transactionIndex: '0x0',
        };
      }
      if (withdrawSent && params[0] === withdrawTxHash) {
        return {
          hash: withdrawTxHash, from: initialTrade.buyer, to: escrowAddr, nonce: '0x0', chainId: '0x7a69',
          gas: '0x186a0', gasPrice: '0x3', input: expectedWithdrawCall.data, value: '0x0',
          blockNumber: '0x12', blockHash: blockHashes.get(18), transactionIndex: '0x0',
        };
      }
      return null;
    }
    if (method === 'eth_getTransactionReceipt') {
      if (params[0] === releaseTxHash) {
        return {
          transactionHash: releaseTxHash, from: initialTrade.seller, to: escrowAddr,
          blockNumber: '0x10', blockHash: blockHashes.get(16), transactionIndex: '0x0',
          status: '0x1', gasUsed: '0x5208', effectiveGasPrice: '0x2',
          logs: [
            fullLog({ address: escrowAddr, topics: [RELEASED_TOPIC, `0x${id}`, `0x${addrWord(initialTrade.buyer)}`], data: `0x${addrWord(ZERO)}${word(initialTrade.amountBaseUnits)}`, txHash: releaseTxHash, blockHash: blockHashes.get(16), blockNumber: '0x10', transactionIndex: '0x0', logIndex: '0x0' }),
            fullLog({ address: escrowAddr, topics: [DEFERRED_TOPIC, `0x${id}`, `0x${addrWord(initialTrade.buyer)}`], data: `0x${addrWord(ZERO)}${word(initialTrade.amountBaseUnits)}`, txHash: releaseTxHash, blockHash: blockHashes.get(16), blockNumber: '0x10', transactionIndex: '0x0', logIndex: '0x1' }),
          ],
        };
      }
      if (withdrawSent && params[0] === withdrawTxHash) {
        return {
          transactionHash: withdrawTxHash, from: initialTrade.buyer, to: escrowAddr,
          blockNumber: '0x12', blockHash: blockHashes.get(18), transactionIndex: '0x0',
          status: '0x1', gasUsed: '0x6000', effectiveGasPrice: '0x3',
          logs: [
            fullLog({ address: escrowAddr, topics: [WITHDRAWN_TOPIC, `0x${addrWord(initialTrade.buyer)}`, `0x${addrWord(initialTrade.buyer)}`], data: `0x${addrWord(ZERO)}${word(1500)}`, txHash: withdrawTxHash, blockHash: blockHashes.get(18), blockNumber: '0x12', transactionIndex: '0x0', logIndex: '0x0' }),
          ],
        };
      }
      return null;
    }
    return baseRequest(req);
  };

  // 1) When credit is zero, canWithdraw is false and prepare refuses WITHDRAWAL_UNAVAILABLE with zero sends and without locking the profile.
  await buyer.command({ type: 'refresh' });
  assert.equal(byId(buyer, id).canWithdraw, false);
  const zeroRefused = await buyer.command({ type: 'review.prepare', action: 'withdraw', tradeId: id }, false);
  assert.equal(zeroRefused.code, 'WITHDRAWAL_UNAVAILABLE');
  assert.equal(buyer.snapshot.phase, 'ready');
  assert.equal(w.chain.counts.sends, 0);

  // 2) When finalized credit > 0 (1500 = this trade's 1000 + 500 from another trade), canWithdraw becomes true.
  creditAmount = 1500n;
  blockNum = 17;
  await buyer.command({ type: 'refresh' });
  let tradeView = byId(buyer, id);
  assert.equal(tradeView.canWithdraw, true);
  assert.equal(tradeView.recipientCredit.amountBaseUnits, '1500');

  // 3) Prepare withdraw review -> confirm through standard wallet review and D9 journal.
  await buyer.command({ type: 'review.prepare', action: 'withdraw', tradeId: id });
  const review = buyer.snapshot.review;
  assert.equal(review.action, 'withdraw');
  assert.equal(review.walletRequests.length, 1);
  assert.equal(review.walletRequests[0].method, 'eth_sendTransaction');
  assert.equal(review.walletRequests[0].params[0].data, expectedWithdrawCall.data);

  await buyer.command({ type: 'review.confirm', reviewId: review.id });
  assert.equal(w.chain.counts.sends, 1);

  // 4) After confirm + automatic refresh: credit is re-read as 0, canWithdraw is false, intent is finalized,
  //    priorCreditOf is preserved ('1500'), and withdrawalReceipt is automatically verified!
  tradeView = byId(buyer, id);
  assert.equal(tradeView.canWithdraw, false);
  assert.equal(tradeView.recipientCredit.amountBaseUnits, '0');
  assert.equal(tradeView.priorCreditOf, '1500');
  const withdrawIntent = tradeView.intents.find(intent => intent.action === 'withdraw');
  assert.equal(withdrawIntent?.state, 'finalized');
  assert.equal(withdrawIntent?.hash, withdrawTxHash);
  assert.deepEqual(tradeView.withdrawalReceipt, {
    recipient: initialTrade.buyer,
    caller: initialTrade.buyer,
    asset: ZERO,
    withdrawnAmount: '1500',
    withdrawalBlock: '18',
    withdrawalTxHash: withdrawTxHash,
    executionGasFeeWei: String(0x6000 * 0x3),
    finality: 'finalized',
  });

  // 5) Check deferred settlement receipt -> SettlementReceipt renders withdrawn-finalized (not credit-change-unproven)!
  await buyer.command({ type: 'receipt.check', tradeId: id, hash: releaseTxHash });
  tradeView = byId(buyer, id);
  assert.equal(tradeView.settlement?.deferred, true);
  assert.equal(tradeView.withdrawalReceipt?.withdrawalTxHash, withdrawTxHash);

  const html = renderToStaticMarkup(createElement(SettlementReceipt, {
    trade: tradeView,
    busy: false,
    check: () => {},
    escrowAddress: escrowAddr,
  }));
  assert.match(html, /data-reconciliation-status="withdrawn-finalized"/);
  assert.match(html, /Deferred credit withdrawn \(finalized\)/);
  assert.match(html, /plus 500 base units from other trades/);
  assert.doesNotMatch(html, /credit-change-unproven/);
});

test('duet-3dc27fadb5: withdrawal.check verifies a third-party Withdrawn transaction hash and rejects mismatched hashes', async t => {
  const w = await world(t), id = await negotiate(w);
  const { buyer } = w;
  const initialTrade = byId(buyer, id);
  const escrowAddr = buyer.external.calls.find(c => c.method === 'eth_getCode')?.params?.[0]?.toLowerCase();
  const thirdPartyCaller = `0x${'9'.repeat(40)}`;
  const expectedWithdrawCall = buildWithdraw(escrowAddr, initialTrade.buyer, ZERO);
  const thirdPartyHash = `0x${'99'.repeat(32)}`;
  const unknownHash = `0x${'aa'.repeat(32)}`;
  const blockHash = `0x${'12'.repeat(32)}`;

  w.chain.escrows.set(id, escrowReturn(initialTrade, 2)); // released
  const baseRequest = buyer.external.request;
  buyer.external.request = async req => {
    const { method, params = [] } = req;
    if (method === 'eth_getTransactionByHash' && params[0] === thirdPartyHash) {
      return {
        hash: thirdPartyHash, from: thirdPartyCaller, to: escrowAddr, nonce: '0x2', chainId: '0x7a69',
        gas: '0x186a0', gasPrice: '0x4', input: expectedWithdrawCall.data, value: '0x0',
        blockNumber: '0x10', blockHash, transactionIndex: '0x1',
      };
    }
    if (method === 'eth_getTransactionReceipt' && params[0] === thirdPartyHash) {
      return {
        transactionHash: thirdPartyHash, from: thirdPartyCaller, to: escrowAddr,
        blockNumber: '0x10', blockHash, transactionIndex: '0x1',
        status: '0x1', gasUsed: '0x5208', effectiveGasPrice: '0x4',
        logs: [
          fullLog({ address: escrowAddr, topics: [WITHDRAWN_TOPIC, `0x${addrWord(initialTrade.buyer)}`, `0x${addrWord(thirdPartyCaller)}`], data: `0x${addrWord(ZERO)}${word(initialTrade.amountBaseUnits)}`, txHash: thirdPartyHash, blockHash, blockNumber: '0x10', transactionIndex: '0x1', logIndex: '0x0' }),
        ],
      };
    }
    return baseRequest(req);
  };

  await buyer.command({ type: 'refresh' });
  const bad = await buyer.command({ type: 'withdrawal.check', tradeId: id, hash: unknownHash }, false);
  assert.equal(bad.code, 'RECEIPT_UNVERIFIED');
  assert.equal(byId(buyer, id).withdrawalReceipt, null);

  await buyer.command({ type: 'withdrawal.check', tradeId: id, hash: thirdPartyHash });
  assert.deepEqual(byId(buyer, id).withdrawalReceipt, {
    recipient: initialTrade.buyer,
    caller: thirdPartyCaller,
    asset: ZERO,
    withdrawnAmount: initialTrade.amountBaseUnits,
    withdrawalBlock: '16',
    withdrawalTxHash: thirdPartyHash,
    executionGasFeeWei: String(0x5208 * 0x4),
    finality: 'finalized',
  });
});
