import type { ContractStateRef } from "../../src/backbone/core-contract-states/read.js";
import type { ReadHandle } from "../../src/db/api.js";
import { RAW } from "../ledger/adapter-fixtures.js";
import { nodesOfTagged } from "../ledger/stored-values.js";

/** A new contract's state: where it is, its bytes, and a read handle that answers its nodes from memory. */
export function emptyState(): { readonly ref: ContractStateRef; readonly bytes: Uint8Array; readonly handle: ReadHandle } {
  const bytes = new RAW.v9.ContractState().serialize();
  const { root, nodes } = nodesOfTagged(bytes);
  const byKey = new Map(nodes.map((node) => [Buffer.from(node.key).toString("hex"), node]));
  const handle = {
    height: 1n,
    query: async (_sql: unknown, [keys]: [Uint8Array[]]) =>
      keys.flatMap((key) => {
        const node = byKey.get(Buffer.from(key).toString("hex"));
        return node === undefined ? [] : [{ node_key: node.key, data: node.data, children: node.children }];
      }),
  } as unknown as ReadHandle;
  return { ref: { height: 1n, ledger: "v9", key: root }, bytes, handle };
}
