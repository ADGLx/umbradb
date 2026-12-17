/**
 * The `holdings-oz-cft` module: OpenZeppelin's ConfidentialFungibleToken (v0.4) as a source of `confidential-holdings`.
 * It registers the source from its `on-start-api`; the reading is the library's (`src/standards/oz-cft/`).
 *
 * - **A credential** is `{ contract, key }`: one of the configured contracts, and the holder's
 *   `ElGamal.secretToScalar(ek)` as 32 bytes of little-endian `0x`-prefixed lowercase hex. Opening it finds the holder's
 *   account, the one whose stored encryption key the key derives; a key no account registered is refused.
 * - **A holding** is the account's spendable, pending and escrowed amounts. A balance takes a discrete-log search up to
 *   2^`searchBits`; an amount past it leaves the holding a lower bound. Each session account keeps a `CftHolder`, which
 *   decrypts again only when the account's ciphertexts changed, and tries the amounts last read first.
 * - **The state** is read with `contractStateCache` (`../confidential-holdings/contract-state.ts`), which loads and
 *   decodes it only when it is not the contract's cached one.
 */

import { z } from "zod";
import { CONTRACT_STATES_ITEM } from "../../backbone/core-contract-states/core-contract-states.js";
import { LEDGER_STATE_ITEM } from "../../backbone/core-ledger-state/core-ledger-state.js";
import { UMBRADB_VERSION } from "../../config/build.js";
import type { ReadHandle } from "../../db/api.js";
import { defineModule } from "../../modules/declaration.js";
import {
  CftHolder,
  type CftState,
  readCftState,
  scalarFromBytes,
} from "../../standards/oz-cft/index.js";
import { CONFIDENTIAL_HOLDINGS_ITEM, holdingsHubOf } from "../confidential-holdings/confidential-holdings.js";
import { contractStateCache } from "../confidential-holdings/contract-state.js";
import { defineHoldingsSource, type Holding, HoldingsRefusal } from "../confidential-holdings/source.js";

export const HOLDINGS_OZ_CFT_ID = "holdings-oz-cft";

/** The source's name, which a session request's credentials name. */
export const OZ_CFT_SOURCE = "oz-cft";

const OPERATIONAL = { kind: "operational" } as const;
const BYTES32 = /^0x[0-9a-f]{64}$/;

const settingsSchema = z.object({
  /** The token contracts a credential may name. */
  contracts: z
    .array(
      z.object({
        contract: z.string().regex(BYTES32, { error: "expected a 32-byte contract address as 0x-prefixed lowercase hex" }),
        /** Where the token's fields start among the contract's; found by their shape when null. */
        fieldOffset: z.number().int().min(0).nullable().default(null),
      }),
    )
    .min(1)
    .max(256)
    .meta(OPERATIONAL),
  /** A balance's discrete-log search covers [0, 2^searchBits). */
  searchBits: z.number().int().min(16).max(40).default(32).meta(OPERATIONAL),
});

const credentialSchema = z.strictObject({ contract: z.string().regex(BYTES32), key: z.string().regex(BYTES32) });

/** What a session keeps: enough to rebuild the holder, with the amounts last found for balances past the search. */
interface Account {
  readonly contract: string;
  readonly scalar: bigint;
  readonly spendable: bigint | null;
  readonly pending: bigint | null;
}

const amount = z.string().regex(/^\d+$/).transform(BigInt);
const storedAccount = z.strictObject({ contract: z.string().regex(BYTES32), scalar: amount, spendable: amount.nullable(), pending: amount.nullable() });

/** A contract's token state at a height, or null when no block at or below it touched the contract. */
type StateReader = (read: ReadHandle, contract: string, fieldOffset: number | undefined, height: bigint) => Promise<CftState | null>;

/** The contracts' states through one {@link contractStateCache}, each decoded at its offset in `offsets`. */
function ledgerStates(offsets: ReadonlyMap<string, number | undefined>): StateReader {
  const states = contractStateCache((contract, state) => readCftState(state, offsets.get(contract)));
  return async (read, contract, _fieldOffset, height) => (await states(read, contract, height))?.value ?? null;
}

