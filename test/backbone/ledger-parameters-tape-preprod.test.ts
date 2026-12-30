import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect } from "vitest";
import { parametersTapeTest } from "./ledger-parameters-tapes.js";

/**
 * What an earlier build stored and answered on this tape (`./parameters-preprod-0-10000.json`, naming the tape and the
 * build): the heights whose fee prices differ from the height before's (and 0), and the SHA-256 of the route's body at
 * 0 and every 100th height (at 0 of the build that took block 0's parameters from the genesis state).
 */
const EARLIER = JSON.parse(readFileSync(new URL("./parameters-preprod-0-10000.json", import.meta.url), "utf8")) as {
  readonly feePriceChanges: readonly number[];
  readonly bodies: Readonly<Record<string, string>>;
};

// `core-ledger-parameters` on the recorded Preprod from genesis (`./ledger-parameters-tapes.ts`): ledger v8 throughout.
// Block 0's two `param-change` events set `global_ttl` to 1,209,600 s, which the parameters hold from then on and
// `globalTtl` answers; `shieldedRootTtl` answers 3,600 at every height, ledger 8's zswap root window. The fee prices
// table holds a row where the fee prices change only, the heights the earlier build's rows change at; the route's body
// at every 100th height is that build's, byte for byte, and at 0 the node's; a height above the last is `height-ahead`.
describe("core-ledger-parameters on preprod-0-10000 (UMBRADB_TAPES)", () => {
  parametersTapeTest("preprod-0-10000", (replay, changes) => {
    expect(changes).toEqual([0n]);
    expect(replay.kept.get(0n)?.paramChanges).toHaveLength(2);
    expect(replay.history.globalTtl.entries()).toEqual([[0n, 1_209_600n]]);
    expect(replay.history.shieldedRootTtl.entries()).toEqual([[0n, 3600n]]);
    expect([...replay.fees.keys()]).toEqual(EARLIER.feePriceChanges.map(BigInt));
    const bodies = Object.fromEntries(
      [...replay.answers].filter(([height]) => height <= 10_000n).map(([height, answer]) => [
        String(height),
        answer.status === 200 ? createHash("sha256").update(answer.body, "utf8").digest("hex") : `status ${answer.status}`,
      ]),
    );
    expect(bodies).toEqual(EARLIER.bodies);
    const ahead = replay.answers.get(10_001n);
    expect(ahead?.status).toBe(400);
    expect(JSON.parse(ahead?.body ?? "null")).toEqual({ error: { code: "height-ahead", message: "the height is above the committed height" } });
  }, 100n);
});
