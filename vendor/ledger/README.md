# Vendored ledger builds

UmbraDB runs Midnight's ledger (`midnight-ledger`) as WebAssembly, one package per ledger major version
. The published `@midnight-ntwrk/ledger-v*` packages
keep the ledger state in memory and serialize it whole; UmbraDB keeps it in its database as the node keeps it on disk,
one content-addressed node at a time. The functions that needs are added by patches to the upstream source, and the
packages are built here, reproducibly, from a pinned upstream commit.

| Directory | Upstream source | Release (`versionName`) | Why this release |
|---|---|---|---|
| `v8/` | `midnightntwrk/midnight-ledger` `36d7442172136758e33009f75ff4aa56616cff40` | `ledger-8.1.2` | The v8 ledger of `midnight-node` 2.1.0-rc.4 (`Cargo.toml` `mn-ledger-8 = "=8.1.2"`); the mainnet node reports `=8.1.2` for block 0 |
| `v9-rc3/` | `midnightntwrk/midnight-ledger` `4823b5351b17cc49e30f19760dbd30a73cf95e22` | `ledger-9.1.0.0-rc.3` | The v9 ledger of `midnight-node` 2.0.0-rc.4, which runtime 2.0 (`spec_version` 2,000,000–2,000,999; stagenet) builds (`Cargo.toml:445` `crate-ledger-9.1.0.0-rc.3`); a package of its own |
| `v9-rc5/` | `midnightntwrk/midnight-ledger` `67f9f97246339539af0091c4d8c6bc5ab236a191` | `ledger-9.1.0.0-rc.5` | The v9 ledger of `midnight-node` 2.1.0-rc.4 (per-crate tags `crate-ledger-9.1.0.0-rc.5` etc., each an isolate commit of this tree), which runtime 2.1.0 (`spec_version` 2,001,000–2,001,099; devnets) builds; a package of its own |
| `v9/` | `midnightntwrk/midnight-ledger` `a2b30128ca4b660b73a068e29b56b48ede8c9a74` | `ledger-9.1.0.1` | The v9 ledger of `midnight-node` 2.1.101 (tag `node-2.1.101`, `Cargo.lock`: `midnight-ledger-v9` 1.0.1 and the other 9.1.0.1 crates from crates.io), which runtime 2.1.100 (`spec_version` 2,001,100 on; mainnet, Preprod, preview) builds |

The v9 package also contains the ledger team's v8 → v9 state translation (`v8-to-v9-state-translation` at
`midnight-ledger` `39cfd0531524b87e53198ce136777530c29646aa`, the tag `state-translation-v8-v9-node-2.1.101` that
`midnight-node` 2.1.101 pins) and ledger v8 8.1.3 with its storage 2.0.5 (crates.io), built against this v9 tree
exactly as the node builds them: the translation's crates.io dependencies on the v9 crates (`midnight-ledger-v9`,
`midnight-onchain-state`, `midnight-storage` 3.0.0, `midnight-storage-core`) resolve to this tree through
`[patch.crates-io]`, so the translation links this v9 ledger, and v8's storage 2.0.5 and v9's storage 3.0.0 share this
tree's `storage-core`, and so one arena (see `v9/patches/0005-…`). The `v9-rc5` package does the same at its own
release: translation `da96e33d78ee9b7d3867b15c1037510d499cd909` (the revision `midnight-node` 2.1.0-rc.4 pins) and
ledger v8 8.1.2, where v8 and v9 share one storage crate (`v9-rc5/patches/0005-…`).

Each version directory holds:

- `upstream.json` — the repository, commit, tag and release name (`versionName`), the WASM crate, the
  `wasm-bindgen` version the patched `Cargo.lock` pins, and the name the built package carries;
- `patches/NNNN-*.patch` — applied with `git apply`, in file-name order;
- `crates/<name>-<version>/NNNN-*.patch` — patches of a crates.io dependency (below), where a version has any;
- `build.sh <out-dir>` — rebuilds the package into an empty directory, in Docker;
- `pkg/` — the built package (the WASM module, the JavaScript bindings, the TypeScript declarations, a Node.js entry
  `*_fs.js`, a browser entry, `package.json`);
- `SHA256SUMS` — the SHA-256 of every file in `pkg/`. Its own SHA-256 is the package's identity in the core version
  (`src/ledger/releases.ts`), and startup refuses with `package-hash-mismatch` when it, or any file it lists, is
  not the recorded one (`src/ledger/identity.ts`).

