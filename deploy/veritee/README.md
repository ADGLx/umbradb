# UmbraDB's container image for TEE deployment

This builds the container image that runs UmbraDB in a [Veritee](https://github.com/input-output-hk/veritee-vm)
confidential VM. The Veritee team does the TEE packaging, deployment and registration from their repository: the
preview project is `projects/umbradb-preview`, documented in `docs/umbradb-preview.md` there. This repository provides
the image and its contract.

| Path | What it is |
|---|---|
| `Dockerfile`, `Dockerfile.dockerignore` | The image: UmbraDB and PostgreSQL 18, built from the repository root |
| `umbradb.config.ts` | The configuration baked into the image as `/app/umbradb.config.ts`: fixed modules, settings from the environment |
| `healthcheck.mjs` | The image's `HEALTHCHECK`: UmbraDB's readiness |
| `start.sh` | The entrypoint: the `umbradb` CLI, which exports the database's history before `run` |
| `restore-snapshot.mjs` | A new database's first state: the newest snapshot of the network, restored before `run` |

```sh
docker build -f deploy/veritee/Dockerfile -t umbradb-veritee .
```

The workflow `.github/workflows/umbradb-veritee.yml` publishes it for `linux/amd64` to
`ghcr.io/midnightntwrk/umbradb-veritee`. The name marks it as the Veritee build: PostgreSQL bundled, modules fixed.
The package is public. Run the workflow from the Actions tab, or push a tag named `umbradb-veritee/<anything>`. Its
summary gives the digest and whether the image can be pulled anonymously.

Hand over the **digest**, not a tag, from an image that is public. The Warden pulls the image by digest to reproduce
the application disk.

## The contract

- **Configuration.** The modules are fixed in `umbradb.config.ts`, so what is stored is fixed by the image digest. It
  runs the umbradb host's core modules (`deploy/umbradb.config.ts`) and loads every module the host's snapshots name
  (see below). Everything about where it runs comes
  from `UMBRADB_*` variables, listed at the top of that file. `UMBRADB_NETWORK` and `UMBRADB_NODE_URL` are required.
  In a TEE they must be set where they are measured (for Veritee, the Compose file), not read from the persistent
  disk. A missing or invalid variable fails `umbradb run` with a message naming it.
- **One image, two roles.** A Veritee application disk embeds a single application image, so the image also contains
  PostgreSQL 18. Its base image is the repository's one PostgreSQL pin, `postgres:18-alpine` in
  `test/postgres-image.ts`. The deployment runs it once as the database, with its own command, and once as UmbraDB
  (the default entrypoint, `umbradb run --config /app/umbradb.config.ts`).
- **Users.** UmbraDB runs as `umbradb`, uid 10001. PostgreSQL runs as `postgres`, uid 70. Both exist in the image, so
  PostgreSQL's peer authentication over a shared socket can map uid 10001 to the `umbradb` role.
- **Database role.** The login needs `CREATEROLE`, because UmbraDB creates its module roles. The database is
  `umbradb_<network>` unless `UMBRADB_DB_NAME` says otherwise.
- **Ports.** The module API is on 8091 and the admin endpoints are on 8081 (defaults, on 0.0.0.0).
- **Holdings.** `confidential-holdings`, `holdings-oz-cft` and `holdings-rest-api` serve the contracts in
  `UMBRADB_HOLDINGS_CONTRACTS` (by default the cft-client test token on preview and preprod; none elsewhere, which
  leaves the modules out), with `holdings-passport` (Passport accounts as a source) and `holdings-evm-rpc` (a
  session's holdings in MetaMask). `POST /holdings-rest-api/v1/sessions/open` carries holders' secret keys: expose it
  only through the attested proxy. Sessions live in memory, so a restart drops them, unless
  `UMBRADB_PERSIST_SESSIONS=true` keeps them in the database, secret keys in clear. Leave it off until Veritee's
  persist disk is encrypted (input-output-hk/veritee-vm#20); today it is not, and it goes with the VM. Publish no
  backup of a database that has it on.
- **MetaMask.** `holdings-evm-rpc` hands out RPC URLs under `UMBRADB_PUBLIC_URL`, with the session's token in the
  path (`/holdings-evm-rpc/v1/rpc/<token>`): serve that route publicly, since a wallet takes only a URL. Its chain id
  and name per network are the umbradb host's.
- **Outbound.** The node, over `wss://` on 443; for a snapshot restore, the snapshot index and its storage host on
  443 (below).
- **Stopping.** SIGTERM lets the height in progress finish; allow about 60 seconds.
- **Health.** The image's `HEALTHCHECK` asks UmbraDB's `/health/ready` on the admin address
  (`healthcheck.mjs`): a refused or halted process stays live, so readiness is what reports it. A deployment that
  runs the image as PostgreSQL overrides it (`pg_isready` is in the image).
- **Startup order.** UmbraDB refuses, and stays refused, when its database is not reachable at startup, so start it
  only once PostgreSQL accepts connections (`pg_isready` is in the image).
- **Disk.** The preview database was 1.45 GB on 2026-12-01, caught up at height 355,791 on the umbradb host.

`umbradb config check /app/umbradb.config.ts`, given the variables, type-checks and validates the configuration
inside the image. The build runs it with sample settings.

## Starting from a snapshot

`node /app/restore-snapshot.mjs`, run once per boot before `umbradb run`, gives a new database the newest snapshot of
its network from the index at `https://snapshots.umbradb.zkdojo.com/snapshots.json`. It needs the settings of
`umbradb run` (the same `UMBRADB_*` variables), a directory on the database's disk (`UMBRADB_SNAPSHOT_DIR`), and for the
download an HTTP CONNECT proxy in `HTTPS_PROXY` when there is one. The header of the script lists its settings.

- **What it does.** A database that is not empty is left as it is. Otherwise it reads the index, downloads the file
  through the proxy, decompresses it as it arrives into the directory, and checks the download's SHA-256 against the
  index's. Then it runs `umbradb restore`, which checks the chain's identity, the block at the snapshot's height and the
  ledger state root against the node, and loads the file in one transaction. It deletes the decompressed file.
- **The done file.** It ends by writing `done` (JSON: the outcome, and for a restore the file, height, SHA-256 and
  timings) in the directory, whatever the outcome: `restored`, `existing-database`, `disabled`, `no-snapshot`,
  `index-unavailable`, `download-failed` or `restore-failed`. Every outcome but `restored` leaves the database empty,
  and `umbradb run` then syncs from 0. Start `umbradb run` only once `done` is there. A stop part-way leaves no
  `done` file and an empty database, so the next run starts over.
- **Disk.** The decompressed file and the restored database are both on the disk for the restore. Preview's file was
  2.6 GB decompressed (360 MB compressed) on 2026-12-11; Preprod's is 4.6 GB compressed, so about 33 GB decompressed at
  the same ratio.
- **Compatibility.** The configuration's history comes from the snapshot up to its height, and from
  `umbradb.config.ts` after it: a recorded module it does not run stops there, and a setting it changes takes effect
  from the next height. The build must load every module the snapshot's history names, so `umbradb.config.ts` loads
  the host's modules, with stand-ins for Preprod's private-sync modules, as `deploy/umbradb.config.ts` does. It runs
  the holdings modules from 0 (the history file's rule makes that the height after the snapshot's), so they continue
  the snapshot's revisions. Keep the two files in step when the host's modules change.
- **Trust.** The index and the file come from the umbradb host, which is not attested. The node checks cover the
  chain and the ledger state; the other tables are the host's, and the restore runs the file's SQL with the database
  login's rights (`docs/operator-guide.md`, "Restoring a backup").

## Not included

The image does not build the IPIR+SP add-on (`npm run build:native`), so it cannot run `mod-dust` or `mod-shielded`.
