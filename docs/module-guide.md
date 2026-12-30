# UmbraDB module guide

A module is the code you add to UmbraDB to index what you need from the Midnight chain: it declares its tables, reads
each finalized block, writes rows, and serves them over its own API. This guide shows one complete module first
(§2), then each part in detail. Every code block imports from the package, `umbradb`.

## 1. Overview

- **What a module is.** One `defineModule({ … })` declaration, exported from a TypeScript file: its `id` (also its
  database schema, `-` becoming `_`) and semver `version`; the items it `requires` and `provides` (below); its
  `migrations`, the SQL that creates its tables; its settings, `configSchema`; and its callbacks, `points`, each under
  the name of the point where UmbraDB calls it. The configuration file imports the module; nothing is loaded by name.
  Modules are trusted code: database roles stop a module from writing another's tables by mistake, and nothing more
  is enforced, so the rules in this guide are yours to keep ([threat model](THREAT_MODEL.md)).
- **What UmbraDB does for it.** It reads finalized blocks from a Midnight node and decodes them; calls each module's
  callbacks in requirement order; runs every module's writes for a height in one transaction with the height reached
  (the cursor), so a height is stored whole or not at all; serves each module's HTTP routes, and its topics to subscribers; checks
  that the same chain gives the same rows on every machine (§4); and stops at the first failing callback, saying why
  on its admin endpoints (§12).
- **A block's path through a module.**

  ```text
  startup     migrations ─▶ on-start-db ─▶ on-start-api
  per height  on-fetch ─▶ on-parse ─▶ on-compute ─▶ on-db-write ─▶ on-settle ══ COMMIT ══▶ on-after-db-write
                                      (reads h − 1)  (block transaction; emits)            (reads h)
  ```

  Most modules need only `on-db-write` and `on-start-api` (all thirteen: §3).
- **Items.** Modules exchange data as named items, each with one or more lifetimes: `block`, one block's data, read
  from `block.items` (`block-parsed`); `table`, tables its provider writes and others read with SQL (`blocks` is
  `core_block_commit.blocks`); `process`, a value set once per process (`db`, a read-only database). A module lists
  what it reads in `requires`, and startup refuses a configuration in which a required item has no provider at a
  height the module runs. UmbraDB's core modules provide the chain's data (§6, §9).

## 2. A first module: `stats-module`

`stats-module` stores one row per height — the block's hash, how many Midnight transactions it carried, how many
failed, and a running total — and serves the rows over HTTP, and publishes each new row to a topic. The complete module is in
[`examples/stats-module/`](../examples/stats-module/): `stats-module.ts`, its SQL in `sql.ts`, its configuration
`umbradb.config.ts`, and the scripts `run.sh` and `try.sh`. The blocks below are excerpts of those files.

### 2.1 The declaration

```ts
import { z } from "zod";
import { defineArea, defineModule, defineRoute, defineTopic, hexBytes, type ParsedTransaction, RouteError, uintText } from "umbradb";
import { insertRow, lastTotal, migrations, recentRows, rowAt } from "./sql.ts";

type Outcome = "success" | "partial" | "failure";

export const statsModule = defineModule({
  id: "stats-module", // its schema is stats_module
  version: "1.0.0",
  // The items it needs from other modules, all from UmbraDB's core: `blocks`, the core's blocks table (read for each
  // block's time); `block-parsed`, the block's parsed transactions; `tx-results`, each transaction's outcome.
  requires: ["blocks", "block-parsed", "tx-results"],
  // The items it offers other modules: its table, which another module may read by requiring
  // `stats-module-blocks`. "append-only": rows are only added, never changed.
  provides: [
    {
      name: "stats-module-blocks",
      lifetimes: ["table"],
      table: { schema: "stats_module", tables: ["blocks"], kind: "append-only" },
    },
  ],
  startsMidChain: false, // the running total needs every height from 0
  // Its settings, given by its entry in the configuration file and checked at startup. Each field has a kind:
  // "data" changes what is stored, so it is recorded and may change only from a future height; "operational" does
  // not, and may change at any restart.
  configSchema: z.object({
    // Whether system transactions count too, not only regular ones.
    countSystem: z.boolean().default(true).meta({ kind: "data" }),
    // How many rows /stats/recent returns when the request gives no ?limit= (1 to 100).
    recentLimit: z.number().int().min(1).max(100).default(10).meta({ kind: "operational" }),
  }),
  // SQL migrations: they create the module's table in its own schema, once each and in order (./sql.ts).
  migrations,
  // The topics it publishes to from on-db-write; subscribers name them `stats.<name>`.
  topics: [blocksTopic, outcomesTopic],
  // The points: where the module's code runs. The runner calls each callback at its point, at startup or for every
  // block: on-db-write inside the block's transaction, on-start-api to register routes.
  points: {/* §2.3, §2.4 */},
});
```

