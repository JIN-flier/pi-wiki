# Source frontmatter and body

A source note lives at `sources/<source-id>/<source-id>.md`. The original file
sits next to it under its own name. Core fixes the path; you only supply content.

## Frontmatter

```yaml
---
id: src-019b1234-0000-7000-8000-000000000000
type: source
title: Example Research Paper
authors:
  - Author A
published_at: 2026-12-01
ingested_at: 2026-12-11
original_file: original.pdf
sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
tags:
  - EEG
  - DeepLearning
status: published
---
```

| Field | Required | Rule |
|---|---|---|
| `id` | yes | Exactly the `source_id` from the kickoff |
| `type` | yes | Always `source` |
| `title` | yes | Document title, not the file name |
| `authors` | no | List of names, as printed |
| `published_at` | no | `YYYY-MM-DD` |
| `ingested_at` | yes | `YYYY-MM-DD`, today |
| `original_file` | yes | Exactly the `original_file` from the kickoff |
| `sha256` | yes | Exactly the `sha256` from the kickoff, 64 lowercase hex chars |
| `tags` | no | Short topic tags, reuse existing spellings |
| `status` | yes | `published` for a normal ingest |

## Body

```markdown
# Summary

Two to five sentences on what the document is and what it claims.

# Key Points

- Main claim one
- Main claim two

# Notes

Anything that matters but does not fit a knowledge note:
limitations, datasets, open questions, page references.
```

`# Summary` feeds the search index summary and the query context. Keep it
self-contained: no "this paper" without naming it.
