# pi-wiki

Turn documents into linked Markdown notes, then ask agent questions and follow
the citations back to your sources. Each **vault** is a folder under your control.
You can use it as a **pi agent extension** or a **local MCP server**.

## Quick start

Use Node.js 24.2 or newer. Choose the Pi extension or the standalone HTTP
server. Both use the same vaults and [global registry](#global-registry-config).

### MCP server

```sh
npm install -g https://github.com/JIN-flier/pi-wiki/releases/latest/download/pi-wiki.tgz
pi-wiki-mcp
pi-wiki-mcp status
```

You can also download `pi-wiki.tgz` from a specific
[GitHub Release](https://github.com/JIN-flier/pi-wiki/releases) and run
`npm install -g ./pi-wiki.tgz`. Run `pi-wiki-mcp` to start one background server
for your user. You can close the terminal. Connect a trusted client to
the printed URL, which defaults to `http://127.0.0.1:43127/mcp`.
Use `pi-wiki-mcp stop` to shut it down and `pi-wiki-mcp restart` to reload
the port. See [service commands](mcp/README.md#manage-the-server) for
temporary port overrides, logs, and foreground mode. The first launch creates
`~/.pi/pi-wiki.yaml` with an empty vault list if the file is missing.
See [MCP setup and access](mcp/README.md) to register a vault.

### Pi extension

1. Install the extension from your terminal.

   ```sh
   pi install https://github.com/JIN-flier/pi-wiki.git
   ```

2. In Pi, run `/wiki-init review-notes knowledge`. This creates `knowledge/`
   and registers it as a managed vault named `review-notes`. Pi writes
   both configuration files without a model call.
3. Save a document about neural relational inference in `knowledge/inbox/`,
   then run `/wiki-ingest`. Pi processes new files one at a time, checks
   the notes before publishing and leaves the originals in place.
4. Ask `/wiki-query "How does neural relational inference work?"`.
   Pi answers from published notes and sources, naming the vault for
   each citation.

Browse source notes and copies of the originals in `sources/`, extracted
knowledge in `wiki/`, and navigation pages in `index.md` and `maps/`.
Search works in BM25 and wiki search. If you want to add embedding models, see
[retrieval config](RETRIEVAL.md).

### Pi extension commands

| Pi command | When to use it |
| --- | --- |
| `/wiki-init <vault_label> <vault_path>` | Use a new directory, an empty one or a complete existing vault. Relative paths start at the project root. Repeating the same request is safe. |
| `/wiki-ingest [vault_label]` | Process one managed inbox. Specify the label if the project manages several vaults. |
| `/wiki-query <question> [--top-k N]` | Combine results across managed and linked vaults. Set `N` to limit results. Pi flags identical IDs with different content as ambiguous. |

### Project access config

To search an existing `shared` vault without maintaining it, add its label
to `linked-vaults` in `<project>/.pi/pi-wiki.json`. This file stores labels
only. A vault's location grants no access.

```json
{
  "managed-vaults": ["<vault_label1>"],
  "linked-vaults": ["<vault-label2>"]
}
```

- **Managed** vaults allow reading, ingest and maintenance.
- **Linked** vaults allow search, reads and lint of published content only.
  Inbox files, drafts, staging and transactions stay private. Pi skips
  linked vaults in untrusted projects.

Both lists preserve order and may be empty. Each label must be registered
and may appear only once across both lists. [MCP clients enforce project access themselves](mcp/README.md#trust-and-project-access).

### Global registry config

`~/.pi/pi-wiki.yaml` maps stable labels to paths. 

```yaml
version: 1
server:
  port: 43127 # MCP port
vaults:
  review-notes: # vault label
    path: ~/work/review/knowledge # vault path
  shared:
    path: ~/knowledge/shared
```

- `version` must be the integer `1`. An empty `vaults: {}` is valid.
  `server` is optional. Its port defaults to `43127` and accepts integers
  from 1 to 65535. Run `pi-wiki-mcp restart` after changing the port.
- Labels use 1–64 lowercase ASCII letters, digits, dots, underscores or
  hyphens. Start and end with a letter or digit.
- Paths may be absolute, start with `~/` or resolve relative to the YAML
  file's directory. Environment variables are not expanded. Real vault
  roots must be distinct and cannot nest.

Both configuration files reject duplicate keys, unknown fields, invalid
labels and wrong types. See [configuration reloads](ARCHITECTURE.md#configuration-and-caches)
for how Core handles edits while running.

### Vault config 

Each vault's [`.wiki/config.yaml`](template/.wiki/config.yaml) controls
retrieval, rank fusion, ingest limits, schema and storage. Omitted settings
use [the defaults](core/bootstrap/config.ts). Keep `vault.root` at `.` and
the content directories at `inbox`, `sources`, `wiki` and `maps`. The index stays
at `.wiki/index.db`. Other values for `index.database` are rejected. You can
move `paths.staging` and `paths.transactions` within the vault.

Malformed settings or an unsupported schema version block writes. A query
across vaults reports and skips the affected vault so the others can answer.

## Pi tools

Every Pi tool requires `vault_label`. Only `/wiki-init` accepts a vault root path.

| Task | Tools |
| --- | --- |
| Search one vault | `wiki_search` returns published notes and sources. `wiki_read` opens a result by ID or path. For navigation use only `path` with the label, e.g. `index.md`, `maps/` (list) or `maps/<name>.md`. |
| Start a run | `wiki_ingest_next` claims one new file or reports `done`. Save `vault_label` and `run_id` for every operation on that run. |
| Prepare notes | `wiki_allocate_id` reserves a new knowledge ID. `wiki_stage_write` stages one file. Inspect candidates with `wiki_stage_list` and `wiki_stage_read`. |
| Check or publish | `wiki_lint` checks `scope: staged` with a run ID or `scope: vault` without one. `wiki_commit` repeats the full check before publishing. `wiki_abandon` discards unpublished staging. |
| Refresh search | `wiki_index` accepts `sync` or `rebuild` on a managed vault. |

For an irreparable input, pass `failure_reason` to `wiki_abandon` to count
one failed run toward quarantine. Omit it for cancellation.

A new source or knowledge file needs at least one ASCII letter in its
normalized slug. For a title such as `脑机接口 2026`, pass `slug: "bci-2026"`
to `wiki_stage_write`. Vault lint warns about older numeric slugs.
Existing files and staged candidates keep their paths.

See the [ingest workflow](skills/wiki-ingest/SKILL.md#order-of-work) for
classification and staging, or the [MCP tool reference](mcp/README.md#tool-reference)
for equivalent calls.

## Local maintenance

Use Node 24.2+ and run `npm ci` from the package checkout. Set `--project`
to the directory containing the project's `.pi/` folder. Omit it when
the checkout itself is the project.

```sh
node scripts/init-vault.ts review-notes knowledge --project ~/work/review
npm run lint:vault -- review-notes --project ~/work/review
npm run rebuild:index -- review-notes --project ~/work/review
```

Lint exits with status 1 on vault or configuration errors. Rebuild refreshes
the SQLite search index from Markdown. See [Architecture](ARCHITECTURE.md)
for recovery, concurrency and tests.

To install from a checkout, use `pi install ./`. The package declares
`./index.ts` as its extension entry in `package.json`; no project-local
`.pi/extensions/pi-wiki.ts` file is required. Alternatively, load the extension
directly with `pi -e ./index.ts`.

## Build and release

Run `npm run serve:http` from a checkout to serve in the foreground.
Stop it with Ctrl+C. `npm run build`
compiles the MCP entry and its imports into `dist/` and stages the schemas
and vault template. Pi still loads `index.ts` through its extension loader.
`npm pack` runs the build automatically via `prepack`.

```sh
npm ci
npm run lint
npm run typecheck
npm run test:coverage
npm pack
bash scripts/smoke-package.sh "jin-flier-pi-wiki-$(node -p 'require("./package.json").version').tgz"
```

`npm run lint` checks TypeScript and JavaScript, including tests, scripts
and the bundled Obsidian plugins. Any ESLint error or warning fails the
check. Use `npm run lint:vault` to check vault content separately.

Use `npm test` for a quick run without coverage. CI runs the suite once
with Node's coverage checks. It requires at least 90% of lines, 80% of
branches and 90% of functions across loaded project sources. Check the
summary for files missing from the report. CI uploads `coverage/lcov.info`
even when a threshold fails. The installation test runs separately.

The Linux smoke test uses Bash, curl, jq, and a temporary loopback port. It
installs the tarball into a temporary prefix and creates disposable vaults
through both Pi and MCP.

[GitHub Actions](.github/workflows/release.yml) runs these checks on pushes,
pull requests and published releases. Set the release tag to the package
version, optionally prefixed with `v`. After the checks pass, CI attaches
the tested `pi-wiki.tgz` to the published GitHub Release, including
prereleases. The quick-start URL points to the latest stable release.
The package is marked private to prevent publication to the npm registry.
No npm credentials are required.

If a release fails, check the tag and the first failing step. The release
page can exist without its attachment. Retry a transient failure on the
same tag. If the code needs a fix, publish a corrected version. Check any
existing attachment before retrying. The upload never overwrites it.

### Pull request checks

The `package` check runs the build and test commands above. The separate
[`docs-sync` check](.github/workflows/docs.yml) compares the whole PR with
its merge base. To check committed changes locally, fetch the base branch
and run the following command from the repository root.

```sh
node scripts/ci/check-docs.ts "$(git rev-parse origin/main)" "$(git rev-parse HEAD)"
```

Update at least one matching document for each area you change.

| Changed area | Matching documentation |
| --- | --- |
| MCP | `mcp/README.md` |
| Commands, tools, extension entry and top-level TypeScript scripts | `README.md` or the corresponding wiki or ingest skill |
| QMD, retrieval adapters and query or retrieval services | `RETRIEVAL.md` |
| Other core code | `ARCHITECTURE.md`, `README.md` or `RETRIEVAL.md` |
| Knowledge or source schema | Matching reference under `skills/wiki-ingest/references/` |
| Obsidian plugins | The plugin README or `template/.obsidian/README.md` |

The [path rules](scripts/ci/check-docs.ts) count code deletions and both
sides of a rename. Whitespace-only edits, deletions and unchanged moves
of documents do not count. Documentation-only PRs are welcome.

If none of the outstanding changes affect documented behavior, explain
all gaps on a separate line in the PR description. For example,

```text
Docs-Not-Needed: Extracted a private helper without changing inputs, output or errors.
```

Editing the description reruns `docs-sync`. For a local check, set
`PR_BODY` to the description. Reviewers check the accuracy of the text
and the explanation.

## Acknowledgments

- [Pi / pi-mono](https://github.com/badlogic/pi-mono) by Mario Zechner
  (badlogic) provides the agent harness, Extension API and examples.
- [Andrej Karpathy's LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f)
  inspired the `raw/` → `wiki/` → schema pattern and `index.md` workflow.
- [nvk/llm-wiki](https://github.com/nvk/llm-wiki.git)
- [qmd](https://github.com/tobi/qmd.git) provide embedding and BM25 alghrithom.
- [MCP](https://github.com/modelcontextprotocol) provide MCP protocol

## License

[MIT](LICENSE)
