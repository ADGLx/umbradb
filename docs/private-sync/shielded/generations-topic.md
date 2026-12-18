# `shielded.generations`

The names `mod-shielded`'s messages on its `generations` topic carry ([../common/generations-topic.md](../common/generations-topic.md)
has how to subscribe and the message's form). Each is present in a height's message when it is in that height's
manifest; its bytes are what the height added to its file.

| Name | Bytes a height adds | Given by |
|---|---|---|
| `commitments` | The file's entries of the height's shielded outputs, 36 bytes each, in tree order ([commitments-file.md](commitments-file.md)) | `mod-shielded-commitments` (the file) |
| `nullifiers` | The first 7 bytes of each nullifier the height spent, in chain order | `mod-shielded-nullifiers` ([nullifier-file.md](nullifier-file.md)) |

- A connected wallet appends them to its copies of `file/commitments` and `file/nullifiers`, scans the new commitment
  entries for its coins, and compares the new nullifier entries with its coins' nullifiers (every matching entry is a
  candidate; [../common/manifest.md](../common/manifest.md)). Recommended: it reads the record of a commitments
  candidate by PIR in its next sync, on a schedule that does not depend on what it found; a read at once, when the
  message arrives, shows the server that one of the few outputs that height added is the wallet's
  ([../common/generations-topic.md](../common/generations-topic.md#what-a-wallet-does)).
- The group roots of `paths` are not in the message: a wallet reads them by range when it reads a newer manifest, and
  reads the `paths` table at a time of its own, recommended on a schedule that does not depend on its spends
  ([path.md](path.md#when-a-wallet-reads-its-group)).
- Each file's own document gives its entries' form; this one gives which names a message carries.
