# Architecture

This document is for contributors and operators. If you only want to use
pi-wiki, read [README.md](README.md) first.

## Shape of the system

Three adapters — the Pi extension, the background Streamable HTTP MCP server and
the maintenance CLIs in `scripts/` — all call one Core business interface
(`core/application/core.ts`). Only the Pi adapter keeps host types. Core owns
configuration reads and writes, locks, cache invalidation and business errors
(`core/domain/errors.ts`); the Markdown vault, staging workspace, JSON
manifest/journal/ledger, QMD SQLite index and the BM25/Wiki/vector retrievers
live behind ports as adapters. Markdown stays the only source of truth: the
manifest and the index are derived and rebuildable.

## Repository layout

```text
index.ts, commands/, tools/      Pi adapter (host types stay here)
mcp/serve-http.ts, mcp/http.ts   background Streamable HTTP MCP adapter
mcp/mcp-server.ts, mcp/tools/    MCP tool/resource adapter over Core
scripts/                         local maintenance CLIs and lab probes
core/application/core.ts         public Core business interface
core/application/                init transaction, ingest, lint, index, query, context
core/bootstrap/                  global registry, project config, locks, paths, containers
core/domain/                     ids, paths, entities, errors, retrieval contracts
core/ports/                      vault, workspace, manifest, journal, retriever, fusion, indexer
core/adapters/                   Markdown vault, staging, JSON manifest/journal/ledger,
                                 QMD SQLite index, BM25/Wiki/vector retrievers, RRF
resources/schemas/               authoritative source and knowledge schemas
skills/wiki/SKILL.md             client workflow: project labels, managed/linked, Pi/MCP names
skills/wiki-ingest/SKILL.md      semantic ingest workflow
template/                        vault skeleton copied by init
```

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

Adapters receive only the `WikiCore` interface. They never import
`create-services.ts`, `MarkdownVault`, manifest, ledger, journal or indexer, and
never write config files.

## Configuration and snapshots

`~/.pi/pi-wiki.yaml` is the only label-to-path registry. Its schema is strict:
`version: 1`, optional `server.port` (default 43127, 1..65535), and a `vaults`
mapping (empty allowed) of valid labels to `{ path }`. Paths support absolute,
`~/` and relative-to-YAML; arbitrary env variables are not expanded. Real roots
are canonicalized and duplicate/nested roots rejected.

`RegistryStore` hashes file bytes on every business operation before using the
snapshot. A valid new file becomes a new immutable snapshot in one reference
swap. An invalid reload leaves the last valid snapshot in place and returns a
warning; startup fails when there is no valid file. Init reads disk directly
under lock, so it cannot overwrite an invalid new file from an old snapshot.

`<project>/.pi/pi-wiki.json` stores only ordered label arrays `managed-vaults`
and `linked-vaults`; both may be empty. Strict JSON parsing rejects duplicate
keys, unknown fields, wrong types, invalid labels, duplicate/cross-group labels
and references missing from the registry. Local callers (Pi, scripts) pass the
host's project root; Core resolves the project file and enforces managed/linked
access. MCP callers have no project context and no project enforcement.

Vault config (`.wiki/config.yaml`) still owns layout, schema, index, retrieval
and ingest parameters. Its bytes are hashed before opening a cached container;
a change invalidates and closes the old container after its users finish. A
registry remap invalidates cache entries for the old mapping. After waiting for
a vault lock, Core re-reads the registry and project file and refuses a label
whose target changed while waiting, so a write cannot land on the old path.

## Init transaction

`core/application/vault-init.ts` validates everything before writing: labels,
paths, both configs, target classification, symlink targets, real-path
conflicts (same label different path, different label same path, nesting),
linked-to-managed promotion and non-empty targets. Template copying reuses the
same derived-path exclusions as before.

A journal in `~/.pi/pi-wiki/init/` records created entries with content hashes
and before/written config bytes. A failure at template/registry/project/verify
rolls back only entries and bytes still owned by the attempt and reports safe
retry; an unowned edit keeps the journal and reports the paths. A process exit
leaves a journal the next init reconciles: completed operations just clean the
journal; otherwise it rolls back if ownership is provable, then the retry
proceeds. Locks cover the global file, project file and canonical target;
multi-lock acquisition is sorted to avoid deadlock.

## Locks and caches

