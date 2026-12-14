import type { MetadataField } from "../../src/backbone/core-block-fetch/metadata.js";
import type { ChainEvent } from "../../src/backbone/core-chain-events/events.js";
import type { ScaleValue } from "../../src/backbone/core-chain-events/scale-value.js";
import {
  type ChainEventsEdit,
  editChainEvents,
  type EventRecordSpec,
  field,
  type RegistryEditor,
  type TapeEventsBlock,
  type TapeRecord,
} from "../../tools/tape/index.js";

/**
 * Recorded blocks given the event shapes a runtime upgrade can bring, each an edit of a real tape
 * (`tools/tape/chain-events.ts`). The block keeps its runtime's metadata, edited where the shape needs a type the
 * runtime lacks, and every block of that runtime that carries the edited event carries its new shape, as after an
 * upgrade.
 *
 * Each case names the event it changes, where storage must put that event, and what the module that reads its fields
 * must do:
 * - `other_events`: storage keeps the event, in the generic table, and the block commits;
 * - `stop`: the module that reads the event's fields stops with a named error, as it cannot do its work without them.
 *
 * Cases that a different runtime version needs (a spec version no ledger table row covers) are not events edits and are
 * not here.
 */

/** Where storage must put a case's changed events, and what the module that reads them must do. */
export interface ChainEventEditCase {
  readonly name: string;
  /** The recorded tape it edits (`test/tape/real/manifest.json`). */
  readonly tape: string;
  /** The event it changes, as `Pallet::Name` after the change. */
  readonly event: string;
  /** Where storage puts each changed event: always the generic table. */
  readonly stored: "other_events";
  /** What the module that reads the event's fields does: nothing for an event it does not read. */
  readonly reader: "none" | "stop";
  /** The heights of the blocks whose events change. */
  readonly heights: readonly number[];
  /** The edit of the tape. */
  readonly edit: ChainEventsEdit;
}

// ── editing an event's shape ────────────────────────────────────────────────────────────────────────────────────

/** The named fields of the struct `id`. */
function structFields(editor: RegistryEditor, id: number): readonly MetadataField[] {
  const def = editor.types.get(id)?.def;
  if (def?.kind !== "composite") throw new Error(`the type ${id} is not a struct`);
  return def.fields;
}

/**
 * `fields` with the struct at `path` changed by `change`: every struct on the way is added as a new type, so the types
 * other events share stay as they are. A single unnamed field (a wrapper struct) is entered without a path step.
 */
function reshaped(
  editor: RegistryEditor,
  fields: readonly MetadataField[],
  path: readonly string[],
  change: (fields: readonly MetadataField[]) => readonly MetadataField[],
): readonly MetadataField[] {
  const [only] = fields;
  const enter = (id: number, rest: readonly string[]): number =>
    editor.add({ kind: "composite", fields: reshaped(editor, structFields(editor, id), rest, change) });
  if (fields.length === 1 && only?.name === null) return [field(null, enter(only.type, path))];
  if (path.length === 0) return change(fields);
  const [head, ...rest] = path;
  return fields.map((entry) => (entry.name === head ? field(head, enter(entry.type, rest)) : entry));
}

/** Gives `pallet`'s event `name` the shape `change` makes of the struct at `path` of its fields. */
function reshapeEvent(
  editor: RegistryEditor,
  pallet: string,
  name: string,
  path: readonly string[],
  change: (fields: readonly MetadataField[]) => readonly MetadataField[],
): void {
  editor.setEventFields(pallet, name, reshaped(editor, editor.eventFields(pallet, name), path, change));
}

/** A new primitive type of the runtime. */
const primitive = (editor: RegistryEditor, kind: "u8" | "u32" | "u64" | "u128"): number =>
  editor.add({ kind: "primitive", primitive: kind });

/** The struct `value` (an event's decoded fields) with `change` made to the struct at `path`. */
function changedValue(
  value: ScaleValue,
  path: readonly string[],
  change: (fields: Readonly<Record<string, ScaleValue>>) => Record<string, ScaleValue>,
): ScaleValue {
  const fields = value as Readonly<Record<string, ScaleValue>>;
  const [head, ...rest] = path;
  if (head === undefined) return change(fields);
  return { ...fields, [head]: changedValue(fields[head] as ScaleValue, rest, change) };
}

