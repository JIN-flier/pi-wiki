# pi-wiki over MCP

Two independent stdio servers over the same core the extension uses. Neither
adds behaviour: each tool is the extension tool of the same name, and the read
server answers with the same federated context `/wiki-query` builds.

```sh
node mcp/serve-read.ts  [--project <dir>] [--allow-linked]
node mcp/serve-write.ts [--project <dir>]
```

`--project` defaults to the process working directory, which for an MCP client
is the project it launched the server in.

## Read server

The read server opens the local vault by default. To include linked vaults,
review `<project>/.pi/pi-wiki.json` and pass `--allow-linked` in the read
server's arguments. The flag authorizes the list for the life of the process,
including edits to that file. Without it, the server skips links and reports
`UNTRUSTED_PROJECT` if the list exists.

The Pi extension uses Pi's project trust for `/wiki-query`. It follows links
only in trusted projects. The MCP process needs its own flag even when Pi
starts it. Both paths may update SQLite cache and journal files in the linked
index. Neither can edit linked content or rebuild a linked index. Remote
embedding also requires [host authorization](../RETRIEVAL.md).

| Tool | Reads |
| --- | --- |
| `wiki_read_search` | Hybrid search across authorized vaults, with answer context |
| `wiki_read_get` | One published source or knowledge note by id or path, local vault first. Both selectors must match the same note if supplied together. |

Resource `wiki://libraries` is the same list `resolveLibraries` returns:
`{ local, linked[], issues[] }`. A library that could not be read is named in
`issues` and the question is still answered from the rest.

## Write server

Owns the vault this project writes to.

| Tool | Effect |
| --- | --- |
| `wiki_write_init` | Copy the vault template into an [eligible directory](../README.md) |
| `wiki_write_ingest_next` | Open the next inbox file as a staging run |
| `wiki_write_allocate_id` | Reserve a stable knowledge id |
| `wiki_write_stage_write` | Stage one candidate file |
| `wiki_write_stage_read` | Read a staged candidate back |
| `wiki_write_stage_list` | List the run's candidates |
| `wiki_write_lint` | Check the staged run, or the whole vault |
| `wiki_write_commit` | Re-lint, then publish the run |
| `wiki_write_abandon` | Discard a run and its staging directory |
| `wiki_write_index` | Sync or rebuild the search index |

Ingest is the existing multi-turn session, not a one-shot: `ingest_next` returns
the run identity, then staging, lint and commit act on `run_id`.

## Client config

Two entries, because the read and the write capability are separate processes.
Paths are absolute; `--project` is what the server binds to, not the client's
working directory.

```json
{
  "mcpServers": {
    "pi-wiki": {
      "command": "node",
      "args": ["/abs/pi-wiki/mcp/serve-read.ts", "--project", "/abs/project"]
    },
    "pi-wiki-write": {
      "command": "node",
      "args": ["/abs/pi-wiki/mcp/serve-write.ts", "--project", "/abs/project"]
    }
  }
}
```

The example above reads only the local vault. To allow linked vaults, append
`"--allow-linked"` to the `pi-wiki` argument list.

`@earendil-works/pi-mcp` names the tools
`mcp__pi_wiki__wiki_read_search` and `mcp__pi_wiki_write__wiki_write_commit`.

## Protocol

Built on `@modelcontextprotocol/server` 2.5.0, whose target is the stateless
`2026-07-28` revision. That is the supported path, and the one these servers
speak when a client asks for it.

V1 is untested. An initialize-era client is answered today, and one such client
completed `listTools` and tool calls during bring-up, but nothing beyond that
first call is checked. Treat the initialize path as untested, not supported.

`node scripts/lab/probe-mcp-stdio.ts` prints what each client shape negotiates.

## Concurrency

Use one writer per vault. A transaction preserves backups and replaces
each file atomically. It does not lock the vault against another writer.

## Probes

Three throwaway checks under `scripts/lab/`, each exiting non-zero on a broken
guarantee:

```sh
node scripts/lab/probe-mcp-imports.ts    # read server imports no writer
node scripts/lab/probe-mcp-readonly.ts   # a linked vault is byte-identical after reads and writes
node scripts/lab/probe-mcp-stdio.ts      # real client over stdio, and a run survives its opener
```
