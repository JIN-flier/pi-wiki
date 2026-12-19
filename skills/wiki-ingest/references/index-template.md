# index.md and maps

`index.md` is the vault entry point. Maps are navigational pages under `maps/`.
Neither holds knowledge of its own: they link to notes by id.

## Format and validation

- Map and index documents are plain Markdown. They need no YAML frontmatter,
  entity `id`, `type` or `source_refs`.
- Stage a map with `kind: map` and pass its name as `target`, for example `AI`.
- Stage the index with `kind: index`; its target is fixed at `index.md`.
- Use `action: update` when changing an already published file, including the
  `index.md` created by init.
- Link to sources and knowledge notes by ID, and to maps by path. Links may
  point at targets staged in this run or already published.
- Map and index documents have no separate entity frontmatter schema; staged
  lint parses the document and checks its links. The headings and grouping in
  the examples below are authoring conventions.

## index.md

```markdown
# Knowledge Base

## Maps

- [[maps/AI]] — machine learning and AI notes
- [[maps/EEG]] — EEG and signal processing

## Recent Sources

- [[src-019b1234-0000-7000-8000-000000000000]] — Example Research Paper

## Browse

- [[kn-019b5678-0000-7000-8000-000000000000]] — Example Concept
```

Rules:

- Keep the three sections. Add a note to the section it belongs to.
- Link with an id when the target is a source or knowledge note, and with a path
  for a map or another Markdown file.
- Never delete an entry that still resolves. Never list a note that does not
  exist: lint fails on a dangling wikilink.

## maps/\<Topic\>.md

```markdown
# AI

## Foundations

- [[kn-...]] — one line on why it belongs here

## Methods

- [[kn-...]]

## Open Questions

- [[kn-...]]
```

Rules:

- Map file name is the topic, `maps/AI.md`, and the heading repeats it.
- Group notes under headings rather than one flat list.
- Update an existing map when the note fits it. Create a map only when at least
  three published notes share a topic that no map covers.