const is = (event: ChainEvent | EventRecordSpec, name: string): boolean => `${event.pallet}::${event.name}` === name;

/** Each event named `name` of `block` changed by `change`, the others as recorded. */
function changedEvents(
  block: TapeEventsBlock,
  name: string,
  change: (event: ChainEvent) => EventRecordSpec,
): readonly EventRecordSpec[] {
  return block.chainEvents.map((event) => (is(event, name) ? change(event) : event));
}

/** The blocks that carry an event named `name`. */
const carrying =
  (name: string) =>
  (block: TapeEventsBlock): boolean =>
    block.chainEvents.some((event) => is(event, name));

/** A field added to the struct at `path` of every `pallet::name` event: its type and its value. */
function withField(
  tape: string,
  event: string,
  path: readonly string[],
  added: string,
  kind: "u8" | "u32" | "u64" | "u128",
  value: ScaleValue,
): Pick<ChainEventEditCase, "tape" | "event" | "edit"> {
  const [pallet, name] = event.split("::") as [string, string];
  return {
    tape,
    event,
    edit: {
      blocks: carrying(event),
      types: (editor) =>
        reshapeEvent(editor, pallet, name, path, (fields) => [...fields, field(added, primitive(editor, kind))]),
      events: (block) =>
        changedEvents(block, event, (recorded) => ({
          ...recorded,
          fields: changedValue(recorded.fields, path, (fields) => ({ ...fields, [added]: value })),
        })),
    },
  };
}

/** The field `from` of every `pallet::name` event's top-level struct renamed `to`, or removed when `to` is null. */
function withoutField(
  tape: string,
  event: string,
  from: string,
  to: string | null,
): Pick<ChainEventEditCase, "tape" | "event" | "edit"> {
  const [pallet, name] = event.split("::") as [string, string];
  return {
    tape,
    event,
    edit: {
      blocks: carrying(event),
      types: (editor) =>
        reshapeEvent(editor, pallet, name, [], (fields) =>
          fields.flatMap((entry) => (entry.name !== from ? [entry] : to === null ? [] : [field(to, entry.type)])),
        ),
      events: (block) =>
        changedEvents(block, event, (recorded) => ({
          ...recorded,
          fields: changedValue(recorded.fields, [], (fields) => {
            const { [from]: moved, ...rest } = fields;
            return to === null ? rest : { ...rest, [to]: moved as ScaleValue };
          }),
        })),
    },
  };
}

/** The `[v3]` tag in place of `[v2]` in an event's `contract_address`. */
function v3Address(fields: ScaleValue): ScaleValue {
  const struct = fields as Readonly<Record<string, ScaleValue>>;
  const address = Uint8Array.from(struct.contract_address as Uint8Array);
  const at = new TextDecoder().decode(address).indexOf("[v2]");
  if (at < 0) throw new Error("the contract address has no [v2] tag");
  address[at + 2] = "3".charCodeAt(0);
  return { ...struct, contract_address: address };
}

/** One recorded block's events changed by `change`, without a type edit. */
function atHeight(
  tape: string,
  event: string,
  height: number,
  change: (block: TapeEventsBlock) => readonly EventRecordSpec[],
): Pick<ChainEventEditCase, "tape" | "event" | "edit"> {
  return { tape, event, edit: { blocks: [height], events: change } };
}

// ── the cases ───────────────────────────────────────────────────────────────────────────────────────────────────

/** Runtime 2,001,100's cNIGHT block of Preprod: a Registration, a MappingAdded and both system transactions. */
const CNIGHT_TAPE = "preprod-3695265-3695285";
const CNIGHT_HEIGHT = 3_695_275;

