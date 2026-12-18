---
name: wiki-ingest
description: Extract one source document into a labelled Markdown wiki vault. Use inside a /wiki-ingest run or an MCP ingest run to write the source note, extract concept/method/topic/question notes, merge into existing knowledge, pass staged lint, and commit with the vault_label and run_id Core returned.
---

# Wiki ingest

Core has already prepared a staging run in one managed vault. Your job is the
semantic half: read the document, write the source note and the knowledge notes,
then pass lint.

Every call carries **both** `vault_label` and `run_id` exactly as returned by
`wiki_ingest_next` (Pi) or `wiki_write_ingest_next` (MCP). Core does not
remember an active run and has no "newest run" fallback. If you lose the pair,
do not guess; ask the operator.

`wiki_stage_write` reports the action, target and `staged_path`. Only source
and knowledge notes have IDs. The first successful write fixes their paths
even if you change the title. `wiki_commit` requires a full lint pass.

## Tool names

| Task | Pi | MCP |
| --- | --- | --- |
| Search existing knowledge | `wiki_search` | `wiki_read_search` |
| Read a published note | `wiki_read` | `wiki_read_get` |
| Allocate a knowledge id | `wiki_allocate_id` | `wiki_write_allocate_id` |
| Stage Markdown | `wiki_stage_write` | `wiki_write_stage_write` |
| Read staged Markdown | `wiki_stage_read` | `wiki_write_stage_read` |
| List staged candidates | `wiki_stage_list` | `wiki_write_stage_list` |
| Lint | `wiki_lint` | `wiki_write_lint` |
| Commit | `wiki_commit` | `wiki_write_commit` |
| Abandon | `wiki_abandon` | `wiki_write_abandon` |
| Next inbox file | `wiki_ingest_next` | `wiki_write_ingest_next` |

On MCP, search and read one explicit `vault_label`. Never touch a linked vault's
inbox, staging or transactions; ingest only runs in a managed vault.

## Read the references first

- `references/source-frontmatter.md` — source note fields and body sections.
- `references/knowledge-schema.md` — knowledge types, frontmatter, body templates.
- `references/index-template.md` — `index.md` and map conventions.

## Order of work

1. **Read the whole input document.** It is a local file; open it with your read
   tool. Do not summarise from a fragment or from the file name.
2. **Write the source note.** `wiki_stage_write` with `kind: source`,
   `vault_label` and `run_id`. Use exactly the `source_id`, `sha256` and
   `original_file` from the kickoff message. The body holds `# Summary`,
   `# Key Points`, `# Notes`.
3. **Look before you create.** Call `wiki_search` (Pi) or `wiki_read_search`
   (MCP) with the run's `vault_label` and the main subjects. Read a promising
   hit with `wiki_read` / `wiki_read_get`. Decide per subject: new note, merge
   into an existing note, or nothing.
4. **Stage knowledge notes.** `wiki_stage_write` with `kind: knowledge`,
   `type` one of `concept`, `method`, `topic`, `question`, plus `vault_label`
   and `run_id`.
   - New: call `wiki_allocate_id` (with `vault_label` and `run_id`) first, then
     write the note with `action: create` and that `id`, in the frontmatter and
     in links.
   - File names come from the title. A title with no Latin letters (for example a
     Chinese title) needs `slug` on `wiki_stage_write`: a short English rendering,
     `"motor imagery decoding"`. This holds for the source note too, whose title
     is the document title. Core refuses the write without it.
   - Existing: `action: update` with the published `id` and its `type`. Preserve
     every fact the published note already states; you are merging, not
     replacing.
   - One subject per note. If a note would need two unrelated definitions, split it.
5. **Navigation.** Update `index.md` (`kind: index`) or a map (`kind: map`,
   `target: AI`) only when the new knowledge belongs in a section that exists or
   clearly should. Do not invent a map per note.