### v9-rc3: ledger v9 as runtime 2.0 built it

Runtime 2.0 is `midnight-node` 2.0.0-rc.4's, which builds v9 from `crate-ledger-9.1.0.0-rc.3`; rc.3 → rc.5 changed rules
the state root depends on (DUST generation's uniqueness, `fresh_dust_output`'s times, `verify.rs`), so the rc.5 package
gives stagenet another root than its node's from block 1 on. The releases share one storage
format — no stored type's tag differs, nor `storage-core`'s hashing — so a state the rc.3 package stored loads in the
rc.5 and the 9.1.0.1 packages with the same root and serialization (`test/ledger/ledger-v9-rc3.test.ts`), which is how
a chain's upgrade from runtime 2.0 carries its state (the ledger worker's engine).

`v9-rc3/` is built from the workspace tag `ledger-9.1.0.0-rc.3` (`4823b53`), as `v9-rc5/` and `v9/` are from theirs. The
node's `Cargo.lock` takes the v9 crates from per-crate tags: `crate-ledger-9.1.0.0-rc.3`, `zswap-9.0.0-rc.3`,
`base-crypto-1.1.0-rc.2`, `transient-crypto-3.0.0-rc.2`, `onchain-state-4.0.0-rc.3` and `zkir-2.2.0-rc.3` are isolate
commits of `4823b53`, and `coin-structure-3.0.0-rc.1`, `onchain-runtime-4.0.0-rc.2`, `onchain-vm-4.0.0-rc.2` and
`serialize-1.2.0-rc.1` (other parents) hold the same crate sources as `4823b53` (each tag differs from it in its
`Cargo.toml` only; checked with `git diff`). Its storage crates come from crates.io — `midnight-storage` 2.0.1 and
`midnight-storage-core` 1.2.0, the versions this tree's `storage/` and `storage-core/` carry —, whose sources differ
from the tree's in dependency versions (`crypto::digest` against `digest`), a refactoring of `arena.rs` and one guard:
the tree's `MerklePatriciaTrie::remove` returns the trie unchanged for a path shorter than an extension node, where the
crates.io one indexes past the path's end. The roots agree: the package replays stagenet's blocks with its node's roots
(`test/ledger/ledger-v9-rc3.test.ts` on blocks 0–3; `test/backbone/ledger-state.test.ts` on the tape's 10,001 blocks).
Its patches are v9's where they apply:

- `0001-storage-core-external-node-store.patch` — v9's, byte for byte (`storage-core` is the same source at both tags);
- `0002-onchain-vm-public-decode-event.patch` — v9's but for its `index` line (`vm.rs` differs at the two tags);
- `0003-ledger-wasm-node-store-exports.patch` — v9's, with the `Cargo.lock` line naming this tree's
  `midnight-storage-core 1.2.0`;
- `0004-wasm-bindgen-0.2.108.patch` — as `v8/patches/0002-…`: ledger-9.1.0.0-rc.3 pins wasm-bindgen 0.2.104 too, moved
  to 0.2.108 (`js-sys`/`web-sys` 0.3.85, `wasm-bindgen-futures` 0.4.58); its `Cargo.lock` hunks also give the workspace
  members the versions their `Cargo.toml`s carry (this tag's lock records older ones, which `cargo --locked` refuses);
- `0005-ledger-wasm-exact-post-block-update.patch` — v9's `0006-…` without the conversion around it, citing
  `midnight-node` 2.0.0-rc.4 (`ledger/helpers/src/versions/common/mod.rs` `clamp_and_normalize`,
  `compute_overall_fullness`; `ledger/src/versions/common/api/ledger.rs` `Ledger::post_block_update`,
  `apply_system_tx`): the update is the ledger's `post_block_update`, whose prevalidation a clamped fullness always
  passes, as that node calls it;
- `0006-ledger-wasm-state-trees.patch` — the tree values, as v8's `0005-…` and v9's `0007-…` (below);
- `0007-midnight-circuits-poseidon-pre-computation-kept.patch` — as v8's `0006-…` and v9's `0008-…` (below);
- `0008-ledger-wasm-zswap-output-evidence.patch` — a zswap output's preimage evidence, as v9's `0009-…` (below);
- `0009-ledger-wasm-load-contract-state.patch` — a contract's state by its key, as v9's `0010-…` (below);
- `0010-ledger-wasm-unshielded-outputs.patch` — a claim's output hash, as v9's `0011-…`
  (below).

v9's `0004-…` (the translation's timers) and `0005-…` (the conversion) do not apply: `midnight-node` 2.0.0-rc.4 carries
no v8 → v9 translation, and the rc.3 package has no `convertFromV8`. The build takes about three minutes on this
repository's arm64 Mac (196 s recording, 178 s rebuilding, both from a clean container); the package is 21 MB (its `.wasm`
21.3 MB, without the translation and the v8 ledger the v9 package carries).

