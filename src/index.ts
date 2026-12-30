/**
 * UmbraDB: the package's one entry point. `package.json` `exports` names only `"."`, and `dist/index.js` and
 * `dist/index.d.ts` are built from this file. It exports exactly the library's public surface. The parts of 0.9.5
 * are retired, and TransactionHistory is kept in `legacy/transaction-history/`, outside the build and the
 * package.
 *
 * - **A configuration**: {@link defineConfig}, {@link coreEntry}, {@link versionEntry}, and the core modules'
 *   declarations, whose `entry` writes their entries (`CORE_BLOCK_PARSED.entry({ start, config: {} })`).
 * - **A module**: {@link defineModule} and its types, the points ({@link POINTS}), the handles, the cursor-table and
 *   height-versioned-table helpers, the canonical encodings and the contents hash (with the content-defined tables of
 *   UmbraDB's own declarations), routes ({@link defineRoute}, registered with `api.route`), the middleware they list ({@link waitForHeight}) and the areas they and topics are served in ({@link defineArea}, the standard ones such as {@link CHAIN_AREA}), their page cursors and
 *   `bigint` schemas, topics ({@link defineTopic}, emitted to from `on-db-write`), the module API's envelope helpers for a raw HTTP handler, `hexBytes` for a settings schema, and
 *   `retainedStatesOf`.
 * - **Public modules**: {@link TOKEN_METADATA}, MIP-0018 token metadata in its tables, and the errors its refused
 *   starts carry ({@link TokenMetadataStartAfterDatabase}, {@link TokenMetadataRevisionGap}); {@link TOKEN_METADATA_API},
 *   the route over them; {@link CONFIDENTIAL_HOLDINGS}, the sessions of confidential holdings, with {@link HOLDINGS_OZ_CFT} and {@link HOLDINGS_PASSPORT}, sources, and
 *   {@link HOLDINGS_REST_API} and {@link HOLDINGS_EVM_RPC}, frontends; {@link MOD_SHIELDED}, private shielded sync, and {@link MOD_DUST}, private Dust sync (their
 *   submodules give their names: {@link MOD_SHIELDED_NULLIFIERS}, `mod-shielded`'s nullifier file and table,
 *   {@link MOD_DUST_SPENDS}, the Dust spend file, and {@link MOD_DUST_FIRST_COINS}, `mod-dust`'s first coins).
 * - **Contract logs**: {@link contractLogsItemOf} and {@link unresolvedLogSitesOf}, a module's reads of the
 *   `contract-logs` item (its logs and its unresolved log sites), with their types.
 * - **A host program**: {@link startUmbraDB}, UmbraDB run in the host's own process, with its options, its handle and
 *   their types (the network request, the mounted handlers, the module API's channel); {@link finalizedHeight}, a
 *   node's finalized height for a new database's start; {@link InMemoryBlockSource} and `BlockRef`, an in-memory chain;
 *   the ledger package's types; and {@link UmbraError} with its error codes. The engine they start through
 *   (`startProcess`), its handle and the block-source interface are internal.
 *
 * @packageDocumentation
 */

