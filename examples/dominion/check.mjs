import { test } from "node:test";
import assert from "node:assert/strict";
import { ChargedState, ContractState, StateMap, StateValue } from "../../vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js";
import { MOD_DOMINION, worldRoute } from "./mod-dominion.ts";
import { mapKey } from "./key.ts";
import { constructionReader, joinConstruction } from "../chain-client/construction.mjs";
import { report, stats } from "./report.mjs";

const id = "0x01" + "00".repeat(31);
function world(n, battles = false) {
  const state = new ContractState();
  const empty = StateValue.newMap(new StateMap());
  const cell = StateValue.newCell(mapKey(false, id));
  const balances = StateValue.newCell({
    value: [Uint8Array.of(n)], alignment: [{ tag: "atom", value: { tag: "bytes", length: 8 } }],
  });
  const receipts = StateValue.newMap(new StateMap().insert(mapKey(false,id), cell));
  const slots = [cell,empty,receipts,empty,empty,cell,cell,balances,balances,balances,empty,empty,empty];
  const array = values => values.reduce((s,v)=>s.arrayPush(v), StateValue.newArray());
  const root = battles
    ? array([array(slots.slice(0,3)), array([...slots.slice(3), ...Array(5).fill(empty)])])
    : array(slots);
  state.data = new ChargedState(root);
  return state.serialize();
}

test("receipt keys, missing rows, historical reads and cache invalidation", async () => {
  let loads = 0;
  const route = worldRoute(id, {
    locate: async (_,address,height)=>({ledger:"v9",height,key:Buffer.alloc(32,Number(height))}),
    load: async (_,ref)=>{ loads++; return world(Number(ref.height)); },
  });
  const read = input => route.handle(input,{height:2n,read:{}});
  assert.deepEqual((await read({kind:"receipt",id})).record,{binding:id});
  assert.equal((await read({kind:"receipt",id:"0x"+"ff".repeat(32)})).record,null);
  assert.equal(loads,1);
  const rows = await Promise.all([1n,2n].map(height=>read({kind:"economy",height})));
  assert.deepEqual(rows.map(r=>r.record.goldIssued),["1","2"]);
  await assert.rejects(read({kind:"site",id:"65536"}));
  await assert.rejects(read({kind:"account",id:"1"}));
  await assert.rejects(read({kind:"economy",height:3n}));
});

test("construction fails closed on newer action, different fork, pruned Zswap or protocol change", () => {
  const block = { hash:id,height:"9",protocolVersion:1 };
  const local = {block,state:{...block,bytes:"0x01"},parameters:"0x02"};
  const action = {transaction:{block:{hash:id.slice(2),height:9}},zswapState:"03"};
  assert.equal(joinConstruction(local,action).zswap,"0x03");
  for (const change of [{height:10},{hash:"aa"}])
    assert.throws(()=>joinConstruction(local,{...action,transaction:{block:{...action.transaction.block,...change}}}));
  assert.throws(()=>joinConstruction(local,{...action,zswapState:null}));
  assert.throws(()=>joinConstruction({...local,block:{...block,protocolVersion:2}},action));
});

test("nearest-rank p95 and paired observations exclude unmatched forks", () => {
  assert.deepEqual(stats([1,4,3,2]), {n:4,median:2.5,p95:4,max:4});
  const rows = ["best","final","umbra","graphql"].map((kind,i)=>({
    kind, height:1,hash:"a",t:3000+i,tx:["x"],inclusions:[45],read:1,
  }));
  assert.equal(report(rows).ms.pairedSaving.median,1);
  rows[3].hash = "b";
  assert.equal(report(rows).matched,0);
});

test("wallet replaces duplicates and removes spent coins across pages without mutating the previous view", async t => {
  const { syncPublic } = await import("../chain-client/wallet.mjs");
  const coin = { intentHash:id, outputNo:1, value:"9007199254740993", tokenType:"0xaa", spentHeight:null };
  const spent = { ...coin, spentHeight:"4" };
  const pages = [
    {height:"2",hash:"a",outputs:[coin]},
    {height:"5",hash:"b",outputs:[spent],nextCursor:"more"},
    {height:"5",hash:"b",outputs:[spent,{...coin,outputNo:2,value:"4"}]},
  ];
  t.mock.method(globalThis,"fetch",async () => Response.json(pages.shift()));
  const initial = await syncPublic("http://localhost","test");
  const updated = await syncPublic("http://localhost","test",initial);
  assert.equal(initial.balances.get("0xaa"),9007199254740993n);
  assert.equal(updated.balances.get("0xaa"),4n);
  await assert.rejects(syncPublic("http://localhost","other",initial));
});

