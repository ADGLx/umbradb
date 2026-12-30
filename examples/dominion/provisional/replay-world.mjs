// Simulate candidate delivery using a known, already finalized world transaction.
// Timings from this test must never be counted as live observations.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { preview } from "./preview.ts";

const height = Number(process.argv[2]);
assert.ok(Number.isSafeInteger(height) && height>1 && /^[a-f0-9]{64}$/.test(process.env.BASES));
const api="http://127.0.0.1:18682";
const {block}=await (await fetch(api+"/chain/block?height="+height,{signal:AbortSignal.timeout(5000)})).json();
const {state}=await (await fetch(api+"/contracts/state?format=json&address=0x"+process.env.BASES+"&height="+height,
  {signal:AbortSignal.timeout(5000)})).json();
assert.equal(state.height,String(height));
assert.equal(state.hash,block.hash);
const dir=await mkdtemp(join(tmpdir(),"umbra-replay-"));
try {
  const parsed=await new Promise((resolve,reject)=>{
    const child=fork(fileURLToPath(new URL("../../../dist/cli/main.js",import.meta.url)),
      ["run","--config",fileURLToPath(new URL("./probe.config.ts",import.meta.url))],{
        env:{...process.env,PROBE_DB:join(dir,"db"),PROBE_START:String(height),PROBE_REPLAY:"1"},
        stdio:["ignore",2,2,"ipc"]});
    const timer=setTimeout(()=>child.kill("SIGINT"),30000);
    let event;
    child.on("message",msg=>{if(msg.kind==="parsed" && msg.height===height) event=msg;
      if(msg.kind==="commit" && msg.height===height) child.kill("SIGINT");});
    child.on("exit",code=>{
      clearTimeout(timer);
      if (code!==0 || !event) reject(Error("Replay failed"));
      else resolve(event);
    });
  });
  assert.equal(parsed.hash,block.hash);
  const worldTx=parsed.tx.find(tx=>tx.world && tx.outcome==="success");
  assert.ok(worldTx,"Expected a direct call to the configured world");
  const finalized=block.transactions.find(tx=>tx.hash===worldTx.hash);
  assert.deepEqual(finalized.identifiers,worldTx.ids);
  const view=preview();
  const id=finalized.identifiers[0];
  const hint=()=>view.display(id,height-1);
  view.receive(parsed);
  assert.equal(hint(),null);
  const best={kind:"best",height,hash:block.hash,parent:block.parentHash};
  view.receive(best);
  view.receive(parsed);
  assert.equal(hint()?.transactionHash,finalized.hash);
  view.receive({...best,kind:"drop"});
  assert.equal(hint(),null);
  view.receive(parsed);
  assert.equal(hint(),null);
  view.receive(best);
  view.receive(parsed);
  assert.ok(hint()?.provisional);
  view.receive({...best,kind:"final"});
  assert.equal(hint(),null);
  console.log("World replay matched identifiers, removed a rolled-back hint and cleared on finality at",height);
} finally { await rm(dir,{recursive:true,force:true}); }
