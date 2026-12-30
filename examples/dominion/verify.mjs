// Against a caught-up full profile only. Do not print addresses, inputs or outputs.
import assert from "node:assert/strict";
import { worldSlots } from "./base-v10.ts";
import { LedgerParameters, ZswapChainState } from "../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";
import { encodeUnshieldedAddress, unshieldedAddressPrefix } from "../../dist/helpers/bech32m.js";
import { constructionReader } from "../chain-client/construction.mjs";
import { waitForConfirmation } from "../chain-client/confirmation.mjs";
import { syncPublic } from "../chain-client/wallet.mjs";
import { stats } from "./report.mjs";

const api = "http://127.0.0.1:18682", gateway = "http://127.0.0.1:8790/api/v4/graphql";
const address = "0x"+process.env.BASES;
assert.match(address,/^0x[0-9a-f]{64}$/);
const bytes = s => Buffer.from(s.slice(2),"hex");
async function get(path) {
  const response = await fetch(api+path,{signal:AbortSignal.timeout(15000)});
  if (!response.ok) throw Error((await response.text()).slice(0,200));
  return response.json();
}
const head = await get("/chain/head");
const height = head.height;
const statePath = "/contracts/state?format=json&address="+address+"&height="+height;
const query = 'query($address:HexEncoded!,$offset:BlockOffset){ block(offset:$offset){hash height ledgerParameters protocolVersion} contractAction(address:$address){state zswapState transaction{block{height hash protocolVersion}}}}';
const remote = await fetch(gateway,{method:"POST",headers:{"content-type":"application/json"},
  body:JSON.stringify({query,variables:{address:address.slice(2),offset:{hash:head.hash.slice(2)}}}),signal:AbortSignal.timeout(15000)});
const {data,errors} = await remote.json();
assert.ok(!errors, JSON.stringify(errors));
const action = data.contractAction;
const local = await get(statePath);
assert.equal(local.block.hash,"0x"+data.block.hash);
assert.equal(local.state.hash,"0x"+action.transaction.block.hash);
assert.ok(local.state.bytes==="0x"+action.state,"state mismatch");
assert.ok(local.parameters==="0x"+data.block.ledgerParameters,"ledger parameters differ");
const build = constructionReader(api,gateway);
const bundle = await build(address,height);
assert.ok(bundle.zswap==="0x"+action.zswapState,"Zswap mismatch");
LedgerParameters.deserialize(bytes(bundle.parameters));
ZswapChainState.deserialize(bytes(bundle.zswap));
const slots = worldSlots(bytes(bundle.state));
const key = slots[1].asMap().keys()[0];
const id = "0x"+Buffer.from(key.value[0]).toString("hex").padEnd(64,"0");
const record = "/dominion/record?height="+height+"&kind=account&id="+id;
const account = (await get(record)).record;
assert.equal(account.payout,"0x"+Buffer.from(slots[1].asMap().get(key).asCell().value[8]).toString("hex").padEnd(64,"0"));
const wallet = encodeUnshieldedAddress(unshieldedAddressPrefix("preprod"),bytes(account.payout));
const snapshot = await syncPublic(api,wallet);
const delta = await syncPublic(api,wallet,snapshot);
if (snapshot.height===delta.height) assert.deepEqual(snapshot.balances,delta.balances);
const {block} = await get("/chain/block?height="+local.state.height);
const tx = block.transactions.find(x=>x.identifiers?.length && x.outcome==="success");
assert.ok(tx);
const confirmed = await waitForConfirmation(api,tx.identifiers[0],BigInt(block.height)-1n,AbortSignal.timeout(10000));
assert.ok(confirmed.accepted && confirmed.tx.hash===tx.hash);
console.log("Verified state, parameters, Zswap, account, public wallet reads and subscription catch-up at",height);
for (const [name,read] of Object.entries({
  state:()=>get(statePath), record:()=>get(record), construction:()=>build(address,height),
  transaction:()=>get("/chain/transaction?identifier="+tx.identifiers[0]),
  publicSnapshot:()=>syncPublic(api,wallet), publicChanges:()=>syncPublic(api,wallet,delta),
})) {
  const times=[];
  for (let i=0;i<40;i++) {
    const t=performance.now();
    await read();
    times.push(performance.now()-t);
  }
  console.log(name,stats(times));
}
