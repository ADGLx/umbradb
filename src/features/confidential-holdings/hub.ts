/**
 * The hub: the registered sources and the open sessions. A session stays open until it is closed: it keeps, for each
 * credential it opened with, the account its source opened. Each account's cache is kept apart and dropped when it is
 * unused for `cacheIdleSeconds` or more than `maxCachedAccounts` are kept; a client never sees that. Sessions live in
 * memory for now, so a restart closes them. A token is kept by its SHA-256.
 */

import { createHash, randomBytes } from "node:crypto";
import type { ReadHandle } from "../../db/api.js";
import type { LedgerToken, TokenMetadataLookup } from "../token-metadata-lookup/lookup.js";
import { type AnyHoldingsSource, type AssetMetadata, type Holding, HoldingsRefusal } from "./source.js";

const SOURCE_NAME = /^[a-z0-9][a-z0-9-]*$/;

export interface HubLimits {
  readonly maxSessions: number;
  readonly maxCredentials: number;
  /** An account's cache unused this long is dropped. */
  readonly cacheIdleSeconds: number;
  /** The most accounts whose cache is kept; past it, the least recently used is dropped. */
  readonly maxCachedAccounts: number;
}

/** One credential of a session request. */
export interface CredentialEntry {
  readonly source: string;
  readonly credential: unknown;
}

export interface OpenedSession {
  readonly token: string;
}

/** A holding with the source that read it. */
export type SourcedHolding = Holding & { readonly source: string };

/**
 * What a frontend keeps with a session, under its module id. The codec is how a stored session will keep it: what
 * `encode` leaves out (a cache) is not kept, and `decode` rebuilds the value without it.
 */
export interface HoldingsAttachment<T> {
  readonly name: string;
  encode(value: T): Uint8Array;
  decode(bytes: Uint8Array): T;
}

/** A session: its accounts, and what frontends attach to it, by name. */
interface Session {
  readonly entries: readonly Entry[];
  readonly attachments: Map<string, unknown>;
}

/** An account of a session, with its cache while it is kept. */
interface Entry {
  readonly source: AnyHoldingsSource;
  account: unknown;
  cache: unknown | undefined;
}

const isComplete = (m: AssetMetadata | null): boolean => m !== null && m.name !== null && m.symbol !== null && m.decimals !== null;
const isEmpty = (m: AssetMetadata): boolean => m.name === null && m.symbol === null && m.decimals === null;

const LEDGER_TOKEN = /^(shielded|unshielded):0x([0-9a-f]{64})$/;

/** The ledger token an asset names (`shielded:0x<color>`, `unshielded:0x<color>`), or undefined. */
function ledgerTokenOf(asset: string): LedgerToken | undefined {
  const [, form, color] = LEDGER_TOKEN.exec(asset) ?? [];
  if (form === undefined || color === undefined) return undefined;
  return { color: new Uint8Array(Buffer.from(color, "hex")), kind: form === "shielded" ? 1 : 2 };
}

const keyOf = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");

export class HoldingsHub {
  readonly #sources = new Map<string, AnyHoldingsSource>();
  readonly #attachmentKinds = new Map<string, HoldingsAttachment<unknown>>();
  #lookup: TokenMetadataLookup | undefined;
  readonly #sessions = new Map<string, Session>();
  /** The entries whose cache is kept, least recently used first, with when each was last used. */
  readonly #cached = new Map<Entry, number>();
  #closed = false;

  constructor(
    readonly limits: HubLimits,
    readonly now: () => number = Date.now,
  ) {}