6. **Lint, then fix.** Call `wiki_lint` / `wiki_write_lint` with `scope: staged`,
   `vault_label` and the same `run_id`. Every error names the file, the field and
   a fix. Rewrite the candidate and lint again. Expect `LINK_NOT_FOUND` when
   `related` or `source_refs` was not yet written, and `HASH_MISMATCH` when the
   sha256 was retyped instead of copied.
7. **Commit.** Call `wiki_commit` / `wiki_write_commit` with `vault_label` and
   `run_id`. On a lint failure it publishes nothing; fix and retry. The
   configured limit (default 3) caps lint rounds. When it is reached the run is
   marked failed: stop this file and ask Core for the next file with
   `wiki_ingest_next` / `wiki_write_ingest_next`. A repeated commit of an already
   committed run publishes nothing.

## Staging examples

Each row shows a call to `wiki_stage_write` in the active run and the values
in its reply. Replace `sourceMd` and `noteMd` with complete Markdown, including
frontmatter. Use the actual IDs and their last UUID fields for the placeholders.
The example titles are "Signals" and "Filtering". The vault already has an index.

| Input | Reply |
| --- | --- |
| `{vault_label, run_id, kind: "source", content: sourceMd}` | `staged create sources/src-signals-<tail>/src-signals-<tail>.md`, `id: <source_id>`, `staged_path: changes/sources/src-signals-<tail>/src-signals-<tail>.md` |
| `{vault_label, run_id, kind: "knowledge", type: "concept", id: noteId, content: noteMd}` | `staged create wiki/concepts/kn-filtering-<tail>.md`, `id: <noteId>`, `staged_path: changes/wiki/concepts/kn-filtering-<tail>.md` |
| `{vault_label, run_id, kind: "map", target: "AI", content: "# AI"}` | `staged create maps/AI.md`, `staged_path: changes/maps/AI.md` |
| `{vault_label, run_id, kind: "index", action: "update", content: "# Topics"}` | `staged update index.md`, `staged_path: changes/index.md` |

The run supplies the source ID. Put it in the source frontmatter. For a new
knowledge note, use the ID from `wiki_allocate_id`. Its optional slug gives
a provisional path. Use the target returned by `wiki_stage_write` for later
reads. The action defaults to `create`. Use `update` for a published target.

## Batch

One `/wiki-ingest` call covers the whole inbox of one managed vault, one file
at a time. Core hands you a single file; when `wiki_commit` succeeds, call
`wiki_ingest_next` with the same `vault_label`. That tool returns the next new
file with a new `run_id`, or `done` when the inbox has nothing left.

The `remaining` count in each identity block says how many files Core will still
offer, so you can stop between files if the operator asks.

Each file it returns is a fresh unit: read that document, search for its own
subjects, and do not carry facts, ids or subjects over from the previous file.
When `wiki_ingest_next` reports `done`, write the batch report.

Core quarantines a file after `ingest.max_attempts` failed runs. One run can
include multiple lint rounds. An open run keeps its ID and is not replaced by a
later `wiki_ingest_next` call; if a run was interrupted, continue it with its
saved pair or ask the operator to abandon it.

Core never deletes or moves the inbox file: the inbox is a log of what was
imported, and the source copy is what proves it.

## Hard rules

- Write only through `wiki_stage_write`. Never edit `sources/`, `wiki/`, `maps/`,
  `index.md`, `.wiki/manifest.json` or `.wiki/index.db` directly.
- Copy ids, hashes and the original file name from tool output. Never invent or
  guess them.
- Every knowledge note needs at least one `source_refs` entry, and every
  `source_refs`/`related` id must exist in staging or the published vault.
- Frontmatter is YAML. Quote titles containing `:` or starting with `-`.
- Do not create a note for something the document does not support. A short,
  accurate note beats a speculative one.
- Staging is not the vault. Nothing you write is visible to `/wiki-query` until
  `wiki_commit` succeeds.

## Final report

After a successful commit, report the source id, each knowledge id with its title
and whether it was created or updated, and any subject you chose not to extract.
