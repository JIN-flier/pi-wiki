---
name: wiki
description: Choose a pi-wiki vault to initialise, query, read, ingest, or maintain with Pi or MCP.
---

# Use pi-wiki

## Choose a vault

- **Standalone MCP.** Use the user's explicit `vault_label` directly. Do not
  look for local configuration files. If the label is missing, offer choices
  from `wiki://libraries` if available and ask the user to choose. Only write
  when the user specifies the operation and target.
- **Pi and project-configured MCP clients.** For existing vaults, read
  `<project>/.pi/pi-wiki.json`. Use only declared, registered labels.
  Stop on missing or invalid configuration. Never fall back to standalone mode.
  - `managed-vaults` allows reads and maintenance.
  - `linked-vaults` allows only search, read, and lint of published content.
    Never access private files or write to linked vaults.

The MCP server has no project identity. Clients enforce project rules.
Never infer a project or permissions from a vault path or working directory.

## Use the selected vault

- **Init.** Use the user-specified label and path. Pi's `/wiki-init` can create the
  project file. MCP's `wiki_write_init` accepts an absolute or `~/` path and
  updates only the vault and global registry. A missing project context is normal.
- **Query.** Pi's `/wiki-query` searches all managed and linked vaults.
  Over MCP, search one requested label per call and cite each result's label.
- **Read.** Use a note ID or vault-relative path. To browse navigation pages,
  pass only `path` alongside the label. Use `maps/` to list maps, then
  `maps/<name>.md` or `index.md` to read a page.
- **Ingest.** In project mode, use a managed vault. Pi's `/wiki-ingest` can
  omit the label when only one vault is managed. Follow the `wiki-ingest` skill
  for each prepared file. Pass its exact `vault_label` and `run_id` on every
  run-scoped call, including staged lint. If either is lost, ask instead of guessing.

## Tool names

Pass `vault_label` to every tool. Use the label returned by init for subsequent calls.

| Task | Pi | MCP |
| --- | --- | --- |
| Initialise | `/wiki-init <label> <path>` | `wiki_write_init({vault_label, vault_path})` |
| Search | `wiki_search` | `wiki_read_search` |
| Read | `wiki_read` | `wiki_read_get` |
| Next inbox file | `wiki_ingest_next` | `wiki_write_ingest_next` |
| Allocate ID | `wiki_allocate_id` | `wiki_write_allocate_id` |
| Stage a file | `wiki_stage_write` | `wiki_write_stage_write` |
| Read staged file | `wiki_stage_read` | `wiki_write_stage_read` |
| List staged files | `wiki_stage_list` | `wiki_write_stage_list` |
| Lint | `wiki_lint` | `wiki_write_lint` |
| Commit | `wiki_commit` | `wiki_write_commit` |
| Abandon | `wiki_abandon` | `wiki_write_abandon` |
| Maintain search index | `wiki_index` | `wiki_write_index` |
