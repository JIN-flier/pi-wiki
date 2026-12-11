# index.md and maps

`index.md` is the vault entry point. Maps are navigational pages under `maps/`.
Neither holds knowledge of its own: they link to notes by id.

## index.md

```markdown
# Knowledge Base

## Maps

- [[maps/AI]] — machine learning and AI notes
- [[maps/EEG]] — EEG and signal processing

## Recent Sources

- [[src-019b1234-0000-7000-8000-000000000000]] — Example Research Paper

## Browse

- [[wiki/concepts/kn-019b5678-0000-7000-8000-000000000000]] — Example Concept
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
- A map is optional. A note without a map is fine; a note without `source_refs`
  is not.