const known = (parts: Record<string, bigint | null>): Record<string, bigint> =>
  Object.fromEntries(Object.entries(parts).filter((entry): entry is [string, bigint] => entry[1] !== null));

/** The source over `settings`' contracts, reading states with `reader` (by default, the ledger's). */
export function ozCftSource(settings: z.output<typeof settingsSchema>, reader?: StateReader) {
  const offsets = new Map(settings.contracts.map((c) => [c.contract, c.fieldOffset ?? undefined]));
  const states = reader ?? ledgerStates(offsets);
  const searchBound = 1n << BigInt(settings.searchBits);
  const stateOf = async (read: ReadHandle, contract: string, height: bigint) => {
    const state = await states(read, contract, offsets.get(contract), height);
    if (state === null) throw new HoldingsRefusal("not-found", "no-contract-state", `contract ${contract} has no state yet`);
    return state;
  };
  const accountOf = (account: Account, holder: CftHolder): Account => ({ ...account, spendable: holder.spendable, pending: holder.pending });
  return defineHoldingsSource<{ contract: string; scalar: bigint }, Account, CftHolder>({
    name: OZ_CFT_SOURCE,
    parseCredential(credential) {
      const parsed = credentialSchema.safeParse(credential);
      if (!parsed.success || !offsets.has(parsed.data.contract)) return null;
      try {
        return { contract: parsed.data.contract, scalar: scalarFromBytes(Buffer.from(parsed.data.key.slice(2), "hex")) };
      } catch {
        return null;
      }
    },
    async open({ contract, scalar }, read, height) {
      const holder = new CftHolder(scalar, { searchBound });
      if (holder.read(await stateOf(read, contract, height)) === null) {
        throw new HoldingsRefusal("not-found", "unregistered-key", `the key is not registered with contract ${contract}`);
      }
      return { account: accountOf({ contract, scalar, spendable: null, pending: null }, holder), cache: holder };
    },
    encodeAccount: ({ contract, scalar, spendable, pending }) => ({
      contract,
      scalar: String(scalar),
      spendable: spendable?.toString() ?? null,
      pending: pending?.toString() ?? null,
    }),
    decodeAccount(stored) {
      const account = storedAccount.parse(stored);
      return offsets.has(account.contract) ? account : null;
    },
    async holdings(account, cache, read, height) {
      const holder = cache ?? new CftHolder(account.scalar, { searchBound, spendable: account.spendable, pending: account.pending });
      const state = await stateOf(read, account.contract, height);
      const holdings = holder.read(state);
      const answer = { account: accountOf(account, holder), cache: holder };
      if (holdings === null) return { ...answer, holdings: [] };
      const holding: Holding = {
        asset: `${OZ_CFT_SOURCE}:${account.contract}`,
        contract: account.contract,
        kind: "confidential",
        amount: holdings.total,
        confidence: holdings.exact ? "exact" : "lower-bound",
        parts: known({ spendable: holdings.spendable, pending: holdings.pending, escrowed: holdings.escrowed }),
        metadata: { name: state.name, symbol: state.symbol, decimals: state.decimals },
      };
      return { ...answer, holdings: [holding] };
    },
  });
}

export const HOLDINGS_OZ_CFT = defineModule({
  id: HOLDINGS_OZ_CFT_ID,
  version: UMBRADB_VERSION,
  requires: [CONFIDENTIAL_HOLDINGS_ITEM, CONTRACT_STATES_ITEM, LEDGER_STATE_ITEM, "blocks"],
  provides: [],
  startsMidChain: true,
  configSchema: settingsSchema,
  migrations: [],
  points: {
    async "on-start-api"(p) {
      holdingsHubOf(p).register(ozCftSource(settingsSchema.parse(p.revisions.at(-1)?.settings)));
    },
  },
});
