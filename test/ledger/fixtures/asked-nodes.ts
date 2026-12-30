// A loader the ledger worker imports in place of `src/ledger/load.ts` (`startLedgerWorker({ loader })`): the real
// packages, which note in the file `loaderData.file`, one line per event in order, what a package does with the stored
// nodes. `load <state key>` is a state loaded from its key, `apply <height>` a block applied, and `ask <node key>` a
// node the package did not hold and asked the engine for. Two threads that hold the same nodes before a block ask for
// the same nodes in it, in the same order, whatever the engine's own cache holds. Erasable TypeScript only: the worker
// runs it through Node.js's type stripping.

import { appendFileSync } from "node:fs";
import { loadLedgerPackage } from "../../../src/ledger/load.js";
import type { LedgerName, LedgerPackage, LedgerPackageOptions, NodeStore } from "../../../src/ledger/types.js";

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

export async function loadLedger(ledger: LedgerName, options: LedgerPackageOptions, data: { readonly file: string }): Promise<LedgerPackage> {
  const real = await loadLedgerPackage(ledger, options);
  const note = (line: string): void => appendFileSync(data.file, `${line}\n`);
  const noting = (store: NodeStore): NodeStore => ({
    get(key) {
      note(`ask ${hex(key)}`);
      return store.get(key);
    },
  });
  const { convertFromV8 } = real;
  return {
    ...real,
    load(stateKey, store) {
      note(`load ${hex(stateKey)}`);
      return real.load(stateKey, noting(store));
    },
    apply(state, block) {
      note(`apply ${block.height}`);
      return real.apply(state, block);
    },
    ...(convertFromV8 === undefined ? {} : { convertFromV8: (key: Uint8Array, store: NodeStore) => convertFromV8(key, noting(store)) }),
  };
}
