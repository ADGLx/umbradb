import { expect, it, vi } from "vitest";
import type { ReadHandle } from "../../../src/db/api.js";
import { hotState } from "../../../src/features/mod-contracts/hot-state.js";

it("reuses a root across heights but never across versions, changed roots or failed loads", async () => {
  const read = {} as ReadHandle;
  const ref = { height: 1n, ledger: "v9" as const, key: new Uint8Array(32) };
  const load = vi.fn().mockRejectedValueOnce(Error("missing")).mockResolvedValue(Uint8Array.of(42));
  const locate = vi.fn().mockResolvedValue(ref);
  const hot = hotState({ load, locate });
  await expect(hot.load(read, ref)).rejects.toThrow("missing");
  await hot.load(read, ref);
  await hot.load(read, { ...ref, height: 2n });
  expect(load).toHaveBeenCalledTimes(2);
  await hot.load(read, { ...ref, ledger: "v9-rc5" });
  await hot.load(read, { ...ref, key: ref.key.slice().fill(1) });
  expect(load).toHaveBeenCalledTimes(4);
  await hot.locate(read, ref.key, 5n);
  expect(locate).toHaveBeenCalledWith(read, ref.key, 5n);
});
