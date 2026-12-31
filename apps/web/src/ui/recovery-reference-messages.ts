import { message as english, messageGroup as englishGroup, mergeMessageViews } from './locale/runtime.ts';

const objectCreate = Object.create;
const mathMin = Math.min;

function vars1<K extends string, V>(k: K, v: V): Record<K, V> {
  const out = objectCreate(null) as Record<K, V>;
  out[k] = v;
  return out;
}

export const recoveryReferenceMessages = mergeMessageViews(mergeMessageViews(englishGroup('recovery'), englishGroup('labels')), {
  page: (offset: number, total: number, revision: number) => {
    const vars = objectCreate(null) as { start: number; end: number; total: number; revision: number };
    vars.start = total ? offset + 1 : 0;
    vars.end = mathMin(offset + 64, total);
    vars.total = total;
    vars.revision = revision;
    return english('recovery', 'page', vars);
  },
  unsupported: (count: number) => english('recovery', 'unsupported', vars1('count', count)),
  reference: (index: number) => english('recovery', 'reference', vars1('index', index)),
});
