/**
 * Search index lifecycle. Markdown stays authoritative: every call re-reads the
 * vault, so the index can never hold a document the vault does not.
 */
import type { Indexer, IndexStatus } from "../ports/indexer.ts";
import type { VaultRepository } from "../ports/vault-repository.ts";
import type { IndexDocument } from "../ports/indexer.ts";

/** Long body truncated for the index; summaries and full notes stay readable from files. */
const MAX_BODY = 8000;

export class IndexService {
  private readonly indexer: Indexer;
  private readonly vault: VaultRepository;

  constructor(indexer: Indexer, vault: VaultRepository) {
    this.indexer = indexer;
    this.vault = vault;
  }

  async sync(): Promise<IndexStatus> {
    return this.indexer.sync(await this.collect());
  }

  async rebuild(): Promise<IndexStatus> {
    return this.indexer.rebuild(await this.collect());
  }

  async collect(): Promise<IndexDocument[]> {
    const snapshot = await this.vault.snapshot();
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
