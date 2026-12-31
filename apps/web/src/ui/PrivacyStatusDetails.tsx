import type { ReactElement } from 'react';
import type { PrivacyEndpointDetails } from '../../../../packages/domain/index.ts';
import { message, messageGroup } from './locale/runtime.ts';

const arrayIsArray = Array.isArray;
const nativeString = String;
const numberIsSafeInteger = Number.isSafeInteger;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const objectHasOwn = Object.hasOwn;

function makePlainDesc(value: unknown): PropertyDescriptor {
  const desc = objectCreate(null) as { value: unknown; writable: boolean; enumerable: boolean; configurable: boolean };
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  return desc as PropertyDescriptor;
}

const channelLabels: Readonly<Record<'rpc' | 'relay' | 'map' | 'proof' | 'update', 'rpc' | 'relay' | 'map' | 'proofChannel' | 'update'>> = (() => {
  const map = objectCreate(null) as Record<'rpc' | 'relay' | 'map' | 'proof' | 'update', 'rpc' | 'relay' | 'map' | 'proofChannel' | 'update'>;
  map.rpc = 'rpc';
  map.relay = 'relay';
  map.map = 'map';
  map.proof = 'proofChannel';
  map.update = 'update';
  return objectFreeze(map);
})();

type PrivacyReasonKey =
  | 'notObserved'
  | 'observedReason'
  | 'expired'
  | 'invalid'
  | 'scopeChanged'
  | 'clockReversed'
  | 'policyBlocked'
  | 'unavailable';

const reasonKeys: Readonly<Record<string, PrivacyReasonKey>> = (() => {
  const map = objectCreate(null) as Record<string, PrivacyReasonKey>;
  map['not-observed'] = 'notObserved';
  map.observed = 'observedReason';
  map.expired = 'expired';
  map['invalid-observation'] = 'invalid';
  map['scope-changed'] = 'scopeChanged';
  map['clock-reversed'] = 'clockReversed';
  map['policy-blocked'] = 'policyBlocked';
  map.unavailable = 'unavailable';
  return objectFreeze(map);
})();

/** Only normalized, display-only output of the trusted privacy reader reaches this component. */
export function PrivacyStatusDetails({ details }: { readonly details: PrivacyEndpointDetails }) {
  const p = messageGroup('privacy');
  const rawReason: unknown = details.reason;
  const reasonKey: PrivacyReasonKey =
    typeof rawReason === 'string' && objectHasOwn(reasonKeys, rawReason)
      ? reasonKeys[rawReason]!
      : 'unavailable';
  const reason = p[reasonKey];

  const rawEndpoints: unknown = details.endpoints;
  const endpoints = arrayIsArray(rawEndpoints) ? rawEndpoints : [];
  const endpointItems: ReactElement[] = [];
  let outIdx = 0;
  for (let i = 0; i < endpoints.length; i++) {
    if (!objectHasOwn(endpoints, i)) continue;
    const item = endpoints[i];
    if (!item || typeof item !== 'object') continue;
    const rawChannel: unknown = (item as { readonly channel?: unknown }).channel;
    const rawId: unknown = (item as { readonly id?: unknown }).id;
    const rawConfigured: unknown = (item as { readonly configuredOrigin?: unknown }).configuredOrigin;
    const rawConnection: unknown = (item as { readonly connectionOrigin?: unknown }).connectionOrigin;
    const safeChannelKey = typeof rawChannel === 'string' ? rawChannel : 'unknown';
    const safeId = typeof rawId === 'string' ? rawId : '';
    const safeConfigured = typeof rawConfigured === 'string' ? rawConfigured : p.unknown;
    const safeConnection = typeof rawConnection === 'string' ? rawConnection : p.unknown;
    const channelText =
      typeof rawChannel === 'string' && objectHasOwn(channelLabels, rawChannel)
        ? p[channelLabels[rawChannel as keyof typeof channelLabels]]
        : p.unknown;
    const itemKey = `${safeChannelKey}:${safeId.length > 0 ? safeId : nativeString(i)}:${nativeString(outIdx)}`;
    objectDefineProperty(
      endpointItems,
      outIdx++,
      makePlainDesc(
        <li key={itemKey}>
          <h4>{channelText}</h4><dl><dt>{p.endpointId}</dt><dd>{safeId}</dd>
            <dt>{p.configuredOrigin}</dt><dd><code dir="ltr">{safeConfigured}</code></dd>
            <dt>{p.connectionOrigin}</dt><dd><code dir="ltr">{safeConnection}</code></dd></dl>
        </li>,
      ),
    );
  }

  const rawObservedAt: unknown = details.observedAt;
  let observedText: string;
  if (typeof rawObservedAt !== 'number' || !numberIsSafeInteger(rawObservedAt) || rawObservedAt < 0) {
    observedText = p.noTime;
  } else {
    const vars = objectCreate(null) as { milliseconds: string };
    vars.milliseconds = nativeString(rawObservedAt);
    observedText = message('privacy', 'time', vars);
  }

  return <section aria-label={p.detailsTitle}>
    <h3>{p.detailsTitle}</h3><p>{p.detailsIntro}</p>
    <dl><dt>{p.reason}</dt><dd>{reason}</dd></dl>
    {endpointItems.length === 0 ? <p>{p.detailsUnknown}</p> : <>
      <p>{p.endpointSource}</p>
      <dl><dt>{p.endpointGeneration}</dt><dd>{details.generation}</dd><dt>{p.endpointExpiry}</dt><dd>{details.expiresAt}</dd></dl>
      <ul>{endpointItems}</ul>
    </>}
    <p>{observedText}</p>
    <p>{p.walletUnknown}</p>
  </section>;
}
