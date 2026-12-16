import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { parameterLayoutOf, type RawParameters } from "../../src/ledger/adapter.js";
import { FEE_PRICE_NAMES, FEE_PRICES_BYTES, type LedgerParameterValues, type UnreadParameterValues } from "../../src/ledger/types.js";
import { fromHex, hex, type Ledger, RAW } from "./adapter-fixtures.js";

/**
 * The ledger parameters of real chains and what the tests check them with:
 * - {@link CHAINS}: the parameters after real blocks of Mainnet, Preprod and Preview, ledger 8 and 9, and Preprod's two
 *   `param-change` events of block 0 (`./fixtures/ledger-parameters/`, written by its `extract.mjs`);
 * - {@link packageReading}: what the package itself gives of a serialization, `global_ttl` from its `toString()` (the
 *   one place the package shows it), never by the adapter's decoder;
 * - {@link withChange} and {@link overwriteParameters}: a parameter change made with the package, as a system
 *   transaction `OverwriteParameters` carrying parameters with one value changed.
 */

/** A set of parameters in the fixture. */
export interface ChainParameters {
  readonly network: "mainnet" | "preprod" | "preview";
  readonly database: string;
  readonly genesis: string;
  readonly height: string;
  readonly ledger: Ledger;
  readonly stateKey: string;
  /** The tagged serialization, hexadecimal. */
  readonly parameters: string;
}

/** A `param-change` event in the fixture: its place and its serialization. */
export interface ChainParamChange {
  readonly network: string;
  readonly height: string;
  readonly txIndex: number;
  readonly eventIndex: number;
  readonly ledger: Ledger;
  readonly bytes: string;
}

export const CHAINS: { readonly parameters: readonly ChainParameters[]; readonly paramChanges: readonly ChainParamChange[] } = JSON.parse(
  readFileSync(new URL("./fixtures/ledger-parameters/chains.json", import.meta.url), "utf8"),
);

/** The ledgers whose packages read a set of parameters: ledger 8's alone, or the three of ledger 9. */
export const READERS: Readonly<Record<string, readonly Ledger[]>> = {
  v8: ["v8"],
  v9: ["v9-rc3", "v9-rc5", "v9"],
  "v9-rc3": ["v9-rc3", "v9-rc5", "v9"],
  "v9-rc5": ["v9-rc3", "v9-rc5", "v9"],
};

/** The parameters' `global_ttl` as their `toString()` renders it (`global_ttl: Duration(3600)`), in seconds. */
export function renderedGlobalTtl(parameters: { toString(compact?: boolean): string }): bigint {
  const found = /global_ttl: Duration\((-?\d+)\)/.exec(parameters.toString(true));
  if (found === null) throw new Error("parameters whose rendering shows no global_ttl");
  return BigInt(found[1] as string);
}

/** What the package gives of a serialization, read with `ledger`'s package. */
export interface PackageReading {
  readonly globalTtl: bigint;
  readonly dust: { readonly nightDustRatio: bigint; readonly generationDecayRate: bigint; readonly dustGracePeriodSeconds: bigint };
  readonly feePrices: Readonly<Record<(typeof FEE_PRICE_NAMES)[number], number>>;
}

export function packageReading(ledger: Ledger, bytes: Uint8Array): PackageReading {
  const parameters = RAW[ledger].LedgerParameters.deserialize(bytes);
  const dust = parameters.dust;
  const reading: PackageReading = {
    globalTtl: renderedGlobalTtl(parameters),
    dust: { nightDustRatio: dust.nightDustRatio, generationDecayRate: dust.generationDecayRate, dustGracePeriodSeconds: dust.dustGracePeriodSeconds },
    feePrices: { ...parameters.feePrices },
  };
  (dust as unknown as { free(): void }).free();
  (parameters as unknown as { free(): void }).free();
  return reading;
}

/** A serialization deserialized with `ledger`'s package, as the adapter's {@link RawParameters}; free it after use. */
export function rawParameters(ledger: Ledger, bytes: Uint8Array): RawParameters & { free(): void } {
  return RAW[ledger].LedgerParameters.deserialize(bytes) as unknown as RawParameters & { free(): void };
}

/** `values` read, not a reason (fails the test with the reason otherwise). */
export function read(values: LedgerParameterValues | UnreadParameterValues): LedgerParameterValues {
  if ("unread" in values) throw new Error(`the parameters were not read: ${values.unread}`);
  return values;
}

/** The adapter's values equal the package's reading, number for number. */
export function expectPackageValues(values: LedgerParameterValues, reading: PackageReading, what: string): void {
  expect(values.globalTtl, `${what}: global_ttl`).toBe(reading.globalTtl);
  expect(values.dust, `${what}: the Dust parameters`).toEqual(reading.dust);
  for (const name of FEE_PRICE_NAMES) {
    expect(Number(values.feePrices[name]) / 2 ** 64, `${what}: ${name}`).toBe(reading.feePrices[name]);
  }
}

/** Writes an `i128` little-endian into `bytes` at `at`. */
function putSigned(bytes: Uint8Array, at: number, value: bigint): void {
  let rest = BigInt.asUintN(128, value);
  for (let i = 0; i < 16; i++) {
    bytes[at + i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
}

/**
 * `parameters` (a tagged serialization of `ledger`) with `global_ttl` and the Dust grace period changed where given,
 * each an `i128` in place (the Dust parameters' last 16 bytes end where the fee prices start); checked by the package,
 * which must read the change.
 */
export function withChange(ledger: Ledger, parameters: Uint8Array, change: { readonly globalTtl?: bigint; readonly dustGracePeriodSeconds?: bigint }): Uint8Array {
  const raw = rawParameters(ledger, parameters);
  const costModel = raw.transactionCostModel;
  const dust = raw.dust;
  const layout = parameterLayoutOf(parameters, costModel.serialize(), dust.serialize());
  for (const object of [costModel, dust, raw]) (object as unknown as { free(): void }).free();
  const changed = Uint8Array.from(parameters);
  if (change.globalTtl !== undefined) putSigned(changed, layout.feePricesOffset + FEE_PRICES_BYTES, change.globalTtl);
  if (change.dustGracePeriodSeconds !== undefined) putSigned(changed, layout.feePricesOffset - 16, change.dustGracePeriodSeconds);
  const reading = packageReading(ledger, changed);
  if (change.globalTtl !== undefined) expect(reading.globalTtl).toBe(change.globalTtl);
  if (change.dustGracePeriodSeconds !== undefined) expect(reading.dust.dustGracePeriodSeconds).toBe(change.dustGracePeriodSeconds);
  return changed;
}

/** The system transaction `OverwriteParameters(parameters)` of `ledger`: its tag, variant 0, then the parameters. */
export function overwriteParameters(ledger: Ledger, parameters: Uint8Array): Uint8Array {
  const tag = ledger === "v8" ? "system-transaction[v6]" : "system-transaction[v9]";
  const head = Buffer.from(parameters.subarray(0, 64)).toString("latin1");
  const body = parameters.subarray(head.indexOf(":", "midnight:".length) + 1);
  return Uint8Array.from([...Buffer.from(`midnight:${tag}:`, "latin1"), 0, ...body]);
}

/** A ledger's initial parameters, serialized. */
export function initialParameters(ledger: Ledger): Uint8Array {
  const parameters = RAW[ledger].LedgerParameters.initialParameters();
  const bytes = parameters.serialize();
  (parameters as unknown as { free(): void }).free();
  return bytes;
}

export { fromHex, hex };
