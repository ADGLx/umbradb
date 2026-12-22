// Passive Preprod only. Never persist extrinsics or wallet data.
import { createHash } from "node:crypto";
const address = process.env.BASES;
if (!/^[a-f0-9]{64}$/.test(address)) throw Error("Set BASES to the public Preprod contract");
const gateway = "127.0.0.1:8790";
const rpc = new WebSocket("ws://" + gateway + "/rpc/midnight");
const gql = new WebSocket("ws://" + gateway + "/api/v4/graphql/ws", "graphql-transport-ws");
for (const socket of [rpc,gql]) {
  socket.onerror = () => { throw Error("Preprod connection failed"); };
  socket.onclose = () => { throw Error("Preprod connection closed during sampling"); };
}
const calls = new Map(), pending = new Map();
const digest = x => createHash("sha256").update(x).digest("hex");
const log = data => console.log(JSON.stringify(data));
const now = () => Math.round(performance.now());
let sequence = 0;
function call(method, ...params) {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { calls.delete(id); reject(Error(method)); }, 12000);
    calls.set(id, result => {
      clearTimeout(timer);
      if (result.error) reject(Error(method));
      else resolve(result.result);
    });
    rpc.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}
async function samplePool() {
  const pool = await call("author_pendingExtrinsics");
  const t = now();
  for (const raw of pool) {
    const key = digest(raw);
    if (!pending.has(key)) pending.set(key, t);
  }
  for (const [key, seen] of pending) if (t - seen > 120000) pending.delete(key);
}
async function head(method, header) {
  const t = now(), height = Number(header.number);
  const hash = await call("chain_getBlockHash", height);
  const finalized = method === "chain_finalizedHead";
  const result = await call(finalized ? "chain_getHeader" : "chain_getBlock", hash);
  const canonical = finalized ? result : result.block.header;
  if (canonical.stateRoot !== header.stateRoot || canonical.extrinsicsRoot !== header.extrinsicsRoot) return;
  const inclusions = [];
  if (!finalized) for (const raw of result.block.extrinsics) {
    const seen = pending.get(digest(raw));
    if (seen !== undefined && seen < t) inclusions.push(t - seen);
  }
  log({ kind: finalized ? "final" : "best", height, hash, t, inclusions });
}
const warn = e => console.error(e.message);
rpc.onopen = () => {
  call("chain_subscribeNewHeads").catch(warn);
  call("chain_subscribeFinalizedHeads").catch(warn);
  setInterval(() => samplePool().catch(warn), 2000);
};
rpc.onmessage = ({ data }) => {
  const msg = JSON.parse(data);
  if (msg.params) return void head(msg.method, msg.params.result).catch(warn);
  calls.get(msg.id)?.(msg);
  calls.delete(msg.id);
};
gql.onopen = () => gql.send(JSON.stringify({ type: "connection_init" }));
gql.onmessage = ({ data }) => {
  const msg = JSON.parse(data);
  if (msg.type === "connection_ack") gql.send(JSON.stringify({ type: "subscribe", id: "1",
    payload: { query: "subscription { blocks { hash height transactions { hash } } }" } }));
  if (msg.type === "ping") gql.send(JSON.stringify({ type: "pong" }));
  if (msg.type === "error" || msg.payload?.errors) console.error(data.slice(0, 300));
  const blocks = msg.payload?.data?.blocks;
  if (blocks) for (const b of [blocks].flat()) log({kind:"graphql", t:now(), hash:"0x"+b.hash,
    height:Number(b.height), tx:b.transactions.map(x=>"0x"+x.hash)});
};
let last, busy = false;
const local = process.env.FULL_PROFILE === "1" ? "http://127.0.0.1:18682/chain/" : "http://127.0.0.1:18680/chain/";
async function poll() {
  if (busy) return;
  busy = true;
  try {
    const h = await (await fetch(local+"head", {signal:AbortSignal.timeout(2000)})).json();
    if (!h.hash || h.hash === last) return;
    const start = now();
    const {block} = await (await fetch(local+"block?hash="+h.hash,{signal:AbortSignal.timeout(5000)})).json();
    log({kind:"umbra",height:Number(h.height),hash:h.hash,t:now(),read:now()-start,
      tx:block.transactions.filter(x=>x.kind==="regular").map(x=>x.hash)});
    last = h.hash;
  } finally { busy = false; }
}
async function state() {
  const t = now();
  const response = await fetch("http://"+gateway+"/api/v4/graphql",{
    method:"POST",headers:{"content-type":"application/json"},signal:AbortSignal.timeout(10000),
    body:JSON.stringify({query:'{contractAction(address:"'+address+'"){state}}'})});
  const bytes = (await response.json()).data.contractAction.state;
  if (!bytes) throw Error("Missing Base Command state");
  log({kind:"state",read:now()-t,bytes:bytes.length/2});
}
setInterval(()=>poll().catch(warn),200);
setInterval(()=>state().catch(warn),6000);
setTimeout(()=>process.exit(),Number(process.env.SECONDS_TO_RUN ?? 300)*1000);
