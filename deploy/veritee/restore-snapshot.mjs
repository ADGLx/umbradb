// A new database's first state: the newest snapshot of the network from the umbradb host's snapshot index, restored
// with `umbradb restore` before `umbradb run` starts (deploy/veritee/README.md, "Starting from a snapshot"). Run once
// per boot, before the app, as the image's umbradb user:
//
//   node /app/restore-snapshot.mjs
//
// It ends by writing UMBRADB_SNAPSHOT_DIR/done, which the deployment's app waits for, whatever happened: restored, not
// needed (the database is not empty), not possible (no snapshot, a download or a restore that failed). Every case but
// "restored" leaves the database empty, and `umbradb run` then syncs from 0, as it would without this. A restore is
// one transaction, so a stop part-way (a reboot) leaves the database empty and no done file: the next run starts over.
//
//   UMBRADB_NETWORK         required: the network whose snapshot to restore
//   UMBRADB_SNAPSHOT_INDEX  the index (default https://snapshots.umbradb.zkdojo.com/snapshots.json); off: no restore
//   UMBRADB_SNAPSHOT_DIR    a directory on the database's disk for the decompressed backup and the done file
//                           (default /snapshot); the backup is deleted after the restore
//   UMBRADB_DB_HOST, UMBRADB_DB_USER, UMBRADB_DB_NAME, UMBRADB_DB_PASSWORD, UMBRADB_DB_PORT: as umbradb.config.ts
//   UMBRADB_HISTORY_FILE    as umbradb.config.ts: deleted before the restore, which writes it
//   HTTPS_PROXY             an HTTP CONNECT proxy for the index and the download (not for the node, which the
//                           restore reaches as `umbradb run` does)
//
// Trust: the index and the file come from the umbradb host, which is not attested. The download is checked against the
// index's SHA-256, and the restore checks the chain's identity, the block at the snapshot's height and the ledger state
// root against the node; the other tables are the host's (docs/operator-guide.md, "Restoring a backup").
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, statfs, writeFile, access } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import tls from "node:tls";
import { createZstdDecompress } from "node:zlib";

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
const indexUrl = env("UMBRADB_SNAPSHOT_INDEX", "https://snapshots.umbradb.zkdojo.com/snapshots.json");
const dir = env("UMBRADB_SNAPSHOT_DIR", "/snapshot");
const historyFile = env("UMBRADB_HISTORY_FILE", "/tmp/umbradb.history.json");
const database = {
  host: env("UMBRADB_DB_HOST", "/var/run/postgresql"),
  port: env("UMBRADB_DB_PORT", "5432"),
  user: env("UMBRADB_DB_USER", "umbradb"),
  name: env("UMBRADB_DB_NAME", `umbradb_${network}`),
  password: env("UMBRADB_DB_PASSWORD"),
};
const doneFile = join(dir, "done");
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

function psql(sql) {
  const result = spawnSync(
    "psql",
    ["-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-h", database.host, "-p", database.port, "-U", database.user,
      "-d", database.name, "-c", sql],
    { encoding: "utf8", env: { ...process.env, ...(database.password === undefined ? {} : { PGPASSWORD: database.password }) } },
  );
  if (result.status !== 0) throw new Error(`psql: ${(result.stderr || result.error?.message || "").trim()}`);
  return result.stdout.trim();
}

/** Whether the database holds nothing `umbradb restore` would refuse (its own check is the one that counts). */
function isEmpty() {
  return (
    psql(`SELECT (SELECT count(*) FROM pg_namespace
                   WHERE nspname NOT IN ('public', 'information_schema') AND nspname NOT LIKE 'pg\\_%')
               + (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public')
               + (SELECT count(*) FROM pg_extension WHERE extname <> 'plpgsql')`) === "0"
  );
}

async function waitForDatabase() {
  for (let attempt = 1; ; attempt++) {
    try {
      psql("SELECT 1");
      return;
    } catch (error) {
      if (attempt % 30 === 1) log(`waiting for the database: ${error.message}`);
      await sleep(2_000);
    }
  }
}

// --- The steps --------------------------------------------------------------------------------------------------

async function finish(outcome, details = {}) {
  await writeFile(doneFile, `${JSON.stringify({ outcome, at: new Date().toISOString(), ...details })}\n`);
  log(`done: ${outcome}`);
  process.exit(0);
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
    await pipeline(response, hashing, createZstdDecompress(), createWriteStream(partial, { mode: 0o600 }));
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

async function main() {
  await mkdir(dir, { recursive: true });
  if (await access(doneFile).then(() => true, () => false)) {
    log(`${doneFile} is there: nothing to do`);
    return;
  }
  if (indexUrl === "off") return finish("disabled");
  await waitForDatabase();
  if (!isEmpty()) return finish("existing-database");

  // Whatever an interrupted run left: a partial download or a backup that was not restored.
  for (const name of await readdir(dir)) await rm(join(dir, name), { force: true, recursive: true });

  let entry;
  try {
    entry = await retried("reading the snapshot index", 5, snapshotEntry);
  } catch {
    return finish("index-unavailable");
  }
  if (entry === null) return finish("no-snapshot");
  log(`${network}: ${entry.file}, height ${entry.height}, ${(entry.bytes / 1e9).toFixed(2)} GB compressed`);
  const free = await statfs(dir).then((stats) => stats.bavail * stats.bsize, () => null);
  if (free !== null) log(`${(free / 1e9).toFixed(1)} GB free in ${dir}`);

  const downloadStart = Date.now();
  let target;
  try {
    // A retry reads the index again: its links expire, and it may name a newer snapshot by then.
    let attempt = 0;
    await retried("the download", 3, async () => {
      if (attempt++ > 0) entry = (await snapshotEntry()) ?? entry;
      target = join(dir, entry.file.replace(/\.zst$/, ""));
      await download(entry, target);
    });
  } catch {
    return finish("download-failed", { file: entry.file });
  }
  const downloaded = Math.round((Date.now() - downloadStart) / 1000);
  log(`downloaded and decompressed in ${downloaded} s`);

  await rm(historyFile, { force: true });
  const restoreStart = Date.now();
  const code = await restore(target);
  const restored = Math.round((Date.now() - restoreStart) / 1000);
  await rm(target, { force: true });
  const details = { file: entry.file, height: entry.height, sha256: entry.sha256, downloadSeconds: downloaded, restoreSeconds: restored };
  if (code === 0) return finish("restored", details);
  if (code >= 128) {
    log(`the restore was stopped (exit ${code}); the next run starts over`);
    process.exit(code);
  }
  log(`the restore failed (exit ${code}, above); umbradb run syncs from 0`);
  return finish("restore-failed", { ...details, exitCode: code });
}

await main();
