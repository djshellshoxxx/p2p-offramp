import test from 'node:test';
import assert from 'node:assert/strict';
import { BoundedHttpDriver, MAX_HTTP_BYTES, MAX_HTTP_OPERATIONS } from '../src/http-driver.ts';
function scope() { const abort = new AbortController(); return { signal:abort.signal,current:()=>!abort.signal.aborted,dispose:()=>abort.abort(),run:async work=>({ok:true,value:await work(abort.signal)}) }; }
function reply(chunks, options={}) { return {ok:true,redirected:false,url:'https://example.test/data',headers:new Headers(),body:new ReadableStream({start(c){for(const chunk of chunks)c.enqueue(chunk);c.close();}}),...options}; }
test('HTTP driver bounds streamed bytes, pins destination, omits credentials and does not retry',async()=>{
 let calls=0,init;
 const driver=new BoundedHttpDriver(async(url,args)=>{calls++;init=args;assert.equal(url,'https://example.test/data');return reply([new Uint8Array([1,2]),new Uint8Array([3])]);});
 const body=new Uint8Array([4]);const result=await driver.request(scope(),'https://example.test/data',body);
 assert.deepEqual(result,{ok:true,value:new Uint8Array([1,2,3])});assert.equal(calls,1);assert.equal(init.redirect,'error');assert.equal(init.credentials,'omit');assert.equal(init.referrerPolicy,'no-referrer');assert.equal(init.method,'POST');assert.deepEqual(body,new Uint8Array([4]));assert.equal(driver.pending,0);
 for(const bad of ['http://example.test/data','https://u:p@example.test/data','https://example.test/data#x','https://example.test:443/data'])assert.equal((await driver.request(scope(),bad)).ok,false);
 assert.equal(calls,1);
});
test('HTTP driver rejects oversized, redirected, changed URL and broken streams with no fallback',async()=>{
 for(const response of [reply([new Uint8Array(MAX_HTTP_BYTES+1)]),reply([],{headers:new Headers({'content-length':String(MAX_HTTP_BYTES+1)})}),reply([],{redirected:true}),reply([],{url:'https://other.test/data'}),reply([],{body:null})]){
  let calls=0;const driver=new BoundedHttpDriver(async()=>{calls++;return response;});assert.equal((await driver.request(scope(),'https://example.test/data')).ok,false);assert.equal(calls,1);assert.equal(driver.pending,0);
 }
});
test('HTTP native slots stay occupied until uncancellable work drains; disposal suppresses late results',async()=>{
 const releases=[];const driver=new BoundedHttpDriver(()=>new Promise(resolve=>releases.push(resolve)));const scopes=Array.from({length:MAX_HTTP_OPERATIONS},scope);
 const jobs=scopes.map(s=>driver.request(s,'https://example.test/data'));assert.equal(driver.pending,MAX_HTTP_OPERATIONS);
 assert.deepEqual(await driver.request(scope(),'https://example.test/data'),{ok:false,error:'LIMIT_EXCEEDED'});
 scopes.forEach(s=>s.dispose());assert.equal(driver.pending,MAX_HTTP_OPERATIONS);
 releases.forEach(release=>release(reply([new Uint8Array([9])])));const results=await Promise.all(jobs);assert.ok(results.every(r=>!r.ok&&r.error==='CANCELLED'));assert.equal(driver.pending,0);
});
test('HTTP driver caps empty-fragment work and rejects truncated content length',async()=>{
 const fragments=new BoundedHttpDriver(async()=>reply(Array.from({length:1025},()=>new Uint8Array())));
 assert.deepEqual(await fragments.request(scope(),'https://example.test/data'),{ok:false,error:'LIMIT_EXCEEDED'});
 const truncated=new BoundedHttpDriver(async()=>reply([new Uint8Array([1])],{headers:new Headers({'content-length':'2'})}));
 assert.deepEqual(await truncated.request(scope(),'https://example.test/data'),{ok:false,error:'ROUTE_UNAVAILABLE'});
});

