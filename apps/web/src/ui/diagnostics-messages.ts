import { message as english, messageGroup as englishGroup, mergeMessageViews } from './locale/runtime.ts';

const objectCreate = Object.create;

function vars1<K extends string, V>(k: K, v: V): Record<K, V> {
  const out = objectCreate(null) as Record<K, V>;
  out[k] = v;
  return out;
}

export const diagnosticsMessages = mergeMessageViews(englishGroup('diagnostics'), {
  event: (index: number) => english('diagnostics', 'event', vars1('index', index)),
  byteCount: (bytes: number) => english('diagnostics', 'byteCount', vars1('bytes', bytes)),
  errors: englishGroup('diagnosticErrors'),
  warnings: englishGroup('diagnosticWarnings'),
});
