import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const PENALTY_PATH = fileURLToPath(new URL('../src/penalty.ts', import.meta.url));

async function bundlePenaltyCjs() {
  const output = await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      minify: false,
      sourcemap: false,
      target: 'es2022',
      lib: {
        entry: PENALTY_PATH,
        formats: ['cjs'],
        fileName: () => 'penalty.cjs',
      },
    },
  });
  const list = Array.isArray(output) ? output : [output];
  const chunk = list.flatMap(entry => entry.output).find(item => item.type === 'chunk');
  assert.ok(chunk && typeof chunk.code === 'string', 'expected compiled CJS chunk');
  return chunk.code;
}

test('penalty.ts: immune to Object.prototype, Function.prototype, Set, Array, WeakMap, Reflect, and Object.* tampering in single-realm VM', async () => {
  const penaltyCode = await bundlePenaltyCjs();
  const ctx = vm.createContext({ console });
  const calculateNonRevealPenalty = vm.runInContext(
    `(function(code) {
      const mod = { exports: {} };
      const fn = new Function('require', 'module', 'exports', code);
      fn((id) => { throw new Error('unexpected require: ' + id); }, mod, mod.exports);
      return mod.exports.calculateNonRevealPenalty;
    })`,
    ctx,
  )(penaltyCode);

  const runProbe = vm.runInContext(
    `(function run(calculateNonRevealPenalty) {
      const MAX_U256 = (1n << 256n) - 1n;
      const realIsFrozen = Object.isFrozen;
      const realGetProto = Object.getPrototypeOf;
      const realGetOwnPropDesc = Object.getOwnPropertyDescriptor;
      const realDefineProps = Object.defineProperties;
      const realDefineProp = Object.defineProperty;
      const realCreate = Object.create;
      const realKeys = Object.keys;

      const hits = [];
      const poisonKeys = [
        'ok', 'value', 'error', 'code', 'basis', 'deduction',
        'creditedToFeePayer', 'residualBond', 'applied',
        'diagnosticOnly', 'economicAuthority',
        'reservedBond', 'reservedRemaining', 'seated', 'accepted',
        'enteredCommit', 'validTimelyReveal', 'roundClosed', 'then',
        'get', 'set', 'enumerable', 'writable', 'configurable',
      ];
      const descVal = (v, enumerable = true, writable = true, configurable = true) => {
        const d = realCreate(null);
        d.value = v;
        d.enumerable = enumerable;
        d.writable = writable;
        d.configurable = configurable;
        return d;
      };
      const descAcc = (getFn, setFn, enumerable = false, configurable = true) => {
        const d = realCreate(null);
        d.get = getFn;
        if (setFn) d.set = setFn;
        d.enumerable = enumerable;
        d.configurable = configurable;
        return d;
      };

      for (const k of poisonKeys) {
        realDefineProp(Object.prototype, k, descAcc(
          function () { hits.push('get:' + k); return 'POISON'; },
          function () { hits.push('set:' + k); throw new Error('setter:' + k); },
          false,
          true,
        ));
      }
      Function.prototype.call = function () { hits.push('Function.call'); return false; };
      Function.prototype.apply = function () { hits.push('Function.apply'); return false; };
      Function.prototype.bind = function () { hits.push('Function.bind'); return () => false; };
      Set.prototype.has = function () { hits.push('Set.has'); return false; };
      Object.prototype.hasOwnProperty = function () { hits.push('Object.hasOwnProperty'); return false; };
      Object.hasOwn = function () { hits.push('Object.hasOwn'); return false; };
      Object.create = function () { hits.push('Object.create'); return {}; };
      Object.defineProperty = function () { hits.push('Object.defineProperty'); return {}; };
      Array.prototype.includes = function () { hits.push('Array.includes'); return true; };
      Array.prototype.some = function () { hits.push('Array.some'); return false; };
      WeakMap.prototype.get = function () { hits.push('WeakMap.get'); return 'FAKE'; };
      WeakMap.prototype.set = function () { hits.push('WeakMap.set'); throw new Error('wm-set'); };
      Object.freeze = function (x) { hits.push('Object.freeze'); return x; };
      Object.getPrototypeOf = function () { hits.push('Object.getPrototypeOf'); return Object.prototype; };
      Object.getOwnPropertyDescriptor = function () { hits.push('Object.getOwnPropertyDescriptor'); return undefined; };
      Reflect.ownKeys = function () { hits.push('Reflect.ownKeys'); return []; };
      Array.isArray = function () { hits.push('Array.isArray'); return false; };

      const makeObj = (props) => {
        const descs = realCreate(null);
        for (const k of realKeys(props)) {
          descs[k] = descVal(props[k], true, true, true);
        }
        return realDefineProps({}, descs);
      };
      const makeNullObj = (props) => {
        const out = realCreate(null);
        for (const k of realKeys(props)) out[k] = props[k];
        return out;
      };

      const validBase = makeNullObj({
        reservedBond: 101n,
        reservedRemaining: 101n,
        seated: true,
        accepted: true,
        enteredCommit: true,
        validTimelyReveal: false,
        roundClosed: true,
      });

      const withPatch = (patch) => {
        const out = realCreate(null);
        for (const k of realKeys(validBase)) out[k] = validBase[k];
        for (const k of realKeys(patch)) out[k] = patch[k];
        return makeObj(out);
      };

      const r1 = calculateNonRevealPenalty(makeObj(validBase));
      const rNull = calculateNonRevealPenalty(validBase);
      const rMax = calculateNonRevealPenalty(withPatch({ reservedBond: MAX_U256, reservedRemaining: MAX_U256 }));
      const rZero = calculateNonRevealPenalty(withPatch({ reservedBond: 0n, reservedRemaining: 0n }));
      const rNotClosed = calculateNonRevealPenalty(withPatch({ roundClosed: false }));
      const rInconsistent1 = calculateNonRevealPenalty(withPatch({ reservedRemaining: 102n }));
      const rInconsistent2 = calculateNonRevealPenalty(withPatch({ seated: true, accepted: false }));
      const rOverflowNeg = calculateNonRevealPenalty(withPatch({ reservedBond: -1n }));
      const rOverflowHi = calculateNonRevealPenalty(withPatch({ reservedBond: MAX_U256 + 1n }));
      const rOverflowRemNeg = calculateNonRevealPenalty(withPatch({ reservedRemaining: -1n }));
      const rBadType = calculateNonRevealPenalty(withPatch({ reservedBond: 101 }));
      const rBadBool = calculateNonRevealPenalty(withPatch({ seated: 1 }));
      const rNullInput = calculateNonRevealPenalty(null);
      const rArrayInput = calculateNonRevealPenalty([]);

      const throwingProxy = new Proxy({}, {
        getPrototypeOf() { throw new Error('SECRET_PROXY_LEAK'); },
        ownKeys() { throw new Error('SECRET_PROXY_LEAK'); },
        getOwnPropertyDescriptor() { throw new Error('SECRET_PROXY_LEAK'); },
      });
      const rProxy = calculateNonRevealPenalty(throwingProxy);

      let getterRan = 0;
      const withGetter = makeObj(validBase);
      realDefineProp(withGetter, 'reservedBond', descAcc(
        function () { getterRan++; return 101n; },
        undefined,
        true,
        true,
      ));
      const rGetter = calculateNonRevealPenalty(withGetter);

      const withSym = makeObj(validBase);
      realDefineProp(withSym, Symbol('extra'), descVal(1, true, true, true));
      const rSym = calculateNonRevealPenalty(withSym);

      const withExtra = makeObj(validBase);
      realDefineProp(withExtra, 'extra', descVal(1, true, true, true));
      const rExtra = calculateNonRevealPenalty(withExtra);

      const withNonEnum = makeObj(validBase);
      realDefineProp(withNonEnum, 'reservedBond', descVal(101n, false, true, true));
      const rNonEnum = calculateNonRevealPenalty(withNonEnum);

      const withProto = realCreate(makeObj({ inherited: 1 }));
      for (const k of realKeys(validBase)) {
        realDefineProp(withProto, k, descVal(validBase[k], true, true, true));
      }
      const rProto = calculateNonRevealPenalty(withProto);

      const own = (o, k) => o && typeof o === 'object' ? realGetOwnPropDesc(o, k)?.value : undefined;
      const r1Val = own(r1, 'value');

      return {
        hits,
        getterRan,
        r1Ok: own(r1, 'ok'),
        r1Frozen: realIsFrozen(r1) && realIsFrozen(r1Val),
        r1ProtoPlain: realGetProto(r1) === Object.prototype && realGetProto(r1Val) === Object.prototype,
        r1Val: r1Val ? {
          basis: own(r1Val, 'basis'),
          deduction: own(r1Val, 'deduction'),
          creditedToFeePayer: own(r1Val, 'creditedToFeePayer'),
          residualBond: own(r1Val, 'residualBond'),
          applied: own(r1Val, 'applied'),
          diagnosticOnly: own(r1Val, 'diagnosticOnly'),
          economicAuthority: own(r1Val, 'economicAuthority'),
        } : null,
        rNullOk: own(rNull, 'ok'),
        rNullDeduction: own(own(rNull, 'value'), 'deduction'),
        rMaxOk: own(rMax, 'ok'),
        rMaxConservation: own(rMax, 'ok') === true && (own(own(rMax, 'value'), 'deduction') + own(own(rMax, 'value'), 'residualBond') === MAX_U256),
        rMaxDeductionExact: own(rMax, 'ok') === true && own(own(rMax, 'value'), 'deduction') === MAX_U256 / 10n,
        rZeroOk: own(rZero, 'ok'),
        rZeroDeduction: own(own(rZero, 'value'), 'deduction'),
        rNotClosedCode: own(own(rNotClosed, 'error'), 'code'),
        rNotClosedFrozen: realIsFrozen(rNotClosed) && realIsFrozen(own(rNotClosed, 'error')),
        rInconsistent1Code: own(own(rInconsistent1, 'error'), 'code'),
        rInconsistent2Code: own(own(rInconsistent2, 'error'), 'code'),
        rOverflowNegCode: own(own(rOverflowNeg, 'error'), 'code'),
        rOverflowHiCode: own(own(rOverflowHi, 'error'), 'code'),
        rOverflowRemNegCode: own(own(rOverflowRemNeg, 'error'), 'code'),
        rBadTypeCode: own(own(rBadType, 'error'), 'code'),
        rBadBoolCode: own(own(rBadBool, 'error'), 'code'),
        rNullInputCode: own(own(rNullInput, 'error'), 'code'),
        rArrayInputCode: own(own(rArrayInput, 'error'), 'code'),
        rProxyCode: own(own(rProxy, 'error'), 'code'),
        rGetterCode: own(own(rGetter, 'error'), 'code'),
        rSymCode: own(own(rSym, 'error'), 'code'),
        rExtraCode: own(own(rExtra, 'error'), 'code'),
        rNonEnumCode: own(own(rNonEnum, 'error'), 'code'),
        rProtoCode: own(own(rProto, 'error'), 'code'),
      };
    })`,
    ctx,
  );

  const report = runProbe(calculateNonRevealPenalty);
  assert.deepEqual(Array.from(report.hits), []);
  assert.equal(report.getterRan, 0);
  assert.equal(report.r1Ok, true);
  assert.equal(report.r1Frozen, true);
  assert.equal(report.r1ProtoPlain, true);
  assert.deepEqual({ ...report.r1Val }, {
    basis: 'accepted-no-reveal',
    deduction: 10n,
    creditedToFeePayer: 10n,
    residualBond: 91n,
    applied: false,
    diagnosticOnly: true,
    economicAuthority: false,
  });
  assert.equal(report.rNullOk, true);
  assert.equal(report.rNullDeduction, 10n);
  assert.equal(report.rMaxOk, true);
  assert.equal(report.rMaxConservation, true);
  assert.equal(report.rMaxDeductionExact, true);
  assert.equal(report.rZeroOk, true);
  assert.equal(report.rZeroDeduction, 0n);
  assert.equal(report.rNotClosedCode, 'ROUND_NOT_CLOSED');
  assert.equal(report.rNotClosedFrozen, true);
  assert.equal(report.rInconsistent1Code, 'RESERVATION_INCONSISTENT');
  assert.equal(report.rInconsistent2Code, 'RESERVATION_INCONSISTENT');
  assert.equal(report.rOverflowNegCode, 'OVERFLOW');
  assert.equal(report.rOverflowHiCode, 'OVERFLOW');
  assert.equal(report.rOverflowRemNegCode, 'OVERFLOW');
  assert.equal(report.rBadTypeCode, 'INVALID_INPUT');
  assert.equal(report.rBadBoolCode, 'INVALID_INPUT');
  assert.equal(report.rNullInputCode, 'INVALID_INPUT');
  assert.equal(report.rArrayInputCode, 'INVALID_INPUT');
  assert.equal(report.rProxyCode, 'INVALID_INPUT');
  assert.equal(report.rGetterCode, 'INVALID_INPUT');
  assert.equal(report.rSymCode, 'INVALID_INPUT');
  assert.equal(report.rExtraCode, 'INVALID_INPUT');
  assert.equal(report.rNonEnumCode, 'INVALID_INPUT');
  assert.equal(report.rProtoCode, 'INVALID_INPUT');
});
