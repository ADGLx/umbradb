import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { preview, TTL } from "./preview.ts";
import { measure } from "./measure.mjs";

const events=readFileSync(process.argv[2],"utf8").trim().split("\n").map(JSON.parse);
const {rows}=measure(events);
assert.ok(rows.length);
let checks=0;
for (const row of rows) {
  const header=events.find(e=>e.kind==="best" && e.hash===row.hash);
  const parsed=events.find(e=>e.kind==="parsed" && e.hash===row.hash);
  for (const fault of ["drop","replaced","reset","silent","final","commit"]) {
    const v=preview();
    const display=t=>v.display(row.id,row.height-1,t,false);
    v.receive(header,0);
    v.receive(parsed,1);
    assert.equal(display(2)?.transactionHash,row.tx);
    if (fault==="replaced") v.receive({...header,hash:"0x"+"ff".repeat(32)},3);
    else if (fault!=="silent") v.receive({...header,kind:fault},3);
    const t=fault==="silent"?TTL+1:4;
    assert.equal(display(t),null);
    v.receive(parsed,t+1);
    assert.equal(display(t+2),null);
    checks++;
  }
}
console.log(checks,"synthetic fault and completion cases passed across",rows.length,"real transactions");