### v9 and v9-rc5: ledger 9.1.0.1, and ledger v9 as runtime 2.1.0 built it

The public networks run `midnight-node` 2.1.101 (Preprod's node answers `2.1.101-bbd616b1`, runtime 2,001,100, read
2026-11-13). Its public tag `node-2.1.101` (`86774ed`) locks the ledger 9 crates from crates.io at the `ledger-9.1.0.1`
release (`a2b3012`): `midnight-ledger-v9` 1.0.1, `midnight-zswap` 9.0.1, `midnight-coin-structure` 3.0.1,
`midnight-transient-crypto` 3.0.1, `midnight-onchain-*` 4.0.1, `midnight-storage` 3.0.0, `midnight-storage-core` 1.2.3,
`midnight-serialize` 1.2.1, `midnight-base-crypto` 1.1.1; ledger v8 8.1.3 with `midnight-storage` 2.0.5; and the
translation at `39cfd05`. Mainnet (3,346,139), preview (1,572) and Preprod (3,348,434) went from runtime 1,000,300
straight to 2,001,100, so every ledger 9 block of theirs was built by it.

rc.5 → 9.1.0.1 changed rules the state root depends on: transaction pricing (each segment's writes priced
separately, each deploy charged for its state, shared call effects counted in the time to dismiss), which sets a
block's fullness and so the fee prices the post-block update writes, and outcomes (a transcript whose declared
deletions offset its writes runs out of gas; repeated committee signatures and DUST registrations, contracts over 256
operations and DUST in contract transcripts fail). The recorded devnet tape (`devnet-v8-v9-0-235`, built by
`midnight-node` 2.1.0-rc.4 at runtime 2,001,000) replays with its node's roots in the 9.1.0.1 package through the
conversion and up to block 124, and halts at block 125, its first contract call, whose transcript declares netted
deletions. So rc.5 stays as a package of its own, `v9-rc5`, for runtime 2.1.0, as `v9-rc3` does for runtime 2.0, and
`v9` is 9.1.0.1 from runtime 2.1.100 on.

`v9/`'s patches are rc.5's (`v9-rc5/`) rebased onto 9.1.0.1: `0001-…`, `0002-…`, `0006-…`, `0007-…` and `0009-…` apply as they
are; `0008-…` names `midnight-circuits` 7.3.0, the version 9.1.0.1 pins, where rc.5 pins 7.2.4 (the crate patch is the
same for both); `0003-…` differs in its `Cargo.lock` line (`midnight-storage-core 1.2.3`), `0004-…` in its context (9.1.0.1 adds
`NODE_OVERHEAD` there), and `0005-…` pins ledger v8 8.1.3, the translation at `39cfd05` and the `[patch.crates-io]`
entries above, with its `Cargo.lock` hunks regenerated by `cargo metadata` in the build image (the resolved v8 set is
exactly `node-2.1.101`'s: `midnight-ledger` 8.1.3, `midnight-storage` 2.0.5, `midnight-onchain-*` 3.x, `midnight-zswap`
8.1.3). The post-block update the patches export is unchanged in `midnight-node` 2.1.101 (`clamp_and_normalize`,
`compute_overall_fullness` and `post_block_update.rs` are the same), and the oracles of `test/ledger/fixtures/` give
9.1.0.1 rc.5's values for every state and block cost (only the fixtures' call changed, see below). Since rc.6,
`StateValue` is generic over its value kind, and its tag names it: a state value's tagged serialization starts
`midnight:impact-state-value[v2](fab-aligned-value[v1]):` in the `v9` package. The test fixtures' contract calls
declare, for `v9`, the bytes they write and no deletion (`test/ledger/adapter-fixtures.ts` `fixtureGas`). The build
takes about four minutes on this repository's arm64 Mac (219 s recording, 220 s rebuilding).

## Rebuilding

```sh
npm run vendor:ledger                  # rebuild every version and compare with SHA256SUMS and pkg/ (exit 1 on a difference)
npm run vendor:ledger -- v9            # one version (v8, v9-rc3, v9-rc5 or v9)
npm run vendor:ledger -- --record v9   # replace pkg/ with the new build and rewrite SHA256SUMS
```

