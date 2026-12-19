# pi-wiki

A Markdown-first personal knowledge base for Pi and MCP clients. Ingest one
document at a time, extract structured knowledge, publish it through a
recoverable commit, and answer questions from hybrid retrieval.

## What you get

| You want to | pi-wiki gives you |
| --- | --- |
| Turn documents into structured notes | one inbox document per run, staged candidates gated by a deterministic lint check, and an idempotent commit that never moves or deletes the inbox file |
| Keep the vault yours | Markdown is the only source of truth; the manifest and the SQLite index are derived and rebuildable with `npm run rebuild:index -- <label>` |
| Answer questions with citations | hybrid retrieval over published notes and sources — BM25, wiki links and optional multilingual vectors fused with RRF — where every result names its source library |
| Work across several vaults | a strict global label → path registry plus per-project `managed-vaults` / `linked-vaults` lists that never store paths |
| Use it outside Pi | the same Core business interface behind one background Streamable HTTP MCP server |

Markdown is the only source of truth. The manifest and the SQLite index are
derived and rebuildable. Pi, the local maintenance scripts and the background
HTTP MCP server all call the same Core business interface.

## Quick start

```bash
pi install https://github.com/JIN-flier/pi-wiki.git    # or pi install ./
```

Create `~/.pi/pi-wiki.yaml` once (an empty `vaults: {}` registry is valid):

```yaml
version: 1
server:
  port: 43127
vaults:
  review-notes:
    path: ~/work/review/knowledge
  shared:
    path: ~/knowledge/shared
```

In a project, initialise and use a vault by its global label:

```bash
# in Pi
/wiki-init review-notes knowledge     # path relative to this project
/wiki-ingest                          # one managed vault can omit the label
/wiki-query "How does neural relational inference work?"
```

Project-level `<project>/.pi/pi-wiki.json` contains labels only:

```json
{
  "managed-vaults": ["review-notes"],
  "linked-vaults": ["shared"]
}
```

For development, run from the package checkout:

```bash
npm test                              # unit, Core, HTTP, lock and init tests
npm run typecheck
npm run lint:vault -- review-notes    # vault-wide deterministic check, exit 1 on errors
npm run rebuild:index -- review-notes # rebuild the SQLite index from Markdown
node scripts/init-vault.ts <label> <path> [--project <dir>]
```

Project-local discovery of `.pi/extensions/pi-wiki.ts` requires project trust
(`pi --approve`, or `/trust` once). `pi -e ./index.ts` needs neither.

## Everyday usage

### The ingest loop

1. `/wiki-ingest [vault_label]` (or the `wiki_ingest_next` tool) opens the next
   unclaimed inbox file and returns `vault_label` and `run_id`.
2. `wiki_allocate_id` reserves a knowledge id in that run and `wiki_stage_write`
   stages one candidate Markdown file. Every run-scoped tool takes both
   `vault_label` and `run_id`.
3. `wiki_lint` with `scope: staged` checks the run while you edit individual
   files; with `scope: vault` it checks a whole published vault.
4. `wiki_commit` re-runs lint and only then publishes: it writes files, copies
   the original, updates the manifest and syncs the index. The inbox file is
   left untouched.
5. `wiki_abandon` discards a run's unpublished staging.
6. The index can lag behind freshly published Markdown; `npm run rebuild:index
   -- <label>` refreshes it.

### Asking questions

`/wiki-query <question> [--top-k N]` fuses search results from every managed and
linked label, builds cited context and asks the agent to answer. Results and
citations name the source library; the same id with different content in two
libraries is reported as ambiguous.

### Pi surfaces

| Pi surface | What it does |
| --- | --- |
| `/wiki-init <vault_label> <vault_path>` | Core init with the current project context: creates the vault, updates the global registry and adds the label once to `managed-vaults`. No model call. |
| `/wiki-ingest [vault_label]` | Opens the next unclaimed inbox run for a managed vault. With several managed vaults the label is required. Returns `vault_label` and `run_id`. |
| `/wiki-query <question> [--top-k N]` | Fuses search results from every managed and linked label, builds cited context and asks the agent to answer. Results and citations name the source library; the same id with different content in two libraries is reported as ambiguous. |

### Pi tools

Pi tools require an explicit `vault_label`; run-scoped tools also require the
`run_id` Core returned. Tools never accept a vault root path.