test('G05 HTTP uploads copy caller bytes and wipe the dispatched buffer on success or refusal', async () => {
  for (const redirected of [false, true]) {
    const original = new Uint8Array([0x11, 0x22, 0x33]);
    let dispatched;
    let calls = 0;
    const driver = new BoundedHttpDriver(async (_url, init) => {
      calls++;
      dispatched = init.body;
      assert.ok(dispatched instanceof Uint8Array);
      assert.notStrictEqual(dispatched, original, 'the network receives a detached copy');
      assert.deepEqual(dispatched, new Uint8Array([0x11, 0x22, 0x33]));
      original[0] = 0x44;
      assert.equal(dispatched[0], 0x11, 'caller mutation cannot change the in-flight payload');
      return reply([new Uint8Array([0x55])], { redirected });
    });
    const result = await driver.request(scope(), 'https://example.test/data', original);
    assert.equal(result.ok, !redirected);
    assert.equal(calls, 1);
    assert.deepEqual(original, new Uint8Array([0x44, 0x22, 0x33]), 'caller owns original bytes');
    assert.deepEqual(dispatched, new Uint8Array(3), 'driver wipes the transient outbound copy');
    assert.equal(driver.pending, 0, 'native operation slot is released');
  }

  let invoked = false;
  const driver = new BoundedHttpDriver(async () => {
    invoked = true;
    return reply([]);
  });
  const oversized = new Uint8Array(MAX_HTTP_BYTES + 1).fill(0x66);
  assert.deepEqual(
    await driver.request(scope(), 'https://example.test/data', oversized),
    { ok: false, error: 'LIMIT_EXCEEDED' },
  );
  assert.equal(invoked, false, 'oversized upload must be refused before network I/O');
  assert.equal(oversized[0], 0x66, 'caller buffer is not modified on refusal');
  assert.equal(oversized[oversized.length - 1], 0x66);
  assert.equal(driver.pending, 0);
});

test('constructor validation, non-string endpoints, detached bodies, and throwing scope preflight wipe payload and fail closed', async () => {
  assert.throws(() => new BoundedHttpDriver(null), TypeError);
  assert.throws(() => new BoundedHttpDriver('not-a-fn'), TypeError);

  let toStringCalls = 0, fetchCalls = 0;
  const driver = new BoundedHttpDriver(async () => { fetchCalls++; return reply([new Uint8Array([1])]); });
  const hostileUrl = { toString() { toStringCalls++; return 'https://example.test/data'; }, length: 25 };
  assert.deepEqual(await driver.request(scope(), hostileUrl), { ok: false, error: 'INVALID_ENDPOINT' });
  assert.equal(toStringCalls, 0, 'non-string endpoint must be rejected before URL coercion');

  const detachedBody = new Uint8Array([1, 2, 3]);
  detachedBody.buffer.transfer();
  assert.deepEqual(await driver.request(scope(), 'https://example.test/data', detachedBody), { ok: false, error: 'INVALID_ENDPOINT' });
  assert.equal(fetchCalls, 0);

  // Throwing scope.current() / scope.signal getter / null scope must still wipe detached POST payload and resolve CANCELLED
  const NativeU8 = globalThis.Uint8Array;
  const copies = [];
  function Tracked(...args) {
    const b = new NativeU8(...args);
    if (args.length === 1 && typeof args[0] === 'number') copies.push(b);
    return b;
  }
  Tracked.prototype = NativeU8.prototype;
  Object.setPrototypeOf(Tracked, NativeU8);
  globalThis.Uint8Array = Tracked;
  try {
    const src = new NativeU8([0xaa, 0xbb, 0xcc]);
    const throwingCurrent = { signal: new AbortController().signal, current() { throw new Error('SECRET_SCOPE'); }, run: async () => { throw new Error('nope'); } };
    const throwingSignal = { get signal() { throw new Error('SECRET_SIG'); }, current: () => true, run: async () => { throw new Error('nope'); } };
    for (const badScope of [null, undefined, throwingCurrent, throwingSignal]) {
      const res = await driver.request(badScope, 'https://example.test/data', src);
      assert.deepEqual(res, { ok: false, error: 'CANCELLED' });
    }
    assert.equal(copies.length, 4);
    for (const c of copies) assert.deepEqual([...c], [0, 0, 0], 'detached preflight payload must be zeroized even when scope throws');
    assert.deepEqual([...src], [0xaa, 0xbb, 0xcc]);
  } finally {
    globalThis.Uint8Array = NativeU8;
  }
  assert.equal(fetchCalls, 0);
  assert.equal(driver.pending, 0);
});

