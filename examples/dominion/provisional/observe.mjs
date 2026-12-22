// Use the parent process clock for every arrival, including GraphQL.
// Only the child is stopped. It has a private temporary database and no module listener.
import { fork } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { preview } from "./preview.ts";
const view = preview();
const watch = process.env.PROBE_IDENTIFIER;
const after = Number(process.env.PROBE_AFTER);
if (watch && (!/^0x[0-9a-f]{66}$/.test(watch) || !Number.isSafeInteger(after) || after < 0 ||
    !/^[a-f0-9]{64}$/.test(process.env.BASES))) throw Error("Expected identifier, pre-submit height and world address");
let displayed;
function refresh() {
  if (!watch) return;
  const hint = view.display(watch,after);
  if (displayed !== hint?.blockHash) {
    displayed = hint?.blockHash;
    console.error(hint?.label ?? "Preview cleared · check finalized receipt");
  }
}
const duration = Number(process.argv[2] ?? 240);
if (!Number.isFinite(duration) || duration < 30 || duration > 1800) throw Error("Expected 30-1800 seconds");
const local = "http://127.0.0.1:18682";
const head = await (await fetch(local+"/chain/head",{signal:AbortSignal.timeout(5000)})).json();
if (!Number.isSafeInteger(Number(head.height))) throw Error("Missing local head");
const dir = await mkdtemp(join(tmpdir(),"umbra-probe-"));
const child = fork(fileURLToPath(new URL("../../../dist/cli/main.js",import.meta.url)),
  ["run","--config",fileURLToPath(new URL("./probe.config.ts",import.meta.url))],
  {env:{...process.env,PROBE_REPLAY:"0",PROBE_DB:join(dir,"db"),PROBE_START:String(Number(head.height)-1)},
   stdio:["ignore",2,2,"ipc"]});
const gql = new WebSocket("ws://127.0.0.1:8790/api/v4/graphql/ws","graphql-transport-ws");
function record(event) {
  const t=Math.round(performance.now());
  if (event.kind!=="graphql") view.receive(event,t);
  refresh();
  console.log(JSON.stringify({...event,t}));
}
let stopped = false;
function stop() {
  if (stopped) return;
  stopped = true;
  record({kind:"reset"});
  gql.close();
  child.kill("SIGINT");
}
// Even a completely silent stream must lose a stale hint.
setInterval(refresh,250).unref();
child.once("disconnect",()=>{ view.close(); refresh(); });
const timer = setTimeout(stop,duration*1000);
process.on("SIGINT",stop);
process.on("SIGTERM",stop);
child.on("message",event=>{if (!stopped) record(event);});
child.on("exit",async code=>{
  clearTimeout(timer);
  if (!stopped || code!==0) process.exitCode=1;
  if (!stopped) { stopped=true; record({kind:"reset"}); gql.close(); }
  await rm(dir,{recursive:true,force:true});
});
gql.onopen=()=>gql.send(JSON.stringify({type:"connection_init"}));
gql.onmessage=({data})=>{
  const msg=JSON.parse(data);
  if (msg.type==="connection_ack") gql.send(JSON.stringify({type:"subscribe",id:"1",
    payload:{query:"subscription { blocks { hash height transactions { hash } } }"}}));
  if (msg.type==="ping") gql.send(JSON.stringify({type:"pong"}));
  if (msg.type==="error" || msg.payload?.errors) { process.exitCode=1; stop(); }
  const blocks=msg.payload?.data?.blocks;
  if (blocks) for (const b of [blocks].flat()) record({kind:"graphql",height:Number(b.height),
    hash:"0x"+b.hash,tx:b.transactions.map(x=>"0x"+x.hash)});
};
gql.onerror=gql.onclose=()=>{if (!stopped) {process.exitCode=1;stop();}};
