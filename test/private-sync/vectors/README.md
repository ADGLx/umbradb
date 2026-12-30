# Test vectors

The vectors of UmbraDB's private sync: files a client runs its own code against, each checked here by a test of
the repository. They ship with the documents, in this repository; the npm package holds neither. This page and the
bundle's list beside it, [`bundle.json`](bundle.json), are written by `node --import tsx scripts/private-sync/vectors-bundle.ts`
from the folders and a table of the sets; `test/private-sync/vectors-bundle.test.ts` fails when either differs.

## The list of vectors and where each is

The specification's list of the vectors the documents come with, in its words:

| Item | Vectors | Folders |
|---|---|---|
| 1 | Manifests with their derived values (the worked examples, the 50-million splits among them) | [`manifest`](manifest/), [`table-layout`](table-layout/) |
| 2 | A date map and the pointers it gives | [`date-map`](date-map/) |
| 3 | Spend-file chunks and their entries | [`dust-spends`](dust-spends/) |
| 4 | A change-log range | [`first-coins`](first-coins/) |
| 5 | Scan inputs and the entries that match | [`commitments-file`](commitments-file/), [`poseidon`](poseidon/) |
| 6 | A Dust chain's walk | [`dust-spends`](dust-spends/) |
| 7 | A group with its roots and the path it gives | [`dust-commitment-path`](dust-commitment-path/), [`dust-generation-path`](dust-generation-path/), [`merkle-path`](merkle-path/), [`shielded-path`](shielded-path/) |
| 8 | IPIR+SP answers for a known table and the rows they decode to | [`answer-at-a-height`](answer-at-a-height/), [`ipir-sp`](ipir-sp/), [`ipir-sp-client`](ipir-sp-client/) |

## The folders

27 folders, 115 files. `bundle.json` lists every file with its length and SHA-256, every writer's command or source, and how its readers check it.

