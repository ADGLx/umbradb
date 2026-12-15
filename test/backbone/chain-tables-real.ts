import { readFileSync } from "node:fs";
import type { ChainEvent } from "../../src/backbone/core-chain-events/events.js";
import { canonicalJson } from "../../src/backbone/core-chain-events/scale-value.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import type { TapeRecord } from "../../tools/tape/index.js";
import type { ProcessDatabase } from "../runner/process-backends.js";
import type { FoundTape } from "../tape/real/real-tapes.js";
import type { StoredEvent } from "./chain-data-checks.js";
import type { Json } from "./chain-data-tapes.js";
import { bigintText, type Ingest, ingest, until } from "./ingest-harness.js";
import { devnetSettings } from "./ledger-restart.js";

/**
 * What the tests of the chain event tables on the recorded tapes share: where each decoded event of real data is
 * stored, mapped column by column independently of the module's matchers and writer, and a sync of a tape (or of an
 * edited copy of it). A tape from genesis is synced from 0; a mid-chain one from its first height + 1 (its first
 * block's state holds the runtime that decodes the next), after its network's genesis.
 */

/** A whole tape synced: up to 10,001 blocks; the budget allows a heavily loaded machine. */
export const TAPE_MS = 1_800_000;

type Loose = any;
const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;
const decimal = (value: Loose): string => `${value}`;
const json = (value: Loose): Json => JSON.parse(canonicalJson(value)) as Json;

/** `value` as JSON with every object's keys sorted, so that rows compare whatever order their columns were read in. */
const sorted = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === "bigint") return `${v}n`;
    if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });

const CNIGHT_KINDS: Readonly<Record<string, string>> = {
  Registration: "registration",
  Deregistration: "deregistration",
  MappingAdded: "mapping-added",
  MappingRemoved: "mapping-removed",
};
const CONTRACT_KINDS: Readonly<Record<string, string>> = {
  ContractCall: "call",
  ContractDeploy: "deploy",
  ContractMaintain: "maintain",
};
export const LEFT_OUT = new Set(["Midnight::TxApplied", "Midnight::TxPartialSuccess", "Midnight::UnshieldedTokens"]);

/** Where an event of real data is stored, with its columns as `storedEvents` reads them; null when it is left out. */
export function expectedOf(event: ChainEvent): Omit<StoredEvent, "height" | "eventIndex"> | null {
  const name = `${event.pallet}::${event.name}`;
  const f = event.fields as Loose;
  const phaseIndex = event.phaseIndex === null ? null : decimal(event.phaseIndex);
  if (LEFT_OUT.has(name)) return null;
  if (name === "System::ExtrinsicSuccess" || name === "System::ExtrinsicFailed") {
    const info = f.dispatch_info;
    return {
      table: "extrinsics",
      row: {
        extrinsic_index: phaseIndex,
        class: (info.class as string).toLowerCase(),
        pays_fee: decimal(info.pays_fee === "Yes"),
        ref_time: decimal(info.weight.ref_time),
        proof_size: decimal(info.weight.proof_size),
        error: name === "System::ExtrinsicFailed" ? json(f.dispatch_error) : null,
      },
    };
  }
  if (event.pallet === "Midnight" && CONTRACT_KINDS[event.name] !== undefined) {
    // The address follows its tag (`midnight:contract-address[v2]:`): its last 32 bytes.
    const address = f.contract_address as Uint8Array;
    return {
      table: "contract_actions",
      row: {
        phase_index: phaseIndex,
        tx_hash: hex(f.tx_hash),
        kind: CONTRACT_KINDS[event.name] as string,
        contract_address: hex(address.slice(-32)),
      },
    };
  }
  if (name === "MidnightSystem::SystemTransactionApplied") {
    return {
      table: "system_transactions",
      row: { phase_index: phaseIndex, tx_hash: hex(f.hash), body: hex(f.serialized_system_transaction) },
    };
  }
  if (name === "CNightObservation::SystemTransactionApplied") {
    return {
      table: "cnight_transactions",
      row: {
        phase_index: phaseIndex,
        tx_hash: hex(f.system_transaction_hash),
        cardano_block_hash: hex(f.header.block_hash),
        cardano_tx_index: decimal(f.header.tx_index_in_block),
        utxo_offset: f.header.utxo_offset === undefined ? null : decimal(f.header.utxo_offset),
      },
    };
  }
  if (event.pallet === "CNightObservation" && CNIGHT_KINDS[event.name] !== undefined) {
    const utxo =
      f.utxo_id ?? (f.utxo_tx_hash === undefined ? undefined : { tx_hash: f.utxo_tx_hash, index: f.utxo_index });
    return {
      table: "cnight_observations",
      row: {
        phase_index: phaseIndex,
        kind: CNIGHT_KINDS[event.name] as string,
        dust_public_key: hex(f.dust_public_key),
        cardano_reward_address: hex(f.cardano_reward_address),
        utxo_tx_hash: utxo === undefined ? null : hex(utxo.tx_hash),
        utxo_index: utxo === undefined ? null : decimal(utxo.index),
      },
    };
  }
  if (name === "Grandpa::NewAuthorities") {
    const set = f.authority_set as [Uint8Array, Loose][];
    return {
      table: "authority_sets",
      row: { authorities: set.map(([key]) => hex(key)), weights: set.map(([, weight]) => decimal(weight)) },
    };
  }
  if (name === "Session::NewSession") return { table: "sessions", row: { session_index: decimal(f.session_index) } };
  return otherRowOf(event);
}

