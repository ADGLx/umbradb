import { ContractStateReader } from "../../src/backbone/core-contract-states/read.js";
import { emptyState } from "./contract-state-fixture.js";

/** A program that reads one contract state and closes nothing (`./contract-state-thread.test.ts`). */
const { ref, handle, bytes } = emptyState();
const read = await new ContractStateReader().load(handle, ref);
console.log(Buffer.from(read).equals(Buffer.from(bytes)) ? "read" : "another state");
