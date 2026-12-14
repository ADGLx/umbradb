import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TapeNode } from "../../tools/tape/index.js";
import {
  continuedProblems,
  midChainProblems,
  networkProblems,
  restoreProblems,
  resumeProblems,
  sameHashProblems,
  secondTabProblems,
  startProblems,
  syncedProblems,
} from "./browser-checks.js";
import {
  apiChannel,
  BROWSER_TEST_TIMEOUT_MS,
  backupThrough,
  call,
  contentsHashOf,
  eventWhen,
  type PageBench,
  pageBench,
  pageUrl,
  readOf,
  restoreThrough,
  statusOf,
  statusWhen,
} from "./browser-harness.js";
import { type ChromeBrowser, chromeVersion, launchChrome } from "./chrome.js";
import { nodeRun } from "./node-run.js";
import {
  browserChain,
  continueSession,
  headSession,
  heldBefore,
  heldClock,
  KEPT_OPEN,
  otherGenesisSession,
  raisedHeadSession,
  restoreSession,
  resumeSession,
  syncSession,
} from "./tapes.js";

/**
 * The browser build in headless Chrome. One page build with the tests' configuration (`./fixtures/configuration.ts`) is
 * served for the file; each test starts Chrome on a profile of its own
 * (`./chrome.ts`: the machine's Chrome over the DevTools protocol, no test dependency) and a tape node serving the
 * browser tapes (`./tapes.ts`); everything is read through the page's own calls (`window.umbradb`: the admin endpoints'
 * `/status`, the contents hash, reads of the workers' databases; the page's backup and restore as the user makes them).
 * A machine without Chrome fails these tests, naming `UMBRADB_CHROME`; none is skipped. The committed negative controls
 * are `./browser.negative-control.test.ts`.
 *
 * The page runs the core on the engine (`browser/src/process-worker.ts`): nothing listens; the module API and admin run
 * through the process's fetch-style handlers, the subscriptions on a channel of their own.
 */

const chain = browserChain();
const params = (more: Readonly<Record<string, string>>): Record<string, string> => ({ genesis: chain.genesis, ...more });

let bench: PageBench;
const browsers: ChromeBrowser[] = [];
const nodes: TapeNode[] = [];
const directories: string[] = [];

/** Chrome on a new profile, closed after the file. */
async function chrome(): Promise<ChromeBrowser> {
  const browser = await launchChrome();
  browsers.push(browser);
  return browser;
}

/** A tape node serving `records` (on `clock`, a hold's), closed after the file. */
async function tapeNode(records: Parameters<typeof TapeNode.start>[0]["records"], clock?: ReturnType<typeof heldClock>["clock"]): Promise<TapeNode> {
  const node = await TapeNode.start({ records, ...(clock === undefined ? {} : { clock }) });
  nodes.push(node);
  return node;
}

beforeAll(async () => {
  // Fails here, naming UMBRADB_CHROME, on a machine without Chrome.
  expect(chromeVersion()).toMatch(/Chrom/);
  bench = await pageBench();
}, BROWSER_TEST_TIMEOUT_MS);

afterAll(async () => {
  // Each Chrome is closed with bounded waits, then killed (`./chrome.ts`); one that fails to end does not keep the
  // others, the nodes or the page's server open: its failure is reported once everything else is closed.
  const failures: unknown[] = [];
  for (const browser of browsers.splice(0)) await browser.close().catch((error: unknown) => failures.push(error));
  for (const node of nodes.splice(0)) await node.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  await bench?.close();
  if (failures.length > 0) throw new AggregateError(failures, `${failures.length} Chrome process(es) did not end`);
}, BROWSER_TEST_TIMEOUT_MS);

