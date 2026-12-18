import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { decodeDateMap, fileEtag } from "../../src/private-sync/tables/files/index.js";
import { IPIR_SP_1, type Manifest, masksToDownload, parseManifest, type SyncModule } from "../../src/private-sync/tables/index.js";
import { areaOf } from "./tables/windows.js";

/**
 * The first contact of `docs/private-sync/reaching-a-server.md`, as numbered requests to a base URL: both latest
 * manifests and the genesis check, the parameters route, a height's manifest, the date map read with `If-Match`, one
 * column block's masks, and the refusals of another genesis and of none. Each step checks the answer the page states,
 * read from the page itself ({@link firstContactPage}): each step's status and code, the masks' length, Preprod's
 * genesis and Dust era. The first step that differs throws, naming its step. It reads a server as any client does, by
 * `fetch`.
 */

/** The routes' prefix of `module`: its area's, as the real modules serve them. */
const at = (module: SyncModule): string => `/${areaOf(module).name}`;

/** The page whose first contact this runs, relative to the repository. */
export const FIRST_CONTACT_PAGE = "docs/private-sync/reaching-a-server.md";

/** What the page states of its first contact. */
export interface FirstContactPage {
  /** Per step 1 to 9: the status it states first, and the code it names with it, if any. */
  readonly steps: ReadonlyMap<number, { readonly status: number; readonly code?: string }>;
  /** The length step 6 gives one column block's masks. */
  readonly masksBytes: number;
  /** Preprod, as the page gives it: its genesis, and the Dust era's first height (stated twice, the same). */
  readonly preprod: { readonly genesis: string; readonly eraFirstHeight: number };
}

const number = (text: string): number => Number(text.replace(/,/g, ""));

/** Reads the first contact's statements from the page's text; throws naming what it does not find. */
export function firstContactPage(text = readFileSync(new URL(`../../${FIRST_CONTACT_PAGE}`, import.meta.url), "utf8")): FirstContactPage {
  const missing = (what: string): never => {
    throw new Error(`${FIRST_CONTACT_PAGE} does not state ${what}`);
  };
  const section = /## First contact\n([\s\S]*?)\n\*\*The check\.\*\*/.exec(text)?.[1] ?? missing("its first contact");
  const items = new Map<number, string>();
  for (const m of section.matchAll(/^(\d+)\. ([\s\S]*?)(?=^\d+\. |(?![\s\S]))/gm)) items.set(Number(m[1]), m[2]!.replace(/\s+/g, " "));
  const steps = new Map<number, { status: number; code?: string }>();
  for (let n = 1; n <= 9; n++) {
    const item = items.get(n) ?? missing(`step ${n}`);
    // Step 2 is "the same" as step 1.
    const at = /`(\d{3})`(?: with the code|, the code|,)? `?([a-z]+(?:-[a-z]+)+)?`?/.exec(n === 2 ? items.get(1)! : item) ?? missing(`a status at step ${n}`);
    steps.set(n, { status: Number(at[1]), ...(at[2] === undefined || at[2] === "content-type" ? {} : { code: at[2] }) });
  }
  const masks = /`200`, ([\d,]+) bytes, no `ETag`/.exec(items.get(6)!)?.[1] ?? missing("the masks' length at step 6");
  const genesis = /^\*\*Preprod genesis:\*\* `([0-9a-f]{64})`$/m.exec(text)?.[1] ?? missing("Preprod's genesis");
  const era = /On Preprod it starts at height\s+\*\*([\d,]+)\*\*/.exec(text)?.[1] ?? missing("Preprod's Dust era");
  const eraAtStep = /on Preprod its `eraFirstHeight` is ([\d,]+)/.exec(items.get(2)!)?.[1] ?? missing("the era at step 2");
  if (number(era) !== number(eraAtStep)) throw new Error(`${FIRST_CONTACT_PAGE} gives Preprod's Dust era as ${era} and, at step 2, ${eraAtStep}`);
  return { steps, masksBytes: number(masks), preprod: { genesis, eraFirstHeight: number(era) } };
}

/** What a client expects of the server: the chain's genesis, and for Preprod the Dust era's first height. */
export interface FirstContactExpect {
  /** 64 lower-case hex digits, without `0x`. */
  readonly genesis: string;
  readonly eraFirstHeight?: number;
}

/** One request of the sequence and its answer's status. */
export interface FirstContactStep {
  readonly step: string;
  readonly request: string;
  readonly status: number;
}

class StepFailed extends Error {}

/**
 * Runs the sequence against `base`, each answer checked against what `page` states; resolves with every request made,
 * or rejects naming the step that differs.
 */
