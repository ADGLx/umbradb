import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineArea } from "../../src/modules/area.js";
import { bigintText, uintText } from "../../src/helpers/bigint-text.js";
import { defineTopic } from "../../src/modules/topic.js";
import { asyncApiDocument } from "../../src/runner/asyncapi.js";

/** The topics' AsyncAPI document (`src/runner/asyncapi.ts`). */

const BLOCKS = defineTopic(defineArea({ name: "m" }), "blocks", z.object({ height: bigintText(), kind: z.union([z.literal(1), z.literal(2)]) }), { description: "Each new block." });
const NAMES = defineTopic(defineArea({ name: "n" }), "names", z.array(z.string()));

// biome-ignore lint/suspicious/noExplicitAny: the document is read as plain JSON
const documentOf = (...topics: { module: string; topic: typeof BLOCKS | typeof NAMES }[]): any => JSON.parse(JSON.stringify(asyncApiDocument(topics)));

describe("asyncApiDocument", () => {
  it("describes each topic as its messages in a frame: its id, description and value as written", () => {
    const doc = documentOf({ module: "m", topic: BLOCKS }, { module: "n", topic: NAMES });
    const blocks = doc.components.schemas["m.blocks"];
    expect(blocks.description).toBe("Each new block.");
    expect(blocks.properties.topic).toEqual({ const: "m.blocks" });
    // Written as digits, never a number; a union of literals as its enum.
    expect(blocks.properties.value.properties.height).toMatchObject({ type: "string", format: "bigint" });
    expect(blocks.properties.value.properties.kind).toEqual({ type: "number", enum: [1, 2] });
    expect(doc.components.schemas["n.names"].description).toBeUndefined();
    const frame = doc.components.messages.height.payload;
    expect(frame.properties.messages.items.oneOf).toEqual([{ $ref: "#/components/schemas/m.blocks" }, { $ref: "#/components/schemas/n.names" }]);
  });

  it("names a topic by its area, whichever module declares it", () => {
    const doc = documentOf({ module: "another-module", topic: BLOCKS });
    expect(Object.keys(doc.components.schemas)).toEqual(["m.blocks"]);
  });

  it("lets subscribe and unsubscribe name the declared topics only", () => {
    const doc = documentOf({ module: "m", topic: BLOCKS });
    for (const name of ["subscribe", "unsubscribe", "subscribed", "unsubscribed"]) {
      expect([name, doc.components.messages[name].payload.properties.topics.items]).toEqual([name, { type: "string", enum: ["m.blocks"] }]);
    }
  });

  it("describes heights-only frames when no topic is declared", () => {
    const doc = documentOf();
    expect(doc.components.schemas).toEqual({});
    expect(doc.components.messages.height.payload.properties.messages).toEqual({ type: "array", maxItems: 0 });
    expect(doc.components.messages.subscribe.payload.properties.topics.maxItems).toBe(0);
  });

  it("points every operation and reply at messages of the one channel", () => {
    const doc = documentOf({ module: "m", topic: BLOCKS });
    const refs = JSON.stringify(doc.operations).match(/"#\/channels\/subscriptions\/messages\/([a-z]+)"/g) ?? [];
    const names = new Set(refs.map((ref) => ref.slice(ref.lastIndexOf("/") + 1, -1)));
    for (const name of names) expect(doc.channels.subscriptions.messages[name]).toEqual({ $ref: `#/components/messages/${name}` });
    expect([...names].sort()).toEqual(["error", "height", "subscribe", "subscribed", "unsubscribe", "unsubscribed"]);
  });
});

// Topic filters (spec 00080): both forms of a subscribe's `topics`, the rule, and each topic's filter schema as
// derived from its message's fields.
describe("asyncApiDocument with a filtered topic", () => {
  const hex = z.string().regex(/^0x[0-9a-f]{64}$/);
  const CHANGES = defineTopic(defineArea({ name: "w" }), "changes", z.strictObject({ address: hex, tokenTypes: z.array(hex), token: uintText(64), spent: z.array(z.string()) }), {
    filter: { address: { max: 256 }, tokenTypes: { optional: true }, token: { optional: true, max: 2 } },
    indexBy: "address",
  });
  // biome-ignore lint/suspicious/noExplicitAny: the document is read as plain JSON
  const doc: any = JSON.parse(JSON.stringify(asyncApiDocument([{ module: "w", topic: CHANGES }, { module: "m", topic: BLOCKS }])));
  const topics = doc.components.messages.subscribe.payload.properties.topics;

  it("gives both forms of topics: a list of ids, or an object from a topic id to its filter", () => {
    expect(topics.type).toEqual(["array", "object"]);
    expect(topics.items).toEqual({ type: "string", enum: ["w.changes", "m.blocks"] });
    expect(topics.additionalProperties).toBe(false);
    expect(Object.keys(topics.properties)).toEqual(["w.changes", "m.blocks"]);
    // The acknowledgements and unsubscribe keep the list.
    for (const name of ["unsubscribe", "subscribed", "unsubscribed"]) expect(doc.components.messages[name].payload.properties.topics.type).toBe("array");
  });

  it("describes a topic's filter by its message's fields: one value or a list, typed as the field, with optional and max", () => {
    const filter = topics.properties["w.changes"];
    const address = { type: "string", pattern: "^0x[0-9a-f]{64}$" };
    expect(filter).toMatchObject({ type: "object", additionalProperties: false, required: ["address"] });
    expect(Object.keys(filter.properties)).toEqual(["address", "tokenTypes", "token"]);
    expect(filter.properties.address).toEqual({ anyOf: [address, { type: "array", items: address, minItems: 1, maxItems: 256 }] });
    // A list field is filtered by its items; no max is no maxItems.
    expect(filter.properties.tokenTypes).toEqual({ anyOf: [address, { type: "array", items: address, minItems: 1 }] });
    // An integer written as text is given either way.
    const token = filter.properties.token.anyOf[0];
    expect(token.anyOf).toEqual([{ type: "string", pattern: "^(0|[1-9][0-9]{0,19})$" }, { type: "integer", minimum: 0 }]);
    expect(filter.properties.token.anyOf[1]).toMatchObject({ type: "array", minItems: 1, maxItems: 2 });
  });

  it("gives a topic without a filter {} only, and states the rule", () => {
    expect(topics.properties["m.blocks"]).toMatchObject({ type: "object", additionalProperties: false });
    expect(topics.properties["m.blocks"].properties).toBeUndefined();
    for (const text of [topics.description, doc.components.messages.subscribe.description]) {
      expect(text).toContain("for each field the filter names, the message's field shares at least one value with the filter's values");
    }
  });
});
