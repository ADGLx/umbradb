// One GraphQL read and one UmbraDB read of the same contract at the same
// finalized head. Explicitly count when a provider does not have that height.
import { setTimeout as sleep } from "node:timers/promises";
import { stats } from "./report.mjs";
import assert from "node:assert/strict";
const api = "http://127.0.0.1:18682";
const address = process.env.BASES;
assert.match(address,/^[0-9a-f]{64}$/);
const query = "query($address:HexEncoded!){block{height hash} contractAction(address:$address){state transaction{block{height hash}}}}";
const remote=[], local=[], savings=[];
let behind = 0;
for(let i=0;i<20;i++){
  if(i) await sleep(3000);
  const signal=AbortSignal.timeout(10000);
  const t=performance.now();
  const response=await fetch("http://127.0.0.1:8790/api/v4/graphql",{
    method:"POST",headers:{"content-type":"application/json"},signal,
    body:JSON.stringify({query,variables:{address}}),
  });
  const {data:{block,contractAction}}=await response.json();
  const graphql=performance.now()-t;
  const start=performance.now();
  const res=await fetch(api+"/contracts/state?format=json&address=0x"+address+"&height="+block.height,{signal});
  const result=await res.json();
  const umbra=performance.now()-start;
  if(result.error?.code==="height-ahead"){behind++;continue;}
  assert.ok(res.ok, "State retrieval failed: "+res.status);
  assert.equal(result.block.hash,"0x"+block.hash);
  assert.equal(result.state.hash,"0x"+contractAction.transaction.block.hash);
  assert.ok(result.state.bytes==="0x"+contractAction.state,"Different state at the same height");
  remote.push(graphql);
  local.push(umbra);
  savings.push(graphql-umbra);
}
console.log(JSON.stringify({behind,graphql:stats(remote),umbra:stats(local),saving:stats(savings)},null,2));
