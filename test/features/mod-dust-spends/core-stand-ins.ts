import { z } from "zod";

import { coreDustSpends, type DustSpendRow } from "../../../src/backbone/core-dust-spends/core-dust-spends.js";
import { LEDGER_EVENTS_ITEM, LEDGER_STATE_ITEM } from "../../../src/backbone/core-ledger-state/core-ledger-state.js";
import { UMBRADB_VERSION } from "../../../src/config/build.js";
import type { ModuleDeclaration } from "../../../src/modules/declaration.js";
import type { StoredDust } from "./stored-spends.js";

/**
 * The two core stand-ins a process test of the Dust spend file runs beside `mod-dust`, over a stored Dust chain
 * (`./stored-spends.ts`): `core-ledger-state` with no ledger events and the chain's two Dust tree counts after each
 * block, and `core-dust-spends` given the chain's rows of each block.
 */

/** A stand-in for `core-ledger-state`: no ledger events, and the world's two Dust tree counts after each block. */
export function ledgerStateStandIn(chain: StoredDust): ModuleDeclaration {
  return {
    id: "core-ledger-state",
    version: UMBRADB_VERSION,
    requires: ["block-header"],
    provides: [
      { name: LEDGER_EVENTS_ITEM, lifetimes: ["block"] },
      { name: LEDGER_STATE_ITEM, lifetimes: ["process"] },
    ],
    startsMidChain: false,
    configSchema: z.object({}),
    migrations: [
      {
        id: "001",
        sql: `CREATE TABLE core_ledger_state.states (height bigint PRIMARY KEY, dust_commitment_first_free bigint NOT NULL,
  dust_generation_first_free bigint NOT NULL)`,
      },
    ],
    points: {
      async "on-start-db"(p) {
        p.publish(LEDGER_STATE_ITEM, Object.freeze({}));
      },
      async "on-compute"(_p, _b, _read, out) {
        out.put(LEDGER_EVENTS_ITEM, Object.freeze([]));
      },
      async "on-db-write"(_p, b, w) {
        const counts = chain.countsAt(Number(b.height));
        if (counts === undefined) return;
        await w.execute("INSERT INTO core_ledger_state.states (height, dust_commitment_first_free, dust_generation_first_free) VALUES ($1, $2, $3)", [
          b.height,
          BigInt(counts.commitmentFirstFree),
          BigInt(counts.generationFirstFree),
        ]);
      },
    },
  } as ModuleDeclaration;
}

/** `core-dust-spends` given the world's rows of each block. */
export const dustSpendsOfWorld = (chain: StoredDust): ModuleDeclaration =>
  coreDustSpends({
    rowsOf: (b) =>
      chain.rowsAt(Number(b.height)).map(
        (row): DustSpendRow => ({
          kind: "spend",
          transaction: row.txIndex,
          eventIndex: row.eventIndex,
          nullifier: row.nullifier,
          declaredTime: BigInt(row.declaredTime),
          fee: row.fee,
          commitment: row.commitment,
          commitmentIndex: BigInt(row.position),
        }),
      ),
  }) as ModuleDeclaration;
