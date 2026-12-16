import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { dustGenerationsOf } from "../../src/backbone/core-dust-generations/core-dust-generations.js";
import { dustSpendsOf } from "../../src/backbone/core-dust-spends/core-dust-spends.js";
import type { LedgerEventKind } from "../../src/ledger/types.js";
import { dustBlock, otherEvent } from "../backbone/dust-modules.js";
import { fromHex, hex, type Ledger, RAW } from "../ledger/adapter-fixtures.js";
import { adapterEventOf } from "../ledger/dust-event-checks.js";

// The client documents' vector of the Dust event values (`vectors/dust-events/events.json`,
// `docs/private-sync/dust/events.md`): each event's values are what the two Dust modules read for it (their rows'
// values before the tables leave out a first coin's `dtime` and an update's record), the adapter reading the event's
// bytes with each ledger 9 package; each kind is there; the values have the documented encodings;
// and the leaf input, hashed with the ledger's `transientHash` and its byte 31 cleared, is its first coin's generation
// leaf.

interface VectorEvent {
  readonly network: string;
  readonly height: number;
  readonly txIndex: number;
  readonly eventIndex: number;
  readonly kind: "dust-initial-utxo" | "dust-spend-processed" | "dust-generation-dtime-update";
  readonly values: Readonly<Record<string, string | null>>;
  readonly eventBytes: string;
}
interface Vector {
  readonly leafInput: {
    readonly height: number;
    readonly txIndex: number;
    readonly eventIndex: number;
    readonly fields: readonly string[];
    readonly generationLeaf: string;
  };
  readonly events: readonly VectorEvent[];
}

const VECTOR: Vector = JSON.parse(readFileSync(new URL("./vectors/dust-events/events.json", import.meta.url), "utf8")) as Vector;

/**
 * The row a Dust module computes for `event`, read by `ledger`'s package, without where it is (its place and segments): the event in a block at
 * its place (events of another kind before it in its transaction), through the module of its kind.
 */
function storedOf(ledger: Ledger, event: VectorEvent): Record<string, unknown> {
  const read = adapterEventOf(ledger, fromHex(event.eventBytes), event.kind as LedgerEventKind, event.txIndex);
  const block = dustBlock(event.height, [...Array.from({ length: event.eventIndex }, () => otherEvent(event.txIndex)), read], "v9");
  const generations = dustGenerationsOf(block);
  const [row] = [...dustSpendsOf(block), ...generations.firstCoins, ...generations.updates];
  if (row === undefined) throw new Error(`no row for the ${event.kind} at ${event.network} ${event.height}`);
  expect([row.transaction, row.eventIndex]).toEqual([event.txIndex, event.eventIndex]);
  const { transaction: _transaction, eventIndex: _eventIndex, logicalSegment: _logical, physicalSegment: _physical, ...stored } = row;
  return stored;
}

/** A value as the vector writes it: bytes as hexadecimal, integers as decimal text. */
const text = (value: unknown): string | null =>
  value === null ? null : typeof value === "bigint" ? String(value) : value instanceof Uint8Array ? hex(value) : (value as string);

/** The columns of each kind, with how each is written. */
const ENCODINGS: Readonly<Record<string, Readonly<Record<string, "bytes32" | "integer" | "time" | "time-or-null" | "kind">>>> = {
  spend: { kind: "kind", nullifier: "bytes32", declaredTime: "time", fee: "integer", commitment: "bytes32", commitmentIndex: "integer" },
  "first-coin": {
    kind: "kind", initialValue: "integer", owner: "bytes32", nonce: "bytes32", initialNonce: "bytes32", creationTime: "time",
    commitmentIndex: "integer", commitment: "bytes32", generationIndex: "integer", nightValue: "integer", dtime: "time-or-null",
    generationLeaf: "bytes32",
  },
  "generation-update": {
    kind: "kind", generationIndex: "integer", dtime: "time", nightValue: "integer", owner: "bytes32", initialNonce: "bytes32",
    generationLeaf: "bytes32",
  },
};

describe("the Dust events vector", () => {
  it("holds first coins, spends and generation updates of both networks", () => {
    const kinds = VECTOR.events.map((event) => `${event.network} ${event.kind}`);
    for (const network of ["preprod", "mainnet"]) {
      for (const kind of ["dust-initial-utxo", "dust-spend-processed", "dust-generation-dtime-update"]) expect(kinds).toContain(`${network} ${kind}`);
    }
  });

  for (const ledger of ["v9-rc3", "v9-rc5", "v9"] as const) {
    it(`${ledger}: each event's values are what the modules read from its bytes`, () => {
      for (const event of VECTOR.events) {
        const stored = storedOf(ledger, event);
        expect(Object.fromEntries(Object.entries(stored).map(([key, value]) => [key, text(value)])), `${event.network} ${event.height}`).toEqual(event.values);
      }
    });
  }

  it("each value has its documented encoding", () => {
    for (const event of VECTOR.events) {
      const encodings = ENCODINGS[event.values.kind as string] as Readonly<Record<string, string>>;
      expect(Object.keys(event.values).sort()).toEqual(Object.keys(encodings).sort());
      for (const [name, value] of Object.entries(event.values)) {
        const encoding = encodings[name];
        const at = `${event.network} ${event.height} ${name}`;
        if (encoding === "bytes32") expect(value, at).toMatch(/^[0-9a-f]{64}$/);
        else if (encoding === "integer") expect(value, at).toMatch(/^(0|[1-9][0-9]*)$/);
        else if (encoding === "time" || (encoding === "time-or-null" && value !== null)) {
          // Whole seconds since 1970: every time here is in 2026.
          expect(new Date(Number(value) * 1000).getUTCFullYear(), at).toBe(2026);
        }
      }
    }
  });

  it("the leaf input hashes to its first coin's generation leaf", () => {
    const { leafInput } = VECTOR;
    const coin = VECTOR.events.find((e) => e.height === leafInput.height && e.txIndex === leafInput.txIndex && e.eventIndex === leafInput.eventIndex);
    expect(coin?.values.generationLeaf).toBe(leafInput.generationLeaf);
    const atom = (decimal: string): Uint8Array => {
      const bytes: number[] = [];
      for (let rest = BigInt(decimal); rest > 0n; rest >>= 8n) bytes.push(Number(rest & 0xffn));
      return Uint8Array.from(bytes);
    };
    const field = { tag: "atom", value: { tag: "field" } } as const;
    const [hashed] = RAW.v9.transientHash(Array.from({ length: 5 }, () => field), leafInput.fields.map(atom));
    const leaf = new Uint8Array(32);
    leaf.set(hashed as Uint8Array);
    leaf[31] = 0;
    expect(hex(leaf)).toBe(leafInput.generationLeaf);
    // Negative control: another dtime (a spent record) gives another leaf.
    const [spent] = RAW.v9.transientHash(Array.from({ length: 5 }, () => field), [...leafInput.fields.slice(0, 4), "1800000000"].map(atom));
    expect(hex(spent as Uint8Array).slice(0, 62)).not.toBe(leafInput.generationLeaf.slice(0, 62));
  });
});
