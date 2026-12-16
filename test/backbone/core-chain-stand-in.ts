import { startOf } from "../../src/backbone/core-block-commit/core-block-commit.js";
import { CORE_CHAIN_MIGRATIONS, IDENTITY_TABLE } from "../../src/backbone/core-chain/sql.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import { CORE_CHAIN } from "../modules/graph-fixtures.js";

/**
 * A stand-in for the backbone part `core-chain`, for the tests that run the finalized loop by itself, with no node to
 * ask for a genesis hash: the test backbone's `core-chain` (`test/modules/graph-fixtures.ts`, its items and no points)
 * with the real part's migration (`src/backbone/core-chain/sql.ts`) and one point.
 *
 * Its `on-db-write` writes, in block S's own transaction, the row of `core_chain.identity` the real part writes over two
 * points: the genesis hash ({@link STAND_IN_GENESIS}, since no node is asked), S, and block S's parent hash. Block S is
 * checked against that parent hash by `core-block-commit`, and the cursor's parent at S is read from it. S is the first
 * `core` revision's start, from the part's process context, as `core-block-commit` takes it.
 */

/** The genesis hash the stand-in records: 32 zero bytes. */
export const STAND_IN_GENESIS: Uint8Array = new Uint8Array(32);

const IDENTITY_SQL = `INSERT INTO ${IDENTITY_TABLE} (id, genesis_hash, start_height, start_parent_hash) VALUES (1, $1, $2, $3)`;

/** The `core-chain` stand-in (see the module comment). */
export const CORE_CHAIN_STAND_IN = Object.freeze({
  ...CORE_CHAIN,
  migrations: CORE_CHAIN_MIGRATIONS.map(({ id, sql }) => ({ id, sql })),
  points: {
    async "on-db-write"(p, b, w) {
      if (b.height !== startOf(p)) return;
      await w.execute(IDENTITY_SQL, [STAND_IN_GENESIS, b.height, Uint8Array.from(b.parentHash)]);
    },
  },
} satisfies ModuleDeclaration);