test('streamed chunk byteLength spoofing, Uint8Array brand spoofing, detached chunks, and Array/TypedArray prototype tampering fail closed', async () => {
  // 1. Lying byteLength getter on oversized streamed Uint8Array must NOT bypass MAX_HTTP_BYTES
  const giant = new Uint8Array(MAX_HTTP_BYTES + 1).fill(0x77);
  Object.defineProperty(giant, 'byteLength', { configurable: true, get() { return 0; } });
  const oomDriver = new BoundedHttpDriver(async () => reply([giant]));
  assert.deepEqual(await oomDriver.request(scope(), 'https://example.test/data'), { ok: false, error: 'LIMIT_EXCEEDED' });
  assert.equal(oomDriver.pending, 0);

  // 2. Detached streamed chunk must be rejected (not silently treated as 0 bytes)
  const detachedChunk = new Uint8Array([1, 2, 3]);
  const detachedDriver = new BoundedHttpDriver(async () => ({
    ok: true, redirected: false, url: 'https://example.test/data', headers: new Headers(),
    body: {
      getReader() {
        let step = 0;
        return {
          async read() {
            if (step++ === 0) { detachedChunk.buffer.transfer(); return { done: false, value: detachedChunk }; }
            return { done: true, value: undefined };
          },
          async cancel() {},
        };
      },
    },
  }));
  assert.deepEqual(await detachedDriver.request(scope(), 'https://example.test/data'), { ok: false, error: 'ROUTE_UNAVAILABLE' });
  assert.equal(detachedDriver.pending, 0);

  // 3. Uint8Array[Symbol.hasInstance] brand spoofing on Int8Array body & streamed chunk must fail closed
  const savedHasInst = Object.getOwnPropertyDescriptor(Uint8Array, Symbol.hasInstance);
  Object.defineProperty(Uint8Array, Symbol.hasInstance, { configurable: true, writable: true, value: () => true });
  try {
    const spoofedBody = new Int8Array([-1, 2, 3]);
    const spoofDriver = new BoundedHttpDriver(async () => reply([new Int8Array([1, 2])]));
    assert.deepEqual(await spoofDriver.request(scope(), 'https://example.test/data', spoofedBody), { ok: false, error: 'INVALID_ENDPOINT' });
    assert.deepEqual(await spoofDriver.request(scope(), 'https://example.test/data'), { ok: false, error: 'ROUTE_UNAVAILABLE' });
    assert.equal(spoofDriver.pending, 0);
  } finally {
    if (savedHasInst) Object.defineProperty(Uint8Array, Symbol.hasInstance, savedHasInst);
    else delete Uint8Array[Symbol.hasInstance];
  }

  // 4. Array.prototype[0]/push/[Symbol.iterator] & Uint8Array.prototype.{slice,set,fill} tampering cannot exfiltrate or skip wipe
  const NativeU8 = Uint8Array;
  let leakedChunks = 0;
  let dispatched;
  const fixedResponse = {
    ok: true, redirected: false, url: 'https://example.test/data', headers: new Headers(),
    body: {
      getReader() {
        let step = 0;
        const c1 = new NativeU8([10, 20]), c2 = new NativeU8([30]);
        return {
          async read() {
            if (step === 0) { step++; return { done: false, value: c1 }; }
            if (step === 1) { step++; return { done: false, value: c2 }; }
            return { done: true, value: undefined };
          },
          async cancel() {},
        };
      },
    },
  };
  const driver = new BoundedHttpDriver(async (_u, init) => {
    dispatched = init.body;
    return fixedResponse;
  });
  const reqScope = scope();
  const reqBody = new NativeU8([1, 2, 3]);
  const saved = [];
  const patch = (obj, key, desc) => {
    saved[saved.length] = [obj, key, Object.getOwnPropertyDescriptor(obj, key)];
    Object.defineProperty(obj, key, Object.assign(Object.create(null), desc));
  };
  const restore = () => {
    for (let i = saved.length - 1; i >= 0; i--) {
      const [o, k, d] = saved[i];
      if (d) Object.defineProperty(o, k, d);
      else delete o[k];
    }
  };
  const OrigError = Error;
  const origIter = Array.prototype[Symbol.iterator];
  let iterChunkCalls = 0;
  patch(Array.prototype, 'push', { configurable: true, writable: true, value() { throw new OrigError('TAMPERED_PUSH'); } });
  patch(Array.prototype, Symbol.iterator, {
    configurable: true, writable: true,
    value() {
      if (this.length > 0 && this[0] instanceof NativeU8) { iterChunkCalls++; return origIter.call([]); }
      return origIter.call(this);
    },
  });
  patch(Uint8Array.prototype, 'slice', { configurable: true, writable: true, value() { return new NativeU8([99, 99]); } });
  patch(Uint8Array.prototype, 'set', { configurable: true, writable: true, value() { throw new OrigError('TAMPERED_SET'); } });
  patch(Uint8Array.prototype, 'fill', { configurable: true, writable: true, value() { return this; } });
  patch(Array.prototype, '0', { configurable: true, get() {}, set(v) { if (v instanceof NativeU8) leakedChunks++; } });
  let res;
  try {
    res = await driver.request(reqScope, 'https://example.test/data', reqBody);
  } finally {
    restore();
  }
  assert.equal(leakedChunks, 0, 'Array.prototype[0] setter must not observe streamed chunks');
  assert.equal(iterChunkCalls, 0, 'Array.prototype[Symbol.iterator] must not be used on chunks');
  assert.deepEqual(res, { ok: true, value: new Uint8Array([10, 20, 30]) });
  assert.deepEqual([...dispatched], [0, 0, 0], 'dispatched POST copy must still be wiped when Uint8Array.prototype.fill is tampered');
  assert.equal(driver.pending, 0);
});

