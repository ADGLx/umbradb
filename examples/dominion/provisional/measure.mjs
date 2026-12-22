// Replay the parent IPC clock through the display filter. All transaction
// identifiers here are public. Export only durations, counts and heights.
import { stats } from "../report.mjs";
import { preview } from "./preview.ts";

export function measure(events) {
  const view = preview();
  const announced = new Map(), tips = new Map(), committed = new Map(), graphql = new Map();
  const shown = new Map(), drops = new Set();
  let world = 0, invalidated = 0;
  for (const event of events) {
    const { kind, height, hash, t } = event;
    if (kind === "graphql") { if (!graphql.has(hash)) graphql.set(hash,event); continue; }
    if (kind === "best" && !announced.has(hash)) announced.set(hash,t);
    if (kind === "final") tips.set(height,event);
    if (kind === "commit") committed.set(height,event);
    if (kind === "drop") drops.add(hash);
    view.receive(event,t);
    if (kind !== "parsed") continue;
    for (const tx of event.tx) {
      const key = hash + "/" + tx.hash;
      if (shown.has(key)) continue;
      const id = tx.ids.find(id => view.display(id,height-1,t,false)?.transactionHash === tx.hash);
      if (!id) continue;
      const scoped = view.display(id,height-1,t);
      if (scoped) world++;
      shown.set(key,{id,tx:tx.hash,hash,height,t,world:!!scoped});
    }
  }
  const rows = [];
  let incomplete=0, mismatched=0;
  for (const hint of shown.values()) {
    const { height, hash, t, tx } = hint;
    const commit = committed.get(height), remote = graphql.get(hash);
    const final = tips.get(height);
    if (drops.has(hash) || (commit && commit.hash !== hash)) { invalidated++; continue; }
    if (!commit || !remote || !final) { incomplete++; continue; }
    if (remote.height !== height || !remote.tx.includes(tx) || final.hash !== hash) { mismatched++; continue; }
    rows.push({...hint,parseMs:t-announced.get(hash),finalMs:final.t-t,commitMs:commit.t-t,graphqlMs:remote.t-t});
  }
  return { rows, counts:{ shown:shown.size,world,invalidated,incomplete,mismatched,droppedBlocks:drops.size } };
}

export function summarize({rows,counts}) {
  const blocks = [...new Map(rows.map(r => [r.hash,r])).values()];
  return { ...counts, matched:rows.length, blocks:blocks.length, worldMatched:rows.filter(r=>r.world).length,
    atLeastFiveSeconds:rows.filter(r=>r.finalMs>=5000 && r.graphqlMs>=5000).length,
    blocksAtLeastFiveSeconds:blocks.filter(r=>r.finalMs>=5000 && r.graphqlMs>=5000).length,
    ms:Object.fromEntries(["parseMs","finalMs","commitMs","graphqlMs"].map(k=>{
      const v=rows.map(r=>r[k]);
      return [k,{...stats(v),min:v.length?Math.min(...v):null}];
    })) };
}
