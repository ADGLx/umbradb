/**
 * The `holdings-passport` module: Passport accounts (`account.compact`, spec_version 3) as a source of
 * `confidential-holdings`. It registers the source from its `on-start-api`; the reading is the library's
 * (`src/standards/passport/`).
 *
 * - **A credential** is `{ contract, key }`: the account's contract and its X25519 secret, the key its `enc_key` is
 *   the public key of, both 32 bytes as `0x`-prefixed lowercase hex. `key` may instead list up to 8 secrets, the
 *   current one and earlier ones, so coins sealed before a rotation and not re-sealed are still found. Keys none of
 *   which is the current one are refused.
 * - **Shielded holdings** are the coins the account's inbox describes whose commitment `core_ledger_state.zswap_outputs`
 *   has as an output to the account and whose nullifier `core_ledger_state.zswap_inputs` has not as an input, summed by
 *   color as `shielded:0x<color>`.
 *   A coin sent without an inbox entry cannot be found, by this or by the account's wallet.
 * - **Unshielded holdings** are the account's own `unshielded_balances`, as `unshielded:0x<color>`: a lower bound, as
 *   it counts only deposits. The ledger's shielded and unshielded tokens of one color are different tokens.
 * - **A session** keeps the contract and secrets. Its cache, which the hub may drop, keeps the public keys, the inbox
 *   entries opened so far and the state last decoded: each account is its own contract, so states are cached per
 *   session (bounded by the hub) rather than per contract.
 * - **The indexes** it declares on `ledger-events`, `(contract_address, height)` where the address is set, one on
 *   `zswap_outputs` and one on `zswap_inputs`, find an account's outputs and inputs; a database pays for them only while
 *   this module runs.
 */

import { z } from "zod";
import { CONTRACT_STATES_ITEM } from "../../backbone/core-contract-states/core-contract-states.js";
import { LEDGER_EVENTS_ITEM, LEDGER_STATE_ITEM } from "../../backbone/core-ledger-state/core-ledger-state.js";
import { ZSWAP_INPUTS_TABLE, ZSWAP_OUTPUTS_TABLE } from "../../backbone/core-ledger-state/sql.js";
import { UMBRADB_VERSION } from "../../config/build.js";
import type { ReadHandle } from "../../db/api.js";
import { defineModule } from "../../modules/declaration.js";
import { encKeyOf, inboxCoins, type OpenedEntries, type PassportState, PassportStateError, readPassportState } from "../../standards/passport/index.js";
import { CONFIDENTIAL_HOLDINGS_ITEM, holdingsHubOf } from "../confidential-holdings/confidential-holdings.js";
import { decodeContractState } from "../confidential-holdings/contract-state.js";
import { defineHoldingsSource, type Holding, HoldingsRefusal } from "../confidential-holdings/source.js";

export const HOLDINGS_PASSPORT_ID = "holdings-passport";

/** The source's name, which a session request's credentials name. */
export const PASSPORT_SOURCE = "passport";

const OPERATIONAL = { kind: "operational" } as const;
const BYTES32 = /^0x[0-9a-f]{64}$/;

const settingsSchema = z.object({
  /** An account whose inbox holds more entries is refused: anyone can append one, and each costs an X25519. */
  maxInboxEntries: z.number().int().min(1).max(1_000_000).default(65_536).meta(OPERATIONAL),
});

/** Each key costs an X25519 on every entry the ones before it do not open. */
const MAX_KEYS = 8;

const key = z.string().regex(BYTES32);
const credentialSchema = z.strictObject({ contract: key, key: z.union([key, z.array(key).min(1).max(MAX_KEYS)]) });

const storedAccount = z.strictObject({ contract: key, secrets: z.array(key).min(1).max(MAX_KEYS) });

interface Credential {
  readonly contract: string;
  readonly secrets: readonly Uint8Array[];
}

/** An account's state with the height it was recorded at. */
export interface RecordedPassportState {
  readonly height: bigint;
  readonly state: PassportState;
}

/** What a session keeps. */
type Account = Credential;