| Pi tool | Purpose |
| --- | --- |
| `wiki_search` | Hybrid search over one labelled vault's published content |
| `wiki_read` | Read a published source or knowledge note by ID or path. Use `path` alone with the label to read `index.md` or `maps/<name>.md`, or list maps with `maps/`. |
| `wiki_allocate_id` | Allocate a knowledge ID in an explicit run |
| `wiki_stage_write` | Stage one candidate into an explicit run |
| `wiki_stage_read` / `wiki_stage_list` | Read back candidates of an explicit run |
| `wiki_lint` | `scope: staged` (needs `run_id`) or `scope: vault` (needs only `vault_label`); never modifies files |
| `wiki_ingest_next` | Open the next unclaimed inbox file or report `done`; returns `vault_label` and `run_id` |
| `wiki_commit` | Re-run lint, then publish, update manifest and sync index; leaves inbox untouched |
| `wiki_abandon` | Discard a run's unpublished staging |
| `wiki_index` | `sync` or `rebuild` the rebuilt index of a managed vault |

The MCP server exposes the same business arguments under `wiki_read_*` and
`wiki_write_*` names; see [mcp/README.md](mcp/README.md).

## Retrieval

BM25 and wiki links answer questions without any model. Optional multilingual
vectors are configured per vault and require an explicitly authorised host
profile. See [RETRIEVAL.md](RETRIEVAL.md) for the config block, local and remote
profiles, index building and diagnostics.

## Configuration

### User-level registry (`~/.pi/pi-wiki.yaml`)

- `version` is required and must be the integer `1`.
- `server` is optional; `server.port` defaults to `43127` and must be an
  integer from 1 to 65535. The HTTP server always binds `127.0.0.1` and serves
  `/mcp`.
- `vaults` maps globally unique stable labels to `{ path }`. An empty mapping is
  allowed. Labels match lowercase letters, digits, `.`, `_` or `-`, start and
  end with a letter or digit, and are at most 64 characters.
- A path may be absolute, start with `~/`, or be relative to the directory of
  the YAML file. Arbitrary environment variables are not expanded.
- Unknown fields, duplicate keys, wrong types, invalid labels, and duplicate or
  nested real vault roots are rejected. Missing config is an error after Core
  has loaded one; a local init may create it.

Before every operation Core re-reads the registry bytes (not mtime or size),
validates completely, and swaps an immutable snapshot. An invalid edit keeps the
last valid snapshot and is reported; init refuses to overwrite an invalid file
from the stale snapshot. A port change is reported as a restart notice, never
applied to a running server. Vault path or vault config changes invalidate the
affected caches, and an operation waiting on a lock re-reads config and target
before writing.

### Project-level (`<project>/.pi/pi-wiki.json`)

- `managed-vaults`: labels this project may read and maintain.
- `linked-vaults`: labels this project may query, read published content from,
  and lint published content only. Linked vaults are never maintained or read
  for inbox, drafts, staging or transactions.
- Both arrays preserve order and may be empty. Duplicate labels, the same label
  in both groups, invalid labels, unknown references, unknown fields and
  duplicate JSON keys are rejected.
- A project file never stores paths, so a vault living under the project
  directory does not become managed by location.

### Vault-level (`.wiki/config.yaml`)

[`.wiki/config.yaml`](template/.wiki/config.yaml) continues to configure
retrievers, fusion, ingest limits and storage inside the vault. Missing
settings use defaults in `core/bootstrap/config.ts`. A malformed file or
unsupported schema version blocks writes. Federated reads report and skip the
affected vault while healthy vaults still answer.

Keep `vault.root` at `.` and the content directories at `inbox`, `sources`,
`wiki` and `maps`. You can move `paths.staging`, `paths.transactions` and
`index.database` within the vault. The caller's `top_k` or `--top-k` overrides
`retrieval.fused_top_k`.

## Initialisation

Core init is one transaction over the vault directory, the user registry and the
target project file:

1. Validate the label and path, target directory, both config files and all
   conflicts before any write. The target may be missing/empty or already a
   complete valid vault; an incomplete or non-empty directory is refused with
   its blocking entries. Symlinks in managed/config paths are rejected.
2. Same label with a different real path, another label on the same real path,
   nested roots, a linked label being promoted, or an invalid existing config
   are refused with the files left unchanged.
