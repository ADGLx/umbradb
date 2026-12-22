import { Worker } from "node:worker_threads";
import type { Kind } from "./base-v10.ts";

// A single hot decoded world. Serialization prevents competing heights from
// replacing the root between a cache check and a lookup. No DB handles cross threads.
export function decoder() {
  let worker: Worker | undefined, root: string | undefined, idle: NodeJS.Timeout | undefined;
  let queue = Promise.resolve();
  function close() {
    clearTimeout(idle);
    void worker?.terminate();
    worker = undefined;
    root = undefined;
  }
  return (key: string, load: () => Promise<Uint8Array>, kind: Kind, id?: string) => {
    const result = queue.then(async () => {
      clearTimeout(idle);
      const bytes = key === root ? undefined : await load();
      const w = worker ??= new Worker(new URL("./decoder-worker.ts", import.meta.url));
      w.ref();
      const record = await new Promise<Record<string, string> | null>((resolve, reject) => {
        w.once("error", reject);
        w.once("message", value => {
          w.off("error", reject);
          resolve(value);
        });
        w.postMessage({ bytes, kind, id });
      });
      root = key;
      idle = setTimeout(close, 30000).unref();
      w.unref();
      return record;
    });
    queue = result.then(() => {}, close);
    return result;
  };
}