export async function firstContact(base: string, expect: FirstContactExpect, page: FirstContactPage = firstContactPage()): Promise<FirstContactStep[]> {
  const steps: FirstContactStep[] = [];
  const root = base.replace(/\/+$/, "");
  const ask = async (step: string, method: "GET" | "POST", route: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`${root}${route}`, { method, headers, ...(method === "POST" ? { body: new Uint8Array(0) } : {}) });
    const bytes = new Uint8Array(await response.arrayBuffer());
    steps.push({ step, request: `${method} ${route}`, status: response.status });
    return { status: response.status, headers: response.headers, bytes, text: () => Buffer.from(bytes).toString("utf8") };
  };
  const check = (step: string, ok: boolean, what: string): void => {
    if (!ok) throw new StepFailed(`first contact, step ${step}: ${what}`);
  };
  /** The status and code the page states at step n. */
  const stated = (n: number): { readonly status: number; readonly code?: string } => page.steps.get(n)!;
  const chainHeaders = (step: string, headers: Headers): void => {
    check(step, headers.get("x-umbra-view") === "finalized", "X-Umbra-View is not finalized");
    check(step, /^\d+$/.test(headers.get("x-umbra-height") ?? ""), "no X-Umbra-Height");
    check(step, /^0x[0-9a-f]{64}$/.test(headers.get("x-umbra-hash") ?? ""), "no X-Umbra-Hash");
  };
  const other = `${expect.genesis[0] === "0" ? "1" : "0"}${expect.genesis.slice(1)}`;

  // 1 and 2: the latest manifests, the genesis check, and the era.
  const latest = async (step: string, module: SyncModule): Promise<Manifest> => {
    const got = await ask(step, "GET", `${at(module)}/manifest`);
    check(step, got.status === stated(Number(step)).status, `GET ${at(module)}/manifest answered ${got.status}: ${got.text().slice(0, 200)}`);
    check(step, (got.headers.get("content-type") ?? "").startsWith("application/json"), "not application/json");
    check(step, got.headers.get("etag") === `"${createHash("sha256").update(got.bytes).digest("hex")}"`, "its ETag is not the SHA-256 of its bytes");
    chainHeaders(step, got.headers);
    let manifest: Manifest;
    try {
      manifest = parseManifest(module, got.text());
    } catch (error) {
      throw new StepFailed(`first contact, step ${step}: the manifest is refused: ${(error as Error).message}`);
    }
    check(step, manifest.profile.name === IPIR_SP_1.name, `profile ${manifest.profile.name}`);
    check(step, manifest.genesis === expect.genesis, `genesis ${manifest.genesis}, not ${expect.genesis}`);
    return manifest;
  };
  const shielded = await latest("1", "mod-shielded");
  const dust = await latest("2", "mod-dust");
  if (expect.eraFirstHeight !== undefined) check("2", dust.eraFirstHeight === expect.eraFirstHeight, `eraFirstHeight ${dust.eraFirstHeight}`);

  // 3: the parameters route.
  const parameters = await ask("3", "GET", "/chain/parameters");
  check("3", parameters.status === stated(3).status, `the parameters route answered ${parameters.status}: ${parameters.text().slice(0, 200)}`);
  const values = JSON.parse(parameters.text()) as Record<string, unknown>;
  for (const field of ["height", "globalTtl", "shieldedRootTtl", "dust", "feePrices", "parameters"]) check("3", field in values, `no ${field}`);

  // 4 to 9 for each module at its height; 10 is the same steps for mod-dust.
  const perModule = async (prefix: string, module: SyncModule, manifest: Manifest): Promise<void> => {
    const h = manifest.height;
    const step = (n: number): string => (prefix === "" ? String(n) : `10 (${n})`);
    const byHeight = await ask(step(4), "GET", `${at(module)}/${h}/manifest`);
    check(step(4), byHeight.status === stated(4).status, `GET ${at(module)}/${h}/manifest answered ${byHeight.status}`);
    check(step(4), parseManifest(module, byHeight.text()).height === h, "another height's manifest");

    const dateMap = manifest.names["date-map"];
    check(step(5), dateMap !== undefined, "the manifest has no date-map");
    const read = await ask(step(5), "GET", `${at(module)}/file/date-map`, { "if-match": `"${dateMap!.etag}"` });
    check(step(5), read.status === stated(5).status, `the date map answered ${read.status}`);
    // The etag a wallet computes again over the bytes: of the manifest's genesis and era, the module and the name.
    const context = { genesis: manifest.genesis, era: manifest.eraFirstHeight ?? 0, module, name: "date-map" };
    check(step(5), fileEtag(context, createHash("sha256").update(read.bytes).digest("hex")) === dateMap!.etag, "its etag, computed again, is not the manifest's");
    check(step(5), read.headers.get("etag") === `"${dateMap!.etag}"`, "its ETag is not the manifest's etag");
    check(step(5), decodeDateMap(read.bytes).pointers.length === dateMap!.entries, "its days are not date-map.entries");

    const block = masksToDownload(manifest)[0];
    check(step(6), block !== undefined, "no name queried at a sync has a table holding records");
    const masks = await ask(step(6), "GET", `${at(module)}/${block!.route}?genesis=${expect.genesis}`);
    check(step(6), masks.status === stated(6).status, `the masks answered ${masks.status}`);
    check(step(6), masks.bytes.length === page.masksBytes, `the masks are ${masks.bytes.length} bytes, not the page's ${page.masksBytes}`);
    check(step(6), masks.headers.get("etag") === null, "the masks carry an ETag");

    const refused = async (n: number, method: "GET" | "POST", route: string): Promise<void> => {
      const got = await ask(step(n), method, route);
      check(step(n), got.status === stated(n).status, `${method} ${route} answered ${got.status}, not ${stated(n).status}`);
      const body = JSON.parse(got.text()) as { code?: string; latest?: unknown; manifest?: unknown };
      check(step(n), body.code === stated(n).code, `the code is ${body.code}, not ${stated(n).code}`);
      check(step(n), typeof body.latest === "number" && typeof body.manifest === "string", "no latest or manifest");
      chainHeaders(step(n), got.headers);
    };
    await refused(7, "GET", `${at(module)}/${block!.route}?genesis=${other}`);
    await refused(8, "POST", `${at(module)}/${h}/query/${block!.name}?genesis=${other}`);

    const none = await ask(step(9), "GET", `${at(module)}/${block!.route}`);
    check(step(9), none.status === stated(9).status, `without genesis: ${none.status}, not ${stated(9).status}`);
    const code = (JSON.parse(none.text()) as { error?: { code?: string } }).error?.code;
    check(step(9), code === stated(9).code, `the code is ${code}, not ${stated(9).code}`);
  };
  await perModule("", "mod-shielded", shielded);
  await perModule("10", "mod-dust", dust);
  return steps;
}