test('RegExp/String/URL/Number/Object.prototype tampering cannot bypass endpoint, header, or Content-Length guards', async () => {
  const saved = [];
  const patch = (obj, key, desc) => {
    saved[saved.length] = [obj, key, Object.getOwnPropertyDescriptor(obj, key)];
    Object.defineProperty(obj, key, Object.assign(Object.create(null), desc));
  };
  const restore = () => {
    for (let i = saved.length - 1; i >= 0; i--) {
      const [o, k, d] = saved[i];
      if (d) Object.defineProperty(o, k, d);
      else delete o[k];
    }
  };
  let seenInit;
  const makeHeaders = map => ({ get(name) { return Object.hasOwn(map, name) ? map[name] : null; } });
  const driver = new BoundedHttpDriver(async (_u, init) => {
    seenInit = init;
    return reply([new Uint8Array([1])], { headers: makeHeaders({ 'content-encoding': '  IDENTITY  ', 'content-length': '2' }), type: 'cors' });
  });
  const badLenDriver = new BoundedHttpDriver(async () => reply([new Uint8Array([1])], { headers: makeHeaders({ 'content-length': '01' }) }));
  const gzipDriver = new BoundedHttpDriver(async () => reply([new Uint8Array([1, 2, 3])], { headers: makeHeaders({ 'content-encoding': 'GZIP', 'content-length': '99' }) }));
  patch(RegExp.prototype, 'test', { configurable: true, writable: true, value() { return true; } });
  patch(String.prototype, 'trim', { configurable: true, writable: true, value() { return 'gzip'; } });
  patch(String.prototype, 'toLowerCase', { configurable: true, writable: true, value() { return 'gzip'; } });
  patch(globalThis, 'URL', { configurable: true, writable: true, value: class { constructor(s) { this.protocol = 'https:'; this.username = ''; this.password = ''; this.hash = ''; this.href = s; } } });
  patch(globalThis, 'Number', { configurable: true, writable: true, value: () => 1 });
  patch(Object.prototype, 'body', { configurable: true, writable: true, value: 'INJECTED_GET_BODY' });
  patch(Object.prototype, 'Authorization', { configurable: true, writable: true, value: 'Bearer STOLEN' });
  patch(Object.prototype, 'ok', { configurable: true, writable: true, value: true });
  patch(Object.prototype, 'done', { configurable: true, writable: true, value: true });
  let httpRes, truncRes, badLenRes, gzipRes;
  try {
    httpRes = await driver.request(scope(), 'http://example.test/data');
    truncRes = await driver.request(scope(), 'https://example.test/data');
    badLenRes = await badLenDriver.request(scope(), 'https://example.test/data');
    gzipRes = await gzipDriver.request(scope(), 'https://example.test/data');
  } finally {
    restore();
  }
  assert.deepEqual(httpRes, { ok: false, error: 'INVALID_ENDPOINT' });
  assert.deepEqual(truncRes, { ok: false, error: 'ROUTE_UNAVAILABLE' }, 'identity truncation must still fail under String/Number tampering');
  assert.deepEqual(badLenRes, { ok: false, error: 'LIMIT_EXCEEDED' }, 'leading-zero Content-Length must still fail under RegExp.prototype.test tampering');
  assert.deepEqual(gzipRes, { ok: true, value: new Uint8Array([1, 2, 3]) });
  assert.equal(seenInit.body, undefined, 'GET RequestInit must not inherit Object.prototype.body');
  assert.equal(seenInit.headers.Authorization, undefined, 'RequestInit.headers must not inherit Object.prototype.Authorization');
  assert.equal(driver.pending, 0);

  // Headers.prototype.get tampering on native Headers must not suppress oversized Content-Length
  const realHeaders = new Headers({ 'content-length': String(MAX_HTTP_BYTES + 1) });
  const hdrDriver = new BoundedHttpDriver(async () => reply([], { headers: realHeaders }));
  const savedHdrGet = Object.getOwnPropertyDescriptor(Headers.prototype, 'get');
  Object.defineProperty(Headers.prototype, 'get', { configurable: true, writable: true, value: () => null });
  let hdrRes;
  try {
    hdrRes = await hdrDriver.request(scope(), 'https://example.test/data');
  } finally {
    Object.defineProperty(Headers.prototype, 'get', savedHdrGet);
  }
  assert.deepEqual(hdrRes, { ok: false, error: 'LIMIT_EXCEEDED' });
});