`core/bootstrap/lock.ts` stores lock directories with `owner.json` in
`~/.pi/pi-wiki/locks`. Creation stages a private directory with its owner file
and atomically renames it into place, so no contender sees an ownerless lock.
A timeout returns `BUSY` and never deletes a lock. A dead holder is detected by
pid (plus Linux process start token) and reclaimed only when the token still
matches. Same-process callers queue on a local mutex held for the whole
operation. Core locks the canonical vault root for each operation (queries and
publishes share the same per-vault lock; different vaults stay parallel); init
locks config files and target. Locks are not held across an agent session.

Caches hold read containers (nothing writable; missing/unusable index not
cached so a rebuilt index is retried) and write services for managed operations,
keyed by label, canonical root and config digest, with user refcounts so an old
container closes after in-flight work finishes. Read-only operations never
construct ingest/recovery services and never trigger repair, recovery or index
rebuild.

Pi and MCP read published notes by ID or path. Path-only reads also support
`index.md`, `maps/<name>.md`, and the `maps/` listing. The read container
keeps navigation pages separate from the notes used for retrieval.

## Ingest, publication and index

Ingest stages edits under one `run_id`. `prepareNext` returns
`(vault_label, run_id)` and an open run owns its inbox file; another caller is
offered the next unclaimed file instead of replacing the run. Every run-scoped
call carries both identifiers; Core has no `activeRunId` and no newest-run
fallback. Commit is idempotent: a committed run marker in the user runtime
state makes a retried commit return success with nothing published; a committed
run refuses staging. A transaction journal records file hashes and first
backups; recovery rolls forward/back or retries `index_pending`. The inbox file
is never moved or deleted.

Search may let QMD update SQLite cache/journal files, but reads never create or
rebuild the index. Remote embeddings require the host profile and explicit
canonical vault path authorization in that profile; selecting a label never
authorizes egress.

## HTTP MCP transport

`mcp/serve-http.ts` loads a valid global config at startup, binds `127.0.0.1`
on `server.port`, and serves only `/mcp` with the Streamable HTTP handler. A
fresh MCP server instance is built per request from the same Core instance;
there is no session or remembered run. Host and Origin headers are validated,
paths and body size are bounded, and request bodies/headers are not logged. A
port in use fails startup. Shutdown stops accepting requests, waits for active
requests (including a publish already handed to Core), then releases resources;
client disconnects do not abort Core work. The installed SDK 2.5.0 serves both
modern `2026-07-28` stateless JSON responses and legacy `2025-11-25` stateless
SSE fallback; both were verified with a real `@earendil-works/pi-mcp` client.

MCP does not authenticate projects or enforce managed/linked permissions. Any
client reaching the endpoint can operate any registered label or call init
within local init rules. Project clients apply their own managed/linked rules.

## Skill and documentation

`skills/wiki/SKILL.md` distinguishes standalone MCP calls with explicit labels
from project clients that use `.pi/pi-wiki.json`. `skills/wiki-ingest/SKILL.md`
guides classification and staging within a run. Non-Pi clients install these
skills separately from the MCP connection.

## Verification

Run `npm run typecheck` and `npm test` with Node 24. The suite covers global and
project config validation, same-mtime reload detection, cross-process locks,
init conflicts/rollback/crash recovery/concurrent CLIs, Core business errors,
real HTTP clients and transport validation, ingest/recovery, retrieval,
libraries and symlink path checks. Set `PI_WIKI_REAL_VAULT` to include the
on-disk naming check.

The tests use hand-written candidates and a simulated Pi API. They do not
measure model extraction or answer quality.

## Deviations and open product decisions

- `commands/*.ts` are TypeScript modules registered in `index.ts`; Pi prompt
  templates cannot call Core.
- Vault files live in `template/`, not at the package root; the package repo
  keeps no knowledge of its own.
- MCP has no project identity. `wiki_write_init` therefore creates the vault
  and global registry entry but cannot know which project JSON to update; a
  project directory parameter for MCP init is an operator decision, not
  implemented, and no cwd/parent guessing is used.
- The scope of directories MCP init may write to, local project trust rules,
  and global visibility of `wiki://libraries` remain operator product decisions.
  Current behavior is documented explicitly in `mcp/README.md` and tested as
  "no project authentication" rather than project isolation.
