## Repository layout

```text
index.ts, commands/, core/, tools/, skills/, resources/, scripts/, test/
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
skills/wiki-ingest/SKILL.md     semantic workflow for the model
tools/                          agent tools over application services
core/application/               init, ingest, lint, index, query, context
core/domain/                    ids, paths, entities, retrieval contracts
core/ports/                     vault, workspace, manifest, journal, retriever, fusion, indexer
core/adapters/                  Markdown vault, staging, JSON manifest and journal,
                                SQLite FTS5 index, BM25 and wiki retrievers, RRF
core/bootstrap/                 config loading and dependency wiring
resources/schemas/              authoritative source and knowledge schemas
```

Ingest flow: prepare (hash, duplicate check, staging run, ids) → stage (candidates
only in staging) → validate (`wiki_lint`) → commit (journal, publish, manifest,
index, inbox) → recover on the next run if a crash interrupted it.

Query flow: enabled retrievers in parallel → `FusionStrategy` (RRF) → `ContextBuilder`
reads full entities by id → agent answers with `[[kn-…]]` / `[[src-…]]` citations.

Core never imports Pi or the model API. Dependency wiring lives in
`core/bootstrap/create-services.ts`.

## Verification status

Proven by running:

- `npm test` — 86 tests: ingest end-to-end, queue planning, a batch run over four
  inbox files, duplicate detection, lint failure
  blocks commit, staged isolation, retry/lint reporting, crash roll-forward,
  rollback, manifest rebuild, vault lint (hash, original, duplicate id, manifest,
  dangling link), staging workspace behaviour, BM25 + wiki retrieval and RRF,
  adding or disabling a retriever, index sync after rename/delete, uuidv7 and
  frontmatter round-trip, the tool layer driving a full ingest (stage → lint →
  commit → query prompt) with a fake extension API, a copied template that
  lints clean and commits an ingest in a scratch directory, linked-library
  config resolution (relative base, label fallback, missing path, non-vault,
  foreign schema, duplicate label, malformed entry, invalid JSON, untrusted
  project, no local vault), and a federated query across two vaults (both
  provenances, a degraded library without an index, one library throwing, the
  duplicate rule, the character ceiling, `wiki_search` staying local, and both
  vaults byte-identical afterwards).
- `/wiki-init` coverage: initialises in place through the registered command with
  no user message sent; the landed file set equals the shipped template with no
  runtime state; derived files present in a template working tree are skipped; a
  git repository, a `.DS_Store`, a README and a half-initialised directory are
  each refused with the blocking entries named and no `.wiki/` residue; a second
  run reports the vault and rewrites nothing (mtimes unchanged); a copy that fails
  on an unreadable file leaves the directory empty and a retry succeeds; the
  command and the CLI script produce identical directories and identical refusal
  messages; the copy passes `lint-vault.ts` in a separate process and commits a
  real ingest.
- `pi --mode rpc` with this package loaded: `/wiki-init`, `/wiki-ingest`,
  `/wiki-query`, and `skill:wiki-ingest` are registered; all ten `wiki_*` tools
  appear in `pi.getAllTools()`. `/wiki-init` was executed in RPC mode with no
  model configured (only the "No models available" warning): it emitted its
  notify, returned `disposition: "handled"`, started no agent turn, and the
  directory held the initialised vault afterwards. `get_commands` alone writes
  nothing, because the command builds no service container before the copy.

Not proven in this environment: model-facing ingest quality (extraction and merge
judgement) and answer quality, because no provider credentials are configured.
The pipeline those depend on is covered by the tests, which drive the real
services with hand-written candidates in place of model output.

## Deviations from INTENT.md

- `commands/wiki-ingest.md` and `commands/wiki-query.md` are TypeScript modules
  (`commands/*.ts`) registered in `index.ts`. Prompt templates cannot call Core, and
  §10.1 requires `index.ts` to register the commands.
- The `qmd` provider is implemented as SQLite FTS5 with `bm25()`, the same ranking
  substrate, through `node:sqlite`. No external CLI, server, or network dependency;
  the `Indexer`/`Retriever` ports are unchanged, so a different engine plugs in
  without touching `QueryService`.
- `tools/` holds `wiki-lint.ts` plus `wiki-staging.ts` for the ingest-facing tools,
  rather than one file per tool.
- Identity also owns path conventions, so the vault, staging and lint cannot drift.
- Vault files live in `template/`, not at the package root as §3 draws them. The
  split is the point: a knowledge base is initialized by copying `template/`, and
  the package repo keeps no knowledge of its own.
- `/wiki-init` is a third extension command over Core
  (`core/application/init-service.ts`), for the same reasons as the other two. It
  deliberately takes no `--force`: initialising into a directory that already
  holds files would overwrite an `index.md` and cannot be rolled back, so the
  writer only ever copies into an empty directory. Runtime state is excluded from
  the copy (`DERIVED_VAULT_PATHS`) instead of trusting the template working tree,
  because running Pi inside this package writes `template/.wiki/index.db`.
