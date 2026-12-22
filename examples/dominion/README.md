# Dominion on Midnight Preprod

This example reads public chain data independently of the game. It has no submission, signing, sponsor or game-write path. All commands run from the UmbraDB checkout on Node 24. Leave the existing local gateway on port 8790 running. Use an archive-capable Preprod RPC when replaying old blocks. Keep the admin and module APIs private.

```sh
npm ci
npm run test:dominion
npm run typecheck
export BASES='replace-with-64-lowercase-hex-digits'
```

Set `BASES` to the `contracts.bases` value for a **direct Base Command v10** world. Each reset has a new address. The example does not import Dominion or look for private world files.

## Transaction-only shadow

Choose a recent finalized height or a few blocks earlier. Keep the same height on restart. This is a separate PGlite database. It cannot grow into a full ledger database without a restore or replay.

```sh
export SHADOW_START=3948150 SHADOW_DATA=/tmp/dominion-shadow
node dist/cli/main.js run --config examples/dominion/shadow.config.ts
```

Once `http://127.0.0.1:18680/chain/head` has caught up, run in a second terminal with `BASES` exported.

```sh
SECONDS_TO_RUN=300 node examples/dominion/observe.mjs > /tmp/observations.jsonl
node examples/dominion/report.mjs /tmp/observations.jsonl
```

See [observations and caveats](benchmark.md). This profile has identifiers and outcomes. Transactions with unknown segment results must remain pending for a consumer that requires segment checks.

## Full ledger and contract state

