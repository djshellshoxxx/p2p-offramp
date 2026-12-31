/** Live compatibility view; canonical values never enter locale parsing. */
import { message as english, messageGroup as englishGroup, mergeMessageViews } from './locale/runtime.ts';

const objectCreate = Object.create;

function vars1<K extends string, V>(k1: K, v1: V): Record<K, V> {
  const out = objectCreate(null) as Record<string, unknown>;
  out[k1] = v1;
  return out as Record<K, V>;
}

function vars2<K1 extends string, V1, K2 extends string, V2>(k1: K1, v1: V1, k2: K2, v2: V2): Record<K1, V1> & Record<K2, V2> {
  const out = objectCreate(null) as Record<string, unknown>;
  out[k1] = v1;
  out[k2] = v2;
  return out as Record<K1, V1> & Record<K2, V2>;
}

function vars4<K1 extends string, V1, K2 extends string, V2, K3 extends string, V3, K4 extends string, V4>(
  k1: K1, v1: V1, k2: K2, v2: V2, k3: K3, v3: V3, k4: K4, v4: V4,
): Record<K1, V1> & Record<K2, V2> & Record<K3, V3> & Record<K4, V4> {
  const out = objectCreate(null) as Record<string, unknown>;
  out[k1] = v1;
  out[k2] = v2;
  out[k3] = v3;
  out[k4] = v4;
  return out as Record<K1, V1> & Record<K2, V2> & Record<K3, V3> & Record<K4, V4>;
}

export const messages = mergeMessageViews(englishGroup('shell'), {
  backupVerified: (profileId: string, revision: number) => english('shell', 'backupVerified', vars2('profileId', profileId, 'revision', revision)),
  restored: (id: string, records: number) => english('shell', 'restored', vars2('id', id, 'records', records)),
  restoredSelection: (id: string) => english('shell', 'restoredSelection', vars1('id', id)),
  created: (id: string) => english('shell', 'created', vars1('id', id)),
  capacityReached: (max: number) => english('shell', 'capacityReached', vars1('max', max)),
  inventoryTitle: (count: number, max: number) => english('shell', 'inventoryTitle', vars2('count', count, 'max', max)),
  useProfile: (id: string) => english('shell', 'useProfile', vars1('id', id)),
  reconciledTitle: (count: number) => english('shell', 'reconciledTitle', vars1('count', count)),
  retentionCounts: (archive: number, reviewed: number, protectedCount: number, revision: number) =>
    english('shell', 'retentionCounts', vars4('archive', archive, 'reviewed', reviewed, 'protected', protectedCount, 'revision', revision)),
  retentionDeleted: (count: number, revision: number) => english('shell', 'retentionDeleted', vars2('count', count, 'revision', revision)),
  errors: englishGroup('shellErrors'),
  favorites: englishGroup('favorites'),
  compatibility: mergeMessageViews(englishGroup('compatibility'), {
    missingFeatures: (features: string) => english('compatibility', 'missingFeatures', vars1('features', features)),
  }),
});