test("subscribe first, then catch up and only accept successful segments above the submit cursor", async t => {
  const { waitForConfirmation } = await import("../chain-client/confirmation.mjs");
  class Socket {
    constructor() { queueMicrotask(()=>this.onopen()); }
    send(text) {
      assert.deepEqual(JSON.parse(text).topics["chain.confirmations"].identifier,[id]);
      this.onmessage({data:'{"type":"subscribed","height":"10"}'});
      this.onmessage({data:JSON.stringify({type:"height",messages:[{value:{identifier:id}}]})});
    }
    close() {}
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  t.after(()=>{globalThis.WebSocket=original;});
  let calls = 0;
  const tx = { identifiers:[id],height:"10",outcome:"success",segments:[{success:true}] };
  t.mock.method(globalThis,"fetch",async () => Response.json({
    transactions:++calls===1?[tx]:[tx,{...tx,height:"11",segments:[{success:false}]}],
  }));
  const result = await waitForConfirmation("http://localhost",id,10);
  assert.equal(calls,2);
  assert.equal(result.accepted,false);
  assert.equal(result.tx.height,"11");
});

test("the contract reader keeps its pending reply alive but releases its idle thread", async () => {
  const { execFileSync } = await import("node:child_process");
  const code = `
    const { ContractStateReader } = await import("umbradb");
    const key = new Uint8Array(32);
    const read = {query:async()=>[{node_key:key,children:Uint8Array.of(0),data:key}]};
    const reader = new ContractStateReader();
    // v8 refuses the read in the worker without terminating the thread.
    await reader.load(read,{ledger:"v8",height:1n,key}).catch(error=>{
      if(!error.message.includes("cannot load a contract state")) throw error;
      console.log("reply received");
    });
  `;
  const result = execFileSync(process.execPath,["-e",code],{encoding:"utf8",timeout:10000});
  assert.equal(result.trim(),"reply received");
});

test("battles exposes shared records without interpreting commitments as troop balances", async () => {
  const route = worldRoute(id, {
    locate: async () => ({ledger:"v9",height:7n,key:Buffer.alloc(32)}),
    load: async () => world(42, true),
  });
  const read = async input => (await route.handle(input, {height:8n,read:{}})).record;
  assert.equal((await read({kind:"economy"})).goldIssued, "42");
  assert.deepEqual(await read({kind:"receipt",id}), {binding:id});
  assert.equal(await read({kind:"troop",id}), null);
});

test("committed world events only invalidate the configured address", async () => {
  const address = Buffer.from(id.slice(2), "hex");
  const rows = [{address:Buffer.alloc(32),stateKey:address}, {address,stateKey:address}];
  const block = {settings:{bases:id}, items:new Map([["contract-states", rows]])};
  const events = [];
  await MOD_DOMINION.points["on-db-write"]({}, block, {}, {
    emit: (topic, value) => events.push([topic, value]),
  });
  assert.deepEqual(events, [[MOD_DOMINION.topics[0], {address:id,stateKey:id}]]);
});

test("construction explicitly requests the JSON envelope and reuses pinned Zswap", async t => {
  const block = {hash:id,height:"9",protocolVersion:1};
  let remote = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url === "graphql") {
      remote++;
      const action = {transaction:{block:{hash:id.slice(2),height:9}},zswapState:"03"};
      return Response.json({data:{contractAction:action}});
    }
    const {pathname,searchParams} = new URL(url);
    assert.equal(pathname, "/contracts/state");
    assert.deepEqual(Object.fromEntries(searchParams), {address:id,height:"9",format:"json"});
    return Response.json({block,state:{...block,bytes:"0x01"},parameters:"0x02"});
  });
  const read = constructionReader("http://localhost", "graphql");
  assert.equal((await read(id,9)).zswap, "0x03");
  assert.equal((await read(id,9)).parameters, "0x02");
  assert.equal(remote, 1);
});
