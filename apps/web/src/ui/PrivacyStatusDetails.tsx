import type { ReactElement } from 'react';
import type { PrivacyEndpointDetails } from '../../../../packages/domain/index.ts';
import { message, messageGroup } from './locale/runtime.ts';

const nativeString = String;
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
  const reasonKey: PrivacyReasonKey =
    typeof details.reason === 'string' && objectHasOwn(reasonKeys, details.reason)
      ? reasonKeys[details.reason]!
      : 'unavailable';
  const reason = p[reasonKey];

  const endpoints = details.endpoints;
  const endpointItems: ReactElement[] = [];
  for (let i = 0; i < endpoints.length; i++) {
    const item = endpoints[i]!;
    const channelText =
      typeof item.channel === 'string' && objectHasOwn(channelLabels, item.channel)
        ? p[channelLabels[item.channel]]
        : p.unknown;
    objectDefineProperty(
      endpointItems,
      i,
      makePlainDesc(
        <li key={item.channel + ':' + item.id}>
          <h4>{channelText}</h4><dl><dt>{p.endpointId}</dt><dd>{item.id}</dd>
            <dt>{p.configuredOrigin}</dt><dd><code dir="ltr">{item.configuredOrigin}</code></dd>
            <dt>{p.connectionOrigin}</dt><dd><code dir="ltr">{item.connectionOrigin ?? p.unknown}</code></dd></dl>
        </li>,
      ),
    );
  }

  let observedText: string;
  if (details.observedAt === null) {
    observedText = p.noTime;
  } else {
    const vars = objectCreate(null) as { milliseconds: string };
    vars.milliseconds = nativeString(details.observedAt);
    observedText = message('privacy', 'time', vars);
  }

  return <section aria-label={p.detailsTitle}>
    <h3>{p.detailsTitle}</h3><p>{p.detailsIntro}</p>
    <dl><dt>{p.reason}</dt><dd>{reason}</dd></dl>
    {endpoints.length === 0 ? <p>{p.detailsUnknown}</p> : <>
      <p>{p.endpointSource}</p>
      <dl><dt>{p.endpointGeneration}</dt><dd>{details.generation}</dd><dt>{p.endpointExpiry}</dt><dd>{details.expiresAt}</dd></dl>
      <ul>{endpointItems}</ul>
    </>}
    <p>{observedText}</p>
    <p>{p.walletUnknown}</p>
  </section>;
}
