import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect } from "vitest";

import { MOD_SHIELDED_COMMITMENTS } from "../../../src/features/mod-shielded-commitments/mod-shielded-commitments.js";
import { etagOf } from "../../private-sync/file-etag.js";
import { cappedAt } from "../../backbone/ledger-restart.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../../runner/process-backends.js";
import { tapeTest } from "../../tape/real/real-tapes.js";
import { standInShielded } from "../mod-shielded/harness.js";
import { manifestAt, startChain, storedTablePart } from "./chain-harness.js";

/**
 * `file/commitments` of the recorded tape `preprod-0-10000` (`UMBRADB_TAPES`; skipped by name without it), replayed
 * from genesis through the process on PGlite with the ledger's core modules, `mod-shielded` over the stand-in engine
 * started at the first committed height, this submodule and a stand-in of the name's table part. At the tape's last
 * height the served file equals the vector `preprod-0-10000.json` byte for byte (the file the proof of concept's rule
 * gives for the same outputs, read from an earlier build's database), and every manifest seen during the replay names
 * the vector's prefix of its height. A replay of 10,001 heights takes minutes: it is not one of the basic checks.
 */

interface TapeVector {
  readonly outputs: readonly { readonly height: number }[];
  readonly file: string;
  readonly sha256: string;
  readonly zswapFirstFree: number;
}

const VECTOR = JSON.parse(readFileSync(new URL("../../private-sync/vectors/commitments-file/preprod-0-10000.json", import.meta.url), "utf8")) as TapeVector;
const backend = PROCESS_BACKENDS.find((b) => b.kind === "pglite") as ProcessBackend;
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const REPLAY_MS = 3 * 3_600_000;

describe("file/commitments of a recorded tape (UMBRADB_TAPES)", () => {
  const folder = tempFolder();
  beforeAll(() => backend.start(), 120_000);
  afterAll(async () => {
    await backend.stop();
    folder.done();
  }, 60_000);

  tapeTest(
    "preprod-0-10000",
    "preprod-0-10000: the served file is the vector's at 10,000, and each manifest seen names its height's prefix",
    async (found) => {
      const to = found.tape.to;
      const db = await backend.database();
      const run = await startChain(db, cappedAt(found.read().records, BigInt(to)), [standInShielded(), MOD_SHIELDED_COMMITMENTS, storedTablePart()], {
        "mod-shielded": { folder: folder.path, startWithin: to + 1, chunks: { commitments: 2000 } },
      }, { stop: to, settings: { network: found.tape.network } });
      const file = Buffer.from(VECTOR.file, "hex");
      const seen = new Map<number, { entries: number; etag: string; genesis: string }>();
      try {
        // The manifests seen while the module follows the tape, then the last one.
        const watching = (async () => {
          for (;;) {
            const got = await run.get("/shielded/manifest");
            if (got.status === 200) seen.set(got.json.height, { entries: got.json.commitments?.entries, etag: got.json.commitments?.etag, genesis: got.json.genesis });
            if (got.json?.height === to) return;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        })();
        await manifestAt(run, to, REPLAY_MS);
        await watching;
        const served = await run.get("/shielded/file/commitments");
        expect(served.status).toBe(200);
        expect([served.bytes.length, sha256(served.bytes)]).toEqual([36 * VECTOR.zswapFirstFree, VECTOR.sha256]);
        expect(Buffer.from(served.bytes).equals(file)).toBe(true);
        for (const [height, at] of seen) {
          const entries = VECTOR.outputs.filter((o) => o.height <= height).length;
          expect(at, `the manifest of ${height}`).toEqual({ entries, etag: etagOf("mod-shielded", at, "commitments", file.subarray(0, 36 * entries)), genesis: at.genesis });
        }
        console.log(`preprod-0-10000: ${seen.size} manifests seen during the replay`);
        expect(seen.size).toBeGreaterThan(1);
      } finally {
        await run.close();
      }
    },
    { timeoutMs: REPLAY_MS + 600_000 },
  );
});
