# pi-wiki over MCP

Two independent stdio servers over the same core the extension uses. Neither
adds behaviour: each tool is the extension tool of the same name, and the read
server answers with the same federated context `/wiki-query` builds.

```sh
node mcp/serve-read.ts  [--project <dir>]
node mcp/serve-write.ts [--project <dir>]
```

`--project` defaults to the process working directory, which for an MCP client
is the project it launched the server in.

## Read server

Reads this project's vault and every vault it links in `<project>/.pi/pi-wiki.json`.
It holds no writer, so it cannot change any of them.

| Tool | Reads |
| --- | --- |
| `wiki_read_search` | Hybrid search across every linked vault, fused, with the answer context |
| `wiki_read_get` | One published entity by id or path, local vault first |

Resource `wiki://libraries` is the same list `resolveLibraries` returns:
`{ local, linked[], issues[] }`. A library that could not be read is named in
`issues` and the question is still answered from the rest.

## Write server

Owns the vault this project writes to.

| Tool | Effect |
| --- | --- |
| `wiki_write_init` | Copy the vault template into an empty project |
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

Pi reads `.pi/mcp.json` after project trust, so linking the read server this way
is the trust decision. `@earendil-works/pi-mcp` names the tools
`mcp__pi_wiki__wiki_read_search` and `mcp__pi_wiki_write__wiki_write_commit`.

## Probes

Three throwaway checks under `scripts/lab/`, each exiting non-zero on a broken
guarantee:

```sh
node scripts/lab/probe-mcp-imports.ts    # read server imports no writer
node scripts/lab/probe-mcp-readonly.ts   # a linked vault is byte-identical after reads and writes
node scripts/lab/probe-mcp-stdio.ts      # real client over stdio, and a run survives its opener
```