  /** Adds a source; only from a module's `on-start-api`, before the first request closes the registry. */
  register(source: AnyHoldingsSource): void {
    if (this.#closed) throw new Error(`the holdings source ${source.name} registers after the first request`);
    if (!SOURCE_NAME.test(source.name)) throw new Error(`a holdings source's name is lowercase letters, digits and hyphens, not ${JSON.stringify(source.name)}`);
    if (this.#sources.has(source.name)) throw new Error(`the holdings source ${source.name} is registered twice`);
    this.#sources.set(source.name, source);
  }

  /** Adds a kind of attachment; only from a module's `on-start-api`, before the first request, as a source. */
  registerAttachment<T>(kind: HoldingsAttachment<T>): void {
    if (this.#closed) throw new Error(`the holdings attachment ${kind.name} registers after the first request`);
    if (this.#attachmentKinds.has(kind.name)) throw new Error(`the holdings attachment ${kind.name} is registered twice`);
    this.#attachmentKinds.set(kind.name, kind as HoldingsAttachment<unknown>);
  }

  /** Fills a ledger token's missing metadata from `lookup`; set before the first request, as a source. */
  useMetadata(lookup: TokenMetadataLookup): void {
    if (this.#closed) throw new Error("the holdings metadata lookup is set after the first request");
    this.#lookup = lookup;
  }

  /** The registered sources' names. */
  sources(): string[] {
    this.#closed = true;
    return [...this.#sources.keys()];
  }

  /** Opens a session for `entries`, each opened by its source at `height`. */
  async open(entries: readonly CredentialEntry[], read: ReadHandle, height: bigint): Promise<OpenedSession> {
    this.#closed = true;
    if (entries.length === 0 || entries.length > this.limits.maxCredentials) {
      throw new HoldingsRefusal("invalid-argument", "credential-count", `a session takes 1 to ${this.limits.maxCredentials} credentials`);
    }
    const opened: Entry[] = [];
    for (const [index, entry] of entries.entries()) {
      const source = this.#sources.get(entry.source);
      if (source === undefined) throw new HoldingsRefusal("invalid-argument", "unknown-source", `credential ${index}: no source ${entry.source}`);
      const credential = source.parseCredential(entry.credential);
      // Names the index and source only: the credential is a secret.
      if (credential === null) throw new HoldingsRefusal("invalid-argument", "invalid-credential", `credential ${index} is not a ${source.name} credential`);
      const { account, cache } = await source.open(credential, read, height);
      opened.push({ source, account, cache });
    }
    if (this.#sessions.size >= this.limits.maxSessions) throw new HoldingsRefusal("resource-exhausted", "sessions-full", "no more sessions are open");
    const token = randomBytes(32).toString("base64url");
    this.#sessions.set(keyOf(token), { entries: opened, attachments: new Map() });
    for (const entry of opened) this.#touch(entry);
    this.#evict();
    return { token };
  }

  /** The session's holdings at `height`, of one source or all. */
  async holdings(token: string, read: ReadHandle, height: bigint, source?: string): Promise<SourcedHolding[]> {
    const session = this.#session(token);
    const out: SourcedHolding[] = [];
    for (const entry of session.entries) {
      if (source !== undefined && entry.source.name !== source) continue;
      const answer = await entry.source.holdings(entry.account, entry.cache, read, height);
      entry.account = answer.account;
      entry.cache = answer.cache;
      this.#touch(entry);
      for (const holding of answer.holdings) out.push({ ...holding, source: entry.source.name });
    }
    this.#evict();
    return this.#withMetadata(out, read);
  }

  /** `holdings` with each ledger token's metadata fields their sources left null filled from the lookup. */
  async #withMetadata(holdings: SourcedHolding[], read: ReadHandle): Promise<SourcedHolding[]> {
    if (this.#lookup === undefined) return holdings;
    const tokens = new Map<string, LedgerToken>();
    for (const { asset, metadata } of holdings) {
      const token = isComplete(metadata) ? undefined : ledgerTokenOf(asset);
      if (token !== undefined) tokens.set(asset, token);
    }
    if (tokens.size === 0) return holdings;
    const found = await this.#lookup(read, [...tokens.values()]);
    const byAsset = new Map<string, AssetMetadata>();
    for (const [i, asset] of [...tokens.keys()].entries()) {
      const fields = found[i];
      if (fields == null) continue;
      // ERC-20 and MetaMask take decimals as a uint8.
      const decimals = fields.decimals !== null && fields.decimals <= 255n ? Number(fields.decimals) : null;
      byAsset.set(asset, { name: fields.name, symbol: fields.symbol, decimals });
    }
    return holdings.map((h) => {
      const looked = byAsset.get(h.asset);
      if (looked === undefined) return h;
      const own = h.metadata;
      const metadata = { name: own?.name ?? looked.name, symbol: own?.symbol ?? looked.symbol, decimals: own?.decimals ?? looked.decimals };
      return isEmpty(metadata) ? h : { ...h, metadata };
    });
  }

  /** Closes the session; false when it was not open. */
  close(token: string): boolean {
    const key = keyOf(token);
    const session = this.#sessions.get(key);
    if (session === undefined) return false;
    for (const entry of session.entries) this.#cached.delete(entry);
    return this.#sessions.delete(key);
  }

  /** What `kind` keeps with the session, or undefined; refused when the session is not open. */
  attachment<T>(token: string, kind: HoldingsAttachment<T>): T | undefined {
    this.#registered(kind);
    return this.#session(token).attachments.get(kind.name) as T | undefined;
  }

  /** Keeps `value` with the session until it closes. Attach again after changing a value, so a store sees the change. */
  attach<T>(token: string, kind: HoldingsAttachment<T>, value: T): void {
    this.#registered(kind);
    this.#session(token).attachments.set(kind.name, value);
  }

  #registered(kind: HoldingsAttachment<unknown>): void {
    if (this.#attachmentKinds.get(kind.name) !== kind) throw new Error(`the holdings attachment ${kind.name} is not registered`);
  }

  #session(token: string): Session {
    const session = this.#sessions.get(keyOf(token));
    if (session === undefined) throw new HoldingsRefusal("not-found", "unknown-session", "the session is not open: open another");
    return session;
  }

  get size(): number {
    return this.#sessions.size;
  }

  /** How many accounts' caches are kept. */
  get cachedAccounts(): number {
    return this.#cached.size;
  }

  #touch(entry: Entry): void {
    this.#cached.delete(entry);
    this.#cached.set(entry, this.now());
  }

  #evict(): void {
    const idleBefore = this.now() - this.limits.cacheIdleSeconds * 1000;
    for (const [entry, used] of this.#cached) {
      if (this.#cached.size <= this.limits.maxCachedAccounts && used > idleBefore) break;
      entry.cache = undefined;
      this.#cached.delete(entry);
    }
  }
}