| Folder | Item | Holds | Described in | Read by | Written by | Files |
|---|---|---|---|---|---|---|
| [`answer-at-a-height`](answer-at-a-height/) | 8 | A table followed over two heights, and the answers the server gives at the earlier one with the masks and cells they decode to | [answer-at-a-height.md](../../../docs/private-sync/ipir-sp/answer-at-a-height.md#the-test-vectors) | `native/ipir-sp/checks/tests/answer_at_a_height_vectors.rs`, `native/ipir-sp/checks/src/answer_at_a_height.rs` | rust-example | 1 (227,657 bytes) |
| [`binary-routes`](binary-routes/) |  | HTTP/1.1 exchanges with UmbraDB's listener: a file route read whole, by range and with If-Match, and a query route's body and limit | [binary-routes.md](../../../docs/private-sync/common/binary-routes.md#vectors) | `test/private-sync/binary-routes.test.ts` | write-mode | 7 (5,644 bytes) |
| [`calls`](calls/) |  | Calls, their layouts and plans, the masks route and every refusal, as JSON and as HTTP exchanges | [calls.md](../../../docs/private-sync/common/calls.md#test-vectors), [masks.md](../../../docs/private-sync/common/masks.md#test-vectors), [refusals.md](../../../docs/private-sync/common/refusals.md#test-vectors) | `test/private-sync/call-vectors.test.ts` | write-mode | 18 (122,741 bytes) |
| [`commitments-file`](commitments-file/) | 5 | Commitments file entries of real Preprod outputs, the file of a recorded tape, the file of a test chain at each height, and its scan by two wallets | [commitments-file.md](../../../docs/private-sync/shielded/commitments-file.md#test-vectors), [scan.md](../../../docs/private-sync/shielded/scan.md#test-vectors) | `test/private-sync/tables/shielded.test.ts`, `test/features/mod-shielded-commitments/vectors.test.ts` | recorded, write-mode | 4 (47,924 bytes) |
| [`date-map`](date-map/) | 2 | Date maps with the blocks they are written from, their bytes, the pointers they decode to and lookups: one worked by hand, one generated, Mainnet's two | [date-map.md](../../../docs/private-sync/common/date-map.md#vectors) | `test/private-sync/tables/files/date-map-vectors.test.ts` | recorded | 5 (43,323 bytes) |
| [`dust-commitment-path`](dust-commitment-path/) | 7 | A Dust chain's commitment groups at two heights with the paths they give, and the one call of a wallet's sync that reads every coin its walk reached | [commitment-path.md](../../../docs/private-sync/dust/commitment-path.md#vectors) | `test/features/mod-dust-paths/vectors.test.ts` | script | 3 (101,161 bytes) |
| [`dust-events`](dust-events/) |  | Real Preprod and Mainnet Dust events, their bytes and the values stored for them | [events.md](../../../docs/private-sync/dust/events.md#test-vector) | `test/private-sync/dust-events-vector.test.ts`, `test/features/mod-dust-first-coins/records-vector.test.ts` | recorded | 1 (13,638 bytes) |
| [`dust-generation-path`](dust-generation-path/) | 7 | A generation tree's groups at three heights, a Night spent in a full group and one in the open group, and what a returning wallet reads again | [generation-path.md](../../../docs/private-sync/dust/generation-path.md#vectors) | `test/features/mod-dust-generation-paths/vectors.test.ts` | script | 3 (189,923 bytes) |
| [`dust-generations`](dust-generations/) |  | A test chain whose ledger changes from 8 to 9: per height, not-ready or the Dust manifest's canonical text | [era.md](../../../docs/private-sync/dust/era.md#test-vectors) | `test/private-sync/tables/module/era-vectors.test.ts` | write-mode | 1 (8,289 bytes) |
| [`dust-spends`](dust-spends/) | 3, 6 | Spend-file chunks with their entries, the file and its index at each height of a test chain, a wallet's walk through it, and the file read from a chunk's start as a decoder takes or refuses it | [spend-file.md](../../../docs/private-sync/dust/spend-file.md#test-vectors) | `test/private-sync/tables/dust-spends.test.ts`, `test/features/mod-dust-spends/vectors.test.ts` | recorded, write-mode | 4 (92,914 bytes) |
| [`file-etag`](file-etag/) |  | A public file's etag for every file name of both modules: its genesis, era, bytes, content hash, the bytes hashed and the etag, and rows that differ from another in one field | [public-files.md](../../../docs/private-sync/common/public-files.md#vectors) | `test/private-sync/tables/files/etag.test.ts` | write-mode | 1 (13,998 bytes) |
| [`first-coins`](first-coins/) | 4 | Real first coins and their records, a test era's map and change log at each height with a wallet's matches and change-log range, a record's row, and HTTP exchanges | [first-coins.md](../../../docs/private-sync/dust/first-coins.md#test-vectors) | `test/features/mod-dust-first-coins/vectors.test.ts`, `test/features/mod-dust-first-coins/records-vector.test.ts` | write-mode | 7 (34,038 bytes) |
| [`generations`](generations/) |  | A start and 30 heights of a test chain: the names each height publishes, its manifest's canonical text, and each generation's topic message | [generations.md](../../../docs/private-sync/common/generations.md), [generations-topic.md](../../../docs/private-sync/common/generations-topic.md#the-message) | `test/private-sync/tables/module/vectors.test.ts` | write-mode | 2 (46,459 bytes) |
| [`ipir-sp`](ipir-sp/) | 8 | A table of 2,048 rows at its build and after a block was added: the masks, one call's four answers at each step, and the rows they decode to | [request-and-answer.md](../../../docs/private-sync/ipir-sp/request-and-answer.md#the-vectors) | `test/private-sync/ipir-sp/vectors.test.ts`, `native/ipir-sp/core/tests/vectors.rs` | rust-example | 5 (164,634 bytes) |
| [`ipir-sp-client`](ipir-sp-client/) | 8 | Requests built from listed randomness, and five tables with their masks, answers and the true cells of three rows each | [wasm-client.md](../../../docs/private-sync/ipir-sp/wasm-client.md#test-vectors) | `test/private-sync/ipir-sp/client/vectors.ts`, `native/ipir-sp/client/tests/vectors.rs` | rust-example | 22 (305,568 bytes) |
| [`manifest`](manifest/) | 1 | The two Mainnet manifests, one at 50 million outputs and one whose first table holds a block of records more than the others, their derived values, the worked examples, what changed since a copy, manifests a client refuses, and the label each etag is of | [manifest.md](../../../docs/private-sync/common/manifest.md#test-vectors) | `test/private-sync/tables/manifest-vectors.test.ts`, `test/private-sync/tables/manifest-etags.test.ts`, `test/private-sync/tables/manifests.ts`, `test/private-sync/tables/derive.test.ts` | recorded, script | 10 (297,500 bytes) |
| [`merkle-path`](merkle-path/) | 7 | Two positions of Mainnet's Zswap tree, in a full group and in the open group: what a wallet is given and the path it computes | [merkle-path.md](../../../docs/private-sync/common/merkle-path.md#vectors) | `test/private-sync/merkle/vectors.test.ts` | script | 3 (61,685 bytes) |
| [`nullifier-file`](nullifier-file/) |  | Nullifiers with their entries and 33-byte records, the file of their entries, and a wallet's coins with the positions each matches and where the records settle them | [nullifier-file.md](../../../docs/private-sync/shielded/nullifier-file.md#vectors), [nullifier-record.md](../../../docs/private-sync/shielded/nullifier-record.md#vectors) | `test/private-sync/tables/nullifier-matches.test.ts` | write-mode | 1 (3,941 bytes) |
| [`output-ciphertext`](output-ciphertext/) |  | Real Preprod shielded outputs with their evidence kind and 224-byte ciphertext, one of them split into its point and elements | [output-ciphertext.md](../../../docs/private-sync/shielded/output-ciphertext.md#test-vector) | `test/private-sync/output-ciphertext-vector.test.ts` | recorded | 1 (14,245 bytes) |
| [`parameters`](parameters/) |  | The parameters route's answer at real heights of Mainnet, Preview and Preprod, under ledger 9 and ledger 8 | [parameters.md](../../../docs/private-sync/common/parameters.md#vectors) | `test/private-sync/parameters-vector.test.ts` | recorded | 1 (11,538 bytes) |
| [`poseidon`](poseidon/) | 5 | The Poseidon permutation of the ledger's hash of two elements (its shape, MDS matrix and round constants), hashes of pairs, whole permutations, and the scan's key and pads for a wallet of the scan's vector | [scan.md](../../../docs/private-sync/shielded/scan.md#test-vectors) | `test/private-sync/poseidon-vector.test.ts` | recorded, write-mode | 2 (22,716 bytes) |
| [`read-record`](read-record/) |  | Read records of a recorded tape's outputs and of a test chain's, two wallets' decryptions, and a table row with the record cut from it | [read-record.md](../../../docs/private-sync/shielded/read-record.md#test-vectors) | `test/private-sync/tables/read-record.test.ts`, `test/features/mod-shielded-outputs/vectors.test.ts` | recorded, write-mode | 3 (87,234 bytes) |
| [`setup-identifier`](setup-identifier/) |  | For each of the 16 row counts: the bytes the setup identifier hashes, the identifier, the packing setup's identifier and the first query coefficients | [setup-identifier.md](../../../docs/private-sync/ipir-sp/setup-identifier.md#test-vectors) | `native/ipir-sp/checks/tests/setup_identifier_vectors.rs`, `native/ipir-sp/client/tests/requests.rs` | rust-example | 1 (16,627 bytes) |
| [`shielded-path`](shielded-path/) | 7 | A ledger chain's shielded groups at two heights, with the path of a position in a full group and of one in the open group, and both groups read again at the later height as a refresh reads them | [path.md](../../../docs/private-sync/shielded/path.md#vectors) | `test/features/mod-shielded-paths/vectors.test.ts` | script | 2 (89,493 bytes) |
| [`table-follow`](table-follow/) |  | The server's: tables followed block by block over a shielded and a Dust test chain, equal at every height to tables built whole | None: the server's | `test/private-sync/tables/follow/vectors.test.ts` | write-mode | 2 (665,769 bytes) |
| [`table-layout`](table-layout/) | 1 | The profile's sizes, the shape rule and balanced tables, where records lie, and the four worked examples | [table-layout.md](../../../docs/private-sync/common/table-layout.md#test-vectors) | `test/private-sync/tables/vectors.test.ts` | recorded | 4 (37,761 bytes) |
| [`window`](window/) |  | A start and 45 heights: the window at each latest height, and whether a call at sample heights is answered, height-gone or height-ahead | [window.md](../../../docs/private-sync/common/window.md#test-vectors) | `test/private-sync/tables/follow/window-vectors.test.ts` | write-mode | 1 (6,465 bytes) |

How a set is written:

- `write-mode`: its test, run with `UMBRADB_WRITE_VECTORS=1`, writes it; run without, it computes the set again and compares.
- `rust-example`: an example of a crate of `native/ipir-sp/` writes it; the crate's test fails until the committed files equal what it writes.
- `script`: a script beside the files writes it, run by hand when the format changes.
- `recorded`: values recorded from chain data or by hand, with the query or the source beside them or in a `source` field; a test computes again from the code everything the code can give.

## Conventions

- Bytes are lower-case hex unless a field says base64; integers that pass 2^53 are decimal strings.
- An HTTP exchange (`.txt`) is in the text format of [binary-routes.md](../../../docs/private-sync/common/binary-routes.md#vectors): the request as a client sends it, then the answer, its body after any chunked coding is undone.
- A range [a, b) holds a but not b, unless the file's description says the range is inclusive.
- A `stream` field names the input a test generator draws its values from; the file's `about` or `description` names the generator.
- Each JSON file says what it holds in its `about`, `description` or `source` field.
