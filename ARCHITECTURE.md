## Repository layout

```text
index.ts, commands/, core/, mcp/, tools/, skills/, resources/, scripts/, test/
template/                     the vault skeleton, copied to start a knowledge base
  index.md                    entry point, links only
  inbox/                      input documents, kept in place after ingest
  sources/src-<slug>-<tail>/  the note and the stored original
  wiki/{concepts,methods,topics,questions}/kn-<slug>-<tail>.md
  maps/<Topic>.md             MOC pages
  .wiki/config.yaml           configuration
  .gitignore                  ignores index.db, staging and transactions
```

At runtime a vault also holds `.wiki/manifest.json` (id to path plus source
hashes, rebuildable), `.wiki/ingest-ledger.json` (failure attempts per source
hash, the one piece of metadata Markdown cannot rebuild), `.wiki/index.db`
(SQLite FTS5, rebuildable),
`.wiki/staging/ingest-<run>/` (candidates, change-manifest.json, state.json) and
`.wiki/transactions/<run>/` (journal.json plus backups). The template
`.gitignore` ignores `index.db`, `staging/` and `transactions/`; the manifest and
the ledger are tracked, so a clone keeps its retry state.

## Architecture

```text
index.ts                        registers commands and tools
commands/                       argument parsing, kickoff prompts
mcp/                            standalone read and write servers
skills/wiki-ingest/SKILL.md     semantic workflow for the model
tools/                          agent tools over application services
core/application/               init, ingest, lint, index, query, context
core/domain/                    ids, paths, entities, retrieval contracts
core/ports/                     vault, workspace, manifest, journal, retriever, fusion, indexer
core/adapters/                  Markdown vault, staging, JSON manifest and journal,
                                QMD SQLite index, BM25, Wiki and vector retrievers, RRF
core/bootstrap/                 config loading and dependency wiring
resources/schemas/              authoritative source and knowledge schemas
```

Ingest stages edits under one run ID. Full lint checks the combined view of
published and staged documents. Commit records file hashes, publishes the
candidates and the original, updates the manifest and syncs the index. It
leaves the inbox file in place. The [recovery rules](README.md#guarantees-and-how-they-are-enforced)
describe retry and cleanup.

Query runs enabled retrievers in parallel. Rank fusion uses the library,
entity type and ID to identify a hit. The context builder reads the cited
note from its library. Pi and MCP share the read-only query cache.

The [QMD adapter](core/adapters/qmd/) uses the published SDK. It creates a
temporary collection of Markdown chunks from published entities. Each path
identifies a note, a digest of its indexed fields and a chunk offset. The
writer checks the active chunk count before publishing a SQLite backup.
Sync copies the previous database into the temporary directory to reuse
unchanged embeddings. It still writes all projections and copies the database
twice. Rebuild starts with a fresh database. The collection path is temporary,
so run maintenance through pi-wiki. A generic QMD update would see an empty
directory.

The query analyzer uses ICU word boundaries. QMD spaces each CJK character
in FTS5. Each quoted word becomes an adjacent character phrase. The BM25
retriever scores up to 24 distinct terms by coverage, using SDK scores to
break ties. Wiki uses the same terms. The optional vector retriever sends
the original question. Both SDK retrievers check chunk paths against live
published Markdown and collapse matches to entity IDs before fusion.
[Configuration and recovery](RETRIEVAL.md) cover index compatibility and host trust.

## Verification

Run `npm run typecheck` and `npm test` with Node 24. The suite covers
initialisation, staging, recovery, lint, retrieval, library access and tool
registration. Set `PI_WIKI_REAL_VAULT` to include the on-disk naming check.
The [MCP workflow](.github/workflows/mcp.yml) checks tool discovery after
a production-only install.

The tests use hand-written candidates and a simulated Pi API. They do not
measure model extraction or answer quality. For a historical Pi RPC check,
see the [verification snapshot at 39acc36](https://github.com/JIN-flier/pi-wiki/blob/39acc366aea3021236df218803b59613c6036613/ARCHITECTURE.md#verification-status).

## Deviations from INTENT.md

- `commands/wiki-ingest.md` and `commands/wiki-query.md` are TypeScript modules
  (`commands/*.ts`) registered in `index.ts`. Prompt templates cannot call Core, and
  §10.1 requires `index.ts` to register the commands.
- `tools/` holds `wiki-lint.ts` plus `wiki-staging.ts` for the ingest-facing tools,
  rather than one file per tool.
- Identity also owns path conventions, so the vault, staging and lint cannot drift.
- Vault files live in `template/`, not at the package root as §3 draws them. The
  split is the point: a knowledge base is initialized by copying `template/`, and
  the package repo keeps no knowledge of its own.
- `/wiki-init` calls `initialiseVault` in `core/application/init-service.ts`.
  The [initialisation rules](README.md#commands) allow a project containing
  only `.git/` and refuse a project containing `.git/` and `notes.md`.
  Both the command and the CLI exclude `DERIVED_VAULT_PATHS`.