/** What makes the next read cheap, rebuilt from the account when the hub drops it. */
interface Cache {
  /** The public key of each secret, in the same order. */
  readonly encKeys: readonly Uint8Array[];
  /** The entries opened so far, so each is opened once while the cache is kept. */
  readonly opened: OpenedEntries;
  /** The state last decoded, reused while the contract is unchanged. */
  last: RecordedPassportState | null;
}

const cacheOf = (account: Account): Cache => ({ encKeys: account.secrets.map(encKeyOf), opened: new Map(), last: null });

/** The account's state at a height, with the height it was recorded at; null when no block touched the contract. */
export type PassportStateReader = (
  read: ReadHandle,
  contract: string,
  height: bigint,
  last: RecordedPassportState | null,
) => Promise<RecordedPassportState | null>;

/** Of the given commitments and nullifiers, those `contract`'s outputs and inputs at or below `height` have, as hex. */
export type PassportEventReader = (
  read: ReadHandle,
  contract: string,
  height: bigint,
  commitments: readonly Uint8Array[],
  nullifiers: readonly Uint8Array[],
) => Promise<{ readonly outputs: ReadonlySet<string>; readonly inputs: ReadonlySet<string> }>;

const readStates: PassportStateReader = async (read, contract, height, last) => {
  const at = await decodeContractState(read, contract, height, readPassportState, (recorded) => (last?.height === recorded ? last.state : undefined));
  return at === null ? null : { height: at.height, state: at.value };
};

/**
 * The account `$1`'s outputs among the commitments `$3` and its inputs among the nullifiers `$4`, up to height `$2`:
 * each branch is served by the module's partial index on its table.
 */
export const PASSPORT_EVENTS_SQL = `SELECT 'zswap-output' AS kind, commitment, NULL::bytea AS nullifier FROM ${ZSWAP_OUTPUTS_TABLE}
    WHERE contract_address = $1 AND height <= $2 AND commitment = ANY($3::bytea[])
  UNION ALL
  SELECT 'zswap-input' AS kind, NULL::bytea AS commitment, nullifier FROM ${ZSWAP_INPUTS_TABLE}
    WHERE contract_address = $1 AND height <= $2 AND nullifier = ANY($4::bytea[])`;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** The index of the key that is the account's `enc_key`, or -1. */
const current = (encKeys: readonly Uint8Array[], state: PassportState): number => encKeys.findIndex((k) => Buffer.from(k).equals(state.encKey));

/** The account's outputs and inputs among the coins asked, read from the ledger event tables. */
export const readEvents: PassportEventReader = async (read, contract, height, commitments, nullifiers) => {
  const outputs = new Set<string>();
  const inputs = new Set<string>();
  const rows = await read.query(PASSPORT_EVENTS_SQL, [Buffer.from(contract.slice(2), "hex"), height, commitments.map(Buffer.from), nullifiers.map(Buffer.from)]);
  for (const row of rows) {
    if (row.kind === "zswap-output") outputs.add(hex(row.commitment as Uint8Array));
    else inputs.add(hex(row.nullifier as Uint8Array));
  }
  return { outputs, inputs };
};

