import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { commonRecords } from "../../../src/features/token-metadata/codec/index.js";
import { tokenColor } from "../../../src/features/token-metadata/color.js";
import { lookupTokenMetadata } from "../../../src/features/token-metadata-lookup/lookup.js";
import { TOKEN_METADATA } from "../../../src/features/token-metadata/token-metadata.js";
import type { ModuleDeclaration } from "../../../src/modules/declaration.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../../runner/process-backends.js";
import { blockLogs, contract, domain, eventData, readStopped, runTo } from "./harness.js";

const S = 10;
const A = contract(0xaa);
const FULL = domain(0x11);
const PARTIAL = domain(0x22);
const LONG_NAME = "n".repeat(70);

describe.each(PROCESS_BACKENDS)("token-metadata's lookup on $name", (backend: ProcessBackend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  it("answers each token's usable name, symbol and decimals in the order asked, null for a token with none", async () => {
    const db = await backend.database();
    const logs = new Map([
      [
        BigInt(S + 1),
        blockLogs(
          [0, A, eventData(FULL, 1, commonRecords({ name: LONG_NAME, symbol: "ACM", decimals: 6 }))],
          [1, A, eventData(PARTIAL, 2, commonRecords({ symbol: "ONLY" }))],
        ),
      ],
    ]);
    await runTo(db, { start: S, head: S + 2, logs, modules: [TOKEN_METADATA as ModuleDeclaration] });
    const found = await readStopped(db, (read) =>
      lookupTokenMetadata(read, [
        { color: tokenColor(PARTIAL, A), kind: 2 },
        { color: tokenColor(FULL, A), kind: 1 },
        // The same color in the other kind is another token, with no metadata.
        { color: tokenColor(FULL, A), kind: 2 },
        { color: new Uint8Array(32), kind: 1 },
      ]),
    );
    expect(found).toEqual([
      { name: null, symbol: "ONLY", decimals: null },
      // A name is served cut to its first 64 characters, as the API serves it.
      { name: LONG_NAME.slice(0, 64), symbol: "ACM", decimals: 6n },
      null,
      null,
    ]);
    expect(await readStopped(db, (read) => lookupTokenMetadata(read, []))).toEqual([]);
  }, 240_000);
});