`block-parsed` (the block's transactions) and `tx-results` (their outcomes) are `block` items; `blocks` is the core's
blocks table, read for each block's time. `provides` lists the tables the migrations create, so that other modules can
require them. `countSystem` changes what is stored, so it is a `data` setting, changed only from a future height;
`recentLimit` does not, so it is `operational` and may change at any restart (§8).

### 2.2 Its table

The module keeps its SQL in `sql.ts`: the migrations, the statements it writes with and the queries its routes serve.

```ts
import type { BlockWriteHandle, Migration, ReadHandle } from "umbradb";

export const migrations: Migration[] = [
  {
    id: "001",
    sql: `CREATE TABLE stats_module.blocks (
        height bigint PRIMARY KEY,
        hash bytea NOT NULL,
        tx_count integer NOT NULL,
        failed_count integer NOT NULL,
        total_tx bigint NOT NULL
      )`,
  },
  { id: "002", sql: "CREATE INDEX blocks_with_transactions ON stats_module.blocks (height) WHERE tx_count > 0" },
];
```

Each migration runs once, in order. Write every name with its schema: UmbraDB sets no `search_path`. `002` shows how a
table changes later: a new migration at the end, never an edit of `001`, whose checksum is recorded (§14). Every table
has a primary key and uses the types of §4.

### 2.3 Writing each block

```ts
    async "on-db-write"(_processContext, block, writer, topics) {
      const { transactions } = block.items.get("block-parsed") as { transactions: readonly ParsedTransaction[] };
      const outcomes = block.items.get("tx-results") as readonly Outcome[]; // one per transaction, same order
      const counted = outcomes.filter(
        (_outcome, index) => transactions[index]?.kind === "regular" || block.settings.countSystem === true,
      );
      const failed = counted.filter((outcome) => outcome === "failure").length;
      const totalTx = (await lastTotal(writer)) + BigInt(counted.length);
      await insertRow(writer, {
        height: block.height,
        hash: block.hash,
        txCount: counted.length,
        failedCount: failed,
        totalTx,
      });
      // Held until the height commits, and dropped if it does not.
      topics.emit(blocksTopic, {
        height: block.height,
        hash: `0x${Buffer.from(block.hash).toString("hex")}`,
        tx_count: counted.length,
        failed_count: failed,
        total_tx: totalTx,
      });
      // The emit of a topic with a filter is the same call: the core reads the filter's field from the value.
      for (const outcome of OUTCOMES) {
        const count = counted.filter((one) => one === outcome).length;
        if (count > 0) topics.emit(outcomesTopic, { height: block.height, outcome, count });
      }
    },
```

In `sql.ts`:

```ts
const SELECT_LAST_TOTAL = "SELECT total_tx FROM stats_module.blocks ORDER BY height DESC LIMIT 1";
const INSERT_ROW =
  "INSERT INTO stats_module.blocks (height, hash, tx_count, failed_count, total_tx) VALUES ($1, $2, $3, $4, $5)";

export async function lastTotal(writer: BlockWriteHandle): Promise<bigint> {
  const [last] = await writer.query(SELECT_LAST_TOTAL);
  return (last?.total_tx as bigint | undefined) ?? 0n;
}

export async function insertRow(writer: BlockWriteHandle, row: StatsRow): Promise<void> {
  await writer.execute(INSERT_ROW, [row.height, row.hash, row.txCount, row.failedCount, row.totalTx]);
}
```

`on-db-write` runs inside the height's transaction, through its write handle `writer`: if any module fails at this
height, nothing of the height is stored, and nothing it emitted to `topics` is sent (§7). Every value comes from the block, its items, the settings and the module's own
table, never from the clock, so every machine writes the same row (§4). A `bigint` column reads back as a `bigint`.

### 2.4 Serving it

In `sql.ts`, a row joined with its block's time from the core's blocks table:

```ts
const SELECT_ROWS = `
  SELECT stats.height, stats.hash, chain.block_time, stats.tx_count, stats.failed_count, stats.total_tx
  FROM stats_module.blocks stats JOIN core_block_commit.blocks chain USING (height)`;
const SELECT_ROW_AT = `${SELECT_ROWS} WHERE stats.height = $1`;

export async function rowAt(read: ReadHandle, height: bigint): Promise<Record<string, unknown> | undefined> {
  return (await read.query(SELECT_ROW_AT, [height]))[0];
}
```

Beside the declaration, the shape of a row as the API gives it, the topic, and one route:

```ts
// A stored row as the API gives it. uintText(64) is a bigint here and digits in a string to a client, which no JSON
// reader rounds; hexBytes() is "0x" and lowercase hex.
const Block = z.strictObject({
  height: uintText(64),
  hash: hexBytes(),
  block_time: z.string(),
  tx_count: z.int(),
  failed_count: z.int(),
  total_tx: uintText(64),
});

// A row of ./sql.ts as a Block: the hash's bytes as hex, the rest as stored. The output schema checks it.
const blockOf = (row: Record<string, unknown>): z.output<typeof Block> => ({
  height: row.height as bigint,
  hash: `0x${Buffer.from(row.hash as Uint8Array).toString("hex")}`,
  block_time: row.block_time as string,
  tx_count: row.tx_count as number,
  failed_count: row.failed_count as number,
  total_tx: row.total_tx as bigint,
});

// The area the routes and topics are served in: their paths start /stats and their ids stats.<name>, whichever
// module serves them.
const STATS_AREA = defineArea({ name: "stats", description: "Transaction counts by block." });

// The topic: each new row, sent to subscribers once its height commits. block_time is left out: it lives in the core's
// blocks table, and on-db-write emits what it already has rather than reading the row back.
const blocksTopic = defineTopic(STATS_AREA, "blocks", Block.omit({ block_time: true }));

// A topic with a filter: how many of a block's transactions had each outcome, one message per outcome. The filter names
// a field of the message and takes its type, so a subscriber gives the outcomes it follows and gets only their
// messages. indexBy is the field the core looks subscriptions up by.
const OUTCOMES = ["success", "partial", "failure"] as const;
const outcomesTopic = defineTopic(STATS_AREA, "outcomes", z.strictObject({ height: uintText(64), outcome: z.enum(OUTCOMES), count: z.int() }), {
  filter: { outcome: { optional: true } },
  indexBy: "outcome",
});

const noRow = () => new RouteError("not-found", "no-row", "no row at that height");

const getBlock = defineRoute({
  area: STATS_AREA,
  name: "getBlock",
  description: "The row of one height.",
  input: z.object({ height: uintText(64) }), // the path's :height, read as a bigint
  output: Block,
  http: { method: "GET", path: "/blocks/:height" },
  async handle({ height }, { read, height: committed }) {
    const row = height > committed ? undefined : await rowAt(read, height); // nothing is stored above the committed height
    if (row === undefined) throw noRow();
    return blockOf(row);
  },
});
```

In `points`:

```ts
    async "on-start-api"(processContext, api) {
      const recentLimit = Number(processContext.revisions.at(-1)?.settings.recentLimit ?? 10);

      api.route(getLatest);
      api.route(getBlock);
      api.route(listRecent(recentLimit));
    },
```

A route is an operation: an area and a name, a schema of its input and of its output, and a handler. It names no
transport; `http` only says where HTTP serves it, under its area's `/stats`, so `getBlock` is
`GET /stats/blocks/:height`, known as `stats.getBlock` (§7). The area, not the module's id, names what clients see, so
the route could move to another module without a client noticing. UmbraDB checks the input before the handler runs and the output before it is sent, reads each answer at one
committed height, adds the headers `X-Umbra-View`, `X-Umbra-Height` and `X-Umbra-Hash` (what the read saw), and answers
503 before the first height commits. Routes are registered in `on-start-api`, and only there. A topic is declared in
`topics` and emitted to from `on-db-write` (§2.3); its schema writes each message as a route's output schema writes an
answer (§7). `outcomesTopic` declares a filter, so a subscriber may give the outcomes it follows; its emit is the call
any topic has (§7). The example file has two more routes: `getLatest` (`/stats/latest`), and `listRecent`
(`/stats/recent`, which uses `recentLimit` and lists only blocks with transactions).

### 2.5 The configuration file

```ts
import { CORE_BLOCK_PARSED, CORE_CHAIN_EVENTS, CORE_TX_RESULTS, coreEntry, defineConfig } from "umbradb";
import { statsModule } from "./stats-module.ts";

export const modules = [statsModule];

export default defineConfig({
  entries: [
    coreEntry({
      start: 0,
      config: {
        network: "preview",
        node: process.env.STATS_NODE ?? "wss://rpc.preview.midnight.network",
        database: { kind: "pglite", path: "data/preview" },
        listen: {
          api: process.env.STATS_API ?? "127.0.0.1:18080",
          admin: process.env.STATS_ADMIN ?? "127.0.0.1:18081",
        },
        developmentOptIn: true, // PGlite is a development database
      },
    }),
    CORE_CHAIN_EVENTS.entry({ start: 0, config: {} }),
    CORE_BLOCK_PARSED.entry({ start: 0, config: {} }),
    CORE_TX_RESULTS.entry({ start: 0, config: {} }),
    statsModule.entry({ start: 0, config: { countSystem: true, recentLimit: 5 } }),
  ],
});
```

`modules` puts the module in the build; an entry runs it from a height (`start`) with its settings. The `core` entry
names the network, the node, the database and where the API and the admin endpoints listen; the environment variables
let you point the example at another node or other addresses. The database is given as parts: `{ kind: "pglite",
path }` here, a directory created at the first run; in production `{ kind: "postgres", host, port, user, password,
name, ssl }`, of which only `password` is secret (the [operator guide](operator-guide.md#the-database) lists the parts).
`block-parsed` and `tx-results` come from core modules that are off unless they have an entry, and both need
`core-chain-events`; the `blocks` table is always there.

### 2.6 Running and calling it

From the repository, after `npm ci && npm run build` at its root:

```sh
cd examples/stats-module
./run.sh check     # umbradb config check umbradb.config.ts: checks the file without starting anything
./run.sh           # umbradb run: syncs preview from genesis; Ctrl-C stops it
# from a second terminal (./try.sh sends these and more):
curl -i http://127.0.0.1:18080/stats/latest   # X-Umbra-Height and X-Umbra-Hash, then the row as JSON
curl http://127.0.0.1:18081/status                   # state, cursor, node head, lag, modules
```

In a project that installed the package (the README's quick start), the same commands are `npx umbradb config check
umbradb.config.ts` and `npx umbradb run`. For the topic, a WebSocket client connects to `ws://127.0.0.1:18080` and
exchanges JSON messages (`./try.sh subscribe` does). The acknowledgement gives the committed height; the next frame is
the one after it, and every height after that gets a frame, empty or not:

```text
→ {"type":"subscribe","topics":["stats.blocks"]}
← {"type":"subscribed","topics":["stats.blocks"],"height":"1233"}
← {"type":"height","height":"1234","hash":"0x…","messages":[{"topic":"stats.blocks","value":{"height":"1234","tx_count":2,…}}]}
```

For the topic with a filter, `topics` is an object from the topic's id to the filter. This subscriber follows the
failed transactions: a height with none sends it an empty frame, and the messages of the other outcomes go only to
the subscribers whose filter they pass.

```text
→ {"type":"subscribe","topics":{"stats.outcomes":{"outcome":["failure"]}}}
← {"type":"subscribed","topics":["stats.outcomes"],"height":"1233"}
← {"type":"height","height":"1234","hash":"0x…","messages":[{"topic":"stats.outcomes","value":{"height":"1234","outcome":"failure","count":1}}]}
← {"type":"height","height":"1235","hash":"0x…","messages":[]}
```

Next: types §4, chain data §6 and §9, routes §7, settings §8, ready-made tables §10, changes §14–15.

## 3. Callbacks and points

| Point | When | Gets | Runs |
|---|---|---|---|
| `on-start-db` | each start, after your migrations | schema write handle | in series |
| `on-start-api` | each start | the API registry | in series |
| `on-best-block` | the node announced a new best block | its header | in series |
| `on-fetch` | a block is read | item sink | in waves |
| `on-parse` | after the items it requires are put | item sink | in waves |
| `on-rollback` | queued best blocks were dropped | their headers | in series |
| `on-finalized` | a new finalized head, before its heights | read at the cursor | in series |
| `on-start-height` | your entry's start height | read at h − 1 | in series |
| `on-compute` | before the block transaction opens | read at h − 1, item sink | in waves |
| `on-db-write` | inside the block transaction | block write handle, topic sink | in series |
| `on-settle` | inside the block transaction, after every `on-db-write` | block write handle | in series |
| `on-after-db-write` | after the commit; no `block` items | read at h | in series |
| `on-stop-height` | after your entry's stop height committed | read at h | in series |

- **Arguments.** Every callback gets the process context `processContext` first (§8, §13). The block points get `block`:
  `height`, `hash`, `parentHash`, `items`, `settings` (your revision's at this height), `active(moduleId)` and
  `refetch` (below). `on-settle` gets `run` instead (below).
- **Which point for which job.** Compute in `on-compute`: it reads the state before the block, and modules there run in
  parallel. Write a block's rows in `on-db-write`, inside the block's transaction, and emit
  to your topics there: they are sent once the height commits (§7). Set up in `on-start-db`; register routes in `on-start-api`.
- **Read the block before again: `block.refetch`.** When it is true, read the block before from the database and drop
  what you kept of it in memory. It is false exactly when the block before was committed by this process in the same
  run of processing (its `COMMIT` answered, no failure, retry or restart since) and the writer still has the database
  session that committed it when your callback's context is made (at `on-compute` and `on-after-db-write` once its
  read is open). That session holds the writer lock, so no other writer can have changed a row since (but your own
  API requests may have written your `deterministic: false` tables, §7), and what your module kept in memory while it
  processed that block is what the database holds: you may use that memory instead of reading the block before. It
  is true at the first height after a start or a retry, for a height processed again after a failure (§12), for the height after one whose `COMMIT` lost
  its answer, at the re-delivery after a restart, from the first context made after the writer's session was replaced
  to the end of that block (on PostgreSQL, a connection lost while idle is replaced by the next transaction's, and
  another writer may have held the lock in between, also during the block's own callbacks or after its `COMMIT`; on
  PGlite the session lasts as long as the process), and always at `on-fetch` and `on-parse`, which may run before the
  block before committed. If the writer's session is replaced after some of your callbacks were told false, the block
  is not written on the new session: that attempt fails as a lost connection does (retryable), and the block is made
  again with `refetch` true. It may be true at any block.
- **`on-settle`.** `"on-settle"(processContext, run, writer)` gets `run`, `{ first, last }`: heights, `bigint`s as
  `block.height` is, both included, `first <= last`. UmbraDB calls it inside the transaction that holds the run's last
  block, after every module's `on-db-write` of that block and before the `COMMIT`, in `on-db-write`'s order. `writer`
  is that transaction's block write handle, as `on-db-write` gets. The engine chooses the runs. In this version a run
  is always one block. Runs follow one another (each `first` is the last run's `last + 1n`), so every height is in
  exactly one; accept a run of any length. A failure is one of `on-db-write`: nothing of the run is stored, and
  processing halts or retries; the heights are then processed again, and `on-settle` is called again for them. Use it
  for work over what a run of blocks wrote that costs less once per run than once per block. A module's tables must
  not depend on where the runs were cut: `on-settle` of a..c leaves what `on-settle` of a..b and then of b + 1..c
  leave. UmbraDB's `core-digest` declares it too, last: a block's digests and checkpoint take what every `on-settle`
  wrote. Here `stats_module.failures` holds one row, the failures counted up to `height`:

  ```ts
      async "on-settle"(_processContext, run, writer) {
        await writer.execute(
          `UPDATE stats_module.failures SET height = $2::bigint, failed_total = failed_total + (SELECT
             coalesce(sum(failed_count), 0) FROM stats_module.blocks WHERE height BETWEEN $1::bigint AND $2::bigint)`,
          [run.first, run.last], // bigints, sent as digits
        );
      },
  ```
- **Order between modules.** A module's callback runs after those of the modules it requires, directly or through
  others. "In waves" means modules that do not depend on one another run at the same time. A failing callback ends the
  point: nothing after it runs.
- **Best blocks and rollbacks** (rarely needed). `on-best-block` and `on-rollback` get headers only (height, hash,
  parent hash) and no database handle; `on-rollback` names the dropped blocks, lowest first. `on-fetch` and `on-parse`
  also run for heights fetched ahead and for best blocks, maybe more than once: keep in them no state that outlives the
  block. Nothing of a best block is stored.

## 4. Deterministic PostgreSQL

Every machine fed the same chain must hold the same rows. UmbraDB hashes each module's tables and the rows each block
changes to show that they do, and refuses at startup a table that could break it.

### 4.1 Column types

| For | Type | As a key | Reads back as |
|---|---|---|---|
| integers | `smallint`, `integer` / `bigint` | yes | `number` / `bigint` |
| integers wider than 64 bits | `numeric`, `numeric(p)`: no fraction | no | decimal text |
| bytes: hashes, addresses | `bytea` | yes, by bytes | `Uint8Array` |
| text | `text`, `varchar(n)` | yes, by bytes | `string` |
| flags | `boolean` | yes | `boolean` |
| ids | `uuid` (no `gen_random_uuid()` default) | yes, by bytes | lowercase text |
| times | `timestamptz`, written with `Z` | yes, by time | RFC 3339 text in UTC, `2025-05-21T14:30:00Z` |
| structured data | `jsonb`: numbers are integers | no | the JSON value; integers beyond 2^53 as `bigint` |
| lists | arrays of the types above | no | arrays |

Refused, with what to use instead: `real` and `double precision` (integers in fixed units); `numeric(p,s)` with a
fraction (`numeric(p)` in smallest units); `timestamp` and `date` (`timestamptz`); `time`, `timetz` and `interval`
(`bigint` microseconds); `json` (`jsonb`); `char(n)` (`text`); `money` (`bigint`); enums, domains and composite types
(their base type; `text` with a `CHECK` for an enum); any other type. Appendix A.3 says why for each.

A block's own time is `core_block_commit.blocks.block_time` (require `blocks`): read it there rather than keep a copy.
Write time literals with an offset (`'2025-05-21T14:30:00Z'`), or pass them as parameters.

### 4.2 Rules

- **Tables.** Every table has a primary key, created in the migration that creates the table. No `serial` or identity
  column, no sequence, no unlogged table, no default that is not immutable (`now()`, `random()`). A migration that
  breaks a rule rolls back, and startup refuses with the rule's code (`no-primary-key`, `unsupported-column-type`, …),
  naming the table, the column and what to use instead.
- **Integers only.** UmbraDB adds to each `jsonb` and `numeric` column a `CHECK` named `umbradb_integers_<column>`: a
  write of a fraction fails the block. Store amounts in smallest units.
- **`TRUNCATE` only in a migration**; in a block it fails with `truncate-not-allowed`. Delete rows with `DELETE`.
- **Values come from the chain.** What a callback writes may depend only on the block, its items, the module's settings
  and stored rows: never on the clock, `random()`, a `db.read` (§5), a network call or a value kept from elsewhere.

### 4.3 Data that is not a function of the chain: `deterministic: false`

Some data is not a function of the chain by nature: the time a request arrived, a cache, an operator's notes. It goes
in the tables of an item declared `deterministic: false`:

```ts
table: { schema: "keys", tables: ["requests"], kind: "append-only", deterministic: false },
```

- **What it skips.** The rules of §4.1 and §4.2 do not apply to the tables the item lists, and the digests skip it:
  the contents hash records its schema and name only, and `TRUNCATE` is not refused on it. The flag is per item, so
  every other table of the module is still checked.
- **What it keeps.** Your role and schema, your migrations, and backups, which carry its rows.
- **Who writes it.** Your points, as any table, and your API handlers with `queueWrite` (§7), which can write no other.
- **Nothing deterministic may be computed from such a table.** Read it to answer API requests or for work outside the
  points. Data derived from a `db.read` belongs only in such a table too. A table that would hold both kinds of data:
  split it in two, one table in an item with the flag and one in an item without it.
- **Shared items** (§13): every provider of a shared item declares the same flag, else startup refuses with
  `shared-item-migrations-differ`.

### 4.4 The ledger's node tables

`core-ledger-state` keeps the ledger's nodes in `core_ledger_state.nodes`, each with the child list the ledger last
wrote for it, and in `ref_counts` and `unreferenced` the counts and the queue that decide which nodes a block deletes.
The ledger can write one node two ways, a small child embedded in it or referenced by key, depending on what its worker
held; so two machines fed the same chain hold the same nodes there, but not always in the same bytes, nor with the same
counts and queue (after a restart, for one).

- **When they are written.** `core-ledger-state` writes `root_counts` and its `states` row at its `on-db-write`, and
  `nodes`, `ref_counts` and `unreferenced` at its `on-settle`, once the run's last block wrote its rows and before the
  `COMMIT`. A callback that runs before that settle in the block's transaction (any `on-db-write`) reads these three
  tables as they were after the block before the run.
- **Not part of the determinism contract.** The bytes of `nodes`, `ref_counts` and `unreferenced` are not: the
  contents hash takes `nodes` by the nodes it holds (the keys of its rows and of every node embedded in them) and checks
  the other two against it, and no block digests them.
- **Copy nothing of them.** Store nothing taken from these tables — a child list, a count of their rows, a count — and
  compute nothing deterministic from them: your rows would then depend on more than
  the chain, as rows taken from a `deterministic: false` table (§4.3) would. Read ledger state through ledger tasks
  (the declaration's `ledgerTasks`: functions the ledger worker runs on each block's parsed transactions, given the
  state before the block when one declares `needsState`) and through `core-ledger-state`'s items (§9). Your role can
  read these tables, and nothing more is enforced: the rule is yours to keep.

## 5. Reading and writing tables

- **The handles.** `on-db-write` and `on-settle` get the block write handle, `on-start-db` a schema write handle:
  `query(sql, params)` returns rows, `execute(sql, params)` the number of rows changed. They see their transaction's
  writes; the block's handle also sees what earlier callbacks of the block wrote. The other points get a read handle
  (`query` only) at the height §3 gives; `read.height` says which. One statement per call; await each before you
  return. Inside a callback, use the handle it is given: the handles of the points are never cut off by a timeout.
- **Keep no handle.** A handle closes when the callback it was given to returns or throws: one kept and used later
  fails with `handle-closed`, naming that callback's point, and halts processing, even if your code catches the error.
- **Parameters** are sent as text: numbers and `bigint`s as digits, a `Uint8Array` as `bytea`, a plain object as JSON.
  Cast where the statement does not give the type (`$1::bigint`).
- **Your schema and names.** Your schema is your id with `-` replaced by `_`. Write every name with its schema, in
  migrations and callbacks: UmbraDB sets no `search_path`, so `CREATE TABLE events (…)` fails with "permission denied
  for schema public". You read every module's tables and write only your own. Do not change the role or a session
  setting (`SET TimeZone`): sessions are pinned to UTC, and the result mapping depends on it.
- **Reading outside the points: `db.read`.** Use `db.read` for work outside the points: a timer, a background job, a
  check at startup. Require the `process` item `db`:

  ```ts
  import type { ReadHandle } from "umbradb";

  type ReadOnlyDatabase = {
    read<T>(body: (read: ReadHandle) => Promise<T>, options?: { timeoutMs?: number }): Promise<T>;
  };
  const db = p.items.get("db") as ReadOnlyDatabase;
  const rows = await db.read((read) => read.query("SELECT count(*) AS n FROM stats_module.blocks"), {
    timeoutMs: 5_000,
  });
  ```

  It reads the latest committed height (`read.height`, `null` before the first commit). `db.read(body)` is not
  bounded; `db.read(body, { timeoutMs })` ends a statement, or the read left idle, after `timeoutMs` on PostgreSQL with
  `query-timeout`. PGlite enforces neither timeout. Never call `db.read` inside a callback that has a handle, or from an
  API handler: on PGlite it fails at once (`database-error`, `reason: nested-call`), and on PostgreSQL it reads the
  state before the block, without any of the block's writes. Store nothing derived from it outside tables declared
  `deterministic: false` (§4.3). Keep reads short: on PGlite a read holds the database's one queue, and the next block
  waits.

## 6. Blocks, events and transactions

| Item | Provider | Lifetime | From | Holds |
|---|---|---|---|---|
| `block-header` | `core-block-fetch` | block | `on-fetch` | height, hashes, roots, `specVersion`, `timestampMs` |
| `block-body` | `core-block-fetch` | block | `on-fetch` | the extrinsics; an unsigned one's call decoded |
| `runtime-metadata` | `core-block-fetch` | block | `on-fetch` | the runtime's `spec_version` and metadata bytes |
| `ledger-version` | `core-block-fetch` | block | `on-fetch` | the block's ledger version (`v8`, `v9-rc3`, `v9-rc5`, `v9`) |
| `blocks` | `core-block-commit` | table | any read | `core_block_commit.blocks`: hash, `block_time`; `core_block_commit.runtimes`: versions where they change |
| `chain-events` | `core-chain-events` | both | `on-fetch` | `System::Events`; the `core_chain_events` tables (below) |
| `block-parsed` | `core-block-parsed` | both | `on-parse` | transactions, outcomes; `core_block_parsed.transactions` |
| `tx-results` | `core-tx-results` | block | `on-parse` | one outcome each, `block-parsed`'s; no table of its own |
| `tx-identifiers` | `core-tx-identifiers` | table | any read | `core_tx_identifiers.identifiers`: each transaction's identifiers |
| `digest-tables` | `core-digest` | table | any read | each table's digest per height; `core_digest.tables` |

- **Enabling the core modules.** `core-block-fetch`, `core-block-commit` and `core-digest` always run. The others run
  only where the configuration has an entry for them (`CORE_CHAIN_EVENTS.entry({ start, config: {} })`), together with
  what they require: `core-block-parsed` needs `core-chain-events`, and `core-tx-results` needs `core-block-parsed`. A
  module that requires an
  item where its provider does not run is refused at startup (`item-no-provider`, `item-not-available`).
- **`blocks`** is two tables. `core_block_commit.blocks` has one row per stored block: its `hash` (unique) and
  `block_time`. `core_block_commit.runtimes` has a row at the first stored height and at each height where the
  runtime's `spec_version` or the `ledger_version` the block was applied with changes, not one per block: a height's
  versions are the last row at or below it (`WHERE height <= $1 ORDER BY height DESC LIMIT 1`).
- **An event** has `index`, `phase` (`initialization`, `apply-extrinsic` or `finalization`), `phaseIndex` (under
  `apply-extrinsic`, the extrinsic's index as the chain stamped it; else null), `pallet`, `name`, `fields` and
  `topics`. Fields are decoded with the runtime that wrote them: integers up to 32 bits as numbers, wider ones as
  `bigint`, byte strings as `Uint8Array`, a struct as an object, an enum as its variant's name or
  `{ <variant>: <fields> }`.
- **The event tables.** An event with exactly the shape the protocol defines (every field present with its type, no
  other field, no topic, its usual phase) is a row of its typed table in `core_chain_events`: `extrinsics`
  (`System::ExtrinsicSuccess` and `ExtrinsicFailed`), `contract_actions`, `system_transactions`, `cnight_transactions`,
  `cnight_observations`, `authority_sets` and `sessions`. `Midnight::TxApplied` and `TxPartialSuccess` of that shape are
  not stored as events (each transaction's outcome and placing event are on its `core_block_parsed.transactions` row),
  nor is `Midnight::UnshieldedTokens` (with `core-unshielded`, `core_unshielded.outputs` holds each output it reports,
  §9; without it none is stored). Every other event, of a name no table takes or of another shape, is a row of
  `other_events` with its phase, pallet, name, topics and fields as JSON (wide integers as text, bytes as `0x` hex), so
  a runtime upgrade never stops storage. A reader of an event reads its typed table and `other_events`. The modules that
  read event fields, `core-block-parsed` and `core-ledger-state`, take only the exact shape, and halt the block on any
  other with `chain-event-shape` (its details: `height`, `eventIndex` and `event` as `Pallet::Name`).
- **`block-parsed`** is `{ ledger, transactions }`, in the order the ledger applied them; each transaction (the
  package's `ParsedTransaction` type) has `index`, `hash`, `kind` (`regular` or `system`), `size`, `bytes`,
  `segments` (each one's calls and deploys), `unshielded` (its unshielded changes, §9) and `identifiers` (the
  ledger's `Transaction.identifiers()` as bytes, `[]` for a system transaction, or `{ unread }`), where the chain put it
  (`phase`, `phaseIndex`, `eventIndex`: null at block 0) and its `outcome`. Use these; do not parse the bytes again.
- **`tx-identifiers`**: `core-tx-identifiers` (needs `core-block-parsed`; any start height) stores one row of
  `core_tx_identifiers.identifiers` per identifier: `height`, `tx_index`, `seq` (its place in the ledger's list) and
  `identifier`, indexed by `identifier` (not unique: a transaction merged with another keeps its identifiers). It
  refuses a block whose identifiers the adapter did not read.
- **`tx-results`** is `success`, `partial` or `failure` per transaction, `block-parsed`'s outcomes in its order; which
  segment failed is in `segment-results` (§9). A block whose events do not account for its transactions halts
  processing.
- **Lifetimes.** "both" is `block` and `table`. A `block` item is in `block.items` from the point in "From" through
  `on-db-write`; `on-after-db-write` gets none.

## 7. The module API

- **Areas.** What a consumer sees of the module API is named by area, never by module: a route is served at
  `/<area><path>` and known as `<area>.<name>`, and a topic is known as `<area>.<name>`. Several modules may serve one
  area, so a route can move from one module to another without a client noticing. The standard areas are exported by
  `umbradb` and owned by no module: `CHAIN_AREA` (`chain`), `CONTRACTS_AREA`, `UNSHIELDED_AREA`, `SHIELDED_AREA`,
  `DUST_AREA`, `TOKEN_METADATA_AREA` (`token-metadata`), `HOLDINGS_AREA` and `EVM_RPC_AREA` (`evm-rpc`), each with
  its description (`src/modules/areas.ts`). To add to one, import it; for a new part of the API, define your own with
  `defineArea({ name, description? })`, a name of lowercase words joined by hyphens. The API's documentation groups
  routes by area, with its description. Areas are matched by name: two descriptions of one name refuse startup with
  `conflicting-api-area`, so a module that extends an area imports it, or leaves the description out. Paths carry no
  version.
- **Routes** (the way to write an API). A route is one operation: an area and a name, a [zod](https://zod.dev) schema
  of its input and one of its output, an HTTP hint, and a handler between them. Declare it with `defineRoute` and
  register it from `on-start-api` with `api.route(route)`; UmbraDB serves it over HTTP under `/<area>`, and over any
  transport it adds later without a change to your module.

  ```ts
  import { z } from "zod";
  import { defineArea, defineRoute, RouteError } from "umbradb";

  const COUNTS_AREA = defineArea({ name: "counts", description: "Row counts by height." });

  const getCount = defineRoute({
    area: COUNTS_AREA,
    name: "getCount",
    input: z.object({ height: z.int().min(0) }),
    output: z.strictObject({ height: z.int(), rows: z.int() }),
    http: { method: "GET", path: "/:height" }, // served as GET /counts/:height
    async handle({ height }, { read }) {
      const [row] = await read.query("SELECT rows FROM my_module.counts WHERE height = $1", [BigInt(height)]);
      if (row === undefined) throw new RouteError("not-found", "no-row", "no row at that height");
      return { height, rows: Number(row.rows) };
    },
  });
  // in points: async "on-start-api"(_processContext, api) { api.route(getCount); }
  ```

  - **Name:** lowerCamelCase, unique in its area. `<area>.<name>` identifies the route on every transport (the
    OpenAPI `operationId`); your module's id is no part of it. Two modules that register one route id, or one method
    and path, refuse startup with `duplicate-api-route`.
  - **Schemas:** write the types your handler works with (`z.int()`, `z.boolean()`), not how HTTP writes them. What
    travels must be JSON (what `z.toJSONSchema` can write), so a bare `z.bigint()` or `z.date()` is refused at startup.
  - **Integers beyond 2^53:** `bigintText()` (an integer of at most 78 digits: 10^78 is above 2^256) and
    `uintText(bits)` (0 to 2^bits − 1: `uintText(64)`, `uintText(128)`, `uintText(256)`). Your handler takes and
    returns a `bigint`. A client sends digits in a string or a JSON number, and always receives digits in a string,
    which no JSON reader rounds. They work in an input, an output and a page cursor. Give one a default on the wire
    side, `bigintText().prefault("0")`.
  - **Numbers are read exactly.** An integer in a request is exact however it is written (`5`, `5.0`, `5e3`,
    `18446744073709551616`). A number that is no integer but would be read as one (`1.0000000000000001`) is refused,
    never rounded.
  - **Bytes** (a hash, an address, a key): `hexBytes()`, `0x` and lowercase hex, two digits a byte. It is text on
    both sides, to your handler as to a client, since such a value is compared and looked up, not computed with. A
    `bytea` column reads back as bytes, so write it as hex in your answer:
    `` `0x${Buffer.from(row.hash as Uint8Array).toString("hex")}` ``.
  - **Input:** it is checked against `input` before your handler runs, and your handler gets what the schema parsed
    (defaults filled, transforms applied). A name `input` does not declare is refused at the top level; write nested
    objects with `z.strictObject` to refuse it there too. A refused input is answered 400 `invalid-request`, naming
    paths and rules but never the values sent. A message you write yourself (`{ error: "…" }` on a schema) is sent
    as written, so keep the input out of it.
  - **Output:** your answer is written with `output` (`z.encode`), which checks it, so a field it does not declare is
    left out (refused, with `z.strictObject`). An answer it refuses is a bug: 500 `internal-error`, logged, never
    sent. So is one JSON has no value for: return `null`, not `undefined`, where there is nothing. A transform reads
    one way only, so an output takes none.
  - **Handler:** `handle(input, { read, height, hash, range })`. Every answer is read at one committed height, `height`, whose
    block hash is `hash` (`0x` hex text). Before the first block commits, the route answers 503 `no-committed-height` without calling
    you. `range` holds the operator's bounds on an answer that covers a range of heights (below).
  - **A route that answers a range of heights** (blocks from one height to another, a part of each) takes both of its
    bounds from its context and holds no number of its own for either: `range.heights`, the most heights one answer
    covers (the core entry's `apiRangeHeights`, 1,000 by default), and `range.bytes`, the size after which the answer
    stops (`apiRangeBytes`, 16 MiB by default, never below 64 KiB). It covers at most `range.heights` heights from the
    first one asked, writes them in height order, and stops after the height with which the UTF-8 length of what it
    wrote reaches `range.bytes`, always giving at least one. It tells the client where to continue (the height after
    the last one given). A route never adds a limit, queue or retry rule of its own: the operator sets the bounds, for
    every such route at once.
  - **A route that answers a list gives 10 items when the request does not say how many**, the same on every route:
    use `DEFAULT_LIST_LIMIT`, exported by `umbradb`, and no number of your own. The request asks for more with `limit`,
    up to a maximum the route declares, and the answer says where to continue (`nextCursor`, below). On a range of
    heights, the default applies when the request leaves the last height out:
    `Math.min(DEFAULT_LIST_LIMIT, range.heights)`.
  - **Documentation:** with the core setting `apiDocs: "spec"`, `GET /openapi.json` on the module API is an
    OpenAPI 3.1 document of every route, and `GET /asyncapi.json` an AsyncAPI 3.0 document of every topic, built from
    your schemas; `"ui"` also serves Swagger UI at `/docs` and AsyncAPI's renderer at `/docs/events`.
    `description` becomes the operation's summary, and `.describe("…")` or `.meta({ examples })` on a field shows up
    beside it. Raw `api.http` handlers are left out, and no module may register the paths the setting serves.
  - **Errors:** throw `new RouteError(kind, code, message)` to refuse a request. `kind` says what went wrong in terms
    every transport has; `code` is your own, for a client to match. It is answered `{ "error": { "code", "message" } }`.

    | `kind` | For | HTTP |
    |---|---|---|
    | `invalid-argument` | an input that is wrong whatever the chain holds | 400 |
    | `not-found` | what the input names does not exist at the height read | 404 |
    | `out-of-range` | an input past what exists (a height above the committed one) | 400 |
    | `failed-precondition` | a request the module's state cannot answer | 400 |
    | `resource-exhausted` | a request for more than the route gives at once | 429 |
    | `unimplemented` | an input the route does not handle | 501 |
    | `unavailable` | a request the route cannot answer now and may later | 503 |

    When HTTP needs another answer than the kind's (a 410, a 409 with `Retry-After`, a body of your own), give the
    error an HTTP hint, as a route has `http`:
    `new RouteError("out-of-range", "height-gone", message, { http: { status: 410, headers?, body? } })`. HTTP answers
    with `status` (400 to 599) in place of the kind's, adds `headers` (`{ "Retry-After": "2" }`; not one UmbraDB or
    Node.js writes itself, such as `Content-Type`, `ETag`, `Date`, `Keep-Alive` or `X-Umbra-…`, nor one that changes
    how the answer is carried, `Content-Encoding`, `TE`, `Trailer` or `Upgrade`, nor `__proto__`: each is refused when
    the error is made) and sends `body`, a JSON value, in place of `{ "error": … }`; without `body`, the envelope with
    the hint's status. Every other transport still writes the kind. Keep the input out of the body, as out of a
    message.

  - **`http`** (required) says how HTTP serves the route: `GET` or `POST`, and a path under `/<area>`.
    - A `GET`'s input is its parameters, the query's and the path's (`:name`; the path's win). They arrive as text,
      and UmbraDB reads each as the type its schema asks for: `?limit=5` is the number 5 for `z.int()`, and stays
      `"5"` for `z.string()`. Where the schema takes text or a number (`"all"` or a count), the text wins if the
      schema takes it. So a `GET`'s input is an object of text, numbers and booleans, and each path parameter
      is one of its fields; a route whose input holds a list or an object is a `POST`.
    - A `POST`'s input is its JSON body. Its path takes no parameter, and a query parameter sent with it is refused.
  - **Answers** of your route (its output, a `RouteError`, a refused input) are ASCII-escaped JSON with the
    chain-data headers (`X-Umbra-View`, `X-Umbra-Height`, `X-Umbra-Hash`) and headers that keep a browser from running
    them. UmbraDB's own errors (404, 405, a body that is not JSON, 500, 504) carry neither.

- **Binary routes**, for a file's bytes. `defineBinaryRoute({ area, name, input, http, contentType?, gzip?, json?, maxAnswerBytes?, handle })` is a route whose handler
  returns a `BinaryFile`, registered with `api.binaryRoute(route)`. It is always a `GET`, and its area, name, input,
  errors and height are a route's.

  ```ts
  import { binaryData, defineArea, defineBinaryRoute, RouteError } from "umbradb";

  const BLOBS_AREA = defineArea({ name: "blobs" });

  const getBlob = defineBinaryRoute({
    area: BLOBS_AREA,
    name: "getBlob",
    input: z.object({ id: z.string() }),
    http: { method: "GET", path: "/:id" }, // served as GET /blobs/:id
    async handle({ id }, { read }) {
      const [row] = await read.query("SELECT body, hash FROM my_module.blobs WHERE id = $1", [id]);
      if (row === undefined) throw new RouteError("not-found", "no-blob", "no blob with that id");
      return binaryData(row.body as Uint8Array, "application/octet-stream", Buffer.from(row.hash as Uint8Array).toString("hex"));
    },
  });
  ```

  - **`BinaryFile`** is `{ contentType, size, etag?, headers?, encoding?, read(start, end) }`. UmbraDB calls `read` only
    for the bytes a request asks for (`end` exclusive), during the request, so a large file can be read a part at a
    time. `binaryData(bytes, contentType, etag?)` wraps bytes you already hold.
  - **`headers`** (optional) are added to every answer the file is given with, a 304 included: names and text values
    HTTP carries, none that UmbraDB writes itself. What the file is about goes here, since it has no JSON to be in.
  - **Compressed answers.** With `gzip: true` on the route, your handler's context has `gzip`: true when the client's
    `Accept-Encoding` takes it and the request is for the whole file. Then you may give the file gzip-compressed, with
    `encoding: "gzip"` and the `etag` of the plain bytes. UmbraDB compresses nothing itself: keep what you compress, and
    do it with zlib's asynchronous functions. It adds `Content-Encoding`, `Vary: Accept-Encoding` and `-gzip` to the
    `ETag`; a request that names either form's `ETag` in `If-None-Match` is answered 304. Ranges and `If-Match` are
    always about the plain bytes, for which `gzip` is false.

    ```ts
    async handle({ id }, { read, gzip }) {
      const file = await fileOf(read, id); // its bytes, and the same bytes compressed when they were stored
      return { ...binaryData(gzip ? file.gzipped : file.bytes, "image/svg+xml", file.hash), ...(gzip ? { encoding: "gzip" as const } : {}) };
    }
    ```

  - **`json`** (optional), a zod schema, lets one path answer bytes and JSON: a handler that returns `{ json: value }`,
    usually for an input such as `format=json`, is answered as a route with that `output` would be. The documentation
    shows both.
  - **Ranges.** A client asks for part of the file with the `Range` header or the `range` parameter, not both, in the
    header's form: `0-499`, `500-`, `-500` (the last 500 bytes). One range is answered 206 with `Content-Range`;
    several are answered whole; one past the end is 416 `range-not-satisfiable`.
  - **`contentType`** (optional) is the media type the route's files have (`image/png`), shown in the API's
    documentation; without it the documentation says any type. It describes the route and is not checked: each answer
    is sent with its `BinaryFile`'s own `contentType`.
  - **`maxAnswerBytes`** (1 MiB by default) caps one answer. A range of more is answered 206 with its first
    `maxAnswerBytes` bytes, its `Content-Range` naming them, and the client reads on from the byte after the last. The
    whole file over the limit, asked without a range (or with several), is refused 429 `answer-too-large`.
  - **`etag`** is sent as the `ETag`: give one that changes whenever the bytes do (a content hash). UmbraDB answers the
    preconditions with it, as RFC 9110 orders them:
    - a request whose `If-Match` header or `ifMatch` parameter does not name it is refused 412
      `precondition-failed`, so a client reading in ranges never mixes two versions. The parameter takes the header's
      form (`*`, `"9f2c…", "41ab…"`) or one tag bare (`9f2c…`; quote a tag that holds a comma);
    - a request whose `If-None-Match` names it (compared weakly) is answered 304 with no body;
    - a range sent with an `If-Range` that is not it is ignored: the whole file is the answer.

    A request that without them would be 416 or 429 gets that answer: its preconditions are not evaluated. A file
    without an `etag` passes only `If-Match: *`, and matches only `If-None-Match: *`.
  - Your input may not declare `range` or `ifMatch`: UmbraDB reads them itself, so a transport without headers can
    send them. `If-None-Match` and `If-Range` are read from their headers only.

  For keyset pages, `pageCursor(schema)` gives `encode(value)` and `decode(text)`: the opaque `nextCursor` of a page
  and its check (400 `invalid-request` for text that is not a value of `schema`). A cursor is a position, not a
  permission: it is not signed, so check what a request may read wherever its cursor points.
- **Binary query routes**, for a query sent as bytes: a body too large or too binary for parameters (an encrypted
  query of a few megabytes), answered with bytes. `defineBinaryQueryRoute({ area, name, input, http, maxRequestBytes?,
  maxAnswerBytes?, handle })`, registered with `api.binaryQueryRoute(route)`, is always a `POST`.

  ```ts
  import { binaryData, defineBinaryQueryRoute, RouteError } from "umbradb";

  const query = defineBinaryQueryRoute({
    area: BLOBS_AREA,
    name: "query",
    input: z.object({ height: z.int().min(0) }),
    http: { method: "POST", path: "/:height/query" }, // served as POST /blobs/:height/query
    maxRequestBytes: 4_500_000,
    maxAnswerBytes: 4_500_000,
    async handle({ height }, body, { read }) {
      if (body.byteLength % 4 !== 0) throw new RouteError("invalid-argument", "bad-call", "a call is whole words");
      return binaryData(answerTo(body, height), "application/octet-stream");
    },
  });
  // in points: async "on-start-api"(_processContext, api) { api.binaryQueryRoute(query); }
  ```

  - **Input** is the path's and the query's parameters, read as a `GET`'s are, so a `POST` path may take parameters
    here (`:height`). The body is not in it.
  - **`body`** is a `Uint8Array` of its own, the bytes exactly as sent: never decoded or parsed, empty when there
    are none. UmbraDB does not read the request's `Content-Type`; clients send `application/octet-stream`.
  - **`maxRequestBytes`** (a positive integer up to 16 MiB; the module API's 1 MiB without it) is this route's body
    limit. A body above it is refused 413 `request-too-large`, and your handler is not called: the body is counted as
    it arrives and refused the moment it passes the limit. The connection is closed after the 413. A body up to the
    limit is held in memory, once, while the request runs, so set the limit at the largest query you answer, not above
    it. Only a binary query route takes `maxRequestBytes`: on a route or a binary route it is refused at startup.
  - **The answer** is your `BinaryFile`, sent whole (200) with its `Content-Type`, `Content-Length`, `headers` and `ETag`
    if it has one, never compressed. `Range` and the preconditions are not read on a `POST`. `maxAnswerBytes` (up to 64 MiB; 1 MiB by default) caps
    it as a binary route's (429 `answer-too-large`). A limit above 16 MiB of body or 64 MiB of answer is refused at
    startup, naming the route. Errors, the height and the context are a route's; a `GET` to the route is 405.
- **Middleware**, steps UmbraDB runs before a route. A route of any of the three kinds may list `middleware`, functions
  run in order once the request and its input are read, before the request's read opens. A request in one holds no
  session of the database.

  ```ts
  import { type RouteMiddleware, waitForHeight } from "umbradb";

  // A height in the URL: GET /counts/:height
  const getCount = defineRoute({
    area: COUNTS_AREA,
    name: "getCount",
    input: z.object({ height: z.int().min(0) }),
    http: { method: "GET", path: "/:height" },
    middleware: [waitForHeight(({ input }) => input.height)],
    // output and handle as above
  });

  // A height in the body: POST /counts/search
  const search = defineRoute({
    area: COUNTS_AREA,
    name: "search",
    input: z.object({ text: z.string(), at: z.strictObject({ height: z.int().min(0) }).optional() }),
    http: { method: "POST", path: "/search" },
    middleware: [waitForHeight(({ input }) => input.at?.height)], // nothing to wait for without `at`
    // output and handle
  });
  ```

  - **`waitForHeight(select)`** holds a request for exactly the next height until your module serves it, or until the
    core entry's `apiNextHeightWaitMs` (10 seconds by default); then your handler runs, and refuses the height itself if
    it is still not there. Every other request goes on at once. `select` gives the height a request names, or `undefined`
    for none; it is typed by the route's own input. UmbraDB counts, bounds and times the requests it holds
    ([operator guide](operator-guide.md#requests-for-the-next-height-apinextheightwaitms)): your module adds no timer
    and no limit of its own.
  - **The height your module serves** is the last committed one. A module that serves a height some time after its
    commit, from work of its own, says so once in `on-start-api`, for all its routes:
    `api.servedHeight(() => state.latest)`. The function reads memory and gives a `number`, a `bigint`, or nothing while
    no height is served (then nothing waits). Without it a request would stop waiting at the commit, too early.
  - **One of your own** is a function of one object: `{ input, route, headers, signal, latestHeight, untilHeight }`.
    Return to let the request go on; throw a `RouteError` to refuse it, answered as your handler's is, without the
    headers of a height. Any other error is a bug: 500, logged. `signal` is aborted when the client disconnects, after
    which nothing more of the request runs. `untilHeight(height)` is what `waitForHeight` awaits; it may resolve before
    the height is served.

    ```ts
    const notGenesis: RouteMiddleware<{ height: number }> = ({ input }) => {
      if (input.height === 0) throw new RouteError("invalid-argument", "no-counts", "block 0 has no counts");
    };
    ```

  - UmbraDB puts no time limit on a middleware of your own: only the wait for a height is bounded.
  - An input your schema refuses runs no middleware. A raw HTTP handler takes none.
- **Raw HTTP handlers**, for what is HTTP by nature (a GraphQL endpoint, a file). No other transport serves them, and
  the path, the status and the headers are yours. `api.http(method, path, handler)` takes `GET` or `POST` and a path of `/` and segments, each a literal
  (letters, digits and ``-._~!$&'()*+,;=@``) or a parameter `:name`; a literal wins over a parameter. The handler gets
  `{ params, body, headers }` and a read handle (`headers` holds the request's `acceptEncoding`, `range`, `ifMatch`, `ifNoneMatch` and `ifRange` only): `params` holds the query's and the path's parameters (the path's win), and a
  `POST`'s `body` is its parsed JSON (integers beyond 2^53 as `bigint`). Two registrations of one method and path, by
  you or another module, refuse startup with `duplicate-api-route`, even when the two modules run at different heights.
- **Answers.** Return `{ status, headers?, body }`, the status from 200 to 599. The body is sent as JSON unless you set
  a `Content-Type` and give a string or bytes; UmbraDB changes no body, but sends a 204, 205 or 304 with none and
  adds no `Content-Type` to it. It adds two headers to every answer:
  `X-Umbra-Version` (the build) and `X-Umbra-Config-Hash` (it changes when the process restarts with other
  configuration data). Name your own headers without `X-Umbra-`. Where the operator sets `apiCorsOrigins`, the
  listener also adds `Vary: Origin` (merged into yours) and, for an allowed origin, `Access-Control-Allow-Origin` and
  `Access-Control-Expose-Headers` (replacing yours). A page on that origin can then read `ETag`, `Content-Range`,
  `Accept-Ranges`, `Allow`, `Retry-After` and the `X-Umbra-*` headers besides those every browser shows, and send
  `Content-Type`, `If-Match`, `If-None-Match`, `If-Range` and `Range`; any other header of your answer stays hidden
  from it ([operator guide](operator-guide.md#web-pages-on-another-origin-apicorsorigins)). A handler that throws is answered
  500 `internal-error` with a fixed message, its error going to the log. On PostgreSQL a request's read is bounded by
  the core entry's `apiReadTimeoutMs` (504 `query-timeout`).
- **Finishing the answer after the read.** A request holds one of the few database sessions until its read ends, so a
  handler that waits for something else (a worker thread, a file) can keep every other route from answering. Return
  `afterRead(finish)` in place of the output: the read ends, then `finish(signal)` gives the output. A route, a binary
  route and a binary query route may; a raw handler may not.

  ```ts
  async handle({ id }, { read }) {
    const row = await rowOf(read, id); // everything read from the database comes first
    return afterRead(async (signal) => ({ id, picture: await render(row, signal) }));
  }
  ```

  - **The same answer.** The output is checked, a `RouteError` is answered and the queued writes are committed as
    without it, and the headers name the height of the read that ended. `finish` must not use its `read`.
  - **Its limit** is the core entry's `apiFinishTimeoutMs` (20 s by default): past it the answer is 504 `query-timeout`
    and `signal` is aborted.
  - **A binary route** may say what it knows of its file already: `afterRead(finish, { etag, headers })`. A client whose
    `If-None-Match` names that `etag` is then answered 304 without calling `finish`.
- **Writing from a request.** A handler writes your tables declared `deterministic: false` (§4.3), and no others, with
  `queueWrite(sql, params?)`: a route's is in its context, a raw handler's in its third argument. To write another module's, call a function it gives you (§13).

  ```ts
  async handle({ text }, { queueWrite }) {
    queueWrite("INSERT INTO my_module.notes (id, text) VALUES ($1, $2)", [randomUUID(), text]);
    return { saved: true }; // sent once the note is committed
  }
  ```

  - **When.** The statements run in order, in one transaction, after your handler returned and its read ended (and
    after `finish`, with `afterRead`); then the answer is sent. So you cannot see a statement's result: one that
    depends on rows reads them in its SQL (`INSERT … SELECT`, `ON CONFLICT`). A handler that throws, a `RouteError`
    included, writes nothing.
  - **When it fails,** nothing is kept, and the request is answered 500, or 504 `query-timeout` when it waited
    `apiReadTimeoutMs` for the writer or (on PostgreSQL) a statement ran that long. What your handler already changed
    in memory stays changed. A write to any other table is rolled back and answered 500.
  - **Keep it short.** It shares the one writer with the blocks: it waits for the block being written, and the next
    block waits for it. It needs no new block, and runs while processing is paused.
- **Stating the height you read.** `answerChainData(read, answer)` as in §2.4. For other shapes:
  `readChainDataView(read)` gives `{ view, height, hash }`, `chainDataHeaders(view)` the three headers, and
  `withViewExtensions(body, view)` puts them in a GraphQL response's `extensions`, its `data` unchanged.
- **Topics**, for live updates. Declare each with `defineTopic(area, name, schema, { description?, filter?, indexBy? })` in the module's
  `topics` (an area, as a route's; a name in lowerCamelCase, unique in its area; a schema under a route output's
  rules; one sentence the API's documentation shows), and emit to it from `on-db-write` with
  `topics.emit(topic, value)`. The value is checked and written by the schema at the call, so a value it refuses fails
  the height whether or not anyone subscribes. What a height emits is sent once it commits, and dropped if it does not.
  Subscribers name a topic `<area>.<name>` (two modules that declare one topic id refuse startup with
  `duplicate-api-route`), and get one frame per committed height, in order: every module's
  messages for the height, empty when there are none. A subscription with no topics follows the heights alone; an
  unsubscribe that leaves a connection no topic stops its frames. Nothing is kept for a subscriber that missed heights (one
  disconnected for being more than 1 MiB behind, or a client that reconnects): it reads your routes up to the height the
  acknowledgement gave, then follows the frames.
- **Topic filters**, so a subscriber receives only the messages it selects. A topic declares the top-level fields of
  its message a subscriber may filter by, and you write no filtering code: the emit is the same call.

  ```ts
  const addressText = z.string().regex(/^mn_addr(_[a-z0-9-]+)?1[a-z0-9]+$/); // an unshielded address, Bech32m
  const Changes = z.strictObject({ address: addressText, spent: z.array(Output), created: z.array(Output) });

  const changes = defineTopic(UNSHIELDED_AREA, "changes", Changes, {
    filter: { address: { max: 256 } },   // a field of Changes: required, 1 to 256 values, typed as the field is
    indexBy: "address",                  // the field the core looks subscriptions up by
  });

  // In on-db-write, as for any topic:
  for (const [address, { spent, created }] of changesByAddress) topics.emit(changes, { address, spent, created });
  ```

  ```text
  → {"type":"subscribe","topics":{"unshielded.changes":{"address":["mn_addr_preprod1q…7k","mn_addr_preprod1w…3e"]}}}
  ← {"type":"subscribed","topics":["unshielded.changes"],"height":"3672992"}
  ← {"type":"height","height":"3672993","hash":"0x…","messages":[{"topic":"unshielded.changes","value":{"address":"mn_addr_preprod1q…7k","spent":[…],"created":[…]}}]}
  ← {"type":"height","height":"3672994","hash":"0x…","messages":[]}
  ```

  - **A filter field** is a top-level field of the message that holds one value or a list of values, each a text, an
    integer or a boolean. A filter value has the field's type, or the type of its items when the field is a list, and
    is compared in the form that type writes: for a `uintText(64)` field, `17` and `"17"` are one value. A filter
    field declares only `optional` (a subscriber may leave it out; required when not declared) and `max` (the most
    values a subscriber may give; no limit when not declared). The core adds no limit of its own, so set `max` on a
    field a client fills.
  - **`indexBy`** is required with a filter and names one of its fields: the core lists subscriptions under the values
    they gave for it and finds a message's subscribers by a lookup. It changes how fast they are found, never which
    messages a subscriber receives. A subscription that leaves the index field out (it must be `optional`) is checked
    against every message of the topic.
  - **The rule** is the same for every topic: a message passes a filter when, for each field the filter names, the
    message's field shares at least one value with the filter's values. A field the filter does not name is not
    checked, and a field the message lacks shares none. A filter selects whole messages and never trims one.
  - **A subscription** gives `topics` as a list of topic ids, or as an object from a topic id to its filter; the list
    is the object with `{}` for each id. One value may be given without a list. A subscribe sets the filter of each
    topic it names, replacing the one the connection held for it, and leaves the connection's other topics as they
    are; the new filter applies from the frame after the acknowledgement's height. A filter the declaration does not
    take (a name that is no filter field, a required field left out, a value the field's type refuses, more values
    than `max`, anything but `{}` for a topic with no filter) is answered `invalid-request`, and nothing the message
    names is added or changed.
  - **Startup refuses** a filter on a topic whose message schema is not a plain object, a filter field that is not in
    the schema or does not hold values, a `max` that is not a positive integer, a filter with no `indexBy`, and an
    `indexBy` that is not a filter field.
- **Documenting a module's API.** A module that serves routes or topics has one page in `docs/`, for the client
  developer (`docs/mod-chain.md` is one). It holds what is the module's own: what it serves, the core modules and
  settings it needs, each route's parameters and answer with an example, each topic's messages, the rules a client
  must follow to read it right, and the module's own error codes. It leaves out what every route shares (the error
  envelope, the module API's own status codes, value formats, headers, input checking: link here and to Appendix A.5),
  how the module is built (source paths, the tables it reads, its indexes and query costs), and what it does not
  serve yet.

## 8. Settings

`configSchema` is a zod 4 object, each field with its kind, set with `.meta({ kind })` after `.default()` or
`.optional()` (which hide metadata set before them):

```ts
configSchema: z.object({
  batchSize: z.number().int().min(1).default(100).meta({ kind: "data" }),
  pollMs: z.number().int().meta({ kind: "operational" }),
  apiKey: z.string().meta({ kind: "secret" }),
}),
```

- **The kinds.** `data` can change what is stored: it is recorded in the configuration history and changes only from
  a future height. `operational` cannot: it is not recorded and may change at any restart. `secret` is an operational
  setting never shown or logged (`[redacted]`); never put its value in your own messages or answers either.
- **What is accepted.** A setting left out takes its `.default()`; for an object whose fields have defaults, use
  `.prefault({…})`. An undeclared setting is refused; inside a setting, declare objects with `z.strictObject`.
  Settings are plain data: objects, arrays, strings, booleans, `null` and integers from 0 to 2^53 − 1. Write heights as
  numbers, times as RFC 3339 text and bytes as `0x` lowercase hex (`hexBytes()` checks one); transform none into a
  `bigint`, a `Date` or a class instance. The schema parses synchronously and refuses a value with an issue, never by
  throwing.
- **Reading them.** `block.settings` holds your revision's settings at the block's height. Where there is no block, as
  in `on-start-api`, `processContext.revisions` lists your revisions (`start`, `stop`, `version`, `settings`):
  `processContext.revisions.at(-1)?.settings.recentLimit`.

## 9. Ledger state, contract states and contract logs

- **`core-ledger-state`** applies every block to the ledger state and halts with `root-mismatch`, storing nothing of
  the block, when the state root is not the node's. It needs `core-block-parsed` and `core-tx-results`, and starts only
  at 0 (or on a database restored from a backup that holds the state). Its `block` items, from `on-compute` on:
  `ledger-state` (the state after the block as plain data: its key, its root, the ledger parameters, the zswap and DUST
  trees' first free indexes and roots); `ledger-events` (every ledger event but contract logs: zswap inputs and
  outputs, deploys, DUST events, …); `segment-results` (per transaction, its outcome and each segment's success);
  `vm-logs` (the contract logs of the applied segments; none on ledger `v8`).
- **Ledger events.** `ledger-events` is an array of `LedgerEvent` (a type of the package entry), one per event in
  application order, each with its `bytes` (the ledger's serialization of the event, in the item only). The item
  `ledger-events` lists the public tables that store them by kind, each row keyed `(height, tx_index, event_index)` with
  `logical_segment` and `physical_segment`. `event_index` is the event's number among its transaction's ledger events in
  emission order, from 0, every kind counted but contract logs (which `vm-logs` holds), whether or not a table here
  stores its kind: a Dust event keeps its number, and the number is the same with or without the Dust modules.
  - `core_ledger_state.zswap_inputs`: `nullifier`, `contract_address` (the contract that owns the coin, else null).
  - `core_ledger_state.zswap_outputs`: `commitment`, `tree_index` (its position in the commitment tree),
    `contract_address`, and:
    - `evidence` (`ZswapEvidence`): `ciphertext` (the coin encrypted to its recipient), `public` (the coin and
      recipient in the clear, which only the ledger's shielded treasury payment makes, disabled in every ledger this
      build carries) or `none` (the sender left the ciphertext out, as for an output a contract owns);
    - `ciphertext`: for `ciphertext` evidence, its 224 bytes, null otherwise: the sender's one-time point in its
      32-byte compressed encoding, then six elements, each its 32-byte little-endian integer. Element 0 encrypts 0,
      which is the recipient's ownership test (point × encryption secret → `k = Poseidon(k*.x, k*.y)`; element 0 =
      `Poseidon(k, 0)`); elements 1–5 encrypt the coin's nonce, token type and value.

    The table's constraints keep them consistent (`ciphertext` exactly for `ciphertext` evidence, 224 bytes).
  - `core_ledger_state.contract_deploys`: `contract_address`, unique: an address is the hash of a deploy's initial
    state and nonce, so a chain never deploys one twice, and a block that would store one again halts with
    `duplicate-contract-address`.
  - `core_ledger_state.other_events`: `kind`, for a known kind with no table of its own (`param-change`).

  The Dust kinds are stored only by the two Dust modules below, from ledger 9 on; a ledger 8 zswap event is stored as a
  ledger 9 one. A kind the ledger adapter does not know stops the block.
- **The trees.** The `ledger-state` item lists `core_ledger_state.states` (`height`, `state_key`, `state_root`) and
  one table per tree, `zswap_tree`, `dust_commitment_tree` and `dust_generation_tree`, each `(height) → first_free,
  root`, with a row at the first stored height and at each height where that tree's size or root changed. The tree
  after block `h` is its last row at or below `h`: read it with `treeAt(read, tree, h)` (`core-ledger-state/sql.ts`),
  which gives `{ since, firstFree, root }` (`since`, the height of that row) and refuses a height above the committed
  height the read sees, a height no `core-ledger-state` configuration entry covers, and one with no row at or below it.
  A root is the ledger's untagged serialization (a SCALE compact integer).
- **A Dust event's values.** In the item (not in the ledger event tables), a `LedgerEvent` of a Dust kind applied
  with ledger 9 or later also has `dust` (`DustEventFields`, types of the package entry): a spend's `DustSpend`, a first
  coin's `DustFirstCoin`, a generation update's `DustGenerationUpdate`; null for every other kind and for every event of
  ledger 8, whose Dust state the fork to ledger 9 wiped. They are the event as it is: where the ledger makes two values
  agree, both are there (a first coin's `owner` and `recordOwner`, `initialNonce` and `recordInitialNonce`, its `seq`;
  an update's `pathLength`, its carried `generationLeaf` and its `computedLeaf`, its `dtime` null if its record has
  none). A value of another form does not fail the apply: the event's `dust` is then `{ unread: <reason> }`
  (`UnreadDustFields`), the reason naming the field. The two Dust modules below store them.
- **Earlier states.** The core entry's `retainStates` (default 0) keeps the states of that many blocks before the
  latest. With `ledger-state` required, `retainedStatesOf(p).load(height, read)` loads the state after `height` and
  gives its key and root; outside the window it rejects with `state-not-retained`, which your code may catch.
- **Contract states.** `core-contract-states` (needs `core-ledger-state`; from 0 or a restored backup) stores, per
  contract a block touched, one row of `core_contract_states.states`: `contract_address`, `height`, and the keys of its
  state and zswap state after the block. Its `block` item `contract-states` holds the same rows.
- **Dust event values.** Two modules (each needs `core-ledger-state`; from 0 or a restored backup; either runs without
  the other) store each Dust event of ledger 9 or later as values, from the `dust` of the `ledger-events` item; a block
  of ledger 8 has no row. Every row is keyed `(height, tx_index, event_index)`, the event's number among its
  transaction's ledger events (as above), with the event's `logical_segment` and `physical_segment`. Field elements are
  32 bytes little-endian, times whole seconds since 1970, values
  `numeric` (specks of Dust, stars of Night); the formats are in
  [`private-sync/dust/events.md`](private-sync/dust/events.md).
  - `core-dust-spends`: `core_dust_spends.spends` (`nullifier`, `declared_time`, `fee`, `commitment`,
    `commitment_index`). Its `block` item `dust-spends`, read with `dustSpendsItemOf(block)`, holds the same rows
    (`DustSpendRow`: the values with `transaction`, `eventIndex`, `logicalSegment` and `physicalSegment`).
  - `core-dust-generations`: `core_dust_generations.first_coins` (`initial_value`, `owner`, `nonce`, `initial_nonce`,
    `creation_time`, `commitment_index`, `commitment`, `generation_index`, `night_value`, `generation_leaf`) and
    `core_dust_generations.updates` (`generation_index`, `dtime`, `generation_leaf`), both indexed by
    `(generation_index, height)`. A first coin's record is unspent when created, so its `dtime` is not stored (it is
    null); an update's record is its first coin's but for `dtime`, so its `owner`, `initial_nonce` and `night_value` are
    not stored either: read them from the first coin of the same `generation_index` stored from the first height of
    the update's Dust era (`LedgerEras.eraStart`; generation indexes start again from 0 after the fork from ledger 8 to
    9). Its `block` item `dust-generations`, read with `dustGenerationsItemOf(block)`, is `{ firstCoins, updates }`
    (`DustGenerations`; `DustFirstCoinRow` without `dtime`, `DustGenerationUpdateRow` with the record's values, each
    with `transaction`, `eventIndex` and the segments).
  A first coin's `commitment` and `generation_leaf` are computed by the ledger adapter with the block's package; an
  update's `generation_index` is read from its insertion path. Each module checks what it stores against what
  `core-ledger-state` extracted of the same event (a spend's nullifier, commitment and position; a first coin's
  generation index) and fails the block on a difference. `core-dust-generations` also fails the block on an event
  whose values disagree as the ledger never makes them (a first coin's record with another owner or initial nonce, a
  `seq` other than 0; an update without a `dtime`, with a path of another length than 32, or with a leaf other than its
  record's hash), naming the event and the field; a server without it applies such a block. It halts with
  `dust-generation-mismatch` on a first coin whose `dtime` is set, an update with no first coin in its era, and an
  update whose owner, initial nonce or Night value is not its first coin's. Both modules fail the
  block on a Dust event whose values the adapter did not read (`UnreadDustFields`), with the adapter's reason; a server
  without them applies it.
- **Ledger parameters.** The `ledger-state` item also has `parameterValues`: what the ledger adapter read of the
  parameters after the block with the block's package (`global_ttl`, the Dust parameters, the fee prices as fixed-point
  integers, and where the fee prices sit in the bytes), or `{ unread }` with why it could not; the apply does not fail
  on them (a WebAssembly trap still ends the ledger worker). `core-ledger-parameters` (needs `core-ledger-state`; from 0
  or a restored backup) keeps the parameters in force after each block: `globalTtl` (the ledger parameter `global_ttl`,
  in seconds, as the parameters hold it at every height: how long a Dust path's root stays accepted, and the longest an
  intent may live), `shieldedRootTtl` (how long a shielded path's root stays accepted, in seconds: 3,600 under ledger 8,
  fixed in its code, and `global_ttl` from ledger 9 on), the Dust parameters, the fee prices and the whole
  serialization. What changes only by governance or with the ledger's version is answered from in-memory maps from the
  height each value takes effect at, rebuilt at each start from `core_ledger_parameters.changes` (one row a change:
  `global_ttl`, `shielded_root_ttl`, `night_dust_ratio`, `generation_decay_rate`, `dust_grace_period`, `parameters`,
  `fee_prices_offset`); the fee prices are stored in `core_ledger_parameters.fee_prices` (80 bytes a row) at the first
  height and wherever they differ from the height before's, a height's being its last row at or below it; the latest
  height's parameters are cached. Its `block` item `ledger-parameters`, read with
  `ledgerParametersItemOf(block)`, is the parameters after the block (`LedgerParametersAt`); its `process` item, read
  with `ledgerParameterReaderOf(processContext)` (`LedgerParameterReader`), gives `governanceAt(height)` from the maps,
  null above the last height they cover (the block being computed included: read it from the block item), and
  `at(height, read)` for a committed height its revisions cover. Its route
  `GET /chain/parameters` (`?height=`, the latest by default) is in [`private-sync/common/parameters.md`](private-sync/common/parameters.md). It fails a block
  whose parameters the adapter did not read, naming why; a server without it applies such a block.
- **Contract logs.** Require `contract-logs`, which `core-contract-logs` gives. It may use `vm-logs`: with
  `core-ledger-state` (from 0 or a restored backup) it stores the logs the ledger emitted while applying the block;
  without it, it reads them from the transcripts and may start at any height. Read from the transcripts, a log site it
  cannot read is an **unresolved site**, never a log: a `log` of a value the transcript does not push right before it
  (`not-a-literal`: read from the contract's state, or computed), or one a `branch` or `jmp` may skip (`conditional`).
  A partially successful transaction's fallible logs are taken as failed and give nothing, since the chain does not say
  which fallible segments failed; its guaranteed logs are read as usual. So the transcript reading is best effort: the
  logs of a fallible segment that applied are missing, with no mark. Both ways fill `contract_logs.logs`: `height`,
  `tx_index`, `log_index`, `contract_address`, `entry_point`, `logical_segment`, `log_version`, `event_type`, `data`,
  `physical_segment` (null on a row from before the column). Only the transcript reading writes
  `contract_logs.unresolved`: `height`, `tx_index`, `log_index`,
  `contract_address`, `entry_point`, `reason`, `segment`, `fallible`, `call_index`, `op_index` (where the `log` op is
  in the transaction). `log_index` numbers the block's logs and unresolved sites together in emission order, so each
  log keeps the number its site gives it. The numbers depend on the source where the two do not match site for site:
  after a fallible log taken as failed, or after a `conditional` site the ledger skipped at run time. The `block` item, read from `on-compute` on, is `{ logs, unresolved }`, read
  with `contractLogsItemOf(block, id)` and `unresolvedLogSitesOf(block, id)` (exported, with the types `ContractLog` and
  `UnresolvedLogSite`): `logs`, each `{ transaction, index, address, entryPoint, logicalSegment, version, eventType,
  data }`, and `unresolved`, each `{ transaction, index, address, entryPoint, reason, segment, fallible, call, op }`;
  with `core-ledger-state` it has none. A module
  that derives state from logs should treat a contract with unresolved sites as not fully known. With the vendored v9
  ledger, `logical_segment` is 0 for every log, whichever segment emitted it: the ledger labels a fallible segment's
  contract events with the guaranteed segment, so the column cannot tell a guaranteed log from a fallible one.

- **Unshielded outputs.** `core-unshielded` (a core module; needs `core-block-parsed`, `core-tx-results` and
  `core-ledger-state`; from 0 only) keeps one row per unshielded output the chain created in
  `core_unshielded.outputs`, its `table` item `unshielded-outputs`: `intent_hash` and `output_no` (the primary key, as
  the ledger names an output), `owner` (the address, 32 bytes), `token_type` (32 bytes; NIGHT is 32 zero bytes),
  `value`, `height`, `tx_index` and `seq` (where it was created: the block, the transaction, and its number among the
  outputs that transaction created), and `spent_height` and `spent_tx_index`, both null while it is unspent. A row is
  inserted when its output is created and updated once, when it is spent; none is deleted. The table is `mutable` and
  not partitioned by height, so a reader takes an address's unspent outputs with `spent_height IS NULL`. Indexes: `(owner, height, tx_index, seq)` and
  `(owner, spent_height, spent_tx_index)` over the spent rows. The feature module `mod-unshielded`
  (`src/features/mod-unshielded/`) requires both items and serves them by address: two routes and one topic with a
  filter on the address ([docs/mod-unshielded.md](mod-unshielded.md)). It owns no table, and takes and gives an
  address as Midnight's Bech32m text (`mn_addr…`, `src/helpers/bech32m.ts`).
  - What a transaction changes comes from the ledger adapter, read with the block's package
    (`ParsedTransaction.unshielded`): every spend and output of its unshielded offers, and the one NIGHT output a claim
    of block rewards or of bridged NIGHT creates. An offer's change counts when the segment that decides it succeeded
    (`segment-results`: segment 0 for every guaranteed offer, the intent's own segment for its fallible offer), a
    claim's when the transaction's outcome is `success` (`tx-results`). A transaction that failed changes nothing, and
    neither does a system transaction.
  - Its `block` item `unshielded-changes`, from `on-compute` on, is the block's applied changes in the ledger's order,
    read with `unshieldedChangesItemOf(block)` (exported, with the type `UnshieldedBlockChange`): each `{ kind
    ('created' or 'spent'), intentHash, outputNo, owner, tokenType, value, txIndex, seq }`, `seq` null for a spend.
  - It refuses a block, storing nothing of it, when a created output's key is stored already, when a spend does not
    match exactly one unspent row with its key, owner, token type and value, and when the adapter did not read a
    transaction's changes. The halt is a `callback-error` whose message names the block and what differs. A
    transaction index outside 0 to 2^31 − 1, which the `integer` columns `tx_index` and `spent_tx_index` cannot hold,
    halts the block with `position-out-of-range` instead, naming the column and the value.

Their entries are written as for the others: `CORE_LEDGER_STATE.entry({ start: 0, config: {} })`,
`CORE_CONTRACT_STATES`, `CORE_CONTRACT_LOGS`, `CORE_DUST_GENERATIONS`,
`CORE_DUST_SPENDS`, `CORE_LEDGER_PARAMETERS`, `CORE_UNSHIELDED`.

## 10. Ready-made tables: cursor and height-versioned

Two helpers create a table in your schema; put their migration in your list, keep it as it is, and change the table, if
you must, in a later migration of your own.

```ts
import { cursorTable, heightVersionedTable } from "umbradb";

const cursors = cursorTable({ schema: "my_module", table: "cursors" }); // migration: cursors.migration("001")
await cursors.write(writer, "wallet-1", { height: block.height });      // in on-db-write
const value = await cursors.read(read, "wallet-1");                     // through any handle

const metadata = heightVersionedTable({ schema: "my_module", table: "metadata" });
await metadata.write(writer, block, "token-1", { name: "Night" });      // in on-db-write; or metadata.delete(…)
const then = await metadata.read(read, "token-1", block.height - 10n);  // as of a height; without one, the current
```

- **Cursor table: one value per key.** The last write of a key wins, also within one block. `read` gives `undefined`
  for a key never written.
- **Height-versioned table: a key's value at any height.** Closed versions go to `<table>_history`. Change a key at most
  once per block (a second change fails the block and halts); write these tables only through the helper; table names
  have at most 54 bytes. A `table` item for them lists both tables.
- **Values** in both are JSON whose numbers are integers within 64 bits (beyond 2^53 as `bigint`).

## 11. Start and stop heights

- **Entries and revisions.** Each entry is a revision: `statsModule.entry({ start, stop?, config })`. Revisions that
  follow each other are one run: with entries starting at 1 and 5, `block.settings` holds the first's settings at
  heights 1 to 4 and the second's from 5, and the module does not start again at 5. A revision whose `stop` is below the
  next one's start leaves a gap: the module stops there and starts again.
- **Starting mid-chain.** A module may start above height 0 only if it declares `startsMidChain: true`, promising that,
  started at any height h, it writes from h the rows a run from 0 would write; otherwise startup refuses with
  `cannot-start-mid-chain`. Only starts above the cursor are checked, so a restored backup continues as it was.
- **Latest starts.** A module whose rows must cover the chain from some height declares `latestStarts: { [network]:
  height }`. A configuration whose database would start above that height on that network starts there instead: S and
  every entry that starts at S move down to it (entries starting above S keep their start), the process logs the
  move, and `umbradb config check` notes it. The move is a function of the configuration alone, so a restart with the
  same file resolves to the same start; a database already built from a higher S is refused by its history: build a
  new one.
- **`on-start-height` and `on-stop-height`.** The first fires at a run's first height, before `on-compute`, with
  `{ entryId, height }`, and again after a restart if that height had not committed. The second fires once the run's
  last height has committed; your callbacks are not called after it. Make both idempotent.

## 12. When a callback fails

- **A failing callback halts.** Before the commit (`on-fetch` to `on-settle`) nothing of the height is stored; after
  it (`on-after-db-write`, `on-stop-height`) the height stays. The process stays up in the state `halted`, its API
  answering at the last committed height, until it is stopped: fix the cause and restart it. `/status` shows the code
  (`callback-error`, or the error's own code), the height, the module and the point, never your error's message, which
  goes to the process's log, redacted.
- **Startup refusals.** A failing `on-start-db` or `on-start-api` leaves the process up in `refused`, its admin
  endpoints saying why. A configuration that cannot be loaded or fails its schemas ends `umbradb run` at once with exit
  status 1, each finding logged with its path; `umbradb config check` shows the same findings without starting.
- **What may run again.** A lost database connection or an unreachable node is retried, never a failure (unless your
  code catches the error and throws its own):

| Point | May run again for one height | So |
|---|---|---|
| `on-fetch`, `on-parse` | fetched ahead, for best blocks, after a lost connection | keep no state past the block |
| `on-start-height` | after a restart, if the start height had not committed | make it idempotent |
| `on-compute`, `on-db-write`, `on-settle` | after a lost connection; only a committed run's writes stay | no outside effects |
| `on-after-db-write`, `on-stop-height` | after a restart, for the last committed height | make it idempotent |

## 13. Providing items to other modules

- **`block` items.** Declare the item with the `block` lifetime and put it once per block with `out.put(item, value)`,
  from `on-fetch`, `on-parse` or `on-compute`; the modules that require it run after you and read `block.items`.
- **`table` items** list your tables (`schema`, `tables`, `kind`: `append-only` if rows are only added, else
  `mutable`). Others require the item to read them.
- **`process` items.** Declare the item with the `process` lifetime and publish it once, from your `on-start-db`:
  `p.publish(item, value)`. Modules that require it read `p.items.get(item)` from `on-start-api` on; startup refuses
  with `process-item-missing` an item a running module requires that no one published. UmbraDB's own are `config`,
  `node-client`, `db` and `ledger-table`.
- **Items a module may use** (`mayUse`). A module that can do without an item lists it there instead of in
  `requires`. Where a part provides it, it counts as required: the module runs after the provider, and a cycle or a
  mid-chain start is refused as for a required item. Where none does, startup accepts the module and the item is
  absent: `p.items.get(item)` is undefined, and the provider's tables may not exist. `p.provided(item)` says which.
  Prefer a process item where you can: a reader its provider publishes keeps the provider's tables its own. An
  index you declare on such an item (`tableIndexes`, §14) is built only while a module provides it.
- **Shared items and provider functions** (rarely needed). Several modules may provide one item if at most one runs at
  each height, as the two contract-log providers do; a shared `table` item's schema is the item's name, and every
  provider declares the same migrations. To let others change your tables, create a `SECURITY DEFINER` function in a
  migration, with `SET search_path = pg_catalog, my_module, pg_temp`: UmbraDB grants `EXECUTE` on it to the modules
  that require your item.

## 14. Migrations

- **How they run.** At every start, before any block, UmbraDB applies the migrations the database has not applied, in
  list order, each in its own transaction under your module's role, with its record (its id and the SHA-256 of its
  SQL). A failing one rolls back with its record and stops startup (`migration-failed`); the ones before it stay.
- **Rules.** Never change or remove an applied migration: startup refuses (`migration-checksum-changed`,
  `migration-missing`), since another database would hold other tables. Add each change at the end of the list. One
  migration may hold several statements, function bodies and comments, but no `BEGIN`, `COMMIT` or `ROLLBACK`.
- **`on-start-db`** runs at every start after your migrations, in its own transaction under your role: make it
  idempotent, and change schemas in migrations, not there.
- **Indexes on another part's tables** (`tableIndexes`). A migration cannot index a table it does not own, such as
  `core_ledger_state.zswap_outputs`. Declare the index instead, on an item you require or may use:

  ```ts
  tableIndexes: [{ item: "ledger-events", table: "zswap_outputs", columns: ["contract_address", "height"],
                   where: "contract_address IS NOT NULL" }],
  ```

  At every start, after your migrations, UmbraDB tries the index on an empty copy of the table under your role, then
  builds it as the table's owner from PostgreSQL's reading of `where`. Modules declaring the same index share one, and
  it is dropped at the first start where no module declares it, so a database pays for it only while a module needs
  it. `where` uses built-in functions, operators and types only; `$1`, `$2`, … take `params` (strings, numbers,
  bigints, booleans, `Uint8Array`s or nulls), written in as literals. A failure is `migration-failed`
  (`reason: "table-index"`). The first build on a large table holds startup while it runs.

## 15. Upgrades

- **A new version from a future height.** It runs as a new revision from a height above the cursor:
  `statsModule.entry({ start, config })` in the build that carries it, the earlier revision kept as `versionEntry({ id,
  start, version, config })`. A build that does not carry the new version stops before its start
  (`upgrade-required`), serving reads, until the new build starts.
- **Upgrade migrations only add.** On tables that hold rows, a new version's migrations may add tables, nullable
  columns or columns with defaults, indexes, constraints and functions; they never drop a table or a column, change a
  column's type or change a stored value. A database synced through the upgrade and one built after it must hold the
  same rows. UmbraDB does not check this.
- **`requiresResync: true`** marks a version that must change stored values: only a database no other version of the
  module wrote accepts it; any other refuses at startup with `requires-resync`.

## 16. Trying a module

**In a test.** `startUmbraDB` runs UmbraDB inside the test's own process (§17). On an in-memory chain
(`InMemoryBlockSource`) and PGlite in memory it needs no node, no database server and no file, and it listens on no
port: the test's own server calls the module API's handler. This is
[`examples/try-module/try-module.ts`](../examples/try-module/try-module.ts); `node --test try-module.ts` runs it in a
project that installed `umbradb` and `zod`:

```ts
/**
 * A module test: UmbraDB runs a module in the test's own process, on an in-memory chain — no node, no database
 * server, no file. Run it with `node --test try-module.ts` in a project that installed `umbradb` (and `zod`).
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { z } from "zod";
import {
  coreEntry,
  defineArea,
  defineConfig,
  defineModule,
  defineRoute,
  InMemoryBlockSource,
  RouteError,
  startUmbraDB,
  uintText,
} from "umbradb";

// The module's route: the latest row, served at /runtimes/latest and known as runtimes.getLatest (its area's name,
// not the module's). uintText(64) is a bigint here and digits in a string to a client.
const RUNTIMES_AREA = defineArea({ name: "runtimes" });

const getLatest = defineRoute({
  area: RUNTIMES_AREA,
  name: "getLatest",
  input: z.object({}),
  output: z.strictObject({ height: uintText(64), spec_version: z.int(), extrinsics: z.int() }),
  http: { method: "GET", path: "/latest" },
  async handle(_input, { read, height }) {
    const [row] = await read.query("SELECT * FROM block_runtimes.rows WHERE height = $1", [height]);
    if (row === undefined) throw new RouteError("not-found", "no-row", "no row at the committed height");
    return { height: row.height as bigint, spec_version: row.spec_version as number, extrinsics: row.extrinsics as number };
  },
});

// The module under test: for each height, the runtime version of its block and how many extrinsics it carried, and
// the route above.
const blockRuntimes = defineModule({
  id: "block-runtimes",
  version: "1.0.0",
  requires: ["block-body"],
  provides: [
    {
      name: "block-runtimes-rows",
      lifetimes: ["table"],
      table: { schema: "block_runtimes", tables: ["rows"], kind: "append-only" },
    },
  ],
  startsMidChain: true,
  configSchema: z.object({}),
  migrations: [
    {
      id: "001",
      sql: `CREATE TABLE block_runtimes.rows (
        height bigint PRIMARY KEY,
        spec_version integer NOT NULL,
        extrinsics integer NOT NULL
      )`,
    },
  ],
  points: {
    async "on-db-write"(_processContext, block, writer) {
      const body = block.items.get("block-body") as { specVersion: number; extrinsics: readonly unknown[] };
      await writer.execute("INSERT INTO block_runtimes.rows (height, spec_version, extrinsics) VALUES ($1, $2, $3)", [
        block.height,
        body.specVersion,
        body.extrinsics.length,
      ]);
    },
    async "on-start-api"(_processContext, api) {
      api.route(getLatest);
    },
  },
});

test("block-runtimes stores every height and answers the latest", async () => {
  // Blocks 0 to 10 in memory, each of runtime 2,001,100 with no extrinsics. The `custom` network's genesis is the
  // chain's block 0, and its ledger table gives that runtime a ledger version (v9).
  const source = new InMemoryBlockSource({ head: 10n });
  const genesis = await source.block(0n);
  const config = defineConfig({
    entries: [
      coreEntry({
        start: 0,
        stop: 10, // the run ends on its own once height 10 is committed
        config: {
          network: "custom",
          genesisHash: `0x${Buffer.from(genesis.hash).toString("hex")}`,
          ledgerTable: {
            rows: [
              { specVersionMin: 22_000, specVersionMax: 22_999, ledger: "v8" },
              { specVersionMin: 1_000_000, specVersionMax: 1_999_999, ledger: "v8" },
              { specVersionMin: 2_000_000, specVersionMax: 2_999_999, ledger: "v9" },
            ],
          },
          node: "ws://127.0.0.1:9", // never contacted: the in-memory chain is the source
          database: { kind: "pglite", memory: true },
          developmentOptIn: true, // PGlite is a development database
        },
      }),
      blockRuntimes.entry({ start: 0, config: {} }),
    ],
  });

  const handle = startUmbraDB({ config: { data: config }, modules: [blockRuntimes], source });
  // UmbraDB listens on no port: the test's own server calls the module API's handler.
  const server = createServer((request, response) => handle.api.http(request, response));
  try {
    await handle.started;
    assert.deepEqual(await handle.ended, { kind: "stopped", height: 10n, core: true, upgrade: null });
    assert.equal(handle.status().cursor, 10n);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const answer = await fetch(`http://127.0.0.1:${port}/runtimes/latest`);
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get("x-umbra-height"), "10");
    assert.deepEqual(await answer.json(), { height: "10", spec_version: 2_001_100, extrinsics: 0 });
  } finally {
    server.close();
    await handle.stop();
    await handle.closed;
  }
});
```

The `custom` network's genesis hash is the in-memory chain's block 0, and its ledger table gives the chain's runtime
(2,001,100: every in-memory block's unless the source's `items` option gives another) a ledger version. `node` is
checked as a setting and never contacted: with a `source`, UmbraDB makes no node client. The core's `stop` ends the run
once height 10 is committed: `ended` resolves `stopped`, and the module API answers reads at that height until
`stop()`. Put your module in place of `blockRuntimes` (its declaration in `modules`, its entry in `entries`), with the
core modules it requires: `CORE_CHAIN_EVENTS.entry(…)` and the others, as a configuration file has them. An in-memory
block carries no extrinsics and no chain events, so its `block-parsed` holds no transaction and `core-chain-events`
stores no event for it.

- **Another node.** `STATS_NODE=ws://127.0.0.1:9944 ./run.sh` runs the example against a local node — a devnet, or a
  node of your own on preview — instead of the public one; the database directory keeps the chain it first synced, so
  give each chain its own `path`.
- **Starting near the head.** A module that declares `startsMidChain: true` can start near the node's head on a new
  database (`start` above 0 in every entry), and reach `following` within a minute instead of syncing from genesis.
  `stats-module` keeps a running total from 0, so it cannot.

## 17. Running UmbraDB in your own program

`umbradb run` is one way to run a process; `startUmbraDB(options)` is the other, inside a program of yours (a host): a
server that mounts the module API in its own routes, a test (§16), a tool. It runs the indexer in the host's process —
no child process, no binary, no shell — and returns its handle at once; whatever is wrong with the options or the
configuration rejects `started`, it never throws. The command and a host start through the same engine, so a
configuration file runs the same way in both, except for what the command does to its program (below).

```ts
import { createServer } from "node:http";
import { startUmbraDB } from "umbradb";

const indexer = startUmbraDB({
  config: { file: "umbradb.config.ts" }, // its `modules` export is the build's user modules
  log: (line) => console.error(line), // without it, UmbraDB writes nothing
});

const api = createServer(indexer.api.http); // the module API's routes …
api.on("upgrade", indexer.api.upgrade); // … and its subscriptions, on your own server
api.listen(18080, "127.0.0.1");
const admin = createServer(indexer.admin.http); // /health/live, /health/ready, /status, /config
admin.listen(18081, "127.0.0.1");

process.once("SIGTERM", () => void indexer.stop()); // signals are yours: UmbraDB listens to none
indexer.started.then(
  ({ start }) => console.error(`started; the database's first height is ${start}`),
  (error) => console.error(`refused: ${error.code}`), // also in status().reason; admin answers why
);
await indexer.closed; // always resolves, after stop() or after a refused configuration
api.close();
admin.close();
```

- **The options.** `config` is required: `{ file }` (a path or a `file:` URL; no file is looked for otherwise) or `{
  data }`, what a configuration file's default export holds. `cwd` is the base of every relative path — the file, a
  PGlite `path`, `backup(target)` — and `process.cwd()` unless given. With `{ data }` the user modules are `modules`
  (their declarations) or `modulesFrom` (the `URL` of a module file whose `modules` export lists them, as a
  configuration file's does); a module that declares ledger tasks must come through `modulesFrom`, which the ledger
  worker imports too (`ledger-tasks-need-modules-from` otherwise), and modules given twice are refused
  (`modules-given-twice`). `source` is an in-memory chain, exactly an `InMemoryBlockSource` (`source-refused`
  otherwise). `signal` stops the process when it aborts, as `stop()` does; `log` gets every log line
  and the worker threads' output; `network` is below. A malformed option is refused `invalid-configuration` (`invalid-option`), naming its path.
- **The handle.** `status()`: the state, conditions, cursor, head, lag, reason and how processing ended, as `/status`
  shows them, and `listening`, each surface's bound address or null. `started` resolves `{ api, start }` (the
  module API's bound address or null, the database's first height S); it rejects with an `UmbraError` whose
  code is the one `status().reason` shows, its `cause` the original failure when that was not an `UmbraError`, and
  with the abort reason when `stop()` or `signal` ended startup (an `AbortError` for `stop()`). It is marked handled,
  so leaving it unawaited is no unhandled rejection. `ended` resolves how processing ended and never rejects; `closed`
  resolves once everything is closed, always, a failing close step logged and the next one run. `stop()` lets the
  height in progress finish; `pause()` and `resume()` hold the loop between two heights; `backup(target)` writes a
  backup of the last committed height (on PostgreSQL it runs `pg_dump`), replacing a file there.
- **What it does not do.** It adds no listener to `process` (no SIGTERM, SIGINT or SIGUSR2 handling: stop it yourself),
  writes nothing to stdout or stderr without `log`, starts no child process except `pg_dump` for `backup()` on
  PostgreSQL, opens no port unless `network` asks, never sets `process.exitCode`, and starts a worker thread only for
  the ledger (when the build needs it), for admin (when admin listens) and for contract states (from the first one read
  to the stop). The command's backups are refused:
  `backupAtStop` and `backupOnSignal` in the core's revision end startup with `library-setting-refused`; call
  `backup(target)` instead. The nearest to a backup at the core's stop is `const end = await indexer.ended; if (end.kind
  === "stopped" && end.core) await indexer.backup(file)`, which replaces any file there (the command keeps a backup of
  the same height). Two limits are PGlite's: on some internal failures it writes with `console.error`, and its runtime
  holds an assignment to `process.exitCode` that a start, a failed query and a close do not reach, but a fatal path (a
  WebAssembly abort) may. A PGlite directory's lock is held until the host process ends: another process cannot open the
  directory before that, and within the host a new handle opens it once the first handle's `closed` resolved
  (`writer-lock-held` before). A host that never calls `stop()` on a PGlite process stays alive up to 10 seconds after
  the last query, by PGlite's own timer; `stop()` clears it.
- **Starting a new database.** `finalizedHeight(node, { signal, timeoutMs })` answers the node's finalized height, a
  start S for a new database: `node-unreachable` after `timeoutMs` (30 s unless given), the signal's reason when it
  aborts.

**The network request.** Nothing listens unless `network` asks:

| Value | `api`, `admin` |
|---|---|
| absent or `false` | no listener: call the handle's handlers |
| `true` | listen at the address the core's revision writes (`listen.api`, `listen.admin`) |
| `{ host?, port }` | listen there (`host` `127.0.0.1` unless given; port 0: a free one, in `status().listening`) |

Before anything opens, startup refuses an address both written and given in code, or `true` with none written
(`network-address-conflict`, `both`, `no-address`), and an address written that the request does not use as an address
(`network-address-conflict`, `unused`: a configuration that `umbradb run` also runs, with `listen.admin` written, needs
`admin: true` here). `/config` shows the addresses as bound and, in `network`, each surface's mode: `listening`,
`mounted` or `none`.

- **Mounted handlers.** `api.http(request, response)` and `api.upgrade(request, socket, head)` are the module API's,
  with its listener's rules: the 1 MiB body limit (413), the read timeout on PostgreSQL (504), the 64 KiB message limit,
  a subscriber more than 1 MiB behind disconnected, and `X-Umbra-Version` on every answer, `X-Umbra-Config-Hash` from
  `on-start-db` on. Pass the request unread: a request whose body your server read first (a body parser) is answered 400
  `invalid-request`. While the process is `starting`, `refused`, or `stopping` once its height in progress is done, they
  answer 503 `{ "error": { "code": "not-serving", "message" }, "state", "reason" }`; while it is `stopped` or `halted`
  they answer reads at its cursor until `stop()`. `admin.http` answers the four admin endpoints from memory in every
  state, and after `closed` from the last snapshot; its `/health/live` runs on your thread and answers 200 with
  `"thread": "host"`, so it cannot see that thread blocked: for that probe, ask admin to listen (`admin: true` or `{
  port }`), which answers from a thread of its own. TLS, authentication, Origin checks, cross-origin (CORS) answers
  (`apiCorsOrigins` is the listener's), connection and rate limits are your server's, and so are its own error answers.

## 18. Modules UmbraDB ships: `token-metadata`, `token-metadata-api`, `mod-shielded`, `mod-dust` and the confidential holdings modules

UmbraDB's package carries two modules that are not core modules, for the token metadata of
[MIP-0018](https://github.com/midnightntwrk/midnight-improvement-proposals/blob/eb94bc182221cd937a84ed66a5f903b060f165ab/mips/mip-0018-on-chain-token-metadata.md):

- `token-metadata` reads the `contract-logs` item (§9) and keeps each token's current metadata fields in its tables,
  which it provides as one `table` item (§13), `token-metadata-state` (`src/features/token-metadata/`). It also
  publishes the process item `token-metadata-lookup`: a function giving ledger tokens' usable name, symbol and
  decimals, for modules that want the data and not the tables.
- `token-metadata-api` requires `token-metadata-state` and serves its tables on one route, `GET /token-metadata/tokens`
  ([docs/token-metadata-api.md](token-metadata-api.md)), the route `getTokens`, registered with the core (§7), with zod schemas of its input and output (`src/features/token-metadata-api/`). It holds no state:
  no tables, no migrations, only `on-start-api`.

Both are modules written as this guide describes; read them as a larger example, and the pair as a pattern: one module
owns and fills the tables, another reads them. Any module can require the two items to read the tables its own way.

- **What they require:** the indexer `contract-logs` (`core-contract-logs`'s); the API the indexer's two items. A configuration enables them with their entries, and lists them in `modules`
  as any user module:

```ts
import { CORE_BLOCK_PARSED, CORE_CHAIN_EVENTS, CORE_CONTRACT_LOGS, coreEntry, defineConfig, TOKEN_METADATA, TOKEN_METADATA_API } from "umbradb";

export const modules = [TOKEN_METADATA, TOKEN_METADATA_API];

const start = 1_000_000;

export default defineConfig({
  entries: [
    coreEntry({ start, config: { network: "preview", node: "wss://rpc.preview.midnight.network", database: { kind: "pglite", path: "data/preview" }, developmentOptIn: true } }),
    CORE_CHAIN_EVENTS.entry({ start, config: {} }),
    CORE_BLOCK_PARSED.entry({ start, config: {} }),
    CORE_CONTRACT_LOGS.entry({ start, config: {} }),
    TOKEN_METADATA.entry({ start, config: {} }),
    TOKEN_METADATA_API.entry({ start, config: {} }),
  ],
});
```

- **Every new database starts before the first event.** No MIP-0018 event exists before a network's first block with
  contract logs (the first block of ledger v9: mainnet 3,346,139, preprod 3,348,434, preview 1,572), so the indexer
  declares those heights as its `latestStarts` (§11): a new database configured above one starts there and backfills
  from the chain, and every database started at or below it with the same logs source, on any machine, holds the same
  rows (`FIRST_CONTRACT_LOG_HEIGHTS`). With `core-ledger-state` it holds every event; without it the logs come from the
  transcripts, best effort: an applied fallible segment of a partly successful transaction loses its logs with no
  mark, so a metadata change made there is missed. The
  node must serve those blocks and the state at their parents (an archive node, or one that kept that state).
- **The indexer starts with its database, or later when that loses nothing.** Its rows are materialized state — each
  token's current fields — so they depend on where it started. It may start at any S (`startsMidChain: true`). A
  first entry above S (the module added to a database that already ran) is checked in `on-start-db`, once, before its
  first block: the module reads the stored rows of the `contract-logs` item below its start and starts only when the
  logs providers' revisions cover every height from S, no site is unresolved, and no stored `Misc` log is an event it
  would have applied (`laterStartRefusal`). A rejected event changes nothing, so it does not count. Otherwise startup
  is refused (`callback-error` at `on-start-db` of `token-metadata`, its cause a `TokenMetadataStartAfterDatabase`
  with the code `token-metadata-start-after-database` and, in `why`, what was found). This is how a module whose
  state is a fold over an item can be added later: read the item's stored rows and prove the fold would be empty. A
  gap between its revisions (§11) is refused the same way, with `token-metadata-revision-gap`.
- **Its tables** (schema `token_metadata`), related by keys: `tokens` (mutable: one row per described token, keyed
  by its id, the hash of domain separator and contract, which is its color for kinds 1 and 2, and its kind; the row
  is deleted with the token's last field) and `fields` (mutable: each token's current defined fields, whole; keys
  MIP-0018 does not define are not stored). Only current values are kept: no history, and nothing of a rejected
  event. They are deterministic module tables (§4): names and symbols are
  stored whole and cut to 64 and 12 characters only when served, since the cut depends on the platform's Unicode data.
- **The API holds no state.** Startup refuses it without the indexer (`item-no-provider`); added to a database whose
  indexer already ran, from a height above the cursor like any added entry, it answers as if it had run from S. Every
  index its reads use is the indexer's: a module creates nothing in another module's schema.
- **Its values are untrusted.** Everything it serves is what a contract published: show text as text, never follow a
  URI without your own checks. The module itself never fetches anything.

### `mod-chain`: transactions, blocks and the head

`mod-chain` (`src/features/mod-chain/`) serves core tables on four routes: `GET /chain/transaction?hash=`
(every stored transaction with a hash, by height), `GET /chain/block?height=` or `?hash=` (a block's header
and transactions), `GET /chain/blocks?from=&to=&include=` (a range of blocks with the parts a sync asks for,
bounded by the core's `apiRangeHeights` and `apiRangeBytes`, §7) and `GET /chain/head`
([docs/mod-chain.md](mod-chain.md)). It requires `blocks`, `chain-identity`, `config`, `chain-events` and
`block-parsed` (so `core-block-parsed` runs where it runs), and may use `segment-results`, `ledger-state` and
`ledger-events` (`core-ledger-state`), `contract-states` (`core-contract-states`) and `unshielded-outputs`
(`core-unshielded`): without `segment-results` every `segments` is null, and a range's part is served only where its
item is provided. It owns no table and declares indexes on core tables (`tableIndexes`, §7), each built only where its
table's module runs: `core_block_parsed.transactions (tx_hash)`, not unique, and the reads by height of
`core_unshielded.outputs` and `core_contract_states.states`. Its one setting, `networkId`, names the network of
unshielded addresses on a `custom` network. Start it at `core-block-parsed`'s first height: below its own first height
it answers a block with no transaction row with `transactions: null`, and refuses a range. It also answers the official
indexer's GraphQL path, `POST` and `GET /api/<version>/graphql`, with one GraphQL error that names what to use instead
(raw HTTP handlers, `api.http`); the core closes a GraphQL WebSocket client with the same text (A.5).

### `mod-shielded`: private shielded sync

`mod-shielded` (`src/features/mod-shielded/`) serves shielded sync to wallets without learning what they read: a
generation at every height, each described by its manifest, with public files a wallet reads by range and IPIR+SP
tables it queries ([docs/private-sync/common/generations.md](private-sync/common/generations.md)). It is a pattern of
its own, built around the module API rather than in it:

- **It writes no table and has no migration.** Its state is its folder of files (the `folder` setting) and its tables
  in memory, built again at each start; every setting is `operational`. It reads what the core stored: `blocks`,
  `chain-identity`, `ledger-parameters` (so it runs beside `core-ledger-state` and `core-ledger-parameters`), and it
  starts mid-chain on a database synced from 0.
- **Its work runs behind its callbacks.** `on-after-db-write` only tells it the committed height; it publishes every
  height in order afterwards, opening its own reads through the `db` item (§5), never inside a callback. `on-db-write`
  emits to its topic `shielded.generations` the messages of the generations published since (§7): a generation's
  message goes out in a later height's frame. `on-finalized` gives it the chain's head: it starts once the committed
  height is within `startWithin` of it, and every route answers `503 not-ready` until then.
- **Its names come from submodules.** It provides the `process` item `mod-shielded-registry`; a submodule requires it
  and registers, from its `on-start-api`, the names it gives (a file, a table or both) and a builder the module calls
  at its start and at each height (`src/private-sync/tables/module/builder.ts`). With none it publishes a manifest with
  no name. What both private sync modules share is in `src/private-sync/tables/module/`, which imports nothing of the
  core.
- **It needs the IPIR+SP add-on** built on the machine (`npm run build:native`); without it, startup is refused with
  the add-on's message ([operator-guide.md](operator-guide.md#private-shielded-sync-mod-shielded)). Its settings
  `answerBackends` and `deviceMemoryBudget` reach the add-on's `load`; the add-on has one setting a process, so both
  sync modules give the same values, which the shared library checks at each module's start
  (`src/private-sync/tables/module/backends.ts`) rather than one module reading the other's settings.
- **Its submodules ship as modules of their own**, each enabled by its entry. `mod-shielded-nullifiers`
  (`src/features/mod-shielded-nullifiers/`) gives `nullifiers`, its file and its table, from the `zswap-input` rows
  `core-ledger-state` stores (it requires `mod-shielded-registry` and `ledger-events`); it has no table, setting or
  route of its own.

### `mod-shielded-commitments`: the commitments file

`mod-shielded-commitments` (`src/features/mod-shielded-commitments/`) is a submodule of `mod-shielded`: it gives the
file part of the name `commitments`, the public file a wallet scans for its outputs, 36 bytes per shielded output in
tree order ([docs/private-sync/shielded/commitments-file.md](private-sync/shielded/commitments-file.md)), and the date
map's first column. It shows what a submodule is:

- **It has no table, no migration, no route and no topic.** It requires `mod-shielded-registry` and the items of the
  tables it reads (`ledger-events` for the stored outputs, `ledger-state` for the tree's size after each block), and
  registers a builder from its `on-start-api`. `mod-shielded` calls the builder at its start and at each height inside
  a read of its own, and serves what it writes.
- **Its file is checked against the chain at each start** (whole entries, its count the tree's size at its height),
  brought to the start's height in pieces, then appended at every block; a block that adds nothing writes nothing.
- **A name needs all its parts**: `commitments` is published once its table's submodule runs too, and `paths` and the
  date map need it.

### `mod-shielded-outputs`: the table of output records

`mod-shielded-outputs` (`src/features/mod-shielded-outputs/`) is the submodule that gives the table part of
`commitments`: one 98-byte read record per shielded output by tree position, which a wallet reads by PIR for each match
of its scan ([docs/private-sync/shielded/read-record.md](private-sync/shielded/read-record.md)). It shows a table part:

- **It writes nothing.** Its builder's start returns a `RecordSource` over the stored rows, and each block returns the
  records the block appends; `mod-shielded`'s follower places them, builds, follows and serves the table, so the
  submodule keeps no table in the database, on disk or in memory, and the table is built again at each start.
- **Its source reads outside every callback**, through the reads the module gives at the start (`BuilderStart.reads`),
  one short read a piece of positions: the follower reads it for a start's build and for a rebuild beside the chain.
- **A block without outputs gives no change**, so the table does no work at it; a gap in the positions throws, and the
  module drops the submodule with the names that depend on it.

### `mod-shielded-paths`: a submodule of `mod-shielded`

`mod-shielded-paths` (`src/features/mod-shielded-paths/`) gives `mod-shielded` the name `paths`, a shielded coin's
Merkle path ([docs/private-sync/shielded/path.md](private-sync/shielded/path.md)): the file of the full groups' roots and
the PIR table of groups of 256 commitments. It shows the submodule pattern: no route, topic, table, migration or
setting of its own; it requires `mod-shielded-registry` and the items of the tables it reads (`ledger-state`,
`ledger-events`), and from its `on-start-api` registers both parts of `paths` and its builder, which `mod-shielded`
calls at its start and at each height. Its tree is in memory, hashed with the ledger's own hash, and checked against
the root `core-ledger-state` stored at every height. The builder is the module library's `PathsBuilder`
(`src/private-sync/tables/module/paths/`), which any tree that only grows can use: the submodule gives it the tree's
stored rows (`TreeRows`), its hash, its own id and the name, which stay in the submodule's own folder.

### `mod-dust`: private Dust sync

`mod-dust` (`src/features/mod-dust/`) serves Dust sync the same way, on the same library, and imports nothing of
`mod-shielded`: its submodules require its `process` item `mod-dust-registry` and register with it. What differs:

- **It serves the current ledger era only.** It requires the `block` item `ledger-version` and keeps the ledger eras
  at `on-compute` (`src/backbone/core-block-commit/ledger-eras.ts`, imported by its path, as `token-metadata` imports
  `cursorHeight`): read again when `refetch` is true, then told the block's version. Its files begin at the era's
  first block, which its manifests name (`eraFirstHeight`), with the Dust parameters in force; before ledger 9 it
  serves nothing, and a new era starts it again in a folder of its own
  ([docs/private-sync/dust/era.md](private-sync/dust/era.md), [operator-guide.md](operator-guide.md#private-dust-sync-mod-dust)).
- **Its submodules read the Dust core modules** (`dust-spends`, `dust-generations`), which they require; `mod-dust`
  itself reads only `blocks`, `chain-identity`, `ledger-version`, `ledger-parameters` and `db`.
- **`mod-dust-first-coins`** (`src/features/mod-dust-first-coins/`) is one of its submodules: it requires
  `mod-dust-registry`, `dust-generations` and `ledger-state`, and registers the map and the table of `first-coins` and
  the change log `first-coins-changes` from its `on-start-api` (one registration, three parts of two names). Its
  builder reads the stored rows through `FirstCoinRows` (the SQL by default, a stand-in in its tests); its formats are
  the table layer's `dust-first-coins.ts` ([docs/private-sync/dust/first-coins.md](private-sync/dust/first-coins.md)).

### `mod-dust-spends`: the Dust spend file

`mod-dust-spends` (`src/features/mod-dust-spends/`) is a submodule of `mod-dust`: it gives the file part of the name
`spends`, the file a wallet walks to follow its Dust coins, about 9 bytes per Dust spend of the era in chunks of
4,096 ([docs/private-sync/dust/spend-file.md](private-sync/dust/spend-file.md)), with its index `spends-chunks`, and
the date map's first column.

- **It has no table, no migration, no route, no topic and no setting.** It requires `mod-dust-registry`, `dust-spends`
  (the stored spends) and `ledger-state` (the two Dust trees' counts after each block, whose difference is the era's
  spends), and registers a builder from its `on-start-api`.
- **Its file is a stable part and a tail**: the full chunks never change, the chunk still filling is rewritten at each
  block that adds to it, and the index gains 8 bytes when a chunk opens. Both are checked against the chain at each
  start and brought to the start's height in pieces.

### `mod-dust-paths`: a submodule of `mod-dust`

`mod-dust-paths` (`src/features/mod-dust-paths/`) gives `mod-dust` the name `paths`: the Dust commitment tree's file of
full groups' roots and its PIR table of groups of 256 commitments, which a wallet reads at every sync, in one padded
call, to check every coin its walk reached and to take a coin's lower siblings to pay a fee
([docs/private-sync/dust/commitment-path.md](private-sync/dust/commitment-path.md)). It is the submodule pattern of
`mod-shielded-paths` over another tree: it requires `mod-dust-registry` and the items of the tables it reads
(`ledger-state`, `dust-generations`, `dust-spends`), and registers the library's `PathsBuilder` with the Dust tree's
rows and `leaves: true` (`paths` carries the tree's size itself). The builder starts the tree at
`BuilderStart.first`, the era's first block, and reads no row below it. The ledger's tree hash both path modules use is
loaded once (`src/ledger/tree-hash.ts`). A builder of a tree whose leaves change in place takes the builder's parts
(`src/private-sync/tables/module/paths/parts.ts`: the values of a range, the restore with its root check, the source,
the fields) and writes its own block step and file.

### `mod-dust-generation-paths`: a submodule of `mod-dust`

`mod-dust-generation-paths` (`src/features/mod-dust-generation-paths/`) gives `mod-dust` the name `generation-paths`:
the Dust generation tree's file of full groups' roots and its PIR table of groups of 256 leaves, which a wallet reads to
pay a fee ([docs/private-sync/dust/generation-path.md](private-sync/dust/generation-path.md)). A leaf is rewritten in
place when its Night is spent, so it registers the library's other path builder, `InPlacePathsBuilder`
(`src/private-sync/tables/module/paths/in-place.ts`), over the generation tree's rows (`InPlaceTreeRows`: the tree after
a block, the leaves a range of blocks appended and rewrote, the leaves of a range of positions as at a height). That
builder's file is an `InPlaceFile` edited for each group a block closed or whose root changed; its blocks give the
follower appended leaves and rewrites; its start restores the tree at the file's height and gives it the blocks since.
It requires `mod-dust-registry`, `ledger-state` and `dust-generations`; its tree's size is `first-coins.entries`, so its
name is published only beside `mod-dust-first-coins`.

### Confidential holdings: `confidential-holdings`, `holdings-oz-cft`, `holdings-passport`, `holdings-rest-api` and `holdings-evm-rpc`

`confidential-holdings` (`src/features/confidential-holdings/`) is a hub: it provides the `process` item
`holdings-hub`, with which source modules register a `HoldingsSource` from their `on-start-api`, and which
frontend modules call at request time. A client opens a session with a credential per source; the session keeps the
account each source opened for it until it is closed, with no expiry. Sessions are in memory, so a restart closes them
unless `persistSessions` is set (default false). Then each change is stored in `confidential_holdings.sessions`
(`deterministic: false`, §4.3) with the writes of the request that made it (`queueWrite`, §7), so before its answer is
sent: a frontend hands the hub its `queueWrite`. A start takes the sessions back. The rows hold the credentials in clear,
which every module, the database's administrator and its backups can read: set it only where the disk and the backups
are private. A start without it deletes the rows.
A frontend keeps its own data with a session (`attach`, `attachment`) under a kind it registers at `on-start-api`,
named after its module, with a codec (`encode` to JSON, `decode`) for stored sessions, as a source gives one for its
accounts (`encodeAccount`, `decodeAccount`): what the codec leaves
out is a cache. It goes when the session closes. Where `token-metadata` runs (`mayUse`), the hub fills each of a
ledger token's name, symbol and decimals its source left null from `token-metadata-lookup`.
A source also returns a cache per account, which the hub drops when it is unused for `cacheIdleSeconds` or more than
`maxCachedAccounts` are kept; the source rebuilds it from the account, unseen by the client. Its settings (all
operational): `maxSessions`, `maxCredentials`, `cacheIdleSeconds`, `maxCachedAccounts` and `persistSessions`.

`holdings-oz-cft` is the source `oz-cft`: OpenZeppelin's ConfidentialFungibleToken v0.4, a credential being
`{ contract, key }` with `key` = `ElGamal.secretToScalar(ek)`. It locates the contract's state with the shared
`ContractStateReader` and loads it only when it is not the one cached (`contractStateCache`, the newest per configured
contract), then decrypts with `src/standards/oz-cft/`, which needs no ledger package: each session account keeps a
`CftHolder`, which decrypts again only when the account's ciphertexts change, and only memos it has not seen. A balance
is exponential ElGamal, so it takes a discrete-log search up to 2^`searchBits`; past it the holding is a lower bound.
Settings: `contracts` (each `contract` and an optional `fieldOffset`, else found by the fields' shape) and `searchBits`.

`holdings-passport` is the source `passport`: Passport accounts (`account.compact`, `spec_version` 3), a credential
being `{ contract, key }` with `key` the account's X25519 secret, whose public key is its `enc_key`. `key` may instead
list up to 8 secrets, the current one and earlier ones, for coins sealed before a key rotation and not re-sealed since.
It opens the account's inbox entries with `src/standards/passport/` (no ledger package), and holds each described coin
whose commitment `core_ledger_state.zswap_outputs` has as an output to the account and whose nullifier
`core_ledger_state.zswap_inputs` has not as an input,
by color and exact, as the asset `shielded:0x<color>`. Its unshielded holdings are the account's `unshielded_balances`,
a lower bound, as `unshielded:0x<color>`: the ledger's shielded and unshielded tokens of one color are different
tokens. It declares the
index `(contract_address, height) WHERE contract_address IS NOT NULL` on `ledger-events`' `zswap_inputs` and
`zswap_outputs` (§14). Setting (operational):
`maxInboxEntries`, past which an account is refused, as anyone can append an entry. Each account is its own contract, so
its decoded state and opened entries live in the session's cache, which the hub bounds, not in a cache per contract.

`holdings-rest-api` serves the hub: `GET /holdings/sources`, `POST /holdings/sessions/open`
(`{ credentials: [{ source, credential }] }`, answering a token), `POST /holdings` (`{ token, source? }`) and
`POST /holdings/sessions/close`. Tokens travel in bodies, never in paths. Credentials are secrets: in a TEE, expose it only
through an attested channel.

`holdings-evm-rpc` shows a session's holdings in MetaMask as ERC-20 tokens on one custom network. `POST
/evm-rpc/bind` (`{ token, address }`) binds the session to the EVM address whose balances it shows and
answers the network to add (`rpcUrl` or `rpcPath`, `chainId`, `chainName`, `nativeCurrency`); `POST /evm-rpc/tokens`
(`{ token }`) lists its tokens for `wallet_watchAsset`. MetaMask's JSON-RPC is `POST /evm-rpc/rpc/:token`: a wallet takes
only a URL, so this one token is in a path. Each asset is one token at the last 20 bytes of
`SHA-256("umbradb:holdings-evm-rpc:token:v1" ‖ asset)`, its balance the session's amount of that asset, for the
bound address only. Block numbers are heights, and `balanceOf` reads at the call's block. A token stays listed once
seen, so a watched one reads 0 when emptied. Each of name, symbol and decimals is the source's, else NIGHT's for
`unshielded:` and the zero color, else a placeholder naming the form and color (decimals 0). MetaMask reads balances through Multicall3 even on a custom network, so its address
(`0xcA11bde05977b3631167028862bE2a173976CA11`) answers `aggregate3`, `tryAggregate`, `aggregate` and `getEthBalance`
(always 0), each inner call answered as a direct `eth_call` would be. ox encodes and decodes the ABI. The network is
read-only. Settings (operational): `chainId`, `chainName`, `nativeCurrency` and `publicUrl`.

## Appendix A. Reference

- **A.1 The declaration's fields.** Required: `id`, `version`, `requires` (at least one item), `provides`,
  `startsMidChain`, `configSchema`, `migrations`, `points`. Optional: `mayUse` (§13), `developmentOnly` (needs
  the core entry's `developmentOptIn`), `requiresResync` (§15), `latestStarts` (§11), `tableIndexes` (§14). Ids and item names are lowercase words joined by
  hyphens, at most 40 bytes; a user module's id may not be `core` or start with `core-` or `on-`.
- **A.2 Codes a module author meets.**
  - Startup, the declaration: `invalid-declaration`, `unknown-point`, `field-no-kind`, `reserved-prefix`,
    `duplicate-id`.
  - Startup, requirements: `item-no-provider`, `item-not-available`, `graph-cycle`, `providers-overlap`,
    `cannot-start-mid-chain`, `development-opt-in-required`, `process-item-missing`, `duplicate-api-route`,
    `conflicting-api-area`.
  - Startup, migrations and tables: `migration-failed`, `migration-checksum-changed`, `migration-missing`,
    `requires-resync`, `no-primary-key`, `unsupported-column-type`, `unsupported-key-type`,
    `non-deterministic-column`, `non-deterministic-table`, `shared-item-migrations-differ`.
  - Processing halts: `callback-error`, `handle-closed`, `truncate-not-allowed`, `database-error`, `root-mismatch`,
    `ledger-refcount-invalid`, `chain-event-shape`.
  - A call your code may catch: `query-timeout`, `no-committed-height`, `state-not-retained`.
  - A host's start (§17): `invalid-configuration` (`invalid-option`), `modules-given-twice`,
    `ledger-tasks-need-modules-from`, `source-refused`, `library-setting-refused`, `network-address-conflict`,
    `listen-failed`, `writer-lock-held`.
- **A.3 Refused column types, and why.** `real`, `double precision`: approximate, so one value computed two ways can
  differ in its last bits. `numeric(p,s)` with s > 0: every value prints with s decimals, and stored numbers must be
  integers. `timestamp`, `date`: no time zone, so one value is a different instant in each zone. `time`, `timetz`: a
  time of day is not an instant. `interval`: equal intervals print differently (`1 day`, `24:00:00`). `json`: keeps its
  input text, so different texts read back equal. `char(n)`: padded, so its value depends on how it is read. `money`:
  its text depends on a locale setting. Enums, domains, composite and other types: no canonical encoding. As keys only:
  `numeric` (its text does not sort by value), `jsonb` and arrays (PostgreSQL's order is not their encoding's).
- **A.4 The `umbradb` command.** `umbradb run [--config <file>]` runs the file (`umbradb.config.ts` by default) until
  SIGTERM or Ctrl-C, which let the height in progress finish; it exits 1 when startup refused or processing halted.
  `umbradb config check <file> [--database]` type-checks the file and validates its entries, and with `--database`
  checks them against the configuration history of the database the file names, read only. `backup` and `restore`: see
  the [operator guide](operator-guide.md#backups). The file's `modules` export is the build's user modules: a module
  listed twice, an id of UmbraDB's own or an element that is no declaration is refused, and an entry needs its module
  in `modules`.
- **A.5 Module API wire format.** UmbraDB's own errors are `{ "error": { "code", "message" } }`: 400
  `invalid-request`, 404 `not-found`, 405 `method-not-allowed`, 413 `request-too-large` (a body over 1 MiB, or over a
  binary query route's `maxRequestBytes`), 500
  `internal-error`, 503 `no-committed-height`, 504 `query-timeout`. WebSocket, on the API address, any path:
  `subscribe` (`topics`, all known or none taken; `[]` for the heights alone; a list of topic ids, or an object from a
  topic id to its filter, which sets that topic's filter, §7) is answered `subscribed` (`topics` held,
  `height` the committed one); then `height` (`height`, `hash`, `messages`: `{ topic, value }`) for every committed
  height; `unsubscribe` (`topics`) is answered `unsubscribed`, and stops the frames once no topic is left (`[]` stops a
  heights-only subscription); what cannot be done, `error`. A message has at
  most 64 KiB. An upgrade that offers the GraphQL subprotocol `graphql-transport-ws` or `graphql-ws` is completed with
  the first of those offered and closed at once with code 4400 and the text `UmbraDB does not serve the Midnight
  indexer GraphQL API. Use the UmbraDB public data provider instead.`; an upgrade offering other subprotocols is
  answered with the first offered.
