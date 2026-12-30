import {
  instantiateIpirClient,
  type IpirRequest,
  responseBytes,
} from "../../../src/private-sync/ipir-sp/client/index.js";
import {
  ADDON_PATH,
  type IpirSpAddon,
  IpirSpError,
  type IpirSpTestingSwitches,
  load,
  type LoadOptions,
} from "../../../src/private-sync/ipir-sp/index.js";
import { cell, type ScriptedRandom, scriptedRandom, wasmBytes } from "./client/vectors.js";

/**
 * What the tests of the server's add-on share, and what a later change's tests reuse: the add-on (or why it is not
 * there), the backends to test, a table's cells, and the wallet's requests to a table with the decoding of their
 * answers, built by the client's WebAssembly (the Rust client crate's code).
 *
 * - `UMBRADB_IPIR_SP_ADDON`: the add-on's file, when not where `npm run build:native` puts it.
 * - `UMBRADB_IPIR_SP_REQUIRED=1`: the add-on must be there (the `ipir-sp` workflow builds it first): its absence fails
 *   the tests instead of skipping them.
 * - `UMBRADB_IPIR_SP_BACKENDS=cpu,…`: the backends tested; by default every backend that passed the probe of the
 *   tests' process (each one absent is printed with its probe's reason). The tests of one device backend's own paths
 *   (failures, copies, a lost device) run on the first device backend among them ({@link deviceOf}): `wgpu` names
 *   `wgpu` there on a Mac, where `metal` would be the first, and `cpu` names none.
 * - `UMBRADB_IPIR_SP_GPU_REQUIRED=1`: the GPU's tests fail, instead of being skipped, where a device backend the add-on
 *   has (`metal` on macOS, `wgpu`) did not pass the probe ({@link required}).
 * - `UMBRADB_IPIR_SP_ALLOW_SOFTWARE_GPU=1`: the tests' probes may pick a software adapter (Mesa's lavapipe in the
 *   workflow), so the GPU's code runs where no GPU is.
 */

export const ADDON_FILE = process.env.UMBRADB_IPIR_SP_ADDON ?? ADDON_PATH;
const flag = (name: string): boolean => !["", "0", undefined].includes(process.env[name]);
const REQUIRED = flag("UMBRADB_IPIR_SP_REQUIRED");

/** Whether the GPU's tests must find a GPU (`UMBRADB_IPIR_SP_GPU_REQUIRED=1`). */
export const GPU_REQUIRED = flag("UMBRADB_IPIR_SP_GPU_REQUIRED");

/**
 * Whether answer backend `name` must pass the probe here: a GPU is required ({@link GPU_REQUIRED}) and the add-on has
 * the backend (`about.backends`; the CPU always passes).
 */
export function required(addon: IpirSpAddon, name: string): boolean {
  return GPU_REQUIRED && name !== "cpu" && addon.about.backends.includes(name);
}

/** The probe's test switches the environment asks for: a software adapter allowed. */
export const TEST_SWITCHES: IpirSpTestingSwitches = flag("UMBRADB_IPIR_SP_ALLOW_SOFTWARE_GPU") ? { allowSoftware: true } : {};

/** A probe's settings with the environment's test switches added (`testing.probeAgain`'s options). */
export function withSwitches(
  options: Pick<LoadOptions, "backends" | "memoryBudget" | "timing" | "testing"> = {},
): Pick<LoadOptions, "backends" | "memoryBudget" | "timing" | "testing"> {
  const testing = { ...TEST_SWITCHES, ...options.testing };
  return Object.keys(testing).length === 0 ? options : { ...options, testing };
}

/**
 * The bytes of a copy (a past block's compiled state) on `ipir-sp-1`: the most, its matrix in 32-bit words, and the least,
 * packed to 27 bits. A processor with AVX-512 VBMI packs a block's words to 27 or 28 bits, as its largest one needs, so
 * a copy's size depends on the processor, and there two blocks' copies may differ.
 */
export const MOST_COPY_BYTES = 33_587_200;
export const LEAST_COPY_BYTES = 28_344_328;

/** Warnings the add-on reported to the tests' load, in order. */
export const warnings: string[] = [];

