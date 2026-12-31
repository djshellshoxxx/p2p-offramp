/**
 * G11 RegistryService (load/lookup only). The expected SHA-256 MUST come from the separately trusted G15
 * signed manifest; that trust root is an unresolved owner decision, so nothing here chooses a signer or
 * trusts the registry bytes on their own. This service performs no network access and no live RPC/deployment validation;
 * live validation (validateLive) lives in the chain readers (chain-evm, chain-solana), not here.
 */
import { parseRegistryBytes, ValidationError, MAX_REGISTRY_BYTES, type CoreResult, type DeploymentV1, type NetworkV1, type RegistryV1 } from '../../schemas/index.ts';
import { createCoreError, createOperationId } from './errors.ts';

const NativeUint8Array = Uint8Array;
const objectFreeze = Object.freeze;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwn = Object.hasOwn;
const arrayBufferIsView = ArrayBuffer.isView;
const reflectApply = Reflect.apply;
const stringCharCodeAt = String.prototype.charCodeAt;
const typedArrayPrototype = objectGetPrototypeOf(NativeUint8Array.prototype) as object;
const typedArrayTagGet = objectGetOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const viewByteLength = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!;
const viewBuffer = objectGetOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get!;
const arrayBufferByteLengthGet = objectGetOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const copyBytes = NativeUint8Array.prototype.set;
const validationErrorPrototype = ValidationError.prototype;
const HEX_CHARS = '0123456789abcdef';

function isLowerHex64(input: unknown): input is string {
  if (typeof input !== 'string' || input.length !== 64) return false;
  for (let i = 0; i < 64; i++) {
    const c = reflectApply(stringCharCodeAt, input, [i]) as number;
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function isValidationErrorInstance(error: unknown): error is ValidationError {
  if (typeof error !== 'object' || error === null) return false;
  try {
    return objectGetPrototypeOf(error) === validationErrorPrototype;
  } catch {
    return false;
  }
}

type Digest = (bytes: Uint8Array<ArrayBuffer>) => Promise<ArrayBuffer>;
const failure = (code: Parameters<typeof createCoreError>[0]): CoreResult<never> =>
  objectFreeze({ ok: false, error: createCoreError(code, { operationId: createOperationId(), readOnly: true }) });

export class RegistryService {
  #registry: RegistryV1 | undefined;
  #digest: string | undefined;
  readonly #sha256: Digest;
  constructor(sha256: Digest = bytes => globalThis.crypto.subtle.digest('SHA-256', bytes)) { this.#sha256 = sha256; }

  /**
   * Hashes the exact delivered bytes before parsing anything. A different registry needs the G15 update flow,
   * so once loaded a service refuses a different digest (CONFLICT) instead of silently replacing entries.
   * Deviation: G11 sketches a synchronous load; native Web Crypto SHA-256 is asynchronous.
   */
  async load(bytes: Uint8Array, expectedSha256: string): Promise<CoreResult<RegistryV1>> {
    if (!isLowerHex64(expectedSha256)) return failure('INVALID_INPUT');
    let length: number;
    try {
      if (typeof bytes !== 'object' || bytes === null || !arrayBufferIsView(bytes) ||
          objectGetPrototypeOf(bytes) !== NativeUint8Array.prototype ||
          reflectApply(typedArrayTagGet, bytes, []) !== 'Uint8Array') return failure('INVALID_INPUT');
      const backing = reflectApply(viewBuffer, bytes, []) as ArrayBufferLike;
      reflectApply(arrayBufferByteLengthGet, backing, []);
      length = reflectApply(viewByteLength, bytes, []) as number;
    } catch { return failure('INVALID_INPUT'); }
    if (length > MAX_REGISTRY_BYTES) return failure('LIMIT_EXCEEDED');
    let copy: Uint8Array<ArrayBuffer>;
    try {
      copy = new NativeUint8Array(length);
      reflectApply(copyBytes, copy, [bytes]);
    } catch { return failure('INVALID_INPUT'); }
    let actual: string;
    try {
      const sha256 = this.#sha256;
      if (typeof sha256 !== 'function') return failure('UNAVAILABLE');
      const digestBuf = await reflectApply(sha256, undefined, [copy]);
      const digestLen = reflectApply(arrayBufferByteLengthGet, digestBuf, []) as number;
      if (digestLen !== 32) return failure('UNAVAILABLE');
      const digestBytes = new NativeUint8Array(digestBuf, 0, 32);
      let hex = '';
      for (let i = 0; i < 32; i++) {
        const b = digestBytes[i]!;
        hex += HEX_CHARS[b >> 4]! + HEX_CHARS[b & 0x0f]!;
      }
      actual = hex;
    } catch { return failure('UNAVAILABLE'); }
    if (actual !== expectedSha256) return failure('INTEGRITY_FAILURE');
    if (this.#registry) return this.#digest === actual ? objectFreeze({ ok: true, value: this.#registry }) : failure('CONFLICT');
    let registry: RegistryV1;
    try { registry = parseRegistryBytes(copy); }
    catch (error) {
      let code: unknown = 'INVALID_INPUT';
      if (isValidationErrorInstance(error)) {
        try {
          const desc = objectGetOwnPropertyDescriptor(error, 'code');
          if (desc && objectHasOwn(desc, 'value')) code = desc.value;
        } catch { code = 'INVALID_INPUT'; }
      }
      return failure(code === 'UNSUPPORTED_VERSION' || code === 'LIMIT_EXCEEDED' ? code : 'INVALID_INPUT');
    }
    this.#registry = registry; this.#digest = actual;
    return objectFreeze({ ok: true, value: registry });
  }
  #network(id: string): NetworkV1 | null {
    if (typeof id !== 'string' || !this.#registry) return null;
    const nets = this.#registry.networks;
    for (let i = 0; i < nets.length; i++) {
      const net = nets[i]!;
      if (net.id === id) return net;
    }
    return null;
  }
  network(id: string): NetworkV1 | null {
    return this.#network(id);
  }
  deployment(networkId: string, deploymentId: string): DeploymentV1 | null {
    if (typeof deploymentId !== 'string') return null;
    const net = this.#network(networkId);
    if (!net) return null;
    const deps = net.deployments;
    for (let i = 0; i < deps.length; i++) {
      const dep = deps[i]!;
      if (dep.id === deploymentId) return dep;
    }
    return null;
  }
}
