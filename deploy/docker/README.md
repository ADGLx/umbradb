# UmbraDB's container images

Two images run UmbraDB on any network. Each connects to a PostgreSQL 18 database that you supply, which can be new,
created from scratch, or restored from a snapshot.

| Image | What it runs |
|---|---|
| `ghcr.io/midnightntwrk/umbradb` | A set of modules covering standard functionality |
| `ghcr.io/midnightntwrk/umbradb-pir` | The same, plus private shielded and Dust sync (IPIR+SP), answered on the CPU |

| Path | What it is |
|---|---|
| `Dockerfile`, `Dockerfile.dockerignore` | Both images, built from the repository root: targets `umbradb` (the default) and `umbradb-pir` |
| `umbradb.config.ts` | The configuration baked in as `/app/umbradb.config.ts`: fixed modules, settings from `UMBRADB_*` variables |
| `start.sh` | The entrypoint: the `umbradb` CLI, with an optional snapshot restore and a history export before `run` |
| `restore-snapshot.mjs` | Restores the network's newest snapshot into an empty database |
| `healthcheck.mjs` | The image's `HEALTHCHECK`: UmbraDB's `/health/ready` |
| `compose.yaml` | An example deployment, with PostgreSQL alongside |

```sh
docker build -f deploy/docker/Dockerfile -t umbradb .
docker build -f deploy/docker/Dockerfile --target umbradb-pir -t umbradb-pir .
```

`umbradb-pir` builds the IPIR+SP add-on, a Rust release build, for the machine's own platform.

## Publishing

`.github/workflows/umbradb-image.yml` runs on every published GitHub release and publishes three images:

- **`umbradb`**, for `linux/amd64` and `linux/arm64`. It is built once, pushed as `sha-<commit>` and checked on a
  runner of each platform.
- **`umbradb-pir`**, for the same platforms. Its add-on is native, so each platform is built and checked on a runner of
  its own, then the two are joined under `sha-<commit>`.
- **`umbradb-veritee`** (`deploy/veritee/`), for `linux/amd64`, tagged `sha-<commit>` and `<version>`.

Once `umbradb` or `umbradb-pir` passes its checks, it gets its tags, whatever happened to the other:

- `<version>`: every release, for example `0.20.0` or `0.20.0-rc.1`.
- `<major>.<minor>`: releases that are not pre-releases.
- `latest`: the repository's latest release only.

The run's summary gives each image's digest. You can also run the workflow by hand from the Actions tab, with extra
tags for `umbradb` and `umbradb-pir`.

## Running it

At a minimum, set `UMBRADB_NETWORK`, `UMBRADB_NODE_URL` and `UMBRADB_DB_HOST`. The header of `umbradb.config.ts` lists
every setting. The database login needs `CREATEROLE`, because UmbraDB creates its module roles. The default
database name is `umbradb_<network>`.

```sh
UMBRADB_NETWORK=… UMBRADB_NODE_URL=wss://… docker compose -f deploy/docker/compose.yaml up -d
```

- **Ports.** The module API is on 8091 and the admin endpoints are on 8081.
- **Health.** The `HEALTHCHECK` reports readiness, not liveness: a refused or halted process stays live.
- **Stopping.** SIGTERM lets the height in progress finish. Allow about 60 seconds.
- **Your own modules.** Mount a configuration over `/app/umbradb.config.ts`. It imports from `"umbradb"`.

### The database's password

`compose.yaml` takes it from `POSTGRES_PASSWORD`, and uses `change-me` without it. The logs show `[redacted]` wherever
the password appears, so choose one that is no word of the logs, as `umbradb` is.

PostgreSQL reads `POSTGRES_PASSWORD` only when it creates its volume. Up to 0.20.0 the default was `umbradb`. With a
volume from then and no `POSTGRES_PASSWORD`, UmbraDB cannot sign in, and its log says
`password authentication failed for user "umbradb"`. There are two ways out:

- **Change the password in the database**, once, with the containers up. UmbraDB then signs in by itself. With
  `UMBRADB_RESTORE_SNAPSHOT=false` it does not try again, so restart its container.

  ```sh
  UMBRADB_NETWORK=… UMBRADB_NODE_URL=wss://… docker compose -f deploy/docker/compose.yaml exec postgres \
    psql -U umbradb -d postgres -c "ALTER ROLE umbradb PASSWORD 'change-me'"
  ```

