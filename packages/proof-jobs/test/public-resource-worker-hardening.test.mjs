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

test('public-resource.worker.ts Round 1 MEDIUM-3 & LOW-1: SharedArrayBuffer is never mutated and cancel suppresses late/duplicate failures and clears intervals', () => {
  const workerUrl = JSON.stringify(new URL('../worker/public-resource.worker.ts', import.meta.url).href);
  const regUrl = new URL('../../../scripts/test-support/register-tsx.mjs', import.meta.url).href;
  const script = `
    const listeners = new Map();
    const posted = [];
    let closedCount = 0;
    globalThis.self = {
      addEventListener(type, fn) { listeners.set(type, fn); },
      postMessage(msg, transfer) { posted.push({ msg, transfer }); },
      close() { closedCount++; },
    };
    await import(${workerUrl});
    const onMessage = listeners.get('message');
    const validJobId = 'ERERERERERERERERERERERERERERERERERERERERERE';

    // MEDIUM-3: Rejected SharedArrayBuffer-backed Uint8Array view MUST NOT be zeroed
    const sab = new SharedArrayBuffer(16);
    const sabView = new Uint8Array(sab);
    sabView.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    onMessage({ data: { v: 1, kind: 'prove', jobId: validJobId, generation: 0, input: sabView } });
    if (sabView[0] !== 1 || sabView[1] !== 2 || sabView[15] !== 16) {
      throw new Error('SharedArrayBuffer was mutated: ' + Array.from(sabView.slice(0, 4)));
    }
  `;
  execFileSync(process.execPath, ['--import', regUrl, '--input-type=module', '-e', script], {
    stdio: 'pipe',
  });

  // LOW-1: cancel during pending mode 7 suppresses late failure and duplicate invalid messages after close emit nothing
  const script2 = `
    const listeners = new Map();
    const posted = [];
    let closedCount = 0;
    let resolveWasm;
    WebAssembly.instantiate = () => new Promise(r => { resolveWasm = r; });
    globalThis.self = {
      addEventListener(type, fn) { listeners.set(type, fn); },
      postMessage(msg, transfer) { posted.push({ msg, transfer }); },
      close() { closedCount++; },
    };
    await import(${workerUrl});
    const onMessage = listeners.get('message');
    const validJobId = 'ERERERERERERERERERERERERERERERERERERERERERE';

    onMessage({ data: { v: 1, kind: 'init', jobId: validJobId, generation: 0, profileId: 'local-public-resource-v1' } });
    if (posted.length !== 1 || posted[0].msg.kind !== 'ready') throw new Error('expected ready');

    // Start mode 7 (pending WebAssembly.instantiate), then cancel before settlement
    onMessage({ data: { v: 1, kind: 'prove', jobId: validJobId, generation: 0, input: new Uint8Array([7]) } });
    onMessage({ data: { v: 1, kind: 'cancel', jobId: validJobId, generation: 0 } });
    if (closedCount !== 1) throw new Error('expected close on cancel');
    resolveWasm({});
    await new Promise(r => setTimeout(r, 20));
    // Sending another invalid message after close must not emit duplicate failures
    onMessage({ data: { invalid: true } });
    if (posted.length !== 1) throw new Error('unexpected post-cancel messages: ' + JSON.stringify(posted));
  `;
  execFileSync(process.execPath, ['--import', regUrl, '--input-type=module', '-e', script2], {
    stdio: 'pipe',
  });

  // LOW-1b: cancel clears mode 9 interval cleanly so process exits without lingering timer posts
  const script3 = `
    const listeners = new Map();
    const posted = [];
    globalThis.self = {
      addEventListener(type, fn) { listeners.set(type, fn); },
      postMessage(msg, transfer) { posted.push({ msg, transfer }); },
      close() {},
    };
    await import(${workerUrl});
    const onMessage = listeners.get('message');
    const validJobId = 'ERERERERERERERERERERERERERERERERERERERERERE';

    onMessage({ data: { v: 1, kind: 'init', jobId: validJobId, generation: 0, profileId: 'local-public-resource-v1' } });
    onMessage({ data: { v: 1, kind: 'prove', jobId: validJobId, generation: 0, input: new Uint8Array([9]) } });
    await new Promise(r => setTimeout(r, 20));
    onMessage({ data: { v: 1, kind: 'cancel', jobId: validJobId, generation: 0 } });
    const countAtCancel = posted.length;
    await new Promise(r => setTimeout(r, 30));
    if (posted.length !== countAtCancel) throw new Error('mode 9 interval kept firing after cancel');
  `;
  execFileSync(process.execPath, ['--import', regUrl, '--input-type=module', '-e', script3], {
    stdio: 'pipe',
  });
});

