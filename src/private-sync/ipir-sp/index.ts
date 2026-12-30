/**
 * The server's IPIR+SP layer over its N-API add-on (`native/ipir-sp/node/`, built by `npm run build:native`). Node
 * only. The add-on is optional: importing this file loads nothing; `load()` returns the add-on, or throws an
 * `IpirSpError` of kind `not-built` that names the command building it.
 *
 * - `load({ path?, onWarning?, maxAnswersInFlight?, buildThreads?, backends?, memoryBudget?, timing? })` →
 *   `IpirSpAddon`: `about`, `backends()` (the probe of the answer backends, once a process: `cuda`, `metal`, `wgpu`,
 *   `cpu` by default), `setup(rows)`, `sizes(rows, cols)`, `build({ rows, capacity, cells | blocks, backend?, pool? })`
 *   → `{ table, blockMasks, generation, buildMs, pool, warnings }`, `pools()`, `tableCount()`. Builds run on the build
 *   pool (a quarter of the cores, at a lower priority) unless `pool` is `main`, where answers and a block's compile run.
 * - `IpirSpTable`: `write(row, col, cells)`, `compileBlock(block)`, `prepareBlock(block, { cells?, runs? })` with
 *   `serve(prepared)` and `discard(prepared)` (blocks compiled aside, then served together), `respond(call)` (and
 *   `answer(call)`, with the generation, the backend and the warnings), `masks(block)` and `publishedMasks()` (with
 *   their generation), `info()` (with the backend that answers it, why, and its bytes on the device), `release()`;
 *   `answerPast(call, { blocks, states, rows, cols, before })`, the answer as the table was at an earlier height, from
 *   the cells written since and the past blocks a serve handed back (`IpirSpPastBlock`: `letGo()`, `info()`,
 *   `release()`), made on the CPU whatever backend answers the table. Every backend gives the same bytes.
 *
 * Every array a call is given is read during the call only: the add-on copies what it needs before the call returns
 * (`docs/private-sync/ipir-sp/server-addon.md`).
 *
 * The wallet's client, over its WebAssembly, is `./client/index.ts`.
 */

export {
  ADDON_ABI,
  ADDON_PATH,
  ANSWER_BACKENDS,
  BUILD_COMMAND,
  DEFAULT_ANSWERS_IN_FLIGHT,
  IpirSpAddon,
  type IpirSpAbout,
  type IpirSpBackendReport,
  type IpirSpBackends,
  type IpirSpBackendState,
  type IpirSpBuildInput,
  type IpirSpBuilt,
  type IpirSpPool,
  type IpirSpPoolName,
  type IpirSpPools,
  type IpirSpDeviceLimits,
  type IpirSpFault,
  type IpirSpProfile,
  type IpirSpSetup,
  type IpirSpSizes,
  type IpirSpTestingSwitches,
  type IpirSpUploads,
  load,
  type LoadOptions,
  MAX_CELLS_AT_ONCE,
} from "./addon.js";
export { IpirSpError, type IpirSpErrorKind } from "./errors.js";
export { IpirSpPastBlock, type IpirSpPastCall, type IpirSpPastInfo } from "./past.js";
export {
  type IpirSpAnswers,
  type IpirSpBlockEdits,
  type IpirSpCompiled,
  type IpirSpMasks,
  type IpirSpPrepared,
  type IpirSpRun,
  type IpirSpServed,
  IpirSpTable,
  type IpirSpTableInfo,
} from "./table.js";
