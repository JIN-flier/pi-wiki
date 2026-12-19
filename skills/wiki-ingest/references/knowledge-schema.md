# Knowledge schema

All knowledge shares one frontmatter and differs by `type`. Use the fields
and type-specific sections below to author knowledge notes; no repository
checkout is required. Validate candidates with staged lint and correct
the reported issues before committing.

## Frontmatter

```yaml
---
id: kn-019b5678-0000-7000-8000-000000000000
type: concept
title: Example Concept
aliases:
  - Alternative Name
summary: One or two sentences a reader can act on.
source_refs:
  - src-019b1234-0000-7000-8000-000000000000
related:
  - kn-019b1234-0000-7000-8000-000000000000
tags:
  - AI
created_at: 2026-12-11
updated_at: 2026-12-11
status: published
---
```

| Field | Required | Rule |
|---|---|---|
| `id` | yes | Use the allocated ID for a new note or the published ID for an update |
| `type` | yes | `concept`, `method`, `topic`, `question` |
| `title` | yes | The name of the thing, not a sentence |
| `aliases` | no | Other spellings, abbreviations, synonyms |
| `summary` | yes | One or two sentences, no markup |
| `source_refs` | yes | At least one `src-` id |
| `related` | no | `kn-` ids that must already exist |
| `tags` | no | Reuse existing tags before inventing new ones |
| `created_at` / `updated_at` | yes | `YYYY-MM-DD`; keep `created_at` on updates |
| `status` | yes | `published` for a normal ingest |

## Types

### `concept` — `wiki/concepts/`

Definition, mechanism, distinguishing features.

```markdown
# Definition

What it is, in two or three sentences.

# Mechanism

How it works.

# Characteristics

- Property that separates it from neighbours

# Related

- [[kn-...]] — why it is related
```

### `method` — `wiki/methods/`

Goal, inputs and outputs, procedure, limits.

```markdown
# Goal

What the method achieves and when it is used.

# Inputs and Outputs

- Input: ...
- Output: ...

# Procedure

1. Step
2. Step

# Limitations

- Where it breaks or costs too much
```

### `topic` — `wiki/topics/`

Research direction: scope, core questions, related methods.

```markdown
# Scope

What the area covers.

# Core Questions

- Open question

# Related Methods

- [[kn-...]]
```

### `question` — `wiki/questions/`

An unresolved problem: statement, current understanding, gap.

```markdown
# Question

The question, stated so it could be answered.

# Current Understanding

What is known, with source-backed claims.

# Knowledge Gap

What is missing and why it matters.
```

## Merging

On `action: update`, the candidate must contain the whole note, not a diff.
Keep every existing fact, section and reference that is still true, add the new
material, and append the new `source_refs`. Update `updated_at`, never
`created_at`. If the new document contradicts the note, keep both claims, name
the conflict in the body, and do not silently overwrite.