/** `event` as `other_events` stores it, with its columns as `storedEvents` reads them. */
export function otherRowOf(event: ChainEvent): Omit<StoredEvent, "height" | "eventIndex"> {
  return {
    table: "other_events",
    row: {
      phase: event.phase,
      phase_index: event.phaseIndex === null ? null : decimal(event.phaseIndex),
      pallet: event.pallet,
      name: event.name,
      fields: json(event.fields),
      topics: event.topics.map(hex),
    },
  };
}

/** The name of a stored event, from its table and columns. */
export function nameOf({ table, row }: StoredEvent): string {
  switch (table) {
    case "extrinsics":
      return row.error === null ? "System::ExtrinsicSuccess" : "System::ExtrinsicFailed";
    case "contract_actions":
      return `Midnight::${Object.entries(CONTRACT_KINDS).find(([, kind]) => kind === row.kind)?.[0]}`;
    case "system_transactions":
      return "MidnightSystem::SystemTransactionApplied";
    case "cnight_transactions":
      return "CNightObservation::SystemTransactionApplied";
    case "cnight_observations":
      return `CNightObservation::${Object.entries(CNIGHT_KINDS).find(([, kind]) => kind === row.kind)?.[0]}`;
    case "authority_sets":
      return "Grandpa::NewAuthorities";
    case "sessions":
      return "Session::NewSession";
    default:
      return `${row.pallet as string}::${row.name as string}`;
  }
}

/** The genesis hash's and header's records of `network`, as its node answered them (the network fixture's). */
export function genesisRecords(network: string): TapeRecord[] {
  const fixture = JSON.parse(
    readFileSync(new URL(`../ledger/fixtures/networks/${network}.json`, import.meta.url), "utf8"),
  ) as {
    genesis: { hash: string };
    calls: TapeRecord[];
  };
  const wanted = (record: TapeRecord) =>
    "method" in record &&
    ((record.method === "chain_getBlockHash" && JSON.stringify(record.params) === "[0]") ||
      (record.method === "chain_getHeader" &&
        JSON.stringify(record.params) === JSON.stringify([fixture.genesis.hash])));
  return fixture.calls.filter(wanted);
}

/** The first height a sync of `found` processes: 0 from genesis, else the tape's first height + 1. */
export const startOf = (found: FoundTape): bigint => (found.tape.from === 0 ? 0n : BigInt(found.tape.from) + 1n);

/** The records a sync of `found` replays: `records` (the tape's own by default), after its network's genesis if mid-chain. */
export function tapeRecords(found: FoundTape, records: readonly TapeRecord[] = found.read().records): TapeRecord[] {
  return found.tape.from === 0 ? [...records] : [...genesisRecords(found.tape.network), ...records];
}

/** A process syncing `records` (see {@link tapeRecords}) with `core`, from {@link startOf} to the tape's last height. */
export function tapeProcess(
  db: ProcessDatabase,
  found: FoundTape,
  core: readonly ModuleDeclaration[],
  records: readonly TapeRecord[] = tapeRecords(found),
): Promise<Ingest> {
  const settings = found.tape.network === "custom" ? devnetSettings(found) : { network: found.tape.network };
  return ingest(db, records, { start: startOf(found), stop: BigInt(found.tape.to), core, settings });
}

/** Syncs `records` of `found` (see {@link tapeProcess}) up to its last height, and stops the process; a halt fails. */
export async function synced(
  db: ProcessDatabase,
  found: FoundTape,
  core: readonly ModuleDeclaration[],
  records?: readonly TapeRecord[],
): Promise<void> {
  const process = await tapeProcess(db, found, core, records);
  const to = BigInt(found.tape.to);
  try {
    const done = () => process.handle.status().cursor === to || process.handle.status().state === "halted";
    await until(process, done, `the cursor at ${to}`, TAPE_MS);
    const status = process.handle.status();
    if (status.cursor !== to) {
      throw new Error(
        `${found.tape.name} halted: ${JSON.stringify(status, bigintText)}; log ${process.lines.join(" | ")}`,
      );
    }
  } finally {
    await process.close();
  }
}

/** The differences between `have` and `want`, row by row (the first 20). */
export function rowDifferences(have: readonly unknown[], want: readonly unknown[]): string[] {
  const differences: string[] = [];
  if (have.length !== want.length) differences.push(`${have.length} rows stored, ${want.length} expected`);
  for (let i = 0; i < Math.max(have.length, want.length) && differences.length < 20; i++) {
    if (sorted(have[i]) !== sorted(want[i]))
      differences.push(`row ${i}: stored ${sorted(have[i])}, expected ${sorted(want[i])}`);
  }
  return differences;
}