- **Keep the old password**: set `POSTGRES_PASSWORD=umbradb` whenever you run `docker compose up`. The logs go on hiding
  the word "umbradb".

## Modules

- **The core modules:** blocks, transactions and their results, ledger state and parameters, contract states and logs,
  Dust spends and generations, and unshielded outputs.
- **`mod-chain`:** blocks, ranges of blocks, the head, and transactions by hash.
- **`mod-contracts`:** a contract's state, its deploy record and its events.
- **`mod-unshielded`:** an address's unshielded outputs, for wallets that sync by address.
- **`token-metadata` and its API:** MIP-0018 token metadata.
- **The five holdings modules:** confidential token holdings, when there are contracts to serve.

These are also the modules of the published snapshots, so a restored database keeps serving all of them.

The holdings modules serve the contracts in `UMBRADB_HOLDINGS_CONTRACTS`. With none set, the holdings modules are left
out. `POST /holdings/sessions/open` carries holders' secret keys, so do not expose it publicly without care.

### Private shielded and Dust sync (`umbradb-pir`)

`umbradb-pir` also runs `mod-shielded` and `mod-dust` with all their submodules: private shielded and Dust sync for
wallets (`docs/private-sync/README.md`). The add-on is built without its GPU backends, so the CPU answers.

- **Files.** Each module keeps its files in a folder of its own: `UMBRADB_SHIELDED_FOLDER` (default
  `/data/mod-shielded`) and `UMBRADB_DUST_FOLDER` (default `/data/mod-dust`). Give `/data` a volume. `mod-shielded`'s
  folder holds about 430 MB at 10 million outputs and nullifiers, plus up to about 2 GB for its window of past heights.
- **Memory.** The tables are in memory, built from the database at each start: about 1.5 GB for `commitments` at 10
  million outputs, and twice that while a table is rebuilt.
- **Starting.** The modules start once the database is within 100 heights of the chain's head, and their routes answer
  `503 not-ready` until then. They need a database synced from height 0, which a restored snapshot is.

The plain image loads stand-ins for these ten modules instead, with the same ids. Preprod's snapshot records them, and a
restore needs every module its history names. The stand-ins serve nothing. Either image can run a database the other
ran: modules the image does not run stop, and modules it adds start from the next height.

The configuration runs the same set on every network, `core-contract-tx-states` included. Every published snapshot
records it from genesis, so a restored database has each contract's state after every transaction.

## Starting from a snapshot

There are two ways to restore.

**Automatically.** Set `UMBRADB_RESTORE_SNAPSHOT=true`. On each start, `start.sh` runs `restore-snapshot.mjs` before
`umbradb run`:

- If the database is empty, the script downloads the network's newest snapshot from
  `https://snapshots.umbradb.com/snapshots.json` and checks its SHA-256.
- It then runs `umbradb restore`, which checks the chain, the block at the snapshot's height and the ledger state root
  against the node.
- If the database is not empty, it is left as it is, and `run` continues from its last block.

If the restore fails, the container exits with the reason in its log, and UmbraDB does not start. It never syncs from
block 0 instead. That covers an index or a download that cannot be reached, a network without a snapshot (stagenet and
undeployed have none), and a restore that `umbradb restore` refuses, for example because a mounted configuration lacks a
module the snapshot names. The database stays empty, so fix the cause and start the container again. With a restart
policy, as in `compose.yaml`, Docker keeps trying until then. To sync from block 0, set `UMBRADB_RESTORE_SNAPSHOT=false`.

Give `UMBRADB_SNAPSHOT_DIR` (default `/snapshot`) a volume with room: Preprod's backup is 4.7 GB compressed and about 33
GB decompressed. The decompressed file is deleted once it is restored. After a refused restore it stays, so the next
start does not download it again.

**By hand.** Run the restore with the same settings as `run`, against the empty database, and then start the image
normally:

```sh
docker run --rm -v "$PWD:/backup" -e UMBRADB_NETWORK=… -e UMBRADB_NODE_URL=… -e UMBRADB_DB_HOST=… \
  ghcr.io/midnightntwrk/umbradb restore /backup/<file>.backup --config /app/umbradb.config.ts
```

The restore writes the history into the container. Every `run` exports it again from the database, so the next
container does not need that file.

## Not included

- **PostgreSQL.** Supply it yourself, or use the example in `compose.yaml`.
- **`umbradb backup`.** It needs `pg_dump`, which is not in the image.
- **GPUs.** `umbradb-pir` answers on the CPU only.
