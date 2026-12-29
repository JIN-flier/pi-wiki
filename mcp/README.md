# pi-wiki over MCP

Raise or connect a Streamable HTTP MCP client to search and read published Markdown,
ingest documents, lint notes and maintain indexes. The default endpoint is
`http://127.0.0.1:43127/mcp`.

**Use only with trusted clients.** Anyone who can reach this endpoint can
read and maintain every registered vault and initialize new ones.
[Project permissions](#trust-and-project-access) are the client's responsibility.

## Connect and search

1. With **Node.js 24.2+**, install and start the server.

   ```sh
   npm install -g https://github.com/JIN-flier/pi-wiki/releases/latest/download/pi-wiki.tgz
   pi-wiki-mcp
   ```

   To install a specific release, download its `pi-wiki.tgz` asset and run
   `npm install -g ./pi-wiki.tgz`. From a checkout you can run `npm ci`
   followed by `npm run serve:http` for foreground development.
   The installed `pi-wiki-mcp` command returns when the background server
   is ready. You can close the terminal. If
   [`~/.pi/pi-wiki.yaml`](../README.md#global-registry-config) is missing,
   startup creates it with the following contents. Existing files are kept
   intact. Invalid configuration stops startup and reports an error.

   ```yaml
   version: 1
   vaults: {}
   ```

2. Add the endpoint to your client. If you configured a different
   `server.port`, use it here and restart the server after any port change.

   ```json
   {
     "mcpServers": {
       "pi-wiki": {
         "url": "http://127.0.0.1:43127/mcp"
       }
     }
   }
   ```

3. Read `wiki://libraries` to check the connection. It lists all registered
   labels, availability, index status, configuration notices and a trust note.
   If the list is empty, agent should call `wiki_write_init` tool with these example arguments.

   ```json
   {"vault_label": "review-notes", "vault_path": "~/work/review/knowledge"}
   ```

4. Agent should call `wiki_read_get` tool with `{"vault_label":"review-notes","path":"index.md"}`
   to open the vault's home page. For a new vault, [ingest a document](#ingest-and-resume)
   before trying `wiki_read_search`.

   ```json
   {"vault_label": "review-notes", "query": "neural relational inference", "top_k": 5}
   ```

Search returns context and citation IDs for one vault per call. Pass the
label and a result's `id` to `wiki_read_get` to read the full note.

## Manage the server

Each user can run one server. The installed CLI and the development
command share that instance. Stop any older foreground-only release
with Ctrl+C before switching to this CLI.

| Command | Behavior |
| --- | --- |
| `pi-wiki-mcp` or `pi-wiki-mcp start` | Start in the background. Print the URL and PID when ready. |
| `pi-wiki-mcp start --port 8080` | Override the port for this launch. Leave the YAML unchanged. |
| `pi-wiki-mcp start --foreground` | Run in this terminal. Use Ctrl+C to stop. Accepts `--port`. |
| `pi-wiki-mcp status` | Show the live URL, PID, uptime, version, mode, configuration path, and log destination. |
| `pi-wiki-mcp stop` | Stop accepting requests and wait for active operations to finish. |
| `pi-wiki-mcp restart` | Read the configuration again and start in the background, even if stopped. |
| `pi-wiki-mcp restart --port 8080` | Restart with a temporary override. |
| `pi-wiki-mcp --help` | Show command syntax. |
| `pi-wiki-mcp --version` | Print the installed CLI version. |

Starting a running server returns its details. If you specify a different
port, use `restart`. The CLI accepts ports 1 through 65535. Without
`--port`, a new launch uses `server.port` or the default `43127`.
A plain restart drops any previous override. It checks the registry and
tests a changed port before stopping the old instance. After a port change,
update the URL in your client.

Background output goes to `~/.pi/pi-wiki-mcp/server.log`. Foreground
output goes to the terminal. Shutdown removes `server.json` and keeps
the log. After a crash, run `pi-wiki-mcp start` again. The CLI checks
for a live instance and clears stale state. You can use `status` and
`stop` even if the YAML is invalid.

Commands exit with `0` on success, including repeated starts and stops.
A service error returns `1`, invalid arguments return `2`, and `status`
returns `3` when the service is stopped.

## Ingest and resume

Connecting to MCP does not install skills. **Copy the [wiki](../skills/wiki/)
directory into the client's skills folder. For ingest, also copy
[wiki-ingest](../skills/wiki-ingest/) including `references/`.**

1. Put a document in the vault's `inbox/`. Call `wiki_write_ingest_next`
   with the label. Save the returned **`vault_label` and `run_id`**.
2. Have the agent follow the [ingest workflow](../skills/wiki-ingest/SKILL.md#order-of-work)
   for that file. It needs access to the input path. Stage the notes, fix
   lint errors and commit. Repeat for each new file until the tool reports `done`.
3. After a disconnect, reuse the saved pair to inspect staging, continue,
   retry commit or abandon the run. Retrying a completed commit is safe.
   The server rejects IDs from other vaults and has no active run or
   run-listing tool. If you lose the pair, ask the operator.

Lint is read-only. Fix candidates and repeat full staged lint before committing.
If the input cannot be processed, call `wiki_write_abandon` with a short
`failure_reason` and request the next run. Each failed run counts once,
including when a retry is needed after an interrupted ledger write or cleanup.
Core retries the input in fresh runs until `ingest.max_attempts`
and then quarantines that content. Omit the reason for an ordinary cancellation.

## Tool reference

Every tool takes `vault_label`. The table lists additional arguments.
Brackets mark optional fields. See the [Pi equivalents](../skills/wiki/SKILL.md#tool-names).

| Tool | Additional arguments |
| --- | --- |
| `wiki_read_search` | `query`, `[top_k]` |
| `wiki_read_get` | `id`, `path` or both. For `index.md`, `maps/<name>.md` or a `maps/` listing, use `path` alone. |
| `wiki_write_init` | `vault_path` (absolute or `~/…`) |
| `wiki_write_ingest_next` | None |
| `wiki_write_allocate_id` | `run_id`, `type`, `[slug]` |
| `wiki_write_stage_write` | `run_id`, `kind`, `content`, `[action]`, `[id]`, `[type]`, `[target]`, `[slug]` |
| `wiki_write_stage_read` | `run_id` and either `target` or `path` |
| `wiki_write_stage_list` | `run_id` |
| `wiki_write_lint` | `scope: staged` (default) with `run_id`, or `scope: vault` without it. Optional `target` array limits staged checks only; vault lint ignores it. |
| `wiki_write_commit` | `run_id` |
| `wiki_write_abandon` | `run_id`, `[failure_reason]` |
| `wiki_write_index` | `[action]`, either `sync` (default) or `rebuild` |

For `wiki_write_stage_write`, additional requirements depend on `kind`:

- `knowledge`: pass `id` and `type`. For a new note, use the allocated ID
  and matching type; for an update, keep the published ID and type.
- `map`: pass `target` for the map candidate.
- `source`: the run supplies the source ID; if you pass `id`, it must match.
- `index`: the target is `index.md`.

For a new source or knowledge note, Core derives a slug from the title.
If the normalized name contains no ASCII letter, pass an English `slug`
to `wiki_write_stage_write`. A numeric slug such as `2026` is invalid
even for an ID allocation preview. Rewriting the same staged note or updating
an existing knowledge note keeps its established path.

## Trust and project access

Standalone clients use the user's label directly. If none is specified,
offer choices from `wiki://libraries` or ask the user. Only clients configured
for a project read and enforce [`.pi/pi-wiki.json`](../README.md#project-access-config).

MCP has no project identity or authentication. Tokens, OAuth, client names,
Roots, session IDs, working directories and directory ownership grant no
project isolation. Core still checks paths, run ownership, transaction
consistency, index safety and [remote embedding authorization](../RETRIEVAL.md#remote-embeddings).
These checks cannot isolate processes running as the same OS user.

`wiki_write_init` accepts only the label and path. It can create or reuse
any directory allowed by the [local init rules](../ARCHITECTURE.md#initialization).
It updates the global registry without guessing a project from the server
directory or its parents. Success reports `verified: true` and project
status `no-project-context`. Label or path conflicts return `isError: true`.
To add project access, use [`/wiki-init`](../README.md#pi-extension-commands) or the
[local CLI](../README.md#local-maintenance) with the same label and path.

## HTTP behavior and probes

The server binds only `127.0.0.1` and fails startup if the port is busy.
It validates Host against loopback names on that port and checks Origin
when present. Paths other than `/mcp` return 404. Bodies over 4 MiB return
413. Request bodies and sensitive headers stay out of logs.

Requests are stateless, so clients can interleave labels and run IDs.
[Core locks](../ARCHITECTURE.md#locks-and-concurrency) coordinate operations.
Disconnecting leaves work already submitted to Core running. Shutdown
stops accepting requests, waits for active operations and releases resources.

`@modelcontextprotocol/server` 2.5.0 supports JSON responses for `2026-07-28`
and a stateless SSE fallback for `2025-11-25`. To check both with
`@earendil-works/pi-mcp`, run these probes against the running server.

```sh
node scripts/lab/probe-http-client.ts http://127.0.0.1:43127/mcp modern
node scripts/lab/probe-http-client.ts http://127.0.0.1:43127/mcp auto
node --test test/http-mcp.test.ts test/lock.test.ts test/init-core.test.ts
```
