import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { measure, summarize } from "./measure.mjs";

const events=readFileSync(process.argv[2],"utf8").trim().split("\n").map(JSON.parse);
const sample=measure(events);
const summary=summarize(sample);
if (process.argv.includes("--verify")) {
  const seen=new Map();
  for (const row of sample.rows) {
    if (!seen.has(row.height)) {
      const res=await fetch("http://127.0.0.1:18682/chain/block?height="+row.height,{signal:AbortSignal.timeout(5000)});
      assert.ok(res.ok,"Full Preprod indexer unavailable or behind");
      seen.set(row.height,(await res.json()).block);
    }
    const block=seen.get(row.height);
    assert.equal(block.hash,row.hash);
    const tx=block.transactions.find(x=>x.hash===row.tx);
    assert.ok(tx?.identifiers?.includes(row.id),"Expected identifier in finalized transaction");
    assert.equal(tx.outcome,"success");
    assert.ok(tx.segments?.length && tx.segments.every(s=>s.success===true),"Missing or failed segment");
  }
  summary.verified=sample.rows.length;
}
console.log(JSON.stringify(summary,null,2));
if (!sample.rows.length || summary.mismatched) process.exitCode=1;
