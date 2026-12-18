/**
 * The `generations` topic's message, one schema for both sync modules: a generation's height, and per name of a file a
 * wallet keeps current the bytes that height added to it, as lower-case hex in the form the file's document gives.
 *
 * A sync module publishes a height's generation after the height commits, and a topic is emitted only inside the
 * module's `on-db-write`; so a generation's message goes out in a later height's frame (the next block's, when the
 * module keeps up): `{ "type": "height", "height": h + 1, …, "messages": [{ "topic": "shielded.generations",
 * "value": { "height": h, "entries": { … } } }] }`. Every height published has its message, one that added nothing
 * with every name's bytes empty; heights published together go out together, in order. A message stays queued until a
 * frame that carried it commits: a block write that rolls back takes none away.
 */

import { z } from "zod";

/** The topic's name; a module declares it, and it is served as `<area>.generations` (`shielded.generations`, `dust.generations`). */
export const GENERATIONS_TOPIC = "generations";

/** Lower-case hex of whole bytes, empty for none. */
const hexBytes = z.string().regex(/^(?:[0-9a-f]{2})*$/, "lower-case hex of whole bytes");

/** The message of one generation (see the module comment). */
export const GENERATIONS_MESSAGE = z.strictObject({
  height: z.int().min(0).describe("The height whose generation was published: its manifest is the latest when the message is sent, or was."),
  entries: z
    .record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/), hexBytes)
    .describe("Per name of a file a wallet keeps current, the bytes the height added to it, as hex; empty when it added none."),
});

/** A generation's message. */
export type GenerationsMessage = z.output<typeof GENERATIONS_MESSAGE>;

/** The message of `height` from the bytes each name's file gained, the names in the order given (the module's). */
export function generationsMessage(height: number, added: Readonly<Record<string, Uint8Array>>): GenerationsMessage {
  const entries: Record<string, string> = {};
  for (const name of Object.keys(added)) entries[name] = Buffer.from(added[name]!).toString("hex");
  return { height, entries };
}
