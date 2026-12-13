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

## Commands

| Command                              | What it does                                                                                                                                                                                                                                         |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/wiki-init`                         | Takes no arguments. Copies `template/` into the current directory, in place, and calls no model. A directory that is not empty is refused with the blocking entries named and nothing written; `.git/`, `.pi/` and `.agent/` do not count as content, so a `git init`ed project or one that already holds its MCP config can still be initialised; an existing complete vault is reported and left alone |
| `/wiki-ingest`                       | Takes no arguments. `IngestService.prepareNext` opens a run for the next new inbox file and hands it to the `wiki-ingest` skill; the skill calls `wiki_ingest_next` until Core reports `done`                                                        |
| `/wiki-query <question> [--top-k N]` | Runs enabled retrievers, fuses with RRF, builds cited context, asks the agent to answer from it                                                                                                                                                      |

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

## Acknowledgments

- [Pi / pi-mono](https://github.com/badlogic/pi-mono) (Mario Zechner, badlogic) — the coding agent harness,
  Extension API and example extensions this package plugs into.
- [Andrej Karpathy, "LLM Wiki"](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) — the raw/ → wiki/ → schema pattern and the
  index.md workflow that inspired this design.
- [nvk/llm-wiki](https://github.com/nvk/llm-wiki.git)

## License

MIT