/** The add-on, or why the tests that need it are skipped. */
export function addonOrSkip(): { readonly addon: IpirSpAddon | undefined; readonly skip: string } {
  try {
    return { addon: load({ path: ADDON_FILE, onWarning: (w) => warnings.push(w), ...withSwitches() }), skip: "" };
  } catch (error) {
    if (!REQUIRED && error instanceof IpirSpError && error.kind === "not-built") {
      return { addon: undefined, skip: ` (skipped: ${error.message})` };
    }
    throw error;
  }
}

/**
 * The backends the tests take, one after another: every one that passed the probe of the tests' process (the default
 * setting), or those `UMBRADB_IPIR_SP_BACKENDS` names. Each backend absent is printed with its probe's reason.
 */
export async function backendsOf(addon: IpirSpAddon | undefined): Promise<readonly string[]> {
  if (addon === undefined) return ["cpu"];
  const named = process.env.UMBRADB_IPIR_SP_BACKENDS?.split(",").filter((b) => b !== "");
  if (named !== undefined && named.length > 0) return named;
  const report = await addon.backends();
  for (const name of addon.about.backends.filter((b) => required(addon, b))) {
    const device = report.backends.find((b) => b.name === name);
    if (device?.state !== "picked" && device?.state !== "usable") {
      throw new Error(`UMBRADB_IPIR_SP_GPU_REQUIRED is set, and the ${name} backend did not pass its probe: ${device?.reason ?? ""}`);
    }
  }
  for (const b of report.backends) {
    if (b.state !== "picked" && b.state !== "usable") {
      console.info(`the ${b.name} backend is not tested here: ${b.state} (${b.reason ?? "no reason given"})`);
    }
  }
  return report.backends.filter((b) => b.state === "picked" || b.state === "usable").map((b) => b.name);
}

/** The first device backend (any but the CPU) of `backends` (those {@link backendsOf} gives), if one is there. */
export function deviceOf(backends: readonly string[]): string | undefined {
  return backends.find((b) => b !== "cpu");
}

/**
 * The column-major cells of a `rows × cols` table: cell (row, col) at `col × rows + row` is `cell(col × rows + row)`,
 * the client's vectors' cell (the low 16 bits of `lowbias32`), from index `offset`.
 */
export function tableCells(rows: number, cols: number, offset = 0): Uint16Array {
  const cells = new Uint16Array(rows * cols);
  for (let i = 0; i < cells.length; i++) cells[i] = cell(i + offset);
  return cells;
}

/** One row of column-major cells. */
export function rowOf(cells: Uint16Array, rows: number, row: number): Uint16Array {
  const cols = cells.length / rows;
  return Uint16Array.from({ length: cols }, (_, col) => cells[col * rows + row]!);
}

/** The first, the second, one past the middle and the last row of a table. */
export function rowsRead(rows: number): number[] {
  return [0, 1, rows / 2 + 1, rows - 1];
}

/** A call of requests to one table, laid end to end, and the decoding of its answers. */
export interface WalletCall {
  readonly bytes: Uint8Array;
  /** The cells of each request's row, from the call's answers. */
  decode(answers: Uint8Array): Uint16Array[];
}

/** The wallet's side of one table: calls of requests built by the client's WebAssembly. */
export interface Wallet {
  readonly random: ScriptedRandom;
  call(rows: readonly number[]): WalletCall;
  free(): void;
}

/** A wallet for a `rows × cols` table whose published masks are `masks`. */
export async function wallet(
  table: { readonly rows: number; readonly cols: number; readonly masks: Uint8Array },
  random: ScriptedRandom = scriptedRandom("ipir-sp server test"),
): Promise<Wallet> {
  const ipir = await instantiateIpirClient(wasmBytes(), { random: random.source });
  const client = ipir.client(table);
  const each = responseBytes(table.cols);
  return {
    random,
    call(rows) {
      const requests: IpirRequest[] = rows.map((row) => client.request(row));
      const bytes = new Uint8Array(requests.reduce((n, r) => n + r.bytes.length, 0));
      let at = 0;
      for (const r of requests) {
        bytes.set(r.bytes, at);
        at += r.bytes.length;
      }
      return {
        bytes,
        decode: (answers) => requests.map((r, i) => client.decode(r.state, answers.subarray(i * each, (i + 1) * each))),
      };
    },
    free: () => client.free(),
  };
}