export {
  type ContractLog,
  contractLogsItemOf,
  type UnresolvedLogSite,
  unresolvedLogSitesOf,
} from "./backbone/contract-logs/contract-logs.js";
export { CORE_BLOCK_PARSED } from "./backbone/core-block-parsed/core-block-parsed.js";
export { CORE_CHAIN_EVENTS } from "./backbone/core-chain-events/core-chain-events.js";
export { CORE_CONTRACT_LOGS } from "./backbone/core-contract-logs/core-contract-logs.js";
export { CORE_CONTRACT_STATES } from "./backbone/core-contract-states/core-contract-states.js";
export { CORE_CONTRACT_TX_STATES } from "./backbone/core-contract-tx-states/core-contract-tx-states.js";
export {
  contractTxStatesAt,
  type ContractTxStates,
  type ContractTxStep,
} from "./backbone/core-contract-tx-states/read.js";
export {
  type ContractStateAt,
  ContractStateReader,
  type ContractStateReaderOptions,
  type ContractStateRef,
  readContractState,
  sharedContractStateReader,
} from "./backbone/core-contract-states/read.js";
export {
  CORE_DUST_GENERATIONS,
  type DustFirstCoinRow,
  type DustGenerations,
  type DustGenerationUpdateRow,
  dustGenerationsItemOf,
} from "./backbone/core-dust-generations/core-dust-generations.js";
export {
  CORE_DUST_SPENDS,
  type DustSpendRow,
  dustSpendsItemOf,
} from "./backbone/core-dust-spends/core-dust-spends.js";
export type { DustRow } from "./backbone/dust-events.js";
export {
  CORE_LEDGER_PARAMETERS,
  type LedgerParameterReader,
  type LedgerParametersAt,
  ledgerParameterReaderOf,
  ledgerParametersItemOf,
} from "./backbone/core-ledger-parameters/core-ledger-parameters.js";
export { CORE_LEDGER_STATE, retainedStatesOf } from "./backbone/core-ledger-state/core-ledger-state.js";
export { CORE_TX_IDENTIFIERS } from "./backbone/core-tx-identifiers/core-tx-identifiers.js";
export { CORE_TX_RESULTS } from "./backbone/core-tx-results/core-tx-results.js";
export { CORE_UNSHIELDED, type UnshieldedBlockChange, unshieldedChangesItemOf } from "./backbone/core-unshielded/core-unshielded.js";
export type { CoreVersion } from "./config/build.js";
export { TOKEN_METADATA, TokenMetadataRevisionGap, TokenMetadataStartAfterDatabase } from "./features/token-metadata/token-metadata.js";
export { TOKEN_METADATA_API } from "./features/token-metadata-api/token-metadata-api.js";
export { CONFIDENTIAL_HOLDINGS } from "./features/confidential-holdings/confidential-holdings.js";
export { HOLDINGS_EVM_RPC } from "./features/holdings-evm-rpc/holdings-evm-rpc.js";
export { HOLDINGS_OZ_CFT } from "./features/holdings-oz-cft/holdings-oz-cft.js";
export { HOLDINGS_PASSPORT } from "./features/holdings-passport/holdings-passport.js";
export { HOLDINGS_REST_API } from "./features/holdings-rest-api/holdings-rest-api.js";
export { MOD_SHIELDED } from "./features/mod-shielded/mod-shielded.js";
export { MOD_SHIELDED_COMMITMENTS } from "./features/mod-shielded-commitments/mod-shielded-commitments.js";
export { MOD_SHIELDED_OUTPUTS } from "./features/mod-shielded-outputs/mod-shielded-outputs.js";
export { MOD_SHIELDED_NULLIFIERS } from "./features/mod-shielded-nullifiers/mod-shielded-nullifiers.js";
export { MOD_SHIELDED_PATHS } from "./features/mod-shielded-paths/mod-shielded-paths.js";
export { MOD_DUST } from "./features/mod-dust/mod-dust.js";
export { MOD_DUST_SPENDS } from "./features/mod-dust-spends/mod-dust-spends.js";
export { MOD_DUST_FIRST_COINS } from "./features/mod-dust-first-coins/mod-dust-first-coins.js";
export { MOD_DUST_PATHS } from "./features/mod-dust-paths/mod-dust-paths.js";
export { MOD_DUST_GENERATION_PATHS } from "./features/mod-dust-generation-paths/mod-dust-generation-paths.js";
export { MOD_UNSHIELDED } from "./features/mod-unshielded/mod-unshielded.js";
export { MOD_CHAIN } from "./features/mod-chain/mod-chain.js";
export { MOD_CONFIRMATIONS } from "./features/mod-confirmations/mod-confirmations.js";
export { MOD_CONTRACTS } from "./features/mod-contracts/mod-contracts.js";
export { hexBytes } from "./config/core-settings.js";
export { coreEntry, defineConfig, type Entry, type UmbraConfig, versionEntry } from "./config/entries.js";
export type { BlockWriteHandle, ReadHandle, RequestWrites, SchemaWriteHandle } from "./db/api.js";
export { type ErrorCode, UmbraError } from "./db/errors.js";
export { contentsHash } from "./library/contents-hash.js";
export { encodeCanonical, encodeRow } from "./determinism/cbor.js";
export { bigintText, uintText } from "./helpers/bigint-text.js";
export { cursorTable } from "./helpers/cursor-table.js";
export { heightVersionedTable } from "./helpers/height-versioned.js";
export { type PageCursor, pageCursor } from "./helpers/page-cursor.js";
export type {
  DustEventFields,
  DustFirstCoin,
  DustGenerationUpdate,
  DustParameterValues,
  DustSpend,
  FeePriceValues,
  LedgerEvent,
  LedgerPackage,
  LedgerTask,
  ParsedTransaction,
  UnreadDustFields,
  UnreadIdentifiers,
  UnreadUnshieldedChanges,
  UnshieldedChange,
  ZswapEvidence,
} from "./ledger/types.js";
export { finalizedHeight } from "./library/finalized-height.js";
export {
  type Address,
  type NodeHttpHandler,
  type NodeUpgradeHandler,
  startUmbraDB,
  type UmbraDBBackup,
  type UmbraDBCondition,
  type UmbraDBEnd,
  type UmbraDBHandle,
  type UmbraDBNetwork,
  type UmbraDBOptions,
  type UmbraDBReason,
  type UmbraDBStarted,
  type UmbraDBStatus,
} from "./library/start-umbradb.js";
export {
  type ApiRegistry,
  type BlockContext,
  type BlockRun,
  defineModule,
  type FieldKind,
  type FieldSchema,
  type ItemDeclaration,
  type ItemSink,
  type Lifetime,
  type Migration,
  type ModuleDeclaration,
  type PointCallbacks,
  type PointName,
  POINTS,
  type ProcessContext,
  type Revision,
  type TableIndexDeclaration,
} from "./modules/declaration.js";
export type { TableIndexParam } from "./db/table-indexes.js";
export {
  type AfterRead,
  afterRead,
  type BinaryFile,
  type BinaryQueryRoute,
  type BinaryRoute,
  type BinaryRouteContext,
  binaryData,
  DEFAULT_LIST_LIMIT,
  defineBinaryQueryRoute,
  defineBinaryRoute,
  defineRoute,
  invalidRequest,
  type JsonAnswer,
  type KnownFile,
  type Route,
  type RouteContext,
  RouteError,
  type RouteErrorHttp,
  type RouteErrorKind,
} from "./modules/route.js";
export { type MiddlewareContext, type RouteMiddleware, waitForHeight } from "./modules/middleware.js";
export { defineTopic, type Topic, type TopicSink } from "./modules/topic.js";
export { type Area, defineArea } from "./modules/area.js";
export {
  CHAIN_AREA,
  CONTRACTS_AREA,
  DUST_AREA,
  EVM_RPC_AREA,
  HOLDINGS_AREA,
  SHIELDED_AREA,
  TOKEN_METADATA_AREA,
  UNSHIELDED_AREA,
} from "./modules/areas.js";
export type { BlockRef } from "./runner/block-source.js";
export { answerChainData, chainDataHeaders, readChainDataView, withViewExtensions } from "./runner/envelope.js";
export { InMemoryBlockSource } from "./runner/in-memory-source.js";
