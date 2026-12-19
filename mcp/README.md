# pi-wiki over MCP

One background process serves the Streamable HTTP MCP endpoint over the same
public Core business interface the Pi extension and maintenance scripts use, so
any MCP client can search, read, ingest, lint, publish and maintain the same
knowledge bases Pi uses.

## Connect in three steps

1. Create `~/.pi/pi-wiki.yaml` with at least one vault label (an empty
   `vaults: {}` registry is valid):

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

2. Start the server without arguments:

   ```sh
   node mcp/serve-http.ts
   ```

3. Point any MCP client at the endpoint:

   ```json
   {
     "mcpServers": {
       "pi-wiki": {
         "url": "http://127.0.0.1:43127/mcp"
       }
     }
   }
   ```

The endpoint is fixed at `http://127.0.0.1:43127/mcp`. Change the port in
`~/.pi/pi-wiki.yaml` (`server.port`, 1 to 65535) and restart the process.
The first start requires a valid `~/.pi/pi-wiki.yaml`.

Discover registered vaults through the `wiki://libraries` resource, then call
the tools below with an explicit `vault_label`.

## Tools and resource

Every tool requires a `vault_label`. Run-scoped tools also require `run_id`.

| Tool | Arguments / effect |
| --- | --- |
| `wiki_read_search` | `vault_label`, `query`, optional `top_k`: hybrid search over published notes and sources of that vault |
| `wiki_read_get` | Read a published note or source by `id`, `path`, or both. For navigation, pass `vault_label` and `path` only. Use `maps/` to list maps. Read a page with `index.md` or `maps/<name>.md`. |
| `wiki_write_init` | `vault_label`, absolute `vault_path`: create/reuse vault + global registry mapping |
| `wiki_write_ingest_next` | `vault_label`: open the next unclaimed inbox run, returning `vault_label` and `run_id` |
| `wiki_write_allocate_id` | `vault_label`, `run_id`, `type`, optional `slug` |
| `wiki_write_stage_write` | `vault_label`, `run_id`, `kind`, optional `action`/`id`/`type`/`target`/`slug`, `content` |
| `wiki_write_stage_read` | `vault_label`, `run_id`, `target` or `path` |
| `wiki_write_stage_list` | `vault_label`, `run_id` |
| `wiki_write_lint` | `vault_label`, `scope` (`staged` needs `run_id`; `vault` does not), optional `target` |
| `wiki_write_commit` | `vault_label`, `run_id`; repeated commit of a committed run publishes nothing |
| `wiki_write_abandon` | `vault_label`, `run_id` |
| `wiki_write_index` | `vault_label`, optional `action` (`sync` or `rebuild`) |

Resource `wiki://libraries` returns the global label list with availability and
index status, config notices, and an explicit trust note. It does not return a
project-filtered list because MCP has no project identity.

### Init and project files

`wiki_write_init` accepts `vault_label` and `vault_path` only. Because MCP has
no project identity, it creates the vault and the user-level registry entry and
does **not** guess a project directory or update a project config. Its result
says so (`project_status: no-project-context`). A relative path is rejected; use
an absolute or `~/...` path. To update a project's `.pi/pi-wiki.json`, use Pi's
`/wiki-init <vault_label> <vault_path>` or
`node scripts/init-vault.ts <vault_label> <vault_path> [--project <dir>]`.

MCP init locks and validates the registry and target before writing. It
preserves other entries and server settings. The next init reconciles an
interrupted attempt. Repeating the same label and path is safe. A successful
init includes `verified: true` even when the project file is absent.
Label and path conflicts return `isError: true`.

## Run identity and reconnect

There is no run-listing tool and no implicit active run. Client and server keep
no session or run state between HTTP requests. Save `(vault_label, run_id)` from
`wiki_write_ingest_next`; after a disconnect, use the same pair for stage, lint,
commit or abandon. A run id belonging to another vault is rejected. If the pair
is lost, the run cannot be guessed back; ask the operator.

## Trust model

MCP does not identify a project. It does not use tokens, OAuth, client names,
Roots, session IDs, the server working directory or directory ownership to
derive permissions. Any client that can reach the endpoint can directly call
any registered `vault_label`, including maintenance and index operations, and
can call `wiki_write_init` to create a vault in any directory allowed by the
local initialization rules. Clients configured to use a project enforce its
`managed-vaults` and `linked-vaults` rules locally. The server cannot
enforce these rules.

The server still enforces path checks, run ownership, transaction consistency,
index safety and remote embedding host authorization. An application cannot
isolate a process running with the same shell user permissions.

## Configuration

User-level `~/.pi/pi-wiki.yaml`:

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

Labels match `[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?`. Paths may be absolute,
`~/...`, or relative to the YAML file's directory; arbitrary environment
variables are not expanded. Duplicate or nested real vault roots are rejected.
Unknown fields, duplicate keys and wrong types are rejected. An invalid edit
keeps the last valid snapshot in memory and is reported; a running server is
never rebound to a new port automatically. The server detects content changes
before every operation by hashing the file bytes, not mtime or size.

## Protocol and transport

Built on the installed `@modelcontextprotocol/server` 2.5.0 and verified with
real HTTP clients from `@earendil-works/pi-mcp`:

- a modern `2026-07-28` client gets per-request stateless JSON responses;
- a legacy `2025-11-25` client uses the stateless fallback and SSE responses;
- the endpoint is a single `/mcp` URL. Requests are served per request, so two
  clients can interleave labels and run IDs without tokens or sessions.

Host is checked against loopback hostnames on the listening port, Origin is
checked when present, request bodies are bounded (4 MiB), unknown paths return
404 and oversized bodies return 413. Request bodies and sensitive headers are
never logged. A port already in use fails startup. Shutdown stops accepting new
requests and waits for in-flight operations to finish; a client disconnect does
not cancel a publish already handed to Core.

## Concurrency

Cross-process locks live in `~/.pi/pi-wiki/locks`
keyed by canonical vault root, config file and target path. They cover one
operation at a time (claiming, id allocation, staging, commit, abandon,
recovery, index maintenance and queries) and are not held across an agent
session. Different vaults run in parallel. Locks are never deleted by timeout:
a dead holder is detected by pid/process start proof. After waiting for a lock,
Core re-reads the registry and refuses a target whose label was remapped.

## Client skills

Connecting to MCP does not install skills. Copy the [wiki](../skills/wiki/SKILL.md)
directory into your client's skills folder. For ingest, also copy the complete
[wiki-ingest](../skills/wiki-ingest/SKILL.md) directory with its references.

Standalone clients use the user's label directly. If no label was specified,
offer choices from `wiki://libraries` or ask the user. Only read
`.pi/pi-wiki.json` when the client explicitly uses a project's vault policy.

## Probes

```sh
node scripts/lab/probe-http-client.ts http://127.0.0.1:43127/mcp modern
node scripts/lab/probe-http-client.ts http://127.0.0.1:43127/mcp auto
node --test test/http-mcp.test.ts test/lock.test.ts test/init-core.test.ts
```