/** The event shapes a runtime upgrade can bring, each an edit of a recorded tape. */
export const CHAIN_EVENT_EDITS: readonly ChainEventEditCase[] = Object.freeze([
  {
    name: "a MappingAdded with a third UTXO shape",
    stored: "other_events",
    reader: "none",
    heights: [CNIGHT_HEIGHT],
    ...withField(CNIGHT_TAPE, "CNightObservation::MappingAdded", ["utxo_id"], "slot", "u64", 7n),
  },
  {
    name: "an event name no typed table takes",
    stored: "other_events",
    reader: "none",
    heights: [CNIGHT_HEIGHT],
    tape: CNIGHT_TAPE,
    event: "CNightObservation::MappingMoved",
    edit: {
      blocks: [CNIGHT_HEIGHT],
      types: (editor) =>
        editor.addEvent("CNightObservation", "MappingMoved", editor.eventFields("CNightObservation", "MappingAdded")),
      events: (block) =>
        block.chainEvents.flatMap((event) =>
          is(event, "CNightObservation::MappingAdded") ? [event, { ...event, name: "MappingMoved" }] : [event],
        ),
    },
  },
  {
    name: "a Registration with a topic",
    stored: "other_events",
    reader: "none",
    heights: [CNIGHT_HEIGHT],
    ...atHeight(CNIGHT_TAPE, "CNightObservation::Registration", CNIGHT_HEIGHT, (block) =>
      changedEvents(block, "CNightObservation::Registration", (event) => ({
        ...event,
        topics: [new Uint8Array(32).fill(0x7a)],
      })),
    ),
  },
  {
    name: "a Registration with an extra field",
    stored: "other_events",
    reader: "none",
    heights: [CNIGHT_HEIGHT],
    ...withField(CNIGHT_TAPE, "CNightObservation::Registration", [], "memo", "u32", 5),
  },
  {
    name: "a Registration in another phase",
    stored: "other_events",
    reader: "none",
    heights: [CNIGHT_HEIGHT],
    ...atHeight(CNIGHT_TAPE, "CNightObservation::Registration", CNIGHT_HEIGHT, (block) =>
      changedEvents(block, "CNightObservation::Registration", (event) => ({
        ...event,
        phase: "initialization",
        extrinsicIndex: null,
      })),
    ),
  },
  {
    name: "a ContractCall with a [v3] address",
    stored: "other_events",
    reader: "none",
    heights: [3_695_267],
    ...atHeight(CNIGHT_TAPE, "Midnight::ContractCall", 3_695_267, (block) =>
      changedEvents(block, "Midnight::ContractCall", (event) => ({ ...event, fields: v3Address(event.fields) })),
    ),
  },
  {
    name: "a TxApplied with an extra field",
    stored: "other_events",
    reader: "stop",
    heights: [3_695_267, 3_695_268, 3_695_270, 3_695_273, 3_695_277, 3_695_282],
    ...withField(CNIGHT_TAPE, "Midnight::TxApplied", [], "fee", "u128", 1n),
  },
  {
    name: "a TxApplied without tx_hash",
    stored: "other_events",
    reader: "stop",
    heights: [3_695_267, 3_695_268, 3_695_270, 3_695_273, 3_695_277, 3_695_282],
    ...withoutField(CNIGHT_TAPE, "Midnight::TxApplied", "tx_hash", "hash"),
  },
  {
    name: "a TxPartialSuccess with an extra field",
    stored: "other_events",
    reader: "stop",
    heights: [31, 136],
    ...withField("devnet-v8-v9-0-235", "Midnight::TxPartialSuccess", [], "reason", "u8", 2),
  },
  {
    name: "an UnshieldedTokens with an extra field",
    stored: "other_events",
    reader: "none",
    heights: [3_761_547],
    ...withField("preprod-3761539-3761559", "Midnight::UnshieldedTokens", [], "note", "u32", 3),
  },
  {
    name: "a SystemTransactionApplied without its bytes",
    stored: "other_events",
    reader: "stop",
    heights: [CNIGHT_HEIGHT],
    ...withoutField(CNIGHT_TAPE, "MidnightSystem::SystemTransactionApplied", "serialized_system_transaction", null),
  },
  {
    name: "a ContractMaintain with a [v3] address",
    stored: "other_events",
    reader: "stop",
    heights: [23],
    ...atHeight("devnet-v8-v9-0-235", "Midnight::ContractMaintain", 23, (block) =>
      changedEvents(block, "Midnight::ContractMaintain", (event) => ({ ...event, fields: v3Address(event.fields) })),
    ),
  },
]);

/** The tape `records` with `edit` made. */
export function editedTape(records: readonly TapeRecord[], edit: ChainEventEditCase): Promise<readonly TapeRecord[]> {
  return editChainEvents(records, edit.edit);
}
