import { mapKey } from "./key.ts";
// Only this adapter knows Base Command's direct world.compact field order.
// Map.get uses Compact's little-endian, trailing-zero-trimmed aligned values.
import { ContractState, type AlignedValue } from "../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";

const maps = {
  account: [1, { rations: 8, fuel: 8, steel: 8, gold: 8, workers: 8, revision: 8, home: 2, opened: 1, payout: 32 }],
  receipt: [2, { binding: 32 }],
  deposit: [3, { commander: 32, asset: 1, amount: 8 }],
  site: [4, { owner: 32, home: 1 }],
  troop: [11, { asset: 1, amount: 8 }],
} as const;
export type Kind = keyof typeof maps | "economy";

function decode(cell: AlignedValue, fields: Record<string, number>) {
  if (cell.value.length !== Object.keys(fields).length) throw Error("Unexpected v10 record length");
  return Object.fromEntries(Object.entries(fields).map(([name, width], i) => {
    const a = cell.alignment[i], value = cell.value[i]!;
    if (a?.tag !== "atom" || a.value.tag !== "bytes" || a.value.length !== width || value.length > width)
      throw Error("Unexpected v10 alignment");
    const bytes = Buffer.alloc(width);
    bytes.set(value);
    return [name, width === 32 ? "0x" + bytes.toString("hex") : BigInt("0x" + bytes.reverse().toString("hex")).toString()];
  }));
}


// Compact splits the 18-field battles ledger into two arrays of 3 and 15.
// Only the first ten fields have the same meaning across both deployments.
export function worldSlots(bytes: Uint8Array) {
  const root = ContractState.deserialize(bytes).data.state.asArray();
  const direct = "cell,map,map,map,map,cell,cell,cell,cell,cell,map,map,map";
  const shape = root?.map(v => v.type()).join();
  if (root && shape === direct) return root;
  if (root && shape === "array,array") {
    const first = root[0]!.asArray();
    const rest = root[1]!.asArray();
    if (first?.length === 3 && rest?.length === 15) {
      const slots = first.concat(rest);
      if (slots.map(v => v.type()).join() === direct + ",map,map,map,map,map") return slots;
    }
  }
  throw Error("Unsupported Base Command layout");
}

export function baseV10(bytes: Uint8Array) {
  const slots = worldSlots(bytes);
  return (kind: Kind, id = ""): Record<string, string> | null => {
    if (kind === "economy") {
      return Object.assign({}, ...["goldColor", "workerColor", "goldIssued", "goldReserve", "workerReserve"]
        .map((name, i) => decode(slots[i + 5]!.asCell(), { [name]: i < 2 ? 32 : 8 })));
    }
    // Battles stores a Set<Field> of lot commitments, never public troop amounts.
    if (kind === "troop" && slots.length !== 13) return null;
    const [slot, fields] = maps[kind];
    const row = slots[slot]!.asMap()!.get(mapKey(kind === "site", id));
    return row ? decode(row.asCell(), fields) : null;
  };
}
