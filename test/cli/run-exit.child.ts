import { runCommand, runProcessCommand } from "../../src/cli/command.js";
import { MOD_CHAIN } from "../../src/features/mod-chain/mod-chain.js";
import { MOD_CONTRACTS } from "../../src/features/mod-contracts/mod-contracts.js";

/**
 * The `umbradb` command for `./run-exit.test.ts`, as its entry runs it (`runMain`): on Node.js's own signals, the exit
 * status set and the program left to end by itself. `run` is given the two modules that read contract states, which a
 * configuration file imports from the package otherwise.
 */
process.exitCode = await runCommand(
  process.argv.slice(2),
  { cwd: process.cwd(), stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text) },
  { run: runProcessCommand({ userModules: { modules: [MOD_CHAIN, MOD_CONTRACTS] } }) },
);
