/**
 * The tables `token-metadata` writes and `token-metadata-api` reads: the contract between the two modules. The
 * indexer owns them (its migrations, in `./sql.ts`); the API module requires the item below and reads the tables through it,
 * and every index its reads use is the indexer's (a module creates nothing in another's schema).
 *
 * **The tables** (schema `token_metadata`), related by keys:
 *
 * - `tokens`, mutable: one row per described token, keyed by `(id, kind)`, where `id` is the token's hash
 *   `sha256(pad(32, "midnight:derive_token") ‖ domain_sep ‖ contract_address)` (`./color.ts`): its color for kinds 1
 *   and 2, the same hash for kind 3. `symbol` is the token's current usable `symbol`, whole, or null: what symbol
 *   groups read. `updated_height`, `updated_tx` and `updated_event` say where the token was last updated: the position
 *   of its newest current field, unique to it (an event describes one token), which `tokens_updated_idx` lists tokens by.
 *   A row exists exactly while the token has a field; its last field's deletion deletes it (a withdrawal).
 * - `fields`, mutable: one row per defined field of a token (MIP "Keys": keys MIP-0018 does not define are not
 *   stored), holding only its current value, whole (names and symbols are cut when served, never when stored), and
 *   where it was set. `uint_value` is a `UInt` value as a number; `usable` is the common-field rule's answer for a
 *   common key, else null. Its rows belong to their token (`ON DELETE CASCADE`).
 *
 * Only current values are kept: no history of a field, and nothing of an event that was rejected (MIP-0018: none of
 * its records applies) or of a log the provider could not read. A module that wants either keeps it itself.
 *
 * There is no `network` column (a database holds one chain) and no raw payload (nothing is recomputed: UmbraDB follows
 * finalized blocks only). Chain bytes are `bytea`.
 */

/** The indexer's schema: its id with `-` replaced by `_`. */
export const TOKEN_METADATA_SCHEMA = "token_metadata";

/** The `table` item of `tokens` and `fields` (mutable): the described tokens and their current fields. */
export const TOKEN_METADATA_STATE_ITEM = "token-metadata-state";
