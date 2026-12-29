# pi-wiki architecture

Markdown is the source of truth. Core can reconstruct the JSON manifest and
SQLite search index from published files. For a first vault, start with the
[Pi walkthrough](README.md#Usages) or
[MCP setup](mcp/README.md).

## Shape of the system

Three adapters — the Pi extension, the background Streamable HTTP MCP server and
the maintenance CLIs in `scripts/` — all call one Core business interface
(`core/application/core.ts`). Only the Pi adapter keeps host types. Core owns
configuration reads and writes, locks, cache invalidation and business errors
(`core/domain/errors.ts`); the Markdown vault, staging workspace, JSON
manifest/journal/ledger, QMD SQLite index and the BM25/Wiki/vector retrievers
live behind ports as adapters. Markdown stays the only source of truth: the
manifest and the index are derived and rebuildable.

## Recover an interrupted operation

| What you see | What to do |
| --- | --- |
| Init stopped halfway | Retry with the same label and path. If Core reports outside edits, inspect the listed paths and journal before retrying. |
| An ingest run is still open | Resume with its original `vault_label` and `run_id`, or abandon its unpublished staging. Requesting the next file skips claimed inputs. |
| Commit failed lint | Fix the staged files and lint again. |
| Commit response lost | Retry the same run. Core skips publication if the run already committed. |
| `index_pending` | The Markdown is available. Recovery retries indexing. For stale search results, [rebuild the index](README.md#local-maintenance). |
| `BUSY` | Retry when the other operation finishes. A timeout leaves the lock intact. |

Search, published reads and vault lint never repair content, recover
transactions or build an index. By default, preparing the next ingest runs
recovery. Keep journals and backups if recovery reports an unresolved run.

## Entry call graph

```text
Pi /wiki-init  ─┐
MCP wiki_write_init ─┼─> Core.init ──> runInit (lock registry/project/target)
CLI init-vault ─┘                      ├─ validate global + project configs + target
                                       ├─ copy template (only for missing/empty target)
                                       ├─ atomic registry write
                                       ├─ atomic project write
                                       └─ re-read + verify + journal cleanup

Pi tools /commands ─┐
MCP tools/resource ─┼─> Core business methods (listLibraries, search, read,
CLI lint/rebuild  ──┘   prepareNext, allocateId, stageWrite, stageRead, stageList,
                        lint, commit, abandon, index)
                              │
                              ├─ RegistryStore.refresh()  (bytes hash, atomic snapshot)
                              ├─ project config read (local callers only)
                              ├─ withLocks(canonical vault/config/target)
                              ├─ re-read registry/project after waiting for lock
                              ├─ read container / write services cache (config-hash keyed)
                              ├─ adapters (MarkdownVault, StagingWorkspace, ManifestJson,
                              │            IngestLedgerJson, JsonTransactionJournal,
                              │            QmdIndexer/QmdRetriever, WikiRetriever, RRF)
                              └─ core/domain and core/ports
```

## Where to change the code

The Pi extension, HTTP MCP server and CLIs depend only on
[`WikiCore`](core/application/core.ts). Pi types stay in the Pi adapter.
Core owns configuration writes, locks, caches and [business errors](core/domain/errors.ts).
Entry points never import `create-services.ts` or storage adapters directly.

| Area | Responsibility |
| --- | --- |
| [`index.ts`](index.ts), [`commands/`](commands/), [`tools/`](tools/) | Register Pi commands and tools. Commands use TypeScript because prompt templates cannot call Core. |
| [`mcp/`](mcp/) | `serve-http.ts` parses commands. `daemon.ts` manages the process. `http.ts` serves HTTP. `mcp-server.ts` and `tools/` expose the resource and tools. |
| [`scripts/`](scripts/) | Local maintenance commands and lab probes |
| [`core/application/`](core/application/) | Initialization, ingest, lint, indexing, federated search and context building |
| [`core/bootstrap/`](core/bootstrap/) | Registry, project and vault configuration, paths, locks and service containers |
| [`core/domain/`](core/domain/), [`core/ports/`](core/ports/) | IDs, paths, entities, errors and interfaces for storage, indexing, retrieval and fusion |
| [`core/adapters/`](core/adapters/) | `MarkdownVault`, `StagingWorkspace`, `ManifestJson`, `IngestLedgerJson`, `JsonTransactionJournal`, `QmdIndexer`, `QmdRetriever`, `WikiRetriever` and RRF |
| [`resources/schemas/`](resources/schemas/) | Authoritative source and knowledge schemas |
| [`skills/wiki/`](skills/wiki/), [`skills/wiki-ingest/`](skills/wiki-ingest/) | Client vault selection, Pi/MCP tool names, classification and staging |
| [`template/`](template/) | Vault skeleton. The package root holds no knowledge base of its own. |

## MCP process lifecycle

The [CLI](mcp/README.md#manage-the-server) starts a detached child by default.
The child and the foreground command take the same lifecycle lock under
`~/.pi/pi-wiki-mcp/`. The child reports readiness to the parent over IPC
after HTTP and the control channel are listening and `server.json` has been
published atomically. The lock serializes lifecycle commands. Normal MCP
requests do not hold it.

The CLI queries the running process over a private Unix socket or Windows
named pipe. A stop request identifies that instance by its launch ID.
The CLI never signals a PID from disk. Ctrl+C, SIGTERM, and the stop command
share the same shutdown path. HTTP drains before the process removes its
state and closes the control channel. Management commands add no public
HTTP routes.

## Configuration and caches

Core resolves labels using the [global registry](README.md#global-registry-config).
Pi and local scripts supply a project root so Core can enforce
[project access](README.md#project-access-config). Each HTTP request gets a fresh
MCP server backed by the same Core instance. See [MCP trust and transport](mcp/README.md#trust-and-project-access)
for the implications of running without project identity.

1. `RegistryStore.refresh()` hashes the registry bytes before each operation,
   catching edits even when file size and modification time stay unchanged.
   A valid reload atomically replaces the immutable snapshot. A missing or
   invalid file triggers a warning and retains the last valid snapshot.
   MCP startup creates an empty registry only when the file is missing.
   An existing invalid file blocks startup. Local init can also create a registry.
   Core compares the current port setting with both the original setting
   and the live port. A temporary CLI override alone triggers no restart notice.
2. Core locks the canonical paths and rereads the registry and applicable
   project file after waiting. If the label now points elsewhere, Core
   refuses the operation.
3. Core caches read containers and write services by label, canonical root
   and vault configuration digest. A remap or changed config evicts the old
   entry. In-flight calls retain their own references. Each QMD operation
   closes its own handles, including when it fails.

`listLibraries` reports vault status. `search`, `read` and linked-vault lint use
published content. Managed-vault lint also checks drafts. Read containers
exclude ingest and recovery services and separate navigation pages from
[retrieval](RETRIEVAL.md). Core skips caching missing or unusable indexes
so later reads pick up a rebuild. QMD may update SQLite cache or journal
files during search without changing vault content.

The raw snapshot retains identifiable documents for lint, manifest rebuilds,
updates and inbox deduplication, including draft and archived sources. The
published reader checks required scalar types before exposing an entity to
read, search or indexing. It keeps only strings in optional lists such as
`related` and `authors`. Lint sees the original values. Neither view rewrites
the Markdown.

## Locks and concurrency

[`withLocks`](core/bootstrap/lock.ts) serializes operations on the same vault,
including queries, ingest steps, recovery and index maintenance. Different
vaults can proceed in parallel. Locks last for one operation, never a whole
agent session. Init locks the registry, applicable project file and target in
sorted order to avoid deadlocks, including concurrent registrations.

A local mutex queues same-process callers. Across processes, Core creates
a private directory with `owner.json` and atomically renames it into
`~/.pi/pi-wiki/locks/`. Reclaiming a dead holder requires PID evidence
(plus a process start token on Linux when available) and a matching lock
token. Reclaimers hold a SQLite write transaction on the runtime state's
`reclaim.db` while rechecking the token and moving the dead lock. The OS
releases this guard on exit. Ordinary vault operations run outside it.

Path checks prevent symlink escapes when writing content, indexes,
staging, transactions, manifests, ledgers and configuration.

## Initialization

[`Core.init`](core/application/core.ts) calls [`runInit`](core/application/vault-init.ts)
for Pi, MCP and the CLI. One transaction covers the vault and registry,
plus the project file when supplied.

1. **Validate before writing.** Read configuration directly from disk under
   lock. Reject invalid files, symlinks in managed or configuration paths,
   a label mapped to another path, two labels for one real path, nested
   roots and attempts to promote a linked vault. Report blocking entries
   for incomplete or occupied targets.
2. **Create or reuse the vault.** Copy the template into a missing or empty
   target, leaving existing `.git`, `.pi` and `.agent` entries untouched.
   Include `.wiki/config.yaml` and an empty `.wiki/index.db`. Exclude the
   manifest, ledger, staging and transactions. Reuse a complete valid vault
   without copying.
3. **Register and verify.** Add missing entries with atomic file writes,
   preserving other labels and server settings. Skip unchanged files.
   Reread the configurations and verify the label is usable before cleanup.

Before copying the template or replacing configuration, Core writes a journal
in `~/.pi/pi-wiki/init/` with planned paths, file hashes and the original and
expected configuration bytes. If copying, registration or verification
fails, Core rolls back only changes it can still attribute to this attempt.
It reports completed and unfinished work and whether retry is safe. After a
crash, the next init cleans up completed journals or rolls back incomplete
attempts. Outside edits prevent automatic rollback and leave the journal
for inspection.

## Ingest and publication

- **Claim.** `prepareNext` assigns one inbox file to a `(vault_label, run_id)` pair.
  Every run operation requires both. Core never infers an active or latest run.
  Source and knowledge IDs use UUIDv7 with `src-` and `kn-` prefixes.
  Titles do not determine identity. Filenames combine a slug and ID suffix.
- **Stage.** `allocateId` reserves knowledge IDs. `stageWrite`, `stageRead`
  and `stageList` operate on candidates. Use targeted `lint` while editing.
  A complete run requires exactly one source matching its assigned ID.
  `abandon` discards unpublished staging. Passing a nonblank `failure_reason`
  on an open run also counts one failed attempt toward quarantine. Ordinary
  cancellation and staged lint leave the attempt count unchanged.
- **Publish.** `commit` reruns deterministic lint without a model or file
  changes. Diagnostics include `code`, `file`, `field`, `message` and
  `suggestion`. Any error blocks publication. On success Core writes the
  files, copies the original without moving or deleting the inbox file,
  rebuilds the manifest from stored Markdown and syncs the index. Queue
  planning checks source notes on disk, including drafts and archived notes.
  Removing a source makes its input eligible again. Only published notes
  enter the search index. The `index` method also supports a full rebuild.
- **Retry.** The journal binds the transaction to its original vault label and
  canonical root. After successful sync, Core saves a receipt
  for the run ID, label and canonical vault root before removing staging.
  If saving fails, retrying the commit or running recovery completes this
  step without republishing. Legacy receipts lacking vault identity cannot
  establish that a run succeeded in this vault.
- **Recover.** The transaction journal records hashes and the first backup
  of each replaced file. Recovery verifies stored originals against the
  input hash before use, then completes or rolls back the transaction.
  Unsafe restores preserve the journal and backups and report the run.
  Set `ingest.keep_transactions: true` to retain completed records for audit.

## Verification

From the checkout with Node 24 and dependencies installed, run `npm run typecheck`
and `npm test`. Set `PI_WIKI_REAL_VAULT` to a vault path to include the
on-disk naming check.

Tests cover strict config parsing and reloads, cross-process locks, concurrent
CLI initialization, conflicts, rollback and crash recovery, Core errors,
real HTTP clients, transport validation, ingest, retrieval, multi-vault
access and symlink checks. Handwritten candidates and a simulated Pi API
leave model extraction and answer quality unmeasured.

## Open policy decisions

The scope of MCP init directories, local project trust, visibility of
`wiki://libraries` and a possible project parameter for MCP init remain
open. Tests cover the [current access model](mcp/README.md#trust-and-project-access).
