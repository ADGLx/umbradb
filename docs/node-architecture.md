# UmbraDB node architecture

How an UmbraDB process reads the Midnight node and when each module callback (`on-*`) runs. The
[module guide](module-guide.md#3-callbacks-and-points) lists each point's arguments; this page is the order and the
reasons for it.

```mermaid
flowchart TD
  startdb["on-start-db<br/>after your migrations"] --> startapi["on-start-api<br/>register API routes"]
  startapi --> node(["Midnight node"])
  node -- new best block --> best["on-best-block<br/>header only, no database"]
  best --> bestfetch["on-fetch, on-parse<br/>queued, never stored"]
  bestfetch --> rollback["on-rollback<br/>queued blocks dropped"]
  node -- new finalized head --> fin["on-finalized<br/>once per head, before its heights"]
  fin --> fetch["on-fetch, on-parse<br/>each height h, or reused"]
  bestfetch -. reused at finality .-> fetch
  fetch --> starth["on-start-height<br/>only at the entry's start"]
  starth --> compute["on-compute<br/>reads h − 1, in parallel"]
  compute --> write["on-db-write<br/>one transaction"]
  write --> settle["on-settle<br/>the same transaction, then commit"]
  settle --> after["on-after-db-write<br/>reads h, after the commit"]
  after -- next height, or wait --> node
  after -. once .-> stoph["on-stop-height<br/>after the entry's stop"]
  classDef unfinalized fill:#EEEDFE,stroke:#534AB7,color:#3C3489
  classDef finalized fill:#E1F5EE,stroke:#0F6E56,color:#085041
  class best,bestfetch,rollback unfinalized
  class fin,fetch,starth,compute,write,settle,after,stoph finalized
```

Purple: best blocks, worked on early and never stored. Green: finalized heights, the only path that writes.

## At each start

Before any block, the process runs every module's migrations, then `on-start-db` (with a schema write handle) and
`on-start-api` (with the API registry), in series. Then it reads the node: it subscribes to the finalized and the new
heads and reads the finalized head. A notified finalized block whose hash differs from one already read or stored halts
the process with `finality-conflict`.

## Best blocks: worked on early, never stored

Blocks above the finalized head can still change. For each new head the node announces:

- `on-best-block` runs with its header only (height, hash, parent hash); there is no database handle.
- The block is fetched, and `on-fetch` and `on-parse` run, so its items are ready if it becomes final.
- It joins the best-block queue: at most `tipCap` blocks (600 by default), only while the finalized head is within
  `prefetchWindow` (64) of the cursor, and never above the last height the loop will process (the core's `stop`, or the
  height before an upgrade boundary). A full queue sets the `finality-stall` condition.
- When the node switches to another fork, the queued blocks above the common ancestor are dropped with one
  `on-rollback`, lowest first, and the new branch is fetched.

`on-fetch` and `on-parse` may run more than once for a height, so they keep no state that outlives the block. Nothing
of a best block reaches the database.

## Finalized heights: one transaction each

For each new finalized head, `on-finalized` runs once, before the head's heights, with a read at the cursor. Then the
loop processes every height from the cursor + 1 to the head, one at a time:

1. **`on-fetch`, `on-parse`**: the block's items. A height the prefetch prepared (up to `prefetchWindow` heights ahead,
   eight at a time, or `nodeBatchBlocks` when more; during a catch-up begun in groups of `nodeBatchBlocks`, whose calls
   the node client sends together as JSON-RPC batch frames) or a queued best block with the finalized hash goes on
   with the items it already has; a queued block with another hash is dropped (`on-rollback`) and the finalized one
   fetched.
2. **`on-start-height`**: only at the height where a module's entry starts.
3. **`on-compute`**: reads the state at h − 1, outside any transaction; modules that do not depend on one another run
   at the same time. Compute here.
4. **`on-db-write`, then `on-settle`**: one `BEGIN … COMMIT` for every module's writes. Each module's `on-db-write`
   writes the block's rows; then each `on-settle` gets the run of heights it settles, which ends at h. The engine
   chooses the runs. In this version a run is always one block. `core-digest`'s `on-settle` runs last and takes the
   block's digests from every change of the transaction. Before the `COMMIT` the cursor is checked to be h with this
   block's hash.
5. **`on-after-db-write`**: reads the committed state at h. Notify subscribers here.
6. **`on-stop-height`**: once, after the height where a module's entry stops has committed.

After a height commits, the loop goes to h + 1. Once it reaches the finalized head it waits for the next one, with no
read or transaction open.

## When something fails

A failing callback ends its point: nothing after it runs and nothing of h is stored. The process halts at h − 1
(`halted`, with the module and point in `/status`'s `reason`), and a restart processes h again. A lost node or database
connection is not a failure: it is retried with back-off (`node-retrying`, `database-retrying`).
