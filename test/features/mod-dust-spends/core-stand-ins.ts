import { z } from "zod";

import { coreDustSpends, type DustSpendRow } from "../../../src/backbone/core-dust-spends/core-dust-spends.js";
import { LEDGER_EVENTS_ITEM, LEDGER_STATE_ITEM } from "../../../src/backbone/core-ledger-state/core-ledger-state.js";
import { CORE_LEDGER_STATE_MIGRATIONS } from "../../../src/backbone/core-ledger-state/sql.js";
import { UMBRADB_VERSION } from "../../../src/config/build.js";
import type { ModuleDeclaration } from "../../../src/modules/declaration.js";
import { STATE_ROW_SQL, treeRowSql } from "../../backbone/ledger-state-rows.js";
import type { StoredDust } from "./stored-spends.js";

/**
 * The two core stand-ins a process test of the Dust spend file runs beside `mod-dust`, over a stored Dust chain
 * (`./stored-spends.ts`): `core-ledger-state` with no ledger events and the chain's two Dust tree counts after each
 * block, and `core-dust-spends` given the chain's rows of each block.
 */

/**
 * A stand-in for `core-ledger-state`: its own tables (its migrations) and its `ledger-state` table item, no ledger
 * events, and the world's two Dust tree counts after each block as its tree rows (a row where a tree changes).
 */
export function ledgerStateStandIn(chain: StoredDust): ModuleDeclaration {
  return {
    id: "core-ledger-state",
    version: UMBRADB_VERSION,
    requires: ["block-header"],
    provides: [
      { name: LEDGER_EVENTS_ITEM, lifetimes: ["block"] },
      {
        name: LEDGER_STATE_ITEM,
        lifetimes: ["process", "table"],
        table: {
          schema: "core_ledger_state",
          tables: ["nodes", "root_counts", "states", "ref_counts", "unreferenced", "zswap_tree", "dust_commitment_tree", "dust_generation_tree"],
          kind: "mutable",
        },
      },
    ],
    startsMidChain: false,
    configSchema: z.object({}),
    migrations: CORE_LEDGER_STATE_MIGRATIONS.map(({ id, sql }) => ({ id, sql })),
    points: {
      async "on-start-db"(p) {
        p.publish(LEDGER_STATE_ITEM, Object.freeze({}));
      },
      async "on-compute"(_p, _b, _read, out) {
        out.put(LEDGER_EVENTS_ITEM, Object.freeze([]));
      },
      async "on-db-write"(_p, b, w) {
        const h = Number(b.height);
        const counts = chain.countsAt(h);
        if (counts === undefined) return;
        const key = new Uint8Array(32).fill(h % 256);
        await w.execute(STATE_ROW_SQL, [b.height, key, key]);
        const before = chain.countsAt(h - 1);
        const zero = Uint8Array.of(0);
        if (before === undefined) await w.execute(treeRowSql("zswap"), [b.height, 0n, zero]);
        if (before?.commitmentFirstFree !== counts.commitmentFirstFree) {
          await w.execute(treeRowSql("dust-commitment"), [b.height, BigInt(counts.commitmentFirstFree), zero]);
        }
        if (before?.generationFirstFree !== counts.generationFirstFree) {
          await w.execute(treeRowSql("dust-generation"), [b.height, BigInt(counts.generationFirstFree), zero]);
        }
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
          logicalSegment: 0,
          physicalSegment: 0,
          nullifier: row.nullifier,
          declaredTime: BigInt(row.declaredTime),
          fee: row.fee,
          commitment: row.commitment,
          commitmentIndex: BigInt(row.position),
        }),
      ),
  }) as ModuleDeclaration;