describe("the browser build in headless Chrome", () => {
  it(
    "in memory: the core and the ledger worker run in workers on PGlite under " +
      "the development opt-in; the page's requests go to its own files and the node only",
    async () => {
      const node = await tapeNode([...headSession(chain, 3n), ...syncSession(chain, 3n, 9n)]);
      const browser = await chrome();
      const tab = await browser.open(pageUrl(bench.server.origin, params({ node: node.url })));
      const core = await statusWhen(tab, "core", (s) => s.cursor === "9" && s.state === "following", "following at 9");
      expect(syncedProblems("the core", core, 9n)).toEqual([]);

      // Two workers besides the page: the core's and the ledger worker.
      expect(tab.workers.map((url) => new URL(url).pathname).sort()).toEqual(["/core-worker.js", "/ledger-worker.js"]);
      // The ledger worker parsed every transaction of the blocks it was given (heights 4 and 6).
      const parsed = await readOf(tab, "core", "SELECT height, count(*)::int AS n FROM core_block_parsed.transactions GROUP BY height ORDER BY height");
      expect(parsed.rows).toEqual([
        { height: "4", n: 2 },
        { height: "6", n: 3 },
      ]);
      const results = await readOf(tab, "core", "SELECT count(*)::int AS n FROM core_block_parsed.transactions WHERE outcome = 'success'");
      expect(results.rows).toEqual([{ n: 5 }]);
      // The admin endpoints, as calls on the worker's channel: live while the worker's heartbeat ticks, ready.
      const live = await call<{ status: number; body: { live: boolean; heartbeatAgeMs: number } }>(tab, "core", "admin", "/health/live");
      expect(live).toMatchObject({ status: 200, body: { live: true, livenessTimeoutMs: 30_000 } });
      // The worker's own heartbeat (`performance.now()`), ticking every second.
      expect(live?.body.heartbeatAgeMs).toBeGreaterThanOrEqual(0);
      expect(live?.body.heartbeatAgeMs).toBeLessThan(10_000);
      expect(await call(tab, "core", "admin", "/health/ready")).toMatchObject({ status: 200, body: { ready: true } });
      expect(await call(tab, "core", "admin", "/metrics")).toMatchObject({ status: 404 });
      // PGlite under the development opt-in, which the browser build sets (the configuration does not).
      const config = (await call<{ body: { core: { settings: Record<string, unknown> }; network: unknown } }>(tab, "core", "admin", "/config"))?.body;
      expect(config?.core.settings.developmentOptIn).toBe(true);
      // The database setting's parts are shown; PGlite in memory has no password.
      expect(config?.core.settings.database).toEqual({ kind: "pglite", memory: true });
      const version = await readOf(tab, "core", "SELECT version() AS v");
      expect(String(version.rows[0]?.v)).toMatch(/^PostgreSQL 18\.\d+ .*emscripten/i);
      // Nothing listens: the module API and admin run through the handlers.
      expect(config?.network).toEqual({ api: "mounted", admin: "mounted" });
      // The module API's fetch-style handler: the handler's answer written as the module API writes JSON (a bigint as
      // its decimal text), the jsonb integers beyond 2^53 kept exactly, with the core's headers.
      const answer = await call<{ status: number; headers: Record<string, string>; body: string }>(tab, "core", "api", { method: "GET", path: "/probe/5" });
      expect(answer?.status).toBe(200);
      expect(answer?.body).toContain(`"big":"${9_007_199_254_740_993n + 5_000n}"`);
      expect(answer?.body).toContain('"readHeight":"9"');
      expect(answer?.headers["x-umbra-version"]).toMatch(/^\d+\.\d+\.\d+/);
      expect(answer?.headers["x-umbra-config-hash"]).toMatch(/^0x[0-9a-f]{64}$/);
      expect((await call<{ status: number }>(tab, "core", "api", { method: "GET", path: "/probe/2" }))?.status).toBe(404);
      // The subscriptions, on a channel of their own (api.connect).
      const subscriptions = await apiChannel(tab, "core", "a129");
      await subscriptions.send({ type: "subscribe", topics: ["probe.nothing"] });
      expect(await subscriptions.until(1, "the answer to an unknown topic")).toEqual([
        { type: "error", error: { code: "not-found", message: "no topic is named probe.nothing" } },
      ]);

      // The page reached nothing but its own files and the node.
      expect(networkProblems(tab.requests, { origin: bench.server.origin, node: node.url, files: bench.build.files })).toEqual([]);
    },
    BROWSER_TEST_TIMEOUT_MS,
  );

  it(
    "with OPFS: one Web Lock per database; a second tab on the same database refuses with writer-lock-held; " +
      "a reload resumes from the cursor with the same contents hash",
    async () => {
      const node = await tapeNode([...headSession(chain, 3n), ...syncSession(chain, 3n, 6n), ...KEPT_OPEN, ...resumeSession(chain, 6n)]);
      const browser = await chrome();
      const url = pageUrl(bench.server.origin, params({ node: node.url, storage: "a129" }));
      const tab = await browser.open(url);
      const core = await statusWhen(tab, "core", (s) => s.cursor === "6" && s.state === "following", "following at 6");
      expect(syncedProblems("the core", core, 6n)).toEqual([]);
      const held = await tab.evaluate<{ held: { name: string; mode: string }[] }>("navigator.locks.query()");
      expect(held.held.map((lock) => `${lock.name} ${lock.mode}`)).toEqual(["umbradb-database:a129 exclusive"]);
      const before = await contentsHashOf(tab, "core");

      // A second tab on the same database: refused, the first tab's untouched.
      const second = await browser.open(url);
      const refused = await eventWhen(second, "core", "refused");
      const secondStatus = await statusWhen(second, "core", (s) => s.state === "refused", "refused");
      const firstHash = await contentsHashOf(tab, "core");
      expect(
        secondTabProblems(
          { status: secondStatus, refused },
          { status: await statusOf(tab, "core"), cursor: core.cursor, hashBefore: before.hash, hashAfter: firstHash.hash },
        ),
      ).toEqual([]);
      await second.close();

      // A reload: the workers end, the page starts new ones on the same database, which resumes from its cursor.
      await tab.reload();
      const coreAfter = await statusWhen(tab, "core", (s) => s.state === "following", "following after the reload");
      const after = await contentsHashOf(tab, "core");
      expect(resumeProblems("the core", { cursor: core.cursor, hash: before.hash }, { status: coreAfter, ...after })).toEqual([]);
    },
    BROWSER_TEST_TIMEOUT_MS,
  );

  it(
    "the core's /status reports the head its node source holds while the loop is in an older batch: " +
      "head, node.finalizedHead, the lag and the state from it",
    async () => {
      // The loop reads head 6 and processes 4 to 6; once 4 and 5 are fetched the node finalizes 9, and the core is held
      // before 6 (its first node call of 6 unanswered until the hold is released).
      const hold = heldClock();
      const node = await tapeNode([...headSession(chain, 3n), ...heldBefore(chain, raisedHeadSession(chain, 3n, 6n, 9n), 6n)], hold.clock);
      const browser = await chrome();
      const tab = await browser.open(pageUrl(bench.server.origin, params({ node: node.url })));
      await statusWhen(tab, "core", (s) => s.cursor === "5", "the core at 5, held before 6");
      // The head the loop read is 6 (lag 1, following); the source's is 9.
      const held = await statusWhen(tab, "core", (s) => s.head === "9", "the head at 9 while held at 5", 30_000);
      expect(held).toMatchObject({ state: "syncing", cursor: "5", head: "9", lag: "4", node: { finalizedHead: "9" } });
      hold.release();
      const synced = await statusWhen(tab, "core", (s) => s.cursor === "9" && s.state === "following", "following at 9");
      expect(synced).toMatchObject({ head: "9", lag: "0", node: { finalizedHead: "9" } });
      expect(networkProblems(tab.requests, { origin: bench.server.origin, node: node.url, files: bench.build.files })).toEqual([]);
    },
    BROWSER_TEST_TIMEOUT_MS,
  );

  it(
    "the demo on the engine: the module API's subscriptions run through api.connect; " +
      "the same contents hash as Node.js; the page reaches its files and the node only",
    async () => {
      // The core is held before height 6 (its first node call of 6 unanswered until the hold is released): the
      // subscription opens at 5, then 6 to 9 commit.
      const hold = heldClock();
      const node = await tapeNode([...headSession(chain, 3n), ...heldBefore(chain, syncSession(chain, 3n, 9n), 6n)], hold.clock);
      const browser = await chrome();
      const tab = await browser.open(pageUrl(bench.server.origin, params({ node: node.url })));
      await statusWhen(tab, "core", (s) => s.cursor === "5", "the core at 5, held before 6");
      const subscriptions = await apiChannel(tab, "core", "l58");
      await subscriptions.send({ type: "subscribe", topics: ["probe.heights"] });
      expect(await subscriptions.until(1, "the subscription's acknowledgement")).toEqual([
        { type: "subscribed", topics: ["probe.heights"], height: "5" },
      ]);
      // Still held: nothing has moved past 5.
      expect((await statusOf(tab, "core"))?.cursor).toBe("5");

      hold.release();
      const core = await statusWhen(tab, "core", (s) => s.cursor === "9" && s.state === "following", "following at 9");
      expect(syncedProblems("the core", core, 9n)).toEqual([]);
      // The subscription got a frame for each height the core committed after it opened, in order, with its hash.
      const values = await subscriptions.until(5, "the frames of 6 to 9");
      expect(values.slice(1)).toEqual(
        chain.blocks.slice(6, 10).map((block) => ({
          type: "height",
          height: `${block.height}`,
          hash: block.hex,
          messages: [{ topic: "probe.heights", value: { height: `${block.height}` } }],
        })),
      );
      // The same contents hash as Node.js on the same tape and configuration.
      const chosen = await eventWhen(tab, "core", "chosen");
      const inChrome = await contentsHashOf(tab, "core");
      const inNode = await nodeRun([...headSession(chain, 3n), ...syncSession(chain, 3n, 9n)], params({}), 9n);
      expect(sameHashProblems({ start: chosen.start, status: core, ...inChrome }, inNode)).toEqual([]);
      expect(networkProblems(tab.requests, { origin: bench.server.origin, node: node.url, files: bench.build.files })).toEqual([]);
    },
    BROWSER_TEST_TIMEOUT_MS,
  );

  it(
    "an empty profile records S as the node's finalized head at creation",
    async () => {
      const node = await tapeNode([...headSession(chain, 5n), ...syncSession(chain, 5n, 7n)]);
      const browser = await chrome();
      const tab = await browser.open(pageUrl(bench.server.origin, params({ node: node.url, storage: "a130" })));
      const chosen = await eventWhen(tab, "core", "chosen");
      await statusWhen(tab, "core", (s) => s.cursor === "7" && s.state === "following", "following at 7");
      const identity = await readOf(tab, "core", "SELECT start_height FROM core_chain.identity");
      const config = await readOf(tab, "core", "SELECT start FROM core_chain.config WHERE entry_id = 'core'");
      const first = await readOf(tab, "core", "SELECT min(height) AS h FROM core_block_commit.blocks");
      expect(
        startProblems(5n, {
          chosen: chosen.start,
          identityStart: (identity.rows[0]?.start_height as string | undefined) ?? null,
          configStart: (config.rows[0]?.start as string | undefined) ?? null,
          firstBlock: (first.rows[0]?.h as string | undefined) ?? null,
        }),
      ).toEqual([]);
      // The page keeps S for its OPFS database (a reload or a second tab runs it with the same configuration).
      expect(await tab.evaluate("localStorage.getItem('umbradb-start:a130')")).toBe("5");
    },
    BROWSER_TEST_TIMEOUT_MS,
  );

  it(
    "enabling core-ledger-state without a restored backup refuses startup, naming it (S above 0)",
    async () => {
      const node = await tapeNode([...headSession(chain, 5n), ...syncSession(chain, 5n, 7n)]);
      const browser = await chrome();
      const modules = "core-chain-events,core-block-parsed,core-tx-results,core-ledger-state";
      const tab = await browser.open(pageUrl(bench.server.origin, params({ node: node.url, modules })));
      const refused = await eventWhen(tab, "core", "refused");
      const status = await statusWhen(tab, "core", (s) => s.state === "refused", "refused");
      expect(midChainProblems("core-ledger-state", status, refused)).toEqual([]);
    },
    BROWSER_TEST_TIMEOUT_MS,
  );

  it(
    "backing up the page's database and restoring the file in a fresh profile runs every check and " +
      "continues from its height + 1; the page reaches its files and the node only",
    async () => {
      // The tape's sessions, one per connection, in order: the first profile's head question and sync from S 3 to 6;
      // then the fresh profile's restores that reach the node — another chain's genesis, a head below the backup and
      // the backup —; then the restored core going on to 9. The restores refused before the node is
      // asked make no connection.
      const node = await tapeNode([
        ...headSession(chain, 3n),
        ...syncSession(chain, 3n, 6n),
        ...KEPT_OPEN,
        ...otherGenesisSession(),
        ...restoreSession(chain, 5n, 6n),
        ...restoreSession(chain, 6n, 6n),
        ...continueSession(chain, 6n, 9n),
      ]);
      const directory = mkdtempSync(join(tmpdir(), "umbradb-a131-"));
      directories.push(directory);
      const url = (more: Readonly<Record<string, string>>): string =>
        pageUrl(bench.server.origin, params({ node: node.url, storage: "a131", ...more }));
      const reachable = { origin: bench.server.origin, node: node.url, files: bench.build.files };

      // The first profile: the page syncs its OPFS database from S 3 to 6, and the user backs it up.
      const first = await chrome();
      await first.saveDownloads(directory);
      const tab = await first.open(url({}));
      await statusWhen(tab, "core", (s) => s.cursor === "6" && s.state === "following", "following at 6");
      const hashThen = await contentsHashOf(tab, "core");
      const { saved, path } = await backupThrough(first, tab);
      const notABackup = join(directory, "not-a.backup");
      writeFileSync(notABackup, "SELECT 1;\n");
      expect(networkProblems(tab.requests, reachable)).toEqual([]);

      // The same profile, its database not empty: refused first (the first tab closed, so its Web Lock is free).
      await tab.close();
      const notEmpty = await restoreThrough(await first.open(url({ restore: "1" })), path);

      // A fresh profile: a page configured with other modules, then the page with the backup's configuration.
      const second = await chrome();
      const otherModules = await second.open(url({ restore: "1", modules: "core-chain-events" }));
      const history = await restoreThrough(otherModules, path);
      await otherModules.close();
      const fresh = await second.open(url({ restore: "1" }));
      const format = await restoreThrough(fresh, notABackup);
      const genesis = await restoreThrough(fresh, path);
      const head = await restoreThrough(fresh, path);
      // After four refusals the target is still empty, or this restore would be refused restore-target-not-empty.
      const restored = await restoreThrough(fresh, path);
      expect(
        restoreProblems([
          { what: "the backup into the first profile's database", expected: "restore-target-not-empty", record: notEmpty },
          { what: "the backup with other modules configured", expected: "backup-history-mismatch", record: history },
          { what: "a file that is no backup", expected: "backup-format-unknown", record: format },
          { what: "the backup against another chain", expected: "backup-genesis-mismatch", record: genesis },
          { what: "the backup above the node's head", expected: "backup-block-not-finalized", record: head },
          { what: "the backup", expected: "restored", record: restored },
        ]),
      ).toEqual([]);

      // The restored core goes on from 7 to 9, as one that never stopped.
      const status = await statusWhen(fresh, "core", (s) => s.cursor === "9" && s.state === "following", "following at 9");
      const blocks = await readOf(fresh, "core", "SELECT height FROM core_block_commit.blocks ORDER BY height");
      const continued = await contentsHashOf(fresh, "core");
      const uninterrupted = await nodeRun([...headSession(chain, 3n), ...syncSession(chain, 3n, 9n)], params({}), 9n);
      expect(
        continuedProblems({ saved, hashThen }, restored, {
          keptStart: await fresh.evaluate("localStorage.getItem('umbradb-start:a131')"),
          chosen: (await eventWhen(fresh, "core", "chosen")).start,
          status,
          blocks: blocks.rows.map((row) => String(row.height)),
          ...continued,
        }, uninterrupted),
      ).toEqual([]);
      expect(networkProblems(fresh.requests, reachable)).toEqual([]);
    },
    BROWSER_TEST_TIMEOUT_MS,
  );

  it(
    "the same tape and configuration in Chrome and in Node.js on PGlite give equal contents hashes",
    async () => {
      const records = [...headSession(chain, 3n), ...syncSession(chain, 3n, 9n)];
      const node = await tapeNode(records);
      const browser = await chrome();
      const tab = await browser.open(pageUrl(bench.server.origin, params({ node: node.url })));
      const chosen = await eventWhen(tab, "core", "chosen");
      const status = await statusWhen(tab, "core", (s) => s.cursor === "9" && s.state === "following", "following at 9");
      const inChrome = await contentsHashOf(tab, "core");
      const inNode = await nodeRun(records, params({}), 9n);
      expect(sameHashProblems({ start: chosen.start, status, ...inChrome }, inNode)).toEqual([]);
    },
    BROWSER_TEST_TIMEOUT_MS,
  );
});
