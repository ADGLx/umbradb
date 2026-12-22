// A display-only view of one chain stream. Never export receipts, outcomes or
// spendable data. The existing finalized observer must keep running independently.
const hash = /^0x[0-9a-f]{64}$/;
const identifier = /^0x[0-9a-f]{66}$/;
export const TTL = 30000;

export type Candidate = {hash: string; ids: string[]; outcome: string; world: boolean};
type Block = {height: number; key: string; parent: string; expires: number; matches?: Map<string, Candidate | null>};
type Event = {kind: string; height: number; hash: string; parent?: string; tx?: Candidate[]};
export function preview() {
  const queue = new Map<number, Block>();
  let floor = -1, anchor: string | undefined, closed = false;
  function close() {
    closed = true;
    queue.clear();
  }
  function receive(event: Event, now = performance.now()) {
    if (closed) return;
    const { kind, height, hash: key } = event;
    if (kind === "reset") return close();
    if (!Number.isSafeInteger(height) || height < 0 || !hash.test(key)) return close();
    if (kind === "final" || kind === "commit") {
      // Finalization is a reason to remove the hint, never to authorize an order.
      if (height < floor) return;
      if (height === floor && key !== anchor) return close();
      if (queue.has(height) && queue.get(height)!.key !== key) queue.clear();
      if (queue.has(height + 1) && queue.get(height + 1)!.parent !== key) queue.clear();
      floor = height;
      anchor = key;
      for (const h of queue.keys()) if (h <= height) queue.delete(h);
      return;
    }
    if (height <= floor) return;
    const block = queue.get(height);
    if (kind === "drop") {
      if (block?.key === key) for (const h of queue.keys()) if (h >= height) queue.delete(h);
      return;
    }
    if (kind === "best") {
      if (!event.parent || !hash.test(event.parent)) return close();
      if (height === floor + 1 && event.parent !== anchor) return close();
      if (block?.key === key) return;
      const last = [...queue.keys()].at(-1);
      // Never keep a hint across a fork, missing parent or long finality stall.
      if (queue.size >= 12 || (last !== undefined &&
          (height !== last + 1 || queue.get(last)!.key !== event.parent))) queue.clear();
      queue.set(height, { height, key, parent: event.parent, expires: now + TTL });
      return;
    }
    // on-parse also fires for historical catch-up, retries and orphan branches.
    if (kind !== "parsed" || block?.key !== key || block.matches || now >= block.expires) return;
    const matches = new Map<string, Candidate | null>();
    for (const tx of event.tx ?? []) {
      if (!hash.test(tx.hash)) continue;
      for (const id of new Set(tx.ids)) {
        if (!identifier.test(id)) continue;
        matches.set(id, !matches.has(id) && tx.outcome === "success" ? tx : null);
      }
    }
    block.matches = matches;
  }
  function display(id: string, after: number, now = performance.now(), requireWorld = true) {
    if (!identifier.test(id) || !Number.isSafeInteger(after) || after < 0) return null;
    let hint = null;
    for (const [height, block] of queue) {
      if (height <= after || now >= block.expires || !block.matches?.has(id)) continue;
      const tx = block.matches.get(id);
      if (hint || !tx || (requireWorld && !tx.world)) return null;
      hint = { label: "Seen in block · awaiting confirmation", provisional: true,
        height, blockHash: block.key, transactionHash: tx.hash, expires: block.expires };
    }
    return hint;
  }
  const worldBlocks = () => [...queue.values()].filter(b => b.matches && [...b.matches.values()].some(t => t?.world));
  return { receive, display, close, worldBlocks };
}
