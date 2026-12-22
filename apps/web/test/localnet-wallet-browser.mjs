// Run with Node 24 and a Playwright engine name. No network, wallet or chain required.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { chromium, firefox, webkit } from 'playwright-core';

const engine = process.argv[2];
const engines = { chromium, firefox, webkit };
if (!Object.hasOwn(engines, engine)) throw new Error('Select chromium, firefox or webkit');
const source = stripTypeScriptTypes(readFileSync(new URL('../src/localnet/wallet-bridge.ts', import.meta.url), 'utf8'));
const browser = await engines[engine].launch({ executablePath: process.env.BROWSER_EXECUTABLE });
try {
  const page = await browser.newPage();
  const result = await page.evaluate(async source => {
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    const { createLocalnetWalletBridge } = await import(url);
    URL.revokeObjectURL(url);
    let now = 0, calls = 0;
    const account = '0x' + '11'.repeat(20);
    const sign = { method: 'eth_signTypedData_v4', params: [account, '{}'] };
    const tx = { method: 'eth_sendTransaction', params: [{ from: account, to: '0x' + '22'.repeat(20),
      data: '0x12345678', value: '0x1', nonce: '0x0', chainId: '0x7a69' }] };
    const review = (action, walletRequests) => ({ id: '33'.repeat(16), fields: [], action, walletRequests, expiresAtMs: 30_000, monotonicExpiresAtMs: 30_000 });
    const bridge = createLocalnetWalletBridge({ async request() {
      calls++;
      await new Promise(resolve => setTimeout(resolve, 1));
      return 'result';
    } }, () => now, () => 0);
    const code = promise => promise.catch(error => error.code);
    bridge.beginReview(review('offer', [sign, sign]));
    const late = code(bridge.request(sign));
    now = 30_000;
    const expired = await late;
    now = 0;
    const end = bridge.beginReview(review('fund', [tx]));
    const sent = bridge.request(structuredClone(tx));
    const duplicate = await code(bridge.request(tx));
    const response = await sent;
    end();
    bridge.beginReview(review('accept', [sign, sign]));
    const canceled = code(bridge.request(sign));
    bridge.revoke();
    return { expired, duplicate, response, canceled: await canceled, calls };
  }, source);
  assert.deepEqual(result, { expired: 4100, duplicate: 4100, response: 'result', canceled: 4100, calls: 3 });
  console.log(engine, browser.version(), result);
} finally { await browser.close(); }
