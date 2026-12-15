# pi-wiki

A Markdown-first personal knowledge base for Pi. Ingest one document at a time,
extract structured knowledge, publish it through a recoverable commit, and answer
questions from hybrid retrieval.

Markdown is the only source of truth. The manifest and the SQLite index are
derived and rebuildable.

## Quick start

```bash
pi install https://github.com/JIN-flier/pi-wiki.git    # or pi install ./
```

In Pi, run `/wiki-init` in a new project. Put documents in `inbox/` and run the following commands.

```bash
/wiki-ingest                      # ingests every new inbox file, one skill turn each
/wiki-query "How does neural relational inference work?"
```

For development, run these commands from the package checkout.

```bash
npm test                          # tests over ingest, lint, recovery, retrieval, naming
npm run lint:vault -- /path/to/vault  # vault-wide deterministic check, exit 1 on errors
npm run rebuild:index -- /path/to/vault  # rebuild the SQLite index from Markdown
node scripts/migrate-filenames.ts /path/to/vault --apply   # rename notes to <prefix>-<slug>-<tail>
```

Project-local discovery of `.pi/extensions/pi-wiki.ts` requires project trust
(`pi --approve`, or `/trust` once). `pi -e ./index.ts` needs neither.

## Commands

| Command | What it does |
| --- | --- |
| `/wiki-init` | Copies the template in place without calling a model. Only `.git/`, `.pi/` and `.agent/` may already exist. It reports other entries and leaves an existing vault untouched. |
| `/wiki-ingest` | Opens a run for each new inbox file. The skill calls `wiki_ingest_next` until Core reports `done`. |
| `/wiki-query <question> [--top-k N]` | Fuses search results, builds cited context and asks the agent to answer from it. |

## Tools

| Tool                                  | Purpose                                                                                      |
| ------------------------------------- | -------------------------------------------------------------------------------------------- |
| `wiki_allocate_id`                    | Allocate a knowledge ID. A slug gives a path preview. The first staged write sets the path.  |
| `wiki_stage_write`                    | Write one candidate into the active staging run                                              |
| `wiki_stage_read` / `wiki_stage_list` | Read back candidates                                                                         |
| `wiki_search`                         | Hybrid search over published knowledge, used for merge decisions                             |
| `wiki_read`                           | Read one published source or knowledge note. If supplied, ID and path must match the same note. |
| `wiki_lint`                           | Deterministic checks, `scope: staged` or `vault`                                             |
| `wiki_ingest_next`                    | Open the next new inbox file, or report `done`                                               |
| `wiki_commit`                         | Re-runs lint, then publishes, updates manifest, syncs index; leaves the inbox file untouched |
| `wiki_abandon`                        | Discard a run that will not be committed                                                     |
| `wiki_index`                          | `sync` or `rebuild` the index                                                                |

## Guarantees and how they are enforced

- **Initialisation.** Both `/wiki-init` and `scripts/init-vault.ts` follow the
  [same directory rules](#commands). For example, a project containing only
  `.git/` is eligible. Adding `README.md` blocks initialisation. The copy
  excludes the index, manifest, ledger, staging and transaction data.
- **Staging.** A full run needs exactly one source matching its assigned ID.
  Use a targeted lint check while editing individual files. See the
  [staging examples](skills/wiki-ingest/SKILL.md#staging-examples).
- **Recovery.** A transaction records file hashes and preserves the first backup
  of each replaced file. Recovery checks the stored original against the input
  hash before using it. When rollback cannot safely restore a file, recovery
  reports the run and keeps its journal and backups for another attempt.
  After publication, `index_pending` means the Markdown is available and the
  next recovery will retry indexing. Set `ingest.keep_transactions: true` to
  retain completed journals and backups for auditing. By default, the service
  removes them after a successful sync or rollback.
- **Identity is stable.** Ids are UUIDv7 with `src-` / `kn-` prefixes and never
  derive from titles. File names combine a slug with the ID suffix.
- **Search index.** The index can lag behind changes to Markdown. Run
  `npm run rebuild:index -- /path/to/vault` to refresh it. Search checks
  indexed hits against published notes before returning them.
- **Deterministic gate.** `wiki_lint` runs no model, writes nothing, and reports
  `code`, `file`, `field`, `message`, `suggestion`. Commit refuses on any error.
- **Bounded retrieval.** The wiki retriever caps depth and node count; RRF merges
  ranks from BM25, Wiki and optional [multilingual vectors](RETRIEVAL.md).

## Configuration

[`.wiki/config.yaml`](template/.wiki/config.yaml) configures retrievers,
fusion, ingest limits and storage. Missing settings use the defaults in
`core/bootstrap/config.ts`. A malformed file or unsupported schema version
blocks writes. Federated reads report and skip the affected vault.

Keep `vault.root` at `.` and the content directories at `inbox`, `sources`,
`wiki` and `maps`. You can move `paths.staging`, `paths.transactions` and
`index.database` within the vault. Use separate relative paths outside the
content directories and avoid dot segments.
The caller's `top_k` or `--top-k` overrides `retrieval.fused_top_k`.

### Answering from other vaults

`.pi/pi-wiki.json` lists libraries the project may search. Only their owners
can publish content or maintain their indexes.

```json
{ "libraries": [{ "path": "../notes", "label": "notes" }] }
```

- `path` is absolute, or relative to the config file's own directory.
- `label` is the citation name and the library id inside a prompt
  (`[[notes:kn-...]]`); it defaults to the folder name.
- The project's own vault is included whenever it exists. With one library the
  prompt keeps the plain `[[kn-...]]` form.
- Search may change the QMD database and its SQLite journals or caches.
  Search cannot create or rebuild an index, publish notes, or edit vault state
  outside that database. Missing or incompatible indexes fall back to Wiki.
  See [migration and model configuration](RETRIEVAL.md).
- A missing path, a directory that is not a vault, an incompatible schema, a
  duplicate label and an untrusted project are each reported and skipped; the
  rest of the answer stands.
- Pi reads linked libraries only for trusted projects. The standalone
  [MCP read server](mcp/README.md) defaults to the local vault. Start it with
  `--allow-linked` to allow the libraries listed by the project.
- `/wiki-query` fuses every authorised library. `/wiki-ingest`, `/wiki-init` and the
  `wiki_search` tool stay on the project's own vault.

## Acknowledgments

- [Pi / pi-mono](https://github.com/badlogic/pi-mono) (Mario Zechner, badlogic) — the coding agent harness,
  Extension API and example extensions this package plugs into.
- [Andrej Karpathy, "LLM Wiki"](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) — the raw/ → wiki/ → schema pattern and the
  index.md workflow that inspired this design.
- [nvk/llm-wiki](https://github.com/nvk/llm-wiki.git)

## License

MIT