/** The source, reading states with `states` and events with `events`. */
export function passportSource(settings: z.output<typeof settingsSchema>, states: PassportStateReader = readStates, events: PassportEventReader = readEvents) {
  /** The account's state at `height`, refused when it is not one this reads or its inbox is past the limit. */
  const stateOf = async (read: ReadHandle, contract: string, height: bigint, last: RecordedPassportState | null) => {
    let at: Awaited<ReturnType<PassportStateReader>>;
    try {
      at = await states(read, contract, height, last);
    } catch (error) {
      if (error instanceof PassportStateError) throw new HoldingsRefusal("invalid-argument", "not-a-passport-account", `contract ${contract} is not a Passport account this reads: ${error.message}`);
      throw error;
    }
    if (at === null) throw new HoldingsRefusal("not-found", "no-contract-state", `contract ${contract} has no state yet`);
    if (at.state.inbox.size > settings.maxInboxEntries) {
      throw new HoldingsRefusal("resource-exhausted", "inbox-too-large", `contract ${contract}'s inbox holds more than ${settings.maxInboxEntries} entries`);
    }
    return at;
  };
  return defineHoldingsSource<Credential, Account, Cache>({
    name: PASSPORT_SOURCE,
    parseCredential(credential) {
      const parsed = credentialSchema.safeParse(credential);
      if (!parsed.success) return null;
      const keys = [...new Set(typeof parsed.data.key === "string" ? [parsed.data.key] : parsed.data.key)];
      return { contract: parsed.data.contract, secrets: keys.map((k) => new Uint8Array(Buffer.from(k.slice(2), "hex"))) };
    },
    async open(account, read, height) {
      const cache = cacheOf(account);
      cache.last = await stateOf(read, account.contract, height, null);
      if (current(cache.encKeys, cache.last.state) < 0) throw new HoldingsRefusal("not-found", "wrong-key", `no key given is contract ${account.contract}'s enc_key`);
      return { account, cache };
    },
    encodeAccount: ({ contract, secrets }) => ({ contract, secrets: secrets.map((secret) => `0x${hex(secret)}`) }),
    decodeAccount(stored) {
      const { contract, secrets } = storedAccount.parse(stored);
      return { contract, secrets: secrets.map((secret) => new Uint8Array(Buffer.from(secret.slice(2), "hex"))) };
    },
    async holdings(account, cached, read, height) {
      const cache = cached ?? cacheOf(account);
      const at = await stateOf(read, account.contract, height, cache.last);
      cache.last = at;
      // Rotated to a key the session lacks: deposits since are sealed to it, so the total would be short.
      const now = current(cache.encKeys, at.state);
      if (now < 0) throw new HoldingsRefusal("not-found", "key-rotated", `contract ${account.contract}'s enc_key changed: open a session with its new key`);
      if (cache.opened.size > 2 * settings.maxInboxEntries) cache.opened.clear();
      const address = new Uint8Array(Buffer.from(account.contract.slice(2), "hex"));
      // The current key first, as it opens most entries.
      const secrets = [account.secrets[now] as Uint8Array, ...account.secrets.filter((_, i) => i !== now)];
      const coins = inboxCoins(at.state, secrets, address, cache.opened);
      const shielded = new Map<string, bigint>();
      if (coins.length > 0) {
        const seen = await events(read, account.contract, height, coins.map((c) => c.commitment), coins.map((c) => c.nullifier));
        for (const coin of coins) {
          if (!seen.outputs.has(hex(coin.commitment)) || seen.inputs.has(hex(coin.nullifier))) continue;
          const color = `0x${hex(coin.color)}`;
          shielded.set(color, (shielded.get(color) ?? 0n) + coin.value);
        }
      }
      const holding = (color: string, amount: bigint, kind: "shielded" | "unshielded"): Holding => ({
        asset: `${kind}:${color}`,
        contract: account.contract,
        kind,
        amount,
        confidence: kind === "shielded" ? "exact" : "lower-bound",
        parts: {},
        metadata: null,
      });
      const holdings = [
        ...[...shielded].map(([color, amount]) => holding(color, amount, "shielded")),
        ...[...at.state.unshieldedBalances].filter(([, amount]) => amount > 0n).map(([color, amount]) => holding(color, amount, "unshielded")),
      ].sort((a, b) => (a.asset === b.asset ? a.kind.localeCompare(b.kind) : a.asset < b.asset ? -1 : 1));
      return { account, cache, holdings };
    },
  });
}

export const HOLDINGS_PASSPORT = defineModule({
  id: HOLDINGS_PASSPORT_ID,
  version: UMBRADB_VERSION,
  requires: [CONFIDENTIAL_HOLDINGS_ITEM, CONTRACT_STATES_ITEM, LEDGER_STATE_ITEM, LEDGER_EVENTS_ITEM, "blocks"],
  provides: [],
  startsMidChain: true,
  configSchema: settingsSchema,
  migrations: [],
  tableIndexes: [
    { item: LEDGER_EVENTS_ITEM, table: "zswap_inputs", columns: ["contract_address", "height"], where: "contract_address IS NOT NULL" },
    { item: LEDGER_EVENTS_ITEM, table: "zswap_outputs", columns: ["contract_address", "height"], where: "contract_address IS NOT NULL" },
  ],
  points: {
    async "on-start-api"(p) {
      holdingsHubOf(p).register(passportSource(settingsSchema.parse(p.revisions.at(-1)?.settings)));
    },
  },
});