3. Replaying the same request is idempotent: an existing valid vault is not
   recopied, and missing registry or project entries are filled in without
   rewriting complete ones.
4. Different labels registering to the same global registry/project file, and
   the same label racing different paths, are coordinated with config/target
   locks and re-read after waiting.
5. A runtime journal records what the attempt created. A failure at template
   copy, registry write, project write or verification rolls back only contents
   this attempt created and reports completed/unfinished work and safe retry. A
   process exit leaves a journal the next init reconciles. Final verification
   re-reads both configs and proves the new label is immediately usable.
6. MCP has no project identity, so `wiki_write_init` updates the vault and the
   user-level registry only and says that no project file was updated. Use Pi or
   `scripts/init-vault.ts` for project-level init.

Template copy ships `.wiki/config.yaml` and the empty `.wiki/index.db`, and
excludes derived runtime state: manifest, ledger, staging, transactions. Allowed pre-existing tooling entries `.git`, `.pi` and `.agent`
do not block init and are not touched.

## Guarantees and how they are enforced

- **Run identity.** `prepareNext` returns `(vault_label, run_id)`. Every
  run-scoped operation requires both; Core has no active-run memory and no
  newest-run fallback. A run left open keeps its ID and is not replaced by
  another `prepareNext`; another inbox file is offered instead.
- **Staging.** A full run needs exactly one source matching its assigned ID.
  Use a targeted lint check while editing individual files. See the
  [staging examples](skills/wiki-ingest/SKILL.md#staging-examples).
- **Recovery.** A transaction records file hashes and preserves the first backup
  of each replaced file. Recovery checks the stored original against the input
  hash before using it. When rollback cannot safely restore a file, recovery
  reports the run and keeps its journal and backups for another attempt. After
  publication, `index_pending` means the Markdown is available and the next
  recovery will retry indexing. Set `ingest.keep_transactions: true` to retain
  completed journals and backups for auditing. A repeated commit of a committed
  run publishes nothing; a committed run refuses staging.
- **Read-only calls.** Queries, reads and vault lint never trigger content
  repair, transaction recovery or index rebuild. Search may let QMD update its
  SQLite cache/journal; that is separate from vault content bytes.
- **Identity is stable.** Ids are UUIDv7 with `src-` / `kn-` prefixes and never
  derive from titles. File names combine a slug with the ID suffix.
- **Search index.** The index can lag behind changes to Markdown. Run
  `npm run rebuild:index -- <label>` to refresh it. Search checks indexed hits
  against published notes before returning them.
- **Deterministic gate.** `wiki_lint` runs no model, writes nothing, and reports
  `code`, `file`, `field`, `message`, `suggestion`. Commit refuses on any error.
- **Bounded retrieval.** The wiki retriever caps depth and node count; RRF merges
  ranks from BM25, Wiki and optional [multilingual vectors](RETRIEVAL.md).
- **Concurrency.** Cross-process locks live in `~/.pi/pi-wiki/locks`, keyed by
  canonical vault/config/target paths and held only for one operation. Different
  vaults run in parallel; locks are reclaimed from dead holders by pid proof,
  never by timeout. Path checks reject symlink escapes for content, index,
  staging, transactions, manifest, ledger and config writes.
- **MCP trust.** MCP does not authenticate a project and does not enforce the
  managed/linked split. Project clients apply these rules locally. Any
  client that can reach the endpoint can request operations on registered
  labels or call init.

## Skills for non-Pi clients

MCP exposes tools without loading skills. Copy the [wiki](skills/wiki/SKILL.md)
directory into your client's skills folder. For ingest, also copy
[wiki-ingest](skills/wiki-ingest/SKILL.md) with its `references/` directory.

Standalone MCP clients use the requested `vault_label` directly. They can
discover registered labels through `wiki://libraries`. Only clients configured
to follow a project's vault policy need its `.pi/pi-wiki.json`.

## Acknowledgments

- [Pi / pi-mono](https://github.com/badlogic/pi-mono) (Mario Zechner, badlogic) — the coding agent harness,
  Extension API and example extensions this package plugs into.
- [Andrej Karpathy, "LLM Wiki"](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) — the raw/ → wiki/ → schema pattern and the
  index.md workflow that inspired this design.
- [nvk/llm-wiki](https://github.com/nvk/llm-wiki.git)

## License

MIT
