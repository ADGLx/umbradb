import { parentPort } from "node:worker_threads";
import { baseV10, type Kind } from "./base-v10.ts";

let cached: ReturnType<typeof baseV10> | undefined;
parentPort!.on("message", ({ bytes, kind, id }: { bytes?: Uint8Array; kind: Kind; id?: string }) => {
  if (bytes) cached = baseV10(bytes);
  parentPort!.postMessage(cached!(kind, id));
});
