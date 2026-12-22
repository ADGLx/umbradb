// Replace the snapshot atomically only after all pages agree. A notification
// from unshielded.changes is a wakeup; catch up by height after reconnect too.
export async function syncPublic(api, address, previous, signal = AbortSignal.timeout(15000)) {
  if (previous && (previous.address !== address || previous.api !== api)) throw Error("Different wallet or indexer");
  const rows = new Map(previous?.rows);
  const query = new URLSearchParams({ address, limit:"500" });
  if (previous) query.set("since",previous.height);
  let hash, height;
  for (;;) {
    const res = await fetch(api+"/unshielded/"+(previous?"changes":"outputs")+"?"+query, {signal});
    if (!res.ok) throw Error("Wallet sync failed: "+res.status);
    const page = await res.json();
    if (hash && (page.hash!==hash || page.height!==height)) throw Error("Inconsistent wallet pages");
    ({ hash, height } = page);
    for (const row of page.outputs) {
      const key = row.intentHash+":"+row.outputNo;
      if (row.spentHeight === null) rows.set(key,row);
      else rows.delete(key);
    }
    if (!page.nextCursor) break;
    query.set("cursor",page.nextCursor);
  }
  const balances = new Map();
  for (const {tokenType,value} of rows.values()) balances.set(tokenType,(balances.get(tokenType)??0n)+BigInt(value));
  return { api, address, hash, height, rows, balances };
}