The build needs Docker and network access (GitHub for the upstream source and the translation, crates.io for
dependencies and for the one crate the build patches; `Cargo.lock` pins every one by checksum or commit). It takes a
few minutes per version.

Everything that goes into a build is pinned (`Dockerfile`): the Rust 1.98.1 image by its multi-architecture index digest,
clang 14 and the other Debian packages at exact versions from a dated Debian snapshot, `wasm-bindgen-cli` 0.2.108 built
with `cargo install --locked`, and binaryen `version_133` checked against its SHA-256. ledger-8.1.2 pins wasm-bindgen
0.2.104, whose CLI numbers its generated adapters differently from run to run on the same input (three runs, three
outputs); `v8/patches/0002-…` moves it to 0.2.108, the version ledger-9.1.0.0-rc.5 and 9.1.0.1 pin, which gave the same bytes in
six runs. The build follows
upstream's own release recipe (`midnight-ledger` `bagel.nix`): `cargo build --profile wasm` for
`wasm32-unknown-unknown`, `wasm-bindgen --target bundler --omit-default-module-path --weak-refs --reference-types`,
`wasm-opt -Os --enable-reference-types`, the hand-written declarations assembled from the template. It differs from
that recipe in two settings, for speed: the `wasm` profile's `opt-level = "z"` is overridden to 3
(`CARGO_PROFILE_WASM_OPT_LEVEL`), and blst's C code, which its build script compiles at `-O2`, is compiled at `-O3`
with a high inline threshold (`CFLAGS_wasm32_unknown_unknown`), meant to inline its field multiplication into its
fixed-size callers. `test/ledger/vendored-ledger-files.test.ts` runs `build-in-container.sh` with stand-ins for `git`,
`jq` and `cargo` and checks that its one `cargo build` receives both settings; what the compiler does with them (the
inlining among it) and what they gain are not tested. Neither changes a source, and the packages built with them give
the oracles' values (below); the `.wasm` about doubles. Paths inside the
container are fixed, so the bytes do not depend on where the repository is checked out. Each host runs the image's
native variant (the amd64 Rust toolchain cannot run under emulation on an arm64 Mac); CI rebuilds on amd64 and arm64
runners and compares both with `SHA256SUMS` (`.github/workflows/vendored-ledger.yml`), and uploads a build that differs.

