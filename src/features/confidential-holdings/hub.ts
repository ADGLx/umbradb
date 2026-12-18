/**
 * The hub: the registered sources and the open sessions. A session stays open until it is closed: it keeps, for each
 * credential it opened with, the account its source opened. Each account's cache is kept apart and dropped when it is
 * unused for `cacheIdleSeconds` or more than `maxCachedAccounts` are kept; a client never sees that. A token is kept by
 * its SHA-256. Sessions are served from memory. A hub that saves them also stores each change (`./sessions-table.ts`)
 * with the writes of the request that made it, so before its answer is sent, and takes them back at the next start.
 */

import { createHash, randomBytes } from "node:crypto";
import type { ReadHandle, RequestWrites } from "../../db/api.js";
import type { LedgerToken, TokenMetadataLookup } from "../token-metadata-lookup/lookup.js";
import { closeStored, isStored, openStored, type SavedSession, saveStored } from "./sessions-table.js";
import { type AnyHoldingsSource, type AssetMetadata, type Holding, HoldingsRefusal, type JsonValue } from "./source.js";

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
 * What a frontend keeps with a session, under its module id. The codec is how a stored session keeps it: what
 * `encode` leaves out (a cache) is not kept, and `decode` rebuilds the value without it.
 */
export interface HoldingsAttachment<T> {
  readonly name: string;
  encode(value: T): JsonValue;
  decode(stored: JsonValue): T;
}

/** The JSON of a stored session. */
interface SessionText {
  readonly accounts: readonly { readonly source: string; readonly account: JsonValue }[];
  readonly attachments: Readonly<Record<string, JsonValue>>;
}

/** An attachment, or what is stored of it until its frontend asks for it. */
type Attachment = { readonly value: unknown } | { readonly stored: JsonValue };

/** A session: its accounts, and what frontends attach to it, by name. */
interface Session {
  readonly entries: readonly Entry[];
  readonly attachments: Map<string, Attachment>;
  version: bigint;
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
  /** Stored sessions not used since the start, by key: decoded at their first use, once every source registered. */
  readonly #restored = new Map<string, SavedSession>();

  constructor(
    readonly limits: HubLimits,
    readonly now: () => number = Date.now,
    /** Whether the module stores the sessions. */
    readonly saves = false,
  ) {}

  /** Takes back the stored sessions, at start. */
  restore(sessions: readonly SavedSession[]): void {
    for (const session of sessions) this.#restored.set(session.key, session);
  }

  /** Queues `session` as it is now, with its request's writes. */
  #save(key: string, session: Session, writes: RequestWrites): void {
    if (!this.saves) return;
    session.version += 1n;
    saveStored(writes, { key, version: session.version, session: this.#encode(session) });
  }

  #encode(session: Session): string {
    const attachments = [...session.attachments].map(([name, attachment]) => {
      if ("stored" in attachment) return [name, attachment.stored];
      const kind = this.#attachmentKinds.get(name) as HoldingsAttachment<unknown>;
      return [name, kind.encode(attachment.value)];
    });
    const text: SessionText = {
      accounts: session.entries.map(({ source, account }) => ({ source: source.name, account: source.encodeAccount(account) })),
      attachments: Object.fromEntries(attachments),
    };
    return JSON.stringify(text);
  }

  /** The stored session, or undefined when one of its sources no longer runs or no longer serves its account. */
  #decode({ version, session }: SavedSession): Session | undefined {
    const { accounts, attachments } = JSON.parse(session) as SessionText;
    const entries: Entry[] = [];
    for (const stored of accounts) {
      const source = this.#sources.get(stored.source);
      const account = source?.decodeAccount(stored.account) ?? null;
      if (source === undefined || account === null) return undefined;
      entries.push({ source, account, cache: undefined });
    }
    return { entries, attachments: new Map(Object.entries(attachments).map(([name, stored]) => [name, { stored }])), version };
  }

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
  async open(entries: readonly CredentialEntry[], read: ReadHandle, height: bigint, writes: RequestWrites): Promise<OpenedSession> {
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
    if (this.size >= this.limits.maxSessions) throw new HoldingsRefusal("resource-exhausted", "sessions-full", "no more sessions are open");
    const token = randomBytes(32).toString("base64url");
    const key = keyOf(token);
    const session: Session = { entries: opened, attachments: new Map(), version: 0n };
    this.#sessions.set(key, session);
    if (this.saves) openStored(writes, { key, version: session.version, session: this.#encode(session) });
    for (const entry of opened) this.#touch(entry);
    this.#evict();
    return { token };
  }

  /** The session's holdings at `height`, of one source or all. */
  async holdings(token: string, read: ReadHandle, height: bigint, writes: RequestWrites, source?: string): Promise<SourcedHolding[]> {
    const session = this.#session(token);
    let changed = false;
    const out: SourcedHolding[] = [];
    for (const entry of session.entries) {
      if (source !== undefined && entry.source.name !== source) continue;
      const answer = await entry.source.holdings(entry.account, entry.cache, read, height);
      // A source may answer an equal account at every read: only a different one is worth a write.
      changed ||= this.saves && JSON.stringify(entry.source.encodeAccount(entry.account)) !== JSON.stringify(entry.source.encodeAccount(answer.account));
      entry.account = answer.account;
      entry.cache = answer.cache;
      this.#touch(entry);
      for (const holding of answer.holdings) out.push({ ...holding, source: entry.source.name });
    }
    if (changed) this.#save(keyOf(token), session, writes);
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
  async close(token: string, read: ReadHandle, writes: RequestWrites): Promise<boolean> {
    const key = keyOf(token);
    for (const entry of this.#sessions.get(key)?.entries ?? []) this.#cached.delete(entry);
    const restored = this.#restored.delete(key);
    const open = this.#sessions.delete(key) || restored;
    // The row decides, not the memory: a close whose write failed is asked again.
    const stored = this.saves && (await isStored(read, key));
    if (stored) closeStored(writes, key);
    return open || stored;
  }

  /** What `kind` keeps with the session, or undefined; refused when the session is not open. */
  attachment<T>(token: string, kind: HoldingsAttachment<T>): T | undefined {
    this.#registered(kind);
    const { attachments } = this.#session(token);
    const attachment = attachments.get(kind.name);
    if (attachment === undefined) return undefined;
    if ("value" in attachment) return attachment.value as T;
    const value = kind.decode(attachment.stored);
    attachments.set(kind.name, { value });
    return value;
  }

  /** Keeps `value` with the session until it closes. Attach again after changing a value, so it is stored. */
  attach<T>(token: string, kind: HoldingsAttachment<T>, value: T, writes: RequestWrites): void {
    this.#registered(kind);
    const session = this.#session(token);
    session.attachments.set(kind.name, { value });
    this.#save(keyOf(token), session, writes);
  }

  #registered(kind: HoldingsAttachment<unknown>): void {
    if (this.#attachmentKinds.get(kind.name) !== kind) throw new Error(`the holdings attachment ${kind.name} is not registered`);
  }

  #session(token: string): Session {
    const key = keyOf(token);
    let session = this.#sessions.get(key);
    const restored = this.#restored.get(key);
    if (session === undefined && restored !== undefined) {
      session = this.#decode(restored);
      if (session !== undefined) {
        this.#sessions.set(key, session);
        this.#restored.delete(key);
      }
    }
    if (session === undefined) throw new HoldingsRefusal("not-found", "unknown-session", "the session is not open: open another");
    return session;
  }

  get size(): number {
    return this.#sessions.size + this.#restored.size;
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
