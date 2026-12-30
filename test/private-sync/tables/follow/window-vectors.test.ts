import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { DEFAULT_WINDOW_HEIGHTS, windowOf } from "../../../../src/private-sync/tables/follow/index.js";
import { HeightLeft } from "../../../../src/private-sync/tables/index.js";
import { SMALL, TestChain } from "./chain.js";
import { follow, requestsFor, startFollower } from "./harness.js";
import { StandInEngine } from "./stand-in-engine.js";

/**
 * The window's timeline (`test/private-sync/vectors/window/timeline.json`): for a start and 45 heights published after
 * it, the window at each height, and for sample heights asked at sample latest heights whether a call is answered, is
 * `height-gone` or `height-ahead`. The file is the rule's output; a follower over the stand-in engine keeps the same
 * window and answers or refuses the same calls. `UMBRADB_WRITE_VECTORS=1` writes it instead.
 */

const FILE = new URL("../../vectors/window/timeline.json", import.meta.url);
const WRITE = process.env.UMBRADB_WRITE_VECTORS === "1";
const START = 1000;
const PUBLISHED = 45;
const SAMPLES = [1000, 1001, 1010, 1019, 1020, 1021, 1039, 1040, 1045];

type Outcome = "answered" | "height-gone" | "height-ahead";

function timeline(): unknown {
  const windows = Array.from({ length: PUBLISHED + 1 }, (_, i) => windowOf(START, START + i, DEFAULT_WINDOW_HEIGHTS));
  const asked = SAMPLES.flatMap((latest) => {
    const { oldest } = windowOf(START, latest, DEFAULT_WINDOW_HEIGHTS);
    const heights = [...new Set([START - 1, latest - 20, latest - 19, latest - 1, latest, latest + 1])].sort((a, b) => a - b);
    return heights.map((height) => ({
      latest,
      height,
      outcome: (height > latest ? "height-ahead" : height < oldest ? "height-gone" : "answered") satisfies Outcome,
    }));
  });
  return {
    about:
      "The window of a sync module's heights: every height published since the server started, up to the last 20 (the latest and the 19 before it). windows: the oldest height at each latest height, for a start at `start` and 45 heights after it. asked: a call or a masks read at `height` when the latest is `latest`: answered, 410 height-gone (below the window) or 409 height-ahead (above the latest). A restart starts the window again at one height.",
    heights: DEFAULT_WINDOW_HEIGHTS,
    start: START,
    windows,
    asked,
  };
}

describe("the window's timeline vectors", () => {
  it("are the window's rule, and a follower keeps that window and answers or refuses those calls", async () => {
    const text = `${JSON.stringify(timeline(), null, 1)}\n`;
    if (WRITE) {
      mkdirSync(new URL(".", FILE), { recursive: true });
      writeFileSync(FILE, text);
    }
    expect(readFileSync(FILE, "utf8") === text, "timeline.json differs from the window's rule").toBe(true);
    const json = JSON.parse(text) as { windows: { latest: number; oldest: number }[]; asked: { latest: number; height: number; outcome: Outcome }[] };
    const chain = new TestChain("window/timeline", [{ name: "commitments", layout: "records", recordBytes: 98, initial: 100, appended: [0, 3] }], START).grow(PUBLISHED);
    const follower = await startFollower(chain, new StandInEngine({ profile: SMALL }), SMALL, { window: {} });
    const call = requestsFor(SMALL, follower.view("commitments").rows);
    for (let latest = START; latest <= START + PUBLISHED; latest++) {
      if (latest > START) await follow(follower, chain, latest);
      expect({ latest: follower.height, oldest: follower.oldest }).toEqual(json.windows[latest - START]);
      for (const asked of json.asked.filter((a) => a.latest === latest)) {
        const outcome = await follower.answer({ name: "commitments", table: 0, height: asked.height }, call).then(
          () => "answered",
          (error: unknown) => (error instanceof HeightLeft ? (asked.height > latest ? "height-ahead" : "height-gone") : `failed: ${String(error)}`),
        );
        expect(outcome, `${asked.height} at ${latest}`).toBe(asked.outcome);
      }
    }
    follower.close();
  });
});
