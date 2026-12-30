// Replay a single live snapshot locally. Includes worker IPC. Excludes DB, API and wire time.
import { readFileSync } from "node:fs";
import { worldSlots } from "./base-v10.ts";
import { LedgerParameters, ZswapChainState } from "../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";
import { decoder } from "./decoder.ts";
import { stats } from "./report.mjs";
import { joinConstruction } from "../chain-client/construction.mjs";

const { block, contractAction: action } = JSON.parse(readFileSync(process.argv[2])).data;
const source = action.transaction.block;
const bundle = joinConstruction({
  block: { height:String(block.height),hash:"0x"+block.hash, protocolVersion:block.protocolVersion },
  state: { height:String(source.height),hash:"0x"+source.hash,protocolVersion:source.protocolVersion,bytes:"0x"+action.state },
  parameters:"0x"+block.ledgerParameters,
}, action);
const bytes = text => Buffer.from(text.slice(2),"hex");
LedgerParameters.deserialize(bytes(bundle.parameters));
ZswapChainState.deserialize(bytes(bundle.zswap));
const state = bytes(bundle.state);
const slots = worldSlots(state);
const lookup = decoder(), load = async () => state;
const hot = [], cold = [];
for (let i=0;i<40;i++) {
  const t=performance.now();
  await lookup(String(i),load,"economy");
  cold.push(performance.now()-t);
}
for (const [index,kind] of [[1,"account"],[2,"receipt"],[3,"deposit"],[4,"site"],[11,"troop"]]) {
  if (kind === "troop" && slots.length !== 13) continue;
  for (const key of slots[index].asMap().keys()) {
    const raw = Buffer.alloc(32);
    raw.set(key.value[0]);
    const id = kind==="site" ? String(raw.readUInt16LE()) : "0x"+raw.toString("hex");
    const t=performance.now();
    const record = await lookup("39",load,kind,id);
    if (!record) throw Error("Missing "+kind);
    hot.push(performance.now()-t);
  }
}
console.log({height:block.height,bytes:state.length,decodeMs:stats(cold),recordMs:stats(hot)});
