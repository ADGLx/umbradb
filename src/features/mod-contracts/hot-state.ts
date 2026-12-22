import type { StateSource } from "./handlers.js";

/** One immutable root per API instance. Always locate it in the request's own
 * snapshot. Never retain a read handle, failed load or height-specific metadata. */
export function hotState(source: StateSource): StateSource {
  let cached: { key: string; bytes: Uint8Array } | undefined;
  return {
    locate: (read, address, height) => source.locate(read, address, height),
    async load(read, ref) {
      const key = ref.ledger + ":" + Buffer.from(ref.key).toString("hex");
      if (cached?.key === key) return cached.bytes;
      const bytes = await source.load(read, ref);
      cached = { key, bytes };
      return bytes;
    },
  };
}
