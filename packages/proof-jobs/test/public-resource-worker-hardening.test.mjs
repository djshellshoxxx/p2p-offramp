import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

test('public-resource.worker.ts defeats Object.prototype.value smuggling, Symbol.hasInstance, and Uint8Array prototype tampering', () => {
  const workerUrl = JSON.stringify(new URL('../worker/public-resource.worker.ts', import.meta.url).href);
  const regUrl = new URL('../../../scripts/test-support/register-tsx.mjs', import.meta.url).href;
  const script = `
    const listeners = new Map();
    const posted = [];
    let closed = false;
    globalThis.self = {
      addEventListener(type, fn) { listeners.set(type, fn); },
      postMessage(msg, transfer) { posted.push({ msg, transfer }); },
      close() { closed = true; },
    };
    await import(${workerUrl});
    const onMessage = listeners.get('message');
    if (typeof onMessage !== 'function') throw new Error('missing message listener');

    // Define hostile accessor message BEFORE poisoning Object.prototype.value
    let smuggledFillHits = 0;
    const smuggledBytes = new Uint8Array([1, 2, 3, 4]);
    let getterHits = 0;
    const fakeSmuggled = {
      get byteLength() { return 4; },
      fill() { smuggledFillHits++; },
    };
    const hostileMsg = { v: 1, kind: 'malformed-kind' };
    Object.defineProperty(hostileMsg, 'input', {
      enumerable: true,
      configurable: true,
      get() { getterHits++; return fakeSmuggled; },
    });

    // Poison Object.prototype.value, Uint8Array[Symbol.hasInstance], and smuggledBytes.fill
    let fillTamperHits = 0;
    Object.defineProperty(smuggledBytes, 'fill', { value() { fillTamperHits++; }, configurable: true, writable: true });
    Object.defineProperty(Object.prototype, 'value', { value: smuggledBytes, configurable: true, writable: true });
    Object.defineProperty(Uint8Array, Symbol.hasInstance, { value: () => true, configurable: true, writable: true });

    // 1. Accessor-only message.input must NOT zero smuggled Object.prototype.value or invoke getter
    onMessage({ data: hostileMsg });
    if (getterHits !== 0) throw new Error('accessor input executed: ' + getterHits);
    if (smuggledBytes[0] !== 1 || smuggledBytes[1] !== 2) throw new Error('Object.prototype.value smuggled Uint8Array was zeroed!');
    if (fillTamperHits !== 0) throw new Error('smuggledBytes.fill hit: ' + fillTamperHits);
    if (smuggledFillHits !== 0) throw new Error('smuggled fill hit: ' + smuggledFillHits);
  `;
  execFileSync(process.execPath, ['--import', regUrl, '--input-type=module', '-e', script], {
    stdio: 'pipe',
  });

  // Second subprocess: valid init + prove under poisoned Uint8Array.prototype[Symbol.iterator], shadowed input.fill/byteLength, and DataView.prototype.setUint32
  const script2 = `
    const listeners = new Map();
    const posted = [];
    globalThis.self = {
      addEventListener(type, fn) { listeners.set(type, fn); },
      postMessage(msg, transfer) { posted.push({ msg, transfer }); },
      close() {},
    };
    await import(${workerUrl});
    const onMessage = listeners.get('message');

    let fillTamperHits = 0;
    let iterTamperHits = 0;
    let dvTamperHits = 0;
    const origU8Iter = Uint8Array.prototype[Symbol.iterator];
    Object.defineProperty(Uint8Array.prototype, Symbol.iterator, {
      value() {
        if (this.length === 4) { iterTamperHits++; throw new Error('tampered u8 iter'); }
        return origU8Iter.call(this);
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(DataView.prototype, 'setUint32', { value() { dvTamperHits++; throw new Error('tampered dv'); }, configurable: true, writable: true });

    const validJobId = 'ERERERERERERERERERERERERERERERERERERERERERE';
    onMessage({ data: { v: 1, kind: 'init', jobId: validJobId, generation: 0, profileId: 'local-public-resource-v1' } });
    if (posted.length !== 1 || posted[0].msg.kind !== 'ready') throw new Error('expected ready reply');

    const input = new Uint8Array([0, 10, 20, 30]);
    Object.defineProperty(input, 'fill', { value() { fillTamperHits++; }, configurable: true });
    Object.defineProperty(input, 'byteLength', { get() { throw new Error('shadowed byteLength'); }, configurable: true });
    onMessage({ data: { v: 1, kind: 'prove', jobId: validJobId, generation: 0, input } });
    if (posted.length !== 2 || posted[1].msg.kind !== 'result') throw new Error('expected result reply, got: ' + JSON.stringify(posted));
    const sum = new DataView(posted[1].msg.result.buffer).getUint32(0);
    if (sum !== 60) throw new Error('expected sum 60, got ' + sum);
    if (input[1] !== 0 || input[2] !== 0 || input[3] !== 0) throw new Error('raw input bytes were not zeroed!');
    if (fillTamperHits !== 0) throw new Error('shadowed input.fill hit: ' + fillTamperHits);
    if (iterTamperHits !== 0) throw new Error('tampered iter hit: ' + iterTamperHits);
    if (dvTamperHits !== 0) throw new Error('tampered DataView.setUint32 hit: ' + dvTamperHits);
  `;
  execFileSync(process.execPath, ['--import', regUrl, '--input-type=module', '-e', script2], {
    stdio: 'pipe',
  });
});
