import { describe, expect, it } from "vitest";
import { takesGzip } from "../../src/runner/accept-encoding.js";

/** Whether an `Accept-Encoding` takes gzip (`src/runner/accept-encoding.ts`), against RFC 9110 §12.5.3 and what clients send. */
describe("takesGzip", () => {
  it.each([
    // What clients send: a browser, Node's fetch, an old client.
    ["gzip, deflate, br, zstd", true],
    ["gzip, deflate", true],
    ["x-gzip", true],
    ["GZIP", true],
    // Weights, spaces, empty elements, every coding.
    ["br;q=1.0, gzip;q=0.8, *;q=0.1", true],
    ["gzip ; Q=0.001", true],
    [", gzip,,", true],
    ["*", true],
    ["identity;q=0.5, *;q=0.6", true],
    // Not named, refused, or liked less than the plain bytes.
    [undefined, false],
    ["", false],
    ["identity", false],
    ["br, zstd", false],
    ["gzip;q=0", false],
    ["gzip;q=0, *", false],
    ["*;q=0", false],
    ["identity, gzip;q=0.5", false],
    // Not the header's syntax.
    ["gzip;q=2", false],
    ["gzip;q=0.1234", false],
    ["gzip;level=9", false],
    ["gzip deflate", false],
  ])("%j: %s", (text, takes) => {
    expect(takesGzip(text)).toBe(takes);
  });
});
