/** Same-origin module Worker entry. It imports no transport, wallet, identity signer or optional extension. */
import { createVaultWorkerEndpoint } from '../runtime/worker-endpoint.ts';
declare const self: DedicatedWorkerGlobalScope;

const reflectApply = Reflect.apply;
const promiseThen = Promise.prototype.then;
const postSelf = self.postMessage;
const closeSelf = self.close;
const addSelfListener = self.addEventListener;

let closed = false;
let endpoint: ReturnType<typeof createVaultWorkerEndpoint> | null = null;

function shutdown(): void {
  if (closed) return;
  closed = true;
  const current = endpoint;
  endpoint = null;
  try {
    current?.dispose();
  } catch {
    /* Ensure Worker still closes if endpoint cleanup throws. */
  } finally {
    try {
      reflectApply(closeSelf, self, []);
    } catch {
      /* Best-effort Worker close. */
    }
  }
}

try {
  const created = createVaultWorkerEndpoint(message => {
    if (closed) return;
    try {
      reflectApply(postSelf, self, [message]);
    } catch {
      shutdown();
    }
  });
  if (closed) {
    try {
      created.dispose();
    } catch {
      /* Best-effort dispose after synchronous init-time shutdown. */
    }
  } else {
    endpoint = created;
    reflectApply(addSelfListener, self, [
      'message',
      (event: MessageEvent<unknown>) => {
        if (closed || !endpoint) return;
        let data: unknown;
        try {
          data = event.data;
        } catch {
          shutdown();
          return;
        }
        try {
          const pending = endpoint.dispatch(data);
          reflectApply(promiseThen, pending, [undefined, () => { shutdown(); }]);
        } catch {
          shutdown();
        }
      },
    ]);
    reflectApply(addSelfListener, self, ['messageerror', shutdown]);
  }
} catch (error) {
  shutdown();
  throw error;
}
