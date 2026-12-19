import type { KnowledgeEntity } from "./knowledge.ts";
import type { SourceEntity } from "./source.ts";

export interface IndexDocument {
  id: string;
  entityType: "knowledge" | "source";
  path: string;
  title: string;
  tags: string[];
  aliases: string[];
  summary: string;
  body: string;
  updatedAt: string;
}

/** Long body truncated for the index; summaries and full notes stay readable from files. */
const MAX_BODY = 8000;

export function indexDocuments(snapshot: { sources: SourceEntity[]; knowledge: KnowledgeEntity[] }): IndexDocument[] {
  const documents: IndexDocument[] = [];
  for (const source of snapshot.sources) {
    documents.push({
      id: source.id,
      entityType: "source",
      path: source.path,
      title: source.frontmatter.title ?? source.id,
      tags: source.frontmatter.tags ?? [],
      aliases: source.frontmatter.authors ?? [],
      summary: sectionText(source.body, "Summary"),
      body: source.body.slice(0, MAX_BODY),
      updatedAt: source.frontmatter.ingested_at ?? "",
    });
  }
  for (const note of snapshot.knowledge) {
    documents.push({
      id: note.id,
      entityType: "knowledge",
      path: note.path,
      title: note.frontmatter.title ?? note.id,
      tags: note.frontmatter.tags ?? [],
      aliases: note.frontmatter.aliases ?? [],
      summary: note.frontmatter.summary ?? "",
      body: note.body.slice(0, MAX_BODY),
      updatedAt: note.frontmatter.updated_at ?? "",
    });
  }
  return documents;
}

function sectionText(body: string, heading: string): string {
  const pattern = new RegExp(`^#{1,2}\\s*${heading}\\s*$`, "im");
  const match = pattern.exec(body);
  if (!match) return body.slice(0, 400).replace(/\s+/g, " ").trim();
  const rest = body.slice(match.index + match[0].length);
  const next = /^#{1,2}\s+/m.exec(rest);
  const section = next ? rest.slice(0, next.index) : rest;
  return section.replace(/\s+/g, " ").trim().slice(0, 400);
}