Cargo derives each crate's `-C metadata`, which rustc folds into every symbol name, partly from `rustc -vV`, whose
`host:` line names the build machine. Built as Cargo alone builds them, the packages had other symbol names on amd64
than on arm64 (`wasm_bindgen_77465864…` against `wasm_bindgen_564f7ebd…`), and so another `.wasm` and `_bg.js`
(PR #16's first CI run, 2026-10-28). `build-in-container.sh` therefore builds through a `RUSTC_WRAPPER` that replaces
each crate's metadata with a hash of its package name, version and manifest directory and of its rustc arguments,
Cargo's own 16-digit hashes masked; every host then gives the same names. Two crates given the same value would make
rustc refuse the build rather than build something else.

## What the patches add

`storage-core` (both versions):

- a **node source**: a synchronous function the arena consults when a node is neither in memory nor in its database,
  checking that the returned payload and child keys hash to the requested key (a node that does not is a corrupt store
  and aborts the module);
- `take_reachable_pending(roots)`: hands over the nodes created since the last call that the given keys reach, instead
  of writing them to the database, and marks them stored — so what is written never depends on which objects happen to
  be alive;
- `forget_stored(keys)`: forgets the in-memory copies of nodes the store deleted, so a node needed again is written
  again; it refuses a key a live object still holds.

`ledger-wasm` exports (both versions, `src/umbradb.rs`, declared in the package's `.d.ts`): `loadState(stateKey, store)`,
`stateRoot(state)` (the node's `midnight_ledgerStateRoot` value), `stateKey(state)`, `flushNodes()` (the new nodes and
the net root-count change per key), `persistKey`, `releaseKey`, `childRefs(children)`, `evictKeys(keys)`,
`contractStateKey(state, address)`, `contractZswapStateKey(state, address)`. The v9 package adds `decodeLogItem(value)`
(the VM's own `decode_event`, made public by `v9/patches/0002-…`), `serializeStateValue(value)` (its input) and
`convertFromV8(v8StateKey, store)` (the translation, with the node's step budget; `v9/patches/0004-…` makes the translation's
profiling timers zero on `wasm32`, where `std::time::Instant` panics). The exports write a panic's message to the console
before the module aborts (the build aborts on panic, so a panic is fatal to the instance). Builds keep the node's
storage layout (`layout-v2`, `gc-v1`). `v8/patches/0002-…` moves ledger-8.1.2 from wasm-bindgen 0.2.104 to 0.2.108 (above).

The node's end-of-block update (`v8/patches/0004-…`, `v9/patches/0006-…`). The
published `LedgerParameters.normalizeFullness` and `LedgerState.postBlockUpdate` pass a block's fullness through
JavaScript numbers, which cannot hold a `FixedPoint` (a deploy's block usage of 2,635 of 200,000 is the node's
`FixedPoint(243035853171123343)` and comes back as `…328`), and refuse a block above its limits; the published
`SystemTransaction` has no cost. Both packages export, following `midnight-node` 2.1.0-rc.4:

- `postBlockUpdateExact(state, tblock, fullness)`: the node's post-block update (`Ledger::apply_post_block_update`,
  which `pallet-midnight`'s `on_finalize` runs) for a block whose transactions cost `fullness` in all — clamped to the
  state's block limits and normalized to them (`clamp_and_normalize`), its largest dimension taken
  (`compute_overall_fullness`), then the ledger's `post_block_update` (v8) or `apply_post_block_update` (v9);
- `blockFullness(params, fullness)`: the `FixedPoint`s that update uses, each as the integer `value × 2^64`;
- `systemTransactionCost(tx, params)`: a system transaction's cost, which the node adds to the block's fullness
  (`Ledger::apply_system_tx`).

`test/ledger/fixtures/post-block-update/` holds the node's values for a table of block costs, computed in Rust at the
pinned commits (`oracle/`), which `test/ledger/post-block-update.test.ts` checks the packages and the adapters against.

The tree values (`v8/patches/0005-…`, `v9/patches/0007-…`, `v9-rc5/patches/0007-…`, `v9-rc3/patches/0006-…`). The published packages give a state's zswap first free index only; the official indexer stores, per block, the
zswap commitment tree's first free index and root and the DUST commitment and generation trees' first free indexes and
roots. Every package exports `stateTrees(state)`: `{ zswapFirstFree, zswapRoot, dustCommitmentFirstFree,
dustCommitmentRoot, dustGenerationFirstFree, dustGenerationRoot }`, read from the ledger's Rust state as that indexer
reads them (`midnight-indexer` `indexer-common/src/domain/ledger/ledger_state.rs`: `zswap.first_free`,
`zswap.coin_coms.rehash().root()`, `dust.utxo.commitments_first_free`, `dust.utxo.commitments.rehash().root()`,
`dust.generation.generating_tree_first_free`, `dust.generation.generating_tree.rehash().root()`), each index a `bigint`
and each root its untagged serialization. Ledger 8 has DUST state too, so the six exist in every version; an empty tree
(mainnet's genesis state has three) has first free index 0 and root `00`, the zero digest as a SCALE compact integer.
`test/ledger/fixtures/state-trees/` holds the six values of fixed states, computed in Rust at the pinned commits
(`oracle/`), which `test/ledger/state-trees.test.ts` checks the packages and the adapters against.

The Poseidon pre-computation kept (`crates/midnight-circuits-<version>/0001-…`, with `v8/patches/0006-…`,
`v9-rc3/patches/0007-…`, `v9-rc5/patches/0008-…`, `v9/patches/0008-…`). `midnight-circuits` built
`PreComputedRoundCPU` again at every hash (`SpongeCPU::init`); it depends on the field alone. The crate patch
replaces that line by a copy of a value it keeps per thread and field type, and changes nothing else.
`test/ledger/vendored-ledger-files.test.ts` checks the patches' text in the four versions, and runs the build script's
crate step with stand-ins (a download that differs from the checksum, or a lock without one, stops the build before
anything is unpacked); no test counts how often the value is computed, and what it saves is measured by a sync.
`test/ledger/state-trees.test.ts` checks that each package's tree roots, which are Poseidon hashes, are the unpatched
ledger's. It is the one patch here that changes a dependency's code and not only what the package exposes, and is
dropped when a ledger release carries the fix. The build takes the crate's source from crates.io at the version and
checksum the pristine `Cargo.lock` pins (6.1.0 for v8, 7.2.1 for v9-rc3, 7.2.4 for v9-rc5, 7.3.0 for v9), applies the
patch at a fixed path, and the workspace patch points Cargo at that path (`[patch.crates-io]`) and takes the
registry's source and checksum of that version out of `Cargo.lock`, so the build stays `--locked`. The `Cargo.lock` of
each v9 package also pins an older `midnight-circuits` (6.2.1 at rc.3, 6.3.0 at rc.5 and 9.1.0.1, for `midnight-zkir`
2.2.0); that one is left as it is.

A zswap output's preimage evidence (`v8/patches/0007-…`, `v9-rc3/patches/0008-…`, `v9-rc5/patches/0009-…`,
`v9/patches/0009-…`, the same lines in each). The published packages describe a `zswapOutput` event by its
commitment, contract and tree index only, though the event holds the output's `ZswapPreimageEvidence`
(`ledger/src/events.rs`): its coin encrypted to the recipient, its coin and recipient in the clear (outputs the
shielded treasury payment makes, a system transaction disabled in all four releases), or nothing (outputs whose sender
left the ciphertext out, as outputs contracts own). Each package's `ledger-wasm` event conversion
(`src/conversions.rs` `event_details_to_value`) reads it, changing nothing, into two more fields of the event's
details, declared in the package's `.d.ts`:

- `preimageEvidenceKind`: `'ciphertext'`, `'publicPreimage'` or `'none'`;
- `ciphertext` (a ciphertext only, absent otherwise): a `Uint8Array` of 224 bytes, the `CoinCiphertext`'s point `c` in
  its 32-byte compressed encoding (the bytes its `Serializable` writes), then its six elements `ciph`, each its 32-byte
  little-endian integer (`Fr::as_le_bytes`, zero-padded to 32). The event's own serialization holds the same values,
  each element as a SCALE compact integer there.

`test/ledger/zswap-output-evidence.test.ts` checks, in each package, that the 224 bytes are the ciphertext the
transaction itself holds for the output, read from the package's `Transaction` (`test/ledger/evidence-checks.ts`).

A contract's state by its key (`v9/patches/0010-…`, `v9-rc5/patches/0010-…`, `v9-rc3/patches/0009-…`, the same
lines in each). `loadContractState(stateKey, store)` loads the contract state stored under a key `contractStateKey`
gave, reading nodes from `store` as `loadState` does, and returns its tagged serialization: the bytes the published
`ContractState.serialize` gives. `readContractState` (`src/backbone/core-contract-states/read.ts`) serves them at
request time. The v8 package does not have it, so contract states stored below the v8 → v9 fork are not served.

Unshielded outputs (`v8/patches/0008-…`, `v9-rc3/patches/0010-…`, `v9-rc5/patches/0011-…`, `v9/patches/0011-…`, the
same lines in each). The published packages give a transaction's unshielded offers (each spend and output with its
value, owner, token type, intent hash and output number) and a claim's value, owner and nonce (`Transaction.rewards`),
but not the hash the ledger gives the output a claim creates. One function reads it, changing nothing:

- `claimIntentHash(claim)`: the 32-byte intent hash of the output `claim` creates when it applies: the ledger's own
  derivation (`ledger/src/semantics.rs` `claim_unshielded`), `OutputInstructionUnshielded { amount, target_address,
  nonce }.mk_intent_hash(NIGHT)`. The output is NIGHT, number 0, of the claim's value and owner.

The adapter derives each transaction's unshielded changes from it and the offers (`src/ledger/adapter.ts`).
`test/ledger/unshielded-changes.test.ts` checks them, in each package, against the set the package's own
`LedgerState.utxo` gives.

The v8 package has no `decodeLogItem`: v8 contract logs are not MIP-0002 events, and the v8 adapter returns null for
them. The owner proposes these patches upstream, as a few pull requests, once `midnight-ledger`
is stable; each is dropped once upstream releases it.

## Updating a version

Change `commit`, `tag` and `versionName` in `upstream.json`, rebase the patches onto the new commit (regenerate the
`Cargo.lock` hunks with `cargo`), run `npm run vendor:ledger -- --record <version>`, then `npm test`
(`test/ledger/`), and commit `upstream.json`, `patches/`, `pkg/` and `SHA256SUMS` together. A rewritten `SHA256SUMS`
(new patches too) changes the package's identity: set its `sha256` in `src/ledger/releases.ts` to the new manifest's
SHA-256, which `test/ledger/package-identity.test.ts` prints; the core version changes with it. The two Rust oracles
of `test/ledger/fixtures/` (`post-block-update/oracle/`, `state-trees/oracle/`) are run again at the new commit and
their `expected.json` re-assembled.
