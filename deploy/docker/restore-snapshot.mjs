// A new database's first state: the newest snapshot of its network from the published index, restored with
// `umbradb restore`. start.sh runs it before `umbradb run` when UMBRADB_RESTORE_SNAPSHOT=true (deploy/docker/README.md).
//
// A database that is not empty is left as it is. An empty one is restored, or the script fails and `umbradb run` does
// not start: whoever asked for a snapshot never gets a sync from block 0 instead. A restore is one transaction, so a
// failure or a stop leaves the database empty, and the next start tries again. The downloaded backup is deleted once it
// is restored, so a start after a refused restore does not download it again.
//
//   UMBRADB_NETWORK         required: the network whose snapshot to restore
//   UMBRADB_SNAPSHOT_INDEX  the index (default https://snapshots.umbradb.com/snapshots.json)
//   UMBRADB_SNAPSHOT_DIR    room for the decompressed backup (default /snapshot)
//   UMBRADB_DB_*            as umbradb.config.ts
//   UMBRADB_HISTORY_FILE    as umbradb.config.ts: deleted before the restore, which writes it
//   HTTPS_PROXY             an HTTP CONNECT proxy for the index and the download, not for the node
//
// Trust: the restore checks the chain, the block at the snapshot's height and the ledger state root against the node;
// the other tables are trusted as published.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, mkdir, readdir, rename, rm, statfs } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import tls from "node:tls";
import { createZstdDecompress } from "node:zlib";
import postgres from "postgres";