For a small development replay from genesis, use `WORLD_DATA=/tmp/dominion-world node dist/cli/main.js run --config examples/dominion/preprod.config.ts`. For the live network use PostgreSQL 18 and a [compatible Preprod snapshot](https://snapshots.umbradb.zkdojo.com/). The full profiles share loopback API port 18682 and admin port 18683. Run one at a time.

A snapshot contains SQL. Only restore a trusted file into a fresh isolated database. Verify the catalog checksum before decompressing and use UmbraDB's restore command for history, block hash and ledger root checks. [Restore guidance](../../docs/operator-guide.md#restoring-a-backup). The example uses the [Veritee configuration](../../deploy/veritee/umbradb.config.ts) to continue the publisher's module history, including inactive private sync revisions. A backup from a different build may require a different configuration.

```sh
export UMBRADB_NETWORK=preprod UMBRADB_NODE_URL=ws://127.0.0.1:8790/rpc/midnight
export UMBRADB_LISTEN_API=127.0.0.1:18682 UMBRADB_LISTEN_ADMIN=127.0.0.1:18683
export UMBRADB_DB_HOST=/path/to/private/postgres/socket
export UMBRADB_HISTORY_FILE=/path/to/private/history.json
# Defaults to user umbradb with CREATEROLE and database umbradb_preprod owned by it.
config=examples/dominion/snapshot.config.ts
node dist/cli/main.js config check "$config"
# First launch only. The history file must be new.
node dist/cli/main.js restore /path/to/preprod.backup --config "$config"
node dist/cli/main.js run --config "$config"
```

During catch-up `node examples/dominion/watch.mjs` subscribes to the latest public transaction of the configured world and checks its block against both topics. If the transaction is already committed, it exercises the identifier catch-up query.

Check `http://127.0.0.1:18683/status` for lag. Once caught up, run `node examples/dominion/verify.mjs` to compare the current action and ledger parameters with GraphQL, deserialize the construction inputs, verify a public account, query wallet outputs and changes, and exercise confirmation catch-up. A new action between reads can cause an intentional mismatch. Retry at a fresh common height. To sample transactions here use `FULL_PROFILE=1` with the same observer.

## Public records and notifications

`GET /dominion/record?kind=economy` accepts an optional decimal `height`. Other kinds require an `id`. Each answer includes the configured address, requested height, height of the last contract change, state key and a record or null. Integers are decimal strings, flags are 0 or 1 as strings and byte fields are 0x-prefixed. The current layout is isolated in [base-v10.ts](base-v10.ts) and [key.ts](key.ts).

| Kind | ID | Fields |
|---|---|---|
| account | 32-byte hex commander | supplies, Gold, workers, revision, home, opened, payout |
| receipt | 32-byte hex receipt | binding, which may be a commander, tag or zero |
| deposit | 32-byte hex receipt | commander, asset, amount |
| site | decimal uint16 | owner, home |
| troop | 32-byte hex lot | asset, amount |
| economy | omit | Gold and Worker colors, issuance and reserves |

Subscribe at `ws://127.0.0.1:18682` with this message.

```json
{"type":"subscribe","topics":["dominion.world"]}
```

On acknowledgement read at its height, queue subsequent frames during that read, then apply later heights in order. A world message invalidates the root. Re-read the records of interest at the frame height. Reconnect and re-read after any gap. To recover every intermediate root use [contracts.getStates](../../docs/mod-contracts.md). The world topic alone cannot distinguish multiple actions in a block. Keep the existing journal, payment binding, expiry and revision checks. Never infer private balances or a successful in-game order from a notification.

The module uses the existing persisted contract state index. It loads one decoded root in a worker, looks up map keys directly and releases the worker after 30 idle seconds. A new root still requires loading a whole state. Layout and alignment checks reject unsupported shapes, but cannot detect semantic changes that preserve field widths. Pin the deployment and update the adapter tests when the game changes.

## Generic components

- [mod-confirmations](../../src/features/mod-confirmations/mod-confirmations.ts) publishes `chain.confirmations` by identifier on commit. [The client](../chain-client/confirmation.mjs) subscribes before querying for the first matching transaction above the pre-submit height. It checks segments and rejects incomplete evidence. Retry a lost connection with the same cursor. Timeout and disconnection leave the result unknown.
- [mod-contracts](../../docs/mod-contracts.md) locates state at the requested block on each read, caching one immutable serialization per API instance. [Construction](../chain-client/construction.mjs) uses the local state and parameters at one height. The vendored Ledger 9 package exposes a contract Zswap key but lacks a standalone loader for that key. The client obtains the filtered Zswap bytes from the existing GraphQL provider only when the action block hash changes. It refuses a different action, pruned data or a transition across runtime versions. This is a hybrid read and still trusts the remote Zswap response.
- [Public wallet sync](../chain-client/wallet.mjs) reads outputs once and then requests changes since its last height, deduplicating by intent hash and output number. Wake it on [unshielded.changes](../../docs/mod-unshielded.md) and after reconnect. This only covers public assets. Private troops still require wallet synchronization and proof of deposit.
- Poker can reuse the generic clients and add a separate adapter for its own deployment. None of these changes switch over a running game.

## Resuming a local snapshot database

Use the same database and `BASES` environment as above. With the process stopped, export the recorded history before restarting. Keep the history file specific to that database.

```sh
config=examples/dominion/snapshot.config.ts
node dist/cli/main.js history export --config "$config"
node dist/cli/main.js run --config "$config"
```

For a same-height comparison against the local gateway run `node examples/dominion/paired.mjs` after the full indexer has caught up. It issues 20 read pairs three seconds apart, checks state bytes and hashes, and counts observations when UmbraDB was behind.

The [resume helper](resume.sh) sets the local Preprod URLs and performs both steps. For the isolated container created for the December 22 benchmark, the following commands resume the same volume on this machine. Replace the world address after a reset. The container listens only on a Unix socket inside a private directory. After a reboot, recreate that parent directory with mode 0700 and its socket subdirectory before starting the container if temporary storage was cleared. The history export regenerates the file from PostgreSQL.

```sh
export BASES=fdf098d6fae607a0b88bc6b216263aaed316dd84279a3ee61882e832482d3858
export UMBRADB_DB_HOST=/tmp/umbra-dominion-3940578/socket
export UMBRADB_HISTORY_FILE=/tmp/umbra-dominion-3940578/history.json
docker start umbra-dominion-3940578
docker exec umbra-dominion-3940578 pg_isready -U umbradb -d umbradb_preprod
bash examples/dominion/resume.sh
```

Stop the indexer with Ctrl+C, then run `docker stop umbra-dominion-3940578`. Its named volume retains the database.

[Provisional inclusion](provisional/README.md) provides a reversible status message through `GET /dominion/preview` and documents the local benchmark.
