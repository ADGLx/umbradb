import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function stats(values) {
  const v = [...values].sort((a,b)=>a-b);
  const n = v.length;
  if (!n) return { n };
  return { n, median:(v[Math.floor((n-1)/2)]+v[Math.floor(n/2)])/2, p95:v[Math.ceil(n*.95)-1], max:v[n-1] };
}

export function report(rows) {
  const blocks = new Map();
  const metrics = { inclusion:[], finality:[], graphql:[], umbra:[], pairedSaving:[], blockRead:[], stateRead:[] };
  for (const row of rows) {
    if (row.kind === "state") { metrics.stateRead.push(row.read); continue; }
    if (!blocks.has(row.hash)) blocks.set(row.hash,{});
    const block = blocks.get(row.hash);
    block[row.kind] ??= row;
  }
  let matched = 0, mismatch = 0, incomplete = 0, transactionBlocks = 0;
  const heights = [];
  for (const {best, final, graphql, umbra} of blocks.values()) {
    if (!best || !final || !graphql || !umbra || best.t < 2000) { incomplete++; continue; }
    if (best.t > final.t || [best,graphql,umbra].some(b=>b.height!==final.height)) throw Error("Inconsistent head");
    metrics.finality.push(final.t-best.t);
    metrics.inclusion.push(...best.inclusions);
    metrics.blockRead.push(umbra.read);
    heights.push(final.height);
    if (umbra.tx.length) transactionBlocks++;
    for (const tx of umbra.tx) {
      if (!graphql.tx.includes(tx)) { mismatch++; continue; }
      matched++;
      metrics.graphql.push(graphql.t-final.t);
      metrics.umbra.push(umbra.t-final.t);
      metrics.pairedSaving.push(graphql.t-umbra.t);
    }
  }
  return { range:[heights.at(0),heights.at(-1)], matched, mismatch, incomplete, transactionBlocks,
    ms:Object.fromEntries(Object.entries(metrics).map(([key, values])=>[key,stats(values)])) };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(report(readFileSync(process.argv[2],"utf8").trim().split("\n").map(JSON.parse)),null,2));