const env = (name, fallback) => {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
};
const log = (line) => console.log(`restore-snapshot: ${line}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const network = env("UMBRADB_NETWORK");
if (network === undefined) {
  log("UMBRADB_NETWORK is not set");
  process.exit(2);
}
const indexUrl = env("UMBRADB_SNAPSHOT_INDEX", "https://snapshots.umbradb.com/snapshots.json");
const dir = env("UMBRADB_SNAPSHOT_DIR", "/snapshot");
const historyFile = env("UMBRADB_HISTORY_FILE", "/tmp/umbradb.history.json");
const database = {
  host: env("UMBRADB_DB_HOST"),
  port: env("UMBRADB_DB_PORT", "5432"),
  user: env("UMBRADB_DB_USER", "umbradb"),
  name: env("UMBRADB_DB_NAME", `umbradb_${network}`),
  password: env("UMBRADB_DB_PASSWORD"),
  ssl: env("UMBRADB_DB_SSL"),
};
if (database.host === undefined) {
  log("UMBRADB_DB_HOST is not set");
  process.exit(2);
}
if (!URL.canParse(indexUrl)) {
  log("UMBRADB_SNAPSHOT_INDEX is not a URL");
  process.exit(2);
}
const PROXY_VARIABLES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NODE_USE_ENV_PROXY"];

// --- HTTPS GET, through the CONNECT proxy when one is set ---------------------------------------------------------

function proxyFor(url) {
  const proxy = env("HTTPS_PROXY") ?? env("https_proxy");
  if (proxy === undefined) return null;
  const noProxy = (env("NO_PROXY") ?? env("no_proxy") ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  const host = url.hostname;
  if (noProxy.some((item) => item === "*" || host === item || host.endsWith(item.startsWith(".") ? item : `.${item}`))) {
    return null;
  }
  return new URL(proxy);
}

/** A TLS socket to the URL's host, tunnelled through the proxy. */
function tunnel(proxy, url) {
  const port = url.port || "443";
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: proxy.hostname,
      port: proxy.port || 80,
      method: "CONNECT",
      path: `${url.hostname}:${port}`,
      headers: { host: `${url.hostname}:${port}` },
      timeout: 30_000,
    });
    request.on("connect", (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`the proxy refused ${url.hostname}:${port} (HTTP ${response.statusCode})`));
        return;
      }
      resolve(tls.connect({ socket, servername: url.hostname }));
    });
    request.on("timeout", () => request.destroy(new Error("the proxy did not answer")));
    request.on("error", reject);
    request.end();
  });
}

/** The response to a GET of `href` (https only), status 200, or an error that names the host, never the query. */
async function get(href) {
  const url = new URL(href);
  if (url.protocol !== "https:") throw new Error(`${url.protocol} is not https:`);
  const proxy = proxyFor(url);
  const socket = proxy === null ? null : await tunnel(proxy, url);
  return new Promise((resolve, reject) => {
    // Node uses createConnection only when there is no agent: with `agent: false` it makes an agent of its own,
    // which resolves the host and connects directly, and on a network with no DNS or route out (the VM's) that fails.
    // With no agent, Node does not know https's default port either and sends `Host: <host>:80`, which a signed link
    // (the download's) refuses: defaultPort keeps the Host header the URL's.
    const request = https.get(url, {
      timeout: 60_000,
      ...(socket === null ? { agent: false } : { createConnection: () => socket, defaultPort: 443 }),
    });
    request.on("response", (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`GET ${url.host}${url.pathname}: HTTP ${response.statusCode}`));
        return;
      }
      resolve(response);
    });
    request.on("timeout", () => request.destroy(new Error(`GET ${url.host}${url.pathname}: timed out`)));
    request.on("error", reject);
  });
}

async function retried(what, attempts, action) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await action();
    } catch (error) {
      log(`${what} failed (attempt ${attempt} of ${attempts}): ${error instanceof Error ? error.message : error}`);
      if (attempt === attempts) throw error;
      await sleep(Math.min(60_000, 5_000 * 2 ** (attempt - 1)));
    }
  }
}

// --- The database -----------------------------------------------------------------------------------------------

// As UmbraDB maps the same settings (src/db/postgres.ts, driverConnectionOptions).
function connect() {
  const { host, user, name, password } = database;
  const port = Number(database.port);
  const socket = host.startsWith("/");
  const mode = database.ssl ?? (socket || ["localhost", "127.0.0.1", "::1"].includes(host) ? "disable" : "require");
  const ssl = mode === "disable" ? false : mode === "require" ? "require" : { rejectUnauthorized: true, host };
  return postgres({
    host: [host],
    port: [port],
    ...(socket ? { path: `${host}/.s.PGSQL.${port}` } : {}),
    user,
    database: name,
    ...(password === undefined ? {} : { password }),
    ssl,
    max: 1,
    connect_timeout: 10,
    onnotice: () => {},
  });
}

async function query(sql) {
  const client = connect();
  try {
    return await client.unsafe(sql);
  } finally {
    await client.end({ timeout: 5 });
  }
}

/** Whether the database holds nothing `umbradb restore` would refuse (its own check is the one that counts). */
async function isEmpty() {
  const [row] = await query(`SELECT (SELECT count(*) FROM pg_namespace
                   WHERE nspname NOT IN ('public', 'information_schema') AND nspname NOT LIKE 'pg\\_%')
               + (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public')
               + (SELECT count(*) FROM pg_extension WHERE extname <> 'plpgsql') AS n`);
  return Number(row.n) === 0;
}

async function waitForDatabase() {
  for (let attempt = 1; ; attempt++) {
    try {
      await query("SELECT 1");
      return;
    } catch (error) {
      if (attempt % 30 === 1) log(`waiting for the database: ${error.message}`);
      await sleep(2_000);
    }
  }
}

// --- The steps --------------------------------------------------------------------------------------------------

/** Ends the script, and so the container (start.sh), with the database still empty. */
function fail(reason, code = 1) {
  log(reason);
  log("UmbraDB does not start without the snapshot; to sync from block 0, set UMBRADB_RESTORE_SNAPSHOT=false");
  process.exit(code);
}

/** The index's entry for the network, checked, or null when it has none. */
async function snapshotEntry() {
  const response = await get(indexUrl);
  let text = "";
  for await (const chunk of response) {
    text += chunk;
    if (text.length > 1_000_000) throw new Error("the index is over 1 MB");
  }
  const entry = JSON.parse(text)?.snapshots?.[network];
  if (entry === undefined || entry === null || entry.available !== true) return null;
  const { file, sha256, url, height, bytes } = entry;
  if (typeof file !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.backup\.zst$/.test(file)) throw new Error("the index's file name is not a backup's");
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) throw new Error("the index's sha256 is not one");
  if (typeof url !== "string" || !url.startsWith("https://")) throw new Error("the index's url is not https");
  return { file, sha256, url, height, bytes };
}

/** Downloads and decompresses the snapshot into `target`, checking the compressed file's SHA-256 on the way. */
async function download(entry, target) {
  const partial = `${target}.part`;
  const response = await get(entry.url);
  const hash = createHash("sha256");
  let received = 0;
  let reported = 0;
  const hashing = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      received += chunk.length;
      if (received - reported >= 512 * 1024 * 1024) {
        reported = received;
        log(`downloaded ${(received / 1e9).toFixed(1)} of ${(entry.bytes / 1e9).toFixed(1)} GB`);
      }
      callback(null, chunk);
    },
  });
  try {
    await pipeline(response, hashing, createZstdDecompress(), createWriteStream(partial, { mode: 0o600, flush: true }));
    const actual = hash.digest("hex");
    if (actual !== entry.sha256) throw new Error(`the download's SHA-256 is ${actual}, not the index's ${entry.sha256}`);
    await rename(partial, target);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

/** `umbradb restore`'s exit code; it reaches the node as `umbradb run` does, so without the download's proxy. */
function restore(file) {
  const childEnv = { ...process.env };
  for (const name of PROXY_VARIABLES) delete childEnv[name];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["/app/dist/cli/main.js", "restore", file, "--config", "/app/umbradb.config.ts"], {
      stdio: "inherit",
      env: childEnv,
    });
    const forward = (signal) => child.kill(signal);
    process.on("SIGTERM", forward);
    process.on("SIGINT", forward);
    child.on("exit", (code, signal) => resolve(code ?? (signal === null ? 1 : 128)));
  });
}

/** Removes what earlier starts left in the directory, partial downloads included, but for the backup `kept`. */
async function removeBackups(kept) {
  for (const name of await readdir(dir)) {
    if (/\.backup(\.part)?$/.test(name) && join(dir, name) !== kept) await rm(join(dir, name), { force: true });
  }
}

async function main() {
  await mkdir(dir, { recursive: true });
  await waitForDatabase();
  if (!(await isEmpty())) {
    log("the database is not empty: nothing to restore");
    await removeBackups();
    return;
  }

  let entry;
  try {
    entry = await retried("reading the snapshot index", 5, snapshotEntry);
  } catch {
    return fail(`the snapshot index cannot be read (above): ${indexUrl}`);
  }
  if (entry === null) return fail(`the snapshot index has no snapshot of ${network}: ${indexUrl}`);
  log(`${network}: ${entry.file}, height ${entry.height}, ${(entry.bytes / 1e9).toFixed(2)} GB compressed`);

  // Named by the checksum it was checked against, so a backup that an earlier start left is the one the index names.
  const backupOf = ({ sha256 }) => join(dir, `${sha256}.backup`);
  let target = backupOf(entry);
  await removeBackups(target);
  if (await access(target).then(() => true, () => false)) {
    log("downloaded by an earlier start");
  } else {
    const free = await statfs(dir).then((stats) => stats.bavail * stats.bsize, () => null);
    if (free !== null) log(`${(free / 1e9).toFixed(1)} GB free in ${dir}`);
    const start = Date.now();
    try {
      // A retry reads the index again: its links expire, and it may name a newer snapshot by then.
      let attempt = 0;
      await retried("the download", 3, async () => {
        if (attempt++ > 0) entry = (await snapshotEntry()) ?? entry;
        target = backupOf(entry);
        await download(entry, target);
      });
    } catch {
      return fail("the snapshot cannot be downloaded (above)");
    }
    log(`downloaded and decompressed in ${Math.round((Date.now() - start) / 1000)} s`);
  }

  await rm(historyFile, { force: true });
  const start = Date.now();
  const code = await restore(target);
  if (code >= 128) {
    log(`the restore was stopped (exit ${code}); the next start begins it again`);
    process.exit(code);
  }
  if (code !== 0) return fail(`the restore failed (exit ${code}, above); the next start uses the same download`, code);
  await rm(target, { force: true });
  log(`restored height ${entry.height} in ${Math.round((Date.now() - start) / 1000)} s`);
}

await main();
