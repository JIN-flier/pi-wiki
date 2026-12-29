---
name: wiki-ingest
description: Ingest a prepared Pi or MCP run into pi-wiki. Classify and merge knowledge, lint staged notes, and commit.
---

# Wiki ingest

Use the `vault_label` from `wiki_ingest_next` or `wiki_write_ingest_next` on every call.
In project mode, ingest only into managed vaults. For standalone MCP, use the
vault the user selected for ingest. Include the returned `run_id` when you
allocate, stage, inspect staging, lint staging, commit, or abandon. Never guess IDs.

Use the Pi tool names below. On MCP, use `wiki_read_search` for `wiki_search`,
`wiki_read_get` for `wiki_read`, and replace `wiki_` with `wiki_write_` for
the remaining tools, such as `wiki_write_allocate_id`.

Read the source, knowledge, and navigation rules in
[Source](references/source-frontmatter.md), [Knowledge](references/knowledge-schema.md),
and [Index](references/index-template.md).

## Order of work

1. **Read the entire input file.** Extract only what the document supports.
2. **Stage the source.** Use `wiki_stage_write` with `kind: source`. Copy
   `source_id`, `sha256`, and `original_file` from the run. Include Summary,
   Key Points, and Notes.
3. **Check existing knowledge.** Search each subject with `wiki_search` and
   inspect relevant hits with `wiki_read`. Decide whether to create, merge, or skip.
4. **Classify and stage one subject per note.** Classify each new note by its
   purpose before allocating an ID. Avoid defaults and quotas.
   - `concept` explains a definition or mechanism.
   - `method` describes how to achieve a goal through a procedure.
   - `topic` surveys a field, its scope, and related work.
   - `question` identifies a specific unresolved problem and the gap in evidence.

   For a new note, pass the chosen `type` to `wiki_allocate_id`. For an update,
   keep the published ID and type and merge the evidence. Use the same ID and
   type in the frontmatter and in `wiki_stage_write` with `kind: knowledge`.
   The top-level `id` and `type` are required tool arguments; the frontmatter
   `id`/`type` must match them.

   ```json
   {
     "kind": "knowledge",
     "id": "kn-...",
     "type": "method",
     "content": "---\nid: kn-...\ntype: method\n...\n---\n..."
   }
   ```

   If the normalized source or knowledge title has no ASCII letter, supply
   an English `slug` in this call. For `脑机接口 2026`, use `bci-2026`.
   Digits alone are invalid. The first write fixes the path.
5. **Navigation.** Update `index.md` (`kind: index`) or a map (`kind: map`,
   `target: AI`) only when the new knowledge belongs in a section that exists or
   clearly should. Do not invent a map per note.
6. **Lint.** Run `wiki_lint` with `scope: staged`. Rewrite faulty candidates
   with `wiki_stage_write`, then lint the whole run again. Lint is read-only.
7. **Commit.** Call `wiki_commit` only after the whole run passes. If commit
   reports new lint errors on an open run, return to step 6. If it closes
   the run at the retry limit, Core has already recorded the failure.

## Recovery

- If the input itself prevents a valid note, such as an empty document,
  call `wiki_abandon` with the run's label, ID and a brief `failure_reason`.
  This discards staging and records one failed attempt. Report the reason.
  Core may offer the same input in a fresh run until `ingest.max_attempts`
  is reached. It then quarantines that content and leaves the inbox intact.
- For cancellation, omit `failure_reason`. For a temporary tool error,
  keep the run open and resume with the same label and ID. If a commit
  response was lost, retry that commit with the same pair.

## Staging rules

- Write complete Markdown through `wiki_stage_write` only. Never edit vault files
  directly. Use `action: update` for published targets. New targets default to
  `create`. Use the returned target for later reads.
- Every knowledge note needs at least one `source_refs` entry. Refer only to
  staged or published IDs in `source_refs` and `related`.
- Quote YAML titles containing a colon or starting with a hyphen.

## Batch and report

Pi's `/wiki-ingest` processes the whole inbox. After each successful commit
or recorded failure, call `wiki_ingest_next` with the same label. Treat each file
independently until the tool reports `done`. Resume an
interrupted run only with its original label and run ID.

Report each source ID, each note's ID, title, type and action, and any omissions.