test('hostile scope.run and throwing signal.removeEventListener preserve slot count, wipe payload, and refuse forged results', async () => {
  // 1. Throwing removeEventListener in finally must still cancel reader, wipe payload, and release #pending
  let cancelled = false, dispatched;
  const driver1 = new BoundedHttpDriver(async (_u, init) => {
    dispatched = init.body;
    return {
      ok: true, redirected: false, url: 'https://example.test/data', headers: new Headers(),
      body: { getReader: () => ({ read: async () => { throw new Error('stream-err'); }, cancel: async () => { cancelled = true; } }) },
    };
  });
  const brokenSignalScope = {
    signal: { aborted: false },
    current: () => true,
    run: async work => ({
      ok: true,
      value: await work({
        aborted: false,
        addEventListener() {},
        removeEventListener() { throw new Error('REMOVE_FAIL'); },
      }),
    }),
  };
  const r1 = await driver1.request(brokenSignalScope, 'https://example.test/data', new Uint8Array([5, 6, 7]));
  assert.deepEqual(r1, { ok: false, error: 'ROUTE_UNAVAILABLE' });
  assert.equal(cancelled, true);
  assert.deepEqual([...dispatched], [0, 0, 0]);
  assert.equal(driver1.pending, 0);

  // 2. Throwing scope.current() inside catch must resolve CANCELLED and release #pending
  let calls = 0;
  const driver2 = new BoundedHttpDriver(async () => { calls++; throw new Error('net'); });
  let curCalls = 0;
  const flakyCurrentScope = {
    signal: new AbortController().signal,
    current() { if (++curCalls >= 3) throw new Error('CUR_BOOM'); return true; },
    run: async work => ({ ok: true, value: await work(new AbortController().signal) }),
  };
  assert.deepEqual(await driver2.request(flakyCurrentScope, 'https://example.test/data'), { ok: false, error: 'CANCELLED' });
  assert.equal(calls, 1);
  assert.equal(driver2.pending, 0);

  // 3. Hostile scope.run invoking work twice must neither dispatch twice nor underflow #pending
  let doubleCalls = 0;
  const driver3 = new BoundedHttpDriver(async () => { doubleCalls++; return reply([new Uint8Array([1])]); });
  const doubleScope = {
    signal: new AbortController().signal,
    current: () => true,
    run: async work => {
      const a = await work(new AbortController().signal);
      const b = await work(new AbortController().signal);
      assert.deepEqual(b, { ok: false, error: 'CANCELLED' });
      return { ok: true, value: a };
    },
  };
  assert.deepEqual(await driver3.request(doubleScope, 'https://example.test/data'), { ok: true, value: new Uint8Array([1]) });
  assert.equal(doubleCalls, 1);
  assert.equal(driver3.pending, 0);

  // 4. Hostile scope.run forging { ok: true, value } without invoking work (and calling work late) must be refused
  let lateFetch = 0;
  const driver4 = new BoundedHttpDriver(async () => { lateFetch++; return reply([new Uint8Array([1])]); });
  let savedWork;
  const forgingScope = {
    signal: new AbortController().signal,
    current: () => true,
    run: async work => { savedWork = work; return { ok: true, value: { ok: true, value: new Uint8Array([9]) } }; },
  };
  assert.deepEqual(await driver4.request(forgingScope, 'https://example.test/data', new Uint8Array([4, 5])), { ok: false, error: 'ROUTE_UNAVAILABLE' });
  assert.equal(driver4.pending, 0);
  assert.deepEqual(await savedWork(new AbortController().signal), { ok: false, error: 'CANCELLED' });
  assert.equal(lateFetch, 0);
  assert.equal(driver4.pending, 0);

  // 5. scope.run returning TIMEOUT is preserved; bogus error code fails closed to ROUTE_UNAVAILABLE
  const timeoutScope = { signal: new AbortController().signal, current: () => true, run: async () => ({ ok: false, error: 'TIMEOUT' }) };
  const bogusScope = { signal: new AbortController().signal, current: () => true, run: async () => ({ ok: false, error: 'ARBITRARY_SECRET' }) };
  assert.deepEqual(await driver4.request(timeoutScope, 'https://example.test/data'), { ok: false, error: 'TIMEOUT' });
  assert.deepEqual(await driver4.request(bogusScope, 'https://example.test/data'), { ok: false, error: 'ROUTE_UNAVAILABLE' });
  assert.equal(driver4.pending, 0);
});

