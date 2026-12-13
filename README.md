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

Then, inside a vault (this repository is one):

```bash
/wiki-ingest                      # ingests every new inbox file, one skill turn each
/wiki-query "How does neural relational inference work?"
npm test                          # tests over ingest, lint, recovery, retrieval, naming
npm run lint:vault                # vault-wide deterministic check, exit 1 on errors
npm run rebuild:index             # rebuild the SQLite index from Markdown
node scripts/migrate-filenames.ts . --apply   # rename notes to <prefix>-<slug>-<tail>
```

Project-local discovery of `.pi/extensions/pi-wiki.ts` requires project trust
(`pi --approve`, or `/trust` once). `pi -e ./index.ts` needs neither.

## Commands

| Command                              | What it does                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/wiki-init`                         | Takes no arguments. Copies `template/` into the current directory, in place, and calls no model. A directory that is not empty is refused with the blocking entries named and nothing written; `.git/`, `.pi/` and `.agent/` do not count as content, so a `git init`ed project or one that already holds its MCP config can still be initialised; an existing complete vault is reported and left alone |
| `/wiki-ingest`                       | Takes no arguments. `IngestService.prepareNext` opens a run for the next new inbox file and hands it to the `wiki-ingest` skill; the skill calls `wiki_ingest_next` until Core reports `done`                                                                                                                                                                                                            |
| `/wiki-query <question> [--top-k N]` | Runs enabled retrievers, fuses with RRF, builds cited context, asks the agent to answer from it                                                                                                                                                                                                                                                                                                          |

## Tools

| Tool                                  | Purpose                                                                                      |
| ------------------------------------- | -------------------------------------------------------------------------------------------- |
| `wiki_allocate_id`                    | Reserve a knowledge id and target path before the note exists                                |
| `wiki_stage_write`                    | Write one candidate into the active staging run                                              |
| `wiki_stage_read` / `wiki_stage_list` | Read back candidates                                                                         |
| `wiki_search`                         | Hybrid search over published knowledge, used for merge decisions                             |
| `wiki_read`                           | Read one published entity, frontmatter included                                              |
| `wiki_lint`                           | Deterministic checks, `scope: staged` or `vault`                                             |
| `wiki_ingest_next`                    | Open the next new inbox file, or report `done`                                               |
| `wiki_commit`                         | Re-runs lint, then publishes, updates manifest, syncs index; leaves the inbox file untouched |
| `wiki_abandon`                        | Discard a run that will not be committed                                                     |
| `wiki_index`                          | `sync` or `rebuild` the index                                                                |

## Guarantees and how they are enforced

- **Code and vault are separate.** The package ships the vault as `template/`;
  `core/application/init-service.ts` copies it and refuses to overwrite a
  non-empty directory. Two entry points — `/wiki-init` and
  `scripts/init-vault.ts` — are adapters over that one writer, so the policy, the
  copied set and the message cannot drift. Runtime state (`index.db`, manifest,
  ledger, staging, transactions) is never copied, so initialising from a working
  tree cannot ship a stale index. Nothing in the package writes into a knowledge
  base except through the configured commands.
- **Staging is not the vault.** Staged candidates live under `.wiki/staging/` and
  never enter the index. Commit is the only writer of `sources/`, `wiki/`, `maps/`.
- **Recoverable commit.** Every commit writes a journal with backups before it
  touches a file, and applies each file through a temporary file plus rename.
  Recovery rolls forward when candidates still exist, rolls back when they do not.
- **Identity is stable.** Ids are UUIDv7 with `src-` / `kn-` prefixes and never
  derive from titles. Paths are derived from ids in one place (`core/domain/identity.ts`).
- **Rebuildable derivations.** `manifest.json` is rebuilt from published Markdown;
  `index.db` is rebuilt from published Markdown (`npm run rebuild:index`). Neither
  may hold content the vault does not.
- **Deterministic gate.** `wiki_lint` runs no model, writes nothing, and reports
  `code`, `file`, `field`, `message`, `suggestion`. Commit refuses on any error.
- **Bounded retrieval.** The wiki retriever caps depth and node count; RRF merges
  ranks so BM25 and graph scores never need a shared scale.

## Configuration

`.wiki/config.yaml` controls paths, retrievers (`enabled`, `top_k`), fusion
(`rrf_k`, `fused_top_k`), ingest limits, and the schema version. Defaults live in
`core/bootstrap/config.ts`; a missing config file is valid.

### Answering from other vaults

`.pi/pi-wiki.json` in a project lists vaults this project may read but never
write:

```json
{ "libraries": [{ "path": "../notes", "label": "notes" }] }
```

- `path` is absolute, or relative to the config file's own directory.
- `label` is the citation name and the library id inside a prompt
  (`[[notes:kn-...]]`); it defaults to the folder name.
- The project's own vault is included whenever it exists. With one library the
  prompt keeps the plain `[[kn-...]]` form.
- A linked vault is opened read-only: `QmdStore.openExisting` refuses to create a
  missing index, and `createQueryContainer` holds no manifest, journal, ledger,
  staging, lint or ingest code. A linked vault without an index still answers
  from Markdown and the command says so.
- A missing path, a directory that is not a vault, an incompatible schema, a
  duplicate label and an untrusted project are each reported and skipped; the
  rest of the answer stands.
- `/wiki-query` fuses every library. `/wiki-ingest`, `/wiki-init` and the
  `wiki_search` tool stay on the project's own vault.

## Acknowledgments

- [Pi / pi-mono](https://github.com/badlogic/pi-mono) (Mario Zechner, badlogic) — the coding agent harness,
  Extension API and example extensions this package plugs into.
- [Andrej Karpathy, "LLM Wiki"](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) — the raw/ → wiki/ → schema pattern and the
  index.md workflow that inspired this design.
- [nvk/llm-wiki](https://github.com/nvk/llm-wiki.git)

## License

MIT
