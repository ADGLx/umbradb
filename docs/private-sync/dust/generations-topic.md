# `dust.generations`

The names `mod-dust`'s messages on its `generations` topic carry ([../common/generations-topic.md](../common/generations-topic.md)
has how to subscribe and the message's form). Each is present in a height's message when it is in that height's
manifest; its bytes are what the height added, in the form its line gives.

| Name | Bytes a height adds | Given by |
|---|---|---|
| `spends` | One chunk in the spend file's own format holding the height's spend entries alone, its header's first entry number the first entry's position in the file and its first height the height; empty for a height without a spend. Not the file's bytes: the file's last chunk is rewritten as entries arrive | `mod-dust-spends` ([spend-file.md](spend-file.md) gives the chunk's format) |
| `first-coins` | The first-coins map's entries of the height's first coins, 4 bytes each, in index order | `mod-dust-first-coins` ([first-coins.md](first-coins.md)) |
| `first-coins-changes` | The change log's entries of the height, 8 bytes each: each first-coin record changed in place, its index and new spent time | `mod-dust-first-coins` ([first-coins.md](first-coins.md)) |

- A connected wallet decodes the `spends` chunk and keeps its entries in its own form, following its chains as it does
  from the file; it appends the map's entries to its copy of `file/first-coins` and the changes to its copy of
  `file/first-coins-changes`, compares the new map entries with its keys (every matching entry is a candidate,
  [../common/manifest.md](../common/manifest.md)), and applies the changes of its own indexes. Recommended: it reads a
  candidate's record by PIR in its next sync, on a schedule that does not depend on what it found; a read at once,
  when the message arrives, shows the server that one of the few first coins that height added is the wallet's (when
  the height added one, its generation index and so its Night)
  ([../common/generations-topic.md](../common/generations-topic.md#what-a-wallet-does)).
- The group roots of `paths` ([commitment-path.md](commitment-path.md)) and `generation-paths`
  ([generation-path.md](generation-path.md)) are not in the message: a wallet reads them from the manifest and the files
  when it needs them.
- A message of a height below a new `eraFirstHeight` never comes after the manifest that names it: at a new era the
  server starts again, drops the earlier era's messages it has not sent, and the first message is a later height's
  ([era.md](era.md)).
- Each file's own document gives its entries' form; this one gives which names a message carries.