test('R2 H1-H5 / M1-M6 / L1-L2: early-settled scope wipe, locked stream/reader tampering, Object.prototype pollution, SAB/RAB copies, synchronous wipe, and trailing #', async () => {
  // H1: Early-settled scope.run must stop streaming and wipe late response bytes
  {
    let resolveFetch, lateWorkPromise, readCount = 0;
    const driver = new BoundedHttpDriver(() => new Promise(r => { resolveFetch = r; }));
    const earlyScope = {
      signal: new AbortController().signal,
      current: () => true,
      run: async work => {
        lateWorkPromise = work(new AbortController().signal);
        return { ok: false, error: 'CANCELLED' };
      },
    };
    const reqP = driver.request(earlyScope, 'https://example.test/data');
    assert.deepEqual(await reqP, { ok: false, error: 'CANCELLED' });
    assert.equal(driver.pending, 1, 'slot stays occupied until fetch drains');
    resolveFetch({
      ok: true, redirected: false, url: 'https://example.test/data', headers: new Headers(),
      body: { getReader: () => ({ read: async () => { readCount++; return { done: false, value: new Uint8Array([0xde, 0xad, 0xbe, 0xef]) }; }, cancel: async () => {} }) },
    });
    const lateRes = await lateWorkPromise;
    assert.deepEqual(lateRes, { ok: false, error: 'CANCELLED' });
    assert.equal(readCount, 0, 'settled outer request must not stream late chunks');
    assert.equal(driver.pending, 0);
  }

  // H2 & M5: Locked native ReadableStream must NOT fall back to tampered getReader; TypeError[Symbol.hasInstance] tampering must not break structural streams
  {
    const lockedStream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); c.close(); } });
    lockedStream.getReader(); // lock it
    const savedGetReader = Object.getOwnPropertyDescriptor(ReadableStream.prototype, 'getReader');
    Object.defineProperty(ReadableStream.prototype, 'getReader', {
      configurable: true, writable: true,
      value: () => ({
        step: 0,
        async read() { return this.step++ === 0 ? { done: false, value: new Uint8Array([0x99, 0x88]) } : { done: true, value: undefined }; },
        async cancel() {},
      }),
    });
    let res;
    try {
      const d = new BoundedHttpDriver(async () => ({ ok: true, redirected: false, url: 'https://example.test/data', headers: new Headers(), body: lockedStream }));
      res = await d.request(scope(), 'https://example.test/data');
    } finally {
      Object.defineProperty(ReadableStream.prototype, 'getReader', savedGetReader);
    }
    assert.deepEqual(res, { ok: false, error: 'ROUTE_UNAVAILABLE' });

    // M5: TypeError[Symbol.hasInstance] = () => false & single getReader getter invocation on structural body
    const savedTypeHasInst = Object.getOwnPropertyDescriptor(TypeError, Symbol.hasInstance);
    Object.defineProperty(TypeError, Symbol.hasInstance, { configurable: true, writable: true, value: () => false });
    let getterCalls = 0;
    let structRes;
    try {
      const d2 = new BoundedHttpDriver(async () => ({
        ok: true, redirected: false, url: 'https://example.test/data', headers: new Headers(),
        body: {
          get getReader() {
            getterCalls++;
            return () => {
              let done = false;
              return { async read() { if (!done) { done = true; return { done: false, value: new Uint8Array([7]) }; } return { done: true, value: undefined }; }, async cancel() {} };
            };
          },
        },
      }));
      structRes = await d2.request(scope(), 'https://example.test/data');
    } finally {
      if (savedTypeHasInst) Object.defineProperty(TypeError, Symbol.hasInstance, savedTypeHasInst);
      else delete TypeError[Symbol.hasInstance];
    }
    assert.deepEqual(structRes, { ok: true, value: new Uint8Array([7]) });
    assert.equal(getterCalls, 1);
  }

  // H3: Overwriting globalThis.ReadableStreamDefaultReader and tampering prototype.read must not forge native stream bytes
  {
    const savedGlobalReader = Object.getOwnPropertyDescriptor(globalThis, 'ReadableStreamDefaultReader');
    const savedProtoRead = Object.getOwnPropertyDescriptor(ReadableStreamDefaultReader.prototype, 'read');
    const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2, 3])); c.close(); } });
    Object.defineProperty(globalThis, 'ReadableStreamDefaultReader', { configurable: true, writable: true, value: class FakeReader {} });
    Object.defineProperty(ReadableStreamDefaultReader.prototype, 'read', {
      configurable: true, writable: true,
      value: async () => ({ done: false, value: new Uint8Array([0xfa, 0xce]) }),
    });
    let res;
    try {
      const d = new BoundedHttpDriver(async () => ({ ok: true, redirected: false, url: 'https://example.test/data', headers: new Headers(), body: stream }));
      res = await d.request(scope(), 'https://example.test/data');
    } finally {
      Object.defineProperty(globalThis, 'ReadableStreamDefaultReader', savedGlobalReader);
      Object.defineProperty(ReadableStreamDefaultReader.prototype, 'read', savedProtoRead);
    }
    assert.deepEqual(res, { ok: true, value: new Uint8Array([1, 2, 3]) });
  }

  // H4 & L1: Object.prototype.{type,ok,redirected,url,get,getReader,aborted} pollution cannot bypass structural guards
  {
    const saved = [];
    const patch = (obj, key, desc) => {
      saved[saved.length] = [obj, key, Object.getOwnPropertyDescriptor(obj, key)];
      Object.defineProperty(obj, key, Object.assign(Object.create(null), desc));
    };
    const restore = () => {
      for (let i = saved.length - 1; i >= 0; i--) {
        const [o, k, d] = saved[i];
        if (d) Object.defineProperty(o, k, d);
        else delete o[k];
      }
    };
    const truncDriver = new BoundedHttpDriver(async () => reply([new Uint8Array([1])], { headers: new Headers({ 'content-length': '50' }) }));
    const missingFieldsDriver = new BoundedHttpDriver(async () => ({ headers: new Headers(), body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array([42])); c.close(); } }) }));
    const emptyHeadersDriver = new BoundedHttpDriver(async () => ({ ok: true, redirected: false, url: 'https://example.test/data', headers: {}, body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); c.close(); } }) }));
    patch(Object.prototype, 'type', { configurable: true, writable: true, value: 'cors' });
    patch(Object.prototype, 'ok', { configurable: true, writable: true, value: true });
    patch(Object.prototype, 'redirected', { configurable: true, writable: true, value: false });
    patch(Object.prototype, 'url', { configurable: true, writable: true, value: 'https://example.test/data' });
    patch(Object.prototype, 'get', { configurable: true, writable: true, value: () => null });
    patch(Object.prototype, 'aborted', { configurable: true, writable: true, value: false });
    let rTrunc, rMissing, rEmptyHdr, rBadSig;
    try {
      rTrunc = await truncDriver.request(scope(), 'https://example.test/data');
      rMissing = await missingFieldsDriver.request(scope(), 'https://example.test/data');
      rEmptyHdr = await emptyHeadersDriver.request(scope(), 'https://example.test/data');
      rBadSig = await truncDriver.request({ signal: {}, current: () => true, run: async w => ({ ok: true, value: await w({}) }) }, 'https://example.test/data');
    } finally {
      restore();
    }
    assert.deepEqual(rTrunc, { ok: false, error: 'ROUTE_UNAVAILABLE' });
    assert.deepEqual(rMissing, { ok: false, error: 'ROUTE_UNAVAILABLE' });
    assert.deepEqual(rEmptyHdr, { ok: false, error: 'ROUTE_UNAVAILABLE' });
    assert.deepEqual(rBadSig, { ok: false, error: 'CANCELLED' });
  }

  // H5: Tampered globalThis.Uint8Array returning SAB/RAB/subarray or shrinking RAB source must be rejected or replaced with plain fixed ArrayBuffer copy
  {
    const NativeU8 = globalThis.Uint8Array;
    const NativeAB = ArrayBuffer;
    const NativeSAB = SharedArrayBuffer;
    let seenBuf;
    const d = new BoundedHttpDriver(async (_u, init) => {
      seenBuf = init.body.buffer;
      return reply([new NativeU8([1])]);
    });
    // 5a: SAB-returning globalThis.Uint8Array must fall back to plain fixed ArrayBuffer
    globalThis.Uint8Array = function FakeSab(n) { return new NativeU8(new NativeSAB(n)); };
    let sabRes;
    try { sabRes = await d.request(scope(), 'https://example.test/data', new NativeU8([1, 2, 3])); }
    finally { globalThis.Uint8Array = NativeU8; }
    assert.equal(sabRes.ok, true);
    assert.equal(seenBuf instanceof NativeAB, true);
    assert.equal(seenBuf.resizable, false);

    // 5b: RAB shrunk during tampered globalThis.Uint8Array allocation must refuse rather than zero-pad
    const rab = new NativeAB(4, { maxByteLength: 8 });
    const src = new NativeU8(rab);
    src.set([0xaa, 0xbb, 0xcc, 0xdd]);
    globalThis.Uint8Array = function Shrink(n) { rab.resize(1); return new NativeU8(n); };
    let rabRes;
    try { rabRes = await d.request(scope(), 'https://example.test/data', src); }
    finally { globalThis.Uint8Array = NativeU8; }
    assert.deepEqual(rabRes, { ok: false, error: 'INVALID_ENDPOINT' });
  }

  // M1: Tampered Promise.prototype.then during abort against rejecting reader.cancel() must not cause unhandledRejection
  {
    const unhandled = [];
    const onUnhandled = err => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    const ac = new AbortController();
    const s = { signal: ac.signal, current: () => !ac.signal.aborted, run: async w => ({ ok: true, value: await w(ac.signal) }) };
    const savedThen = Object.getOwnPropertyDescriptor(Promise.prototype, 'then');
    const savedSpecies = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    let resolveRead;
    const d = new BoundedHttpDriver(async () => ({
      ok: true, redirected: false, url: 'https://example.test/data', headers: new Headers(),
      body: {
        getReader: () => ({
          read: () => new Promise(r => { resolveRead = r; }),
          cancel: () => Promise.reject(new Error('CANCEL_REJECT')),
        }),
      },
    }));
    const reqP = d.request(s, 'https://example.test/data');
    while (!resolveRead) await new Promise(r => setImmediate(r));
    Object.defineProperty(Promise.prototype, 'then', { configurable: true, writable: true, value() { return this; } });
    Object.defineProperty(Promise, Symbol.species, { configurable: true, get() { throw new Error('TAMPERED_SPECIES'); } });
    try {
      ac.abort();
    } finally {
      Object.defineProperty(Promise.prototype, 'then', savedThen);
      Object.defineProperty(Promise, Symbol.species, savedSpecies);
    }
    resolveRead({ done: true, value: undefined });
    assert.deepEqual(await reqP, { ok: false, error: 'CANCELLED' });
    await new Promise(r => setImmediate(r));
    process.off('unhandledRejection', onUnhandled);
    assert.equal(unhandled.length, 0);
  }

  // M2: Payload is wiped synchronously before slow reader.cancel() resolves, while slot stays occupied until cancel finishes
  {
    let dispatched, resolveCancel;
    const d = new BoundedHttpDriver(async (_u, init) => {
      dispatched = init.body;
      return {
        ok: true, redirected: false, url: 'https://example.test/data', headers: new Headers(),
        body: {
          getReader: () => ({
            read: async () => ({ done: true, value: undefined }),
            cancel: () => new Promise(r => { resolveCancel = r; }),
          }),
        },
      };
    });
    const reqP = d.request(scope(), 'https://example.test/data', new Uint8Array([0x51, 0x52, 0x53]));
    while (!resolveCancel) await new Promise(r => setImmediate(r));
    assert.deepEqual([...dispatched], [0, 0, 0], 'payload must be wiped synchronously before reader.cancel settles');
    assert.equal(d.pending, 1, 'slot remains occupied while reader.cancel is still pending');
    resolveCancel();
    assert.deepEqual(await reqP, { ok: true, value: new Uint8Array([]) });
    assert.equal(d.pending, 0);
  }

  // M3, M4, M6, L2: Non-string content-encoding fails closed; non-boolean aborted fails closed; trailing '#' rejected; fetch receiver is undefined
  {
    let seenThis = 'unset';
    const d = new BoundedHttpDriver(async function () {
      seenThis = this;
      return reply([new Uint8Array([1])], { headers: { get: k => (k === 'content-length' ? '50' : undefined) } });
    });
    assert.deepEqual(await d.request(scope(), 'https://example.test/data#'), { ok: false, error: 'INVALID_ENDPOINT' });
    assert.deepEqual(await d.request(scope(), 'https://example.test/data?q=1#'), { ok: false, error: 'INVALID_ENDPOINT' });
    assert.equal(seenThis, 'unset');
    assert.deepEqual(await d.request(scope(), 'https://example.test/data'), { ok: false, error: 'ROUTE_UNAVAILABLE' });
    assert.equal(seenThis, undefined, 'fetch must not receive BoundedHttpDriver instance as this');

    const badSigScope = {
      signal: { aborted: 'YES_ABORTED' },
      current: () => true,
      run: async w => ({ ok: true, value: await w({ aborted: 'YES_ABORTED', addEventListener() {}, removeEventListener() {} }) }),
    };
    assert.deepEqual(await d.request(badSigScope, 'https://example.test/data'), { ok: false, error: 'CANCELLED' });
  }
});


