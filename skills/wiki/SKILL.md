---
name: wiki
description: Choose and use pi-wiki vaults in a project. Read the current project config first, select only declared vault labels for the current task, distinguish managed from linked access, and use the right Pi or MCP tool names.
---

# Using pi-wiki from a project

Pi-wiki has one global registry and one label-only project file. This skill
tells a client which labels it may use in the current project and how to call
the tools with explicit `vault_label` (and `run_id` for ingest runs).

## 1. Read the project config first

Read `<project>/.pi/pi-wiki.json`. Do not guess it from the current working
directory or from a vault path.

```json
{
  "managed-vaults": ["review-notes"],
  "linked-vaults": ["shared"]
}
```

- `managed-vaults`: this project may read and maintain these vaults (ingest,
  commit, index, staged lint).
- `linked-vaults`: this project may query, read published content and lint
  published content only. Never write to a linked vault, and never read its
  inbox, drafts, `.wiki/staging/`, `.wiki/transactions/`, manifest, ledger or
  journal.
- Array order is preserved. A label appears in exactly one group.
- If the file is missing or invalid, stop and report it. Do not invent a label
  and do not fall back to a vault whose path happens to be under the project.
- Only use labels declared here and mapped in `~/.pi/pi-wiki.yaml`. If a
  referenced label is missing from the registry, report the config error.

The project file has no paths. Paths belong only to the user-level registry
(`~/.pi/pi-wiki.yaml`), which is machine-local.

## 2. Select the vault for the task

- **Query/read** (`/wiki-query`, `wiki_read_search`, `wiki_read_get`): use a
  declared label. In Pi, `/wiki-query` fuses every managed and linked label of
  the project. In MCP, search one explicit `vault_label` at a time; if the user
  asks across vaults, query each declared label and keep the source label in
  the answer. Never merge results from an undeclared vault.
- **Ingest** (`/wiki-ingest` or `wiki_write_ingest_next`): only a managed
  label. If the project has one managed vault, Pi can use it directly; with
  several, name the `vault_label`.
- **Init**: `/wiki-init <vault_label> <vault_path>` in Pi, or
  `node scripts/init-vault.ts <vault_label> <vault_path> [--project <dir>]`.
  The path is an explicit operator choice. Never infer a parent project from a
  vault path.

## 3. Carry vault_label and run_id everywhere

`wiki_write_ingest_next` / `wiki_ingest_next` returns `vault_label`, `run_id`,
`source_id`, input hash and file name. Treat `(vault_label, run_id)` as the
handle for that run. Every run-scoped call must carry both; a shared HTTP
server remembers no current project, vault or run.

If the pair is lost, do not guess the newest run. A run can be continued only
with its original IDs; there is no run-listing tool. Ask the operator or start a
new ingest only after the old run is abandoned or resolved with its known ID.

## 4. Pi and MCP tool names

The business arguments are the same; the MCP surface prefixes read/write names.

| Task | Pi | MCP |
| --- | --- | --- |
| Search published content | `wiki_search({vault_label, query, top_k?})` | `wiki_read_search({vault_label, query, top_k?})` |
| Read published note/source | `wiki_read({vault_label, id?, path?})` | `wiki_read_get({vault_label, id?, path?})` |
| Init vault | `/wiki-init <label> <path>` | `wiki_write_init({vault_label, vault_path})` |
| Next inbox file | `wiki_ingest_next({vault_label})` | `wiki_write_ingest_next({vault_label})` |
| Allocate knowledge id | `wiki_allocate_id({vault_label, run_id, type, slug?})` | `wiki_write_allocate_id({vault_label, run_id, type, slug?})` |
| Stage a file | `wiki_stage_write({vault_label, run_id, kind, ...})` | `wiki_write_stage_write({vault_label, run_id, kind, ...})` |
| Read staged file | `wiki_stage_read({vault_label, run_id, target?/path?})` | `wiki_write_stage_read({vault_label, run_id, ...})` |
| List staged files | `wiki_stage_list({vault_label, run_id})` | `wiki_write_stage_list({vault_label, run_id})` |
| Lint | `wiki_lint({vault_label, scope, run_id?})` | `wiki_write_lint({vault_label, scope, run_id?})` |
| Commit | `wiki_commit({vault_label, run_id})` | `wiki_write_commit({vault_label, run_id})` |
| Abandon | `wiki_abandon({vault_label, run_id})` | `wiki_write_abandon({vault_label, run_id})` |
| Maintain index | `wiki_index({vault_label, action})` | `wiki_write_index({vault_label, action})` |

Staged lint requires `run_id`; published lint (`scope: vault`) does not.

## 5. MCP trust assumption

The MCP server does **not** identify a project. It does not read project files
and does not enforce managed/linked permissions. Any client that can reach the
endpoint can call any registered `vault_label` and can call `wiki_write_init`
to create a vault in any directory allowed by local rules. The managed/linked
split for MCP clients is a convention this Skill follows, not server-enforced
access control. Do not describe linked vaults as read-only over MCP.

The server still enforces path checks, run ownership, transaction consistency,
index safety and remote-embedding host authorization.

## 6. Installing this Skill for a non-Pi client

Connecting an MCP server only exposes its tools; it does not load this Skill.
Copy this `skills/wiki/` directory into a location your client discovers (for
example a project `.agents/skills/wiki/` or your user-level skills directory),
or paste its instructions into the client's project instructions. Tell the
assistant to read the project config before choosing labels and to keep
`vault_label`/`run_id` explicit in every call.

MCP client configuration example:

```json
{
  "mcpServers": {
    "pi-wiki": {
      "url": "http://127.0.0.1:43127/mcp"
    }
  }
}
```

Start the server separately with `node mcp/serve-http.ts`. The first start needs
a valid `~/.pi/pi-wiki.yaml`; an empty `vaults: {}` registry is valid.
