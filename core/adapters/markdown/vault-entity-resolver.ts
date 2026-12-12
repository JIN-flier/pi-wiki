/**
 * Resolve hits against one vault.
 *
 * One `snapshot()` per `resolve()` call: it is the expensive step, and a query
 * asks for one library at a time. Relation ids are resolved to titles here so
 * the context builder can render a note without knowing about vault structure.
 */
import type { RetrievalHit } from "../../domain/retrieval.ts";
import type { EntityResolution, EntityResolver, ResolvedEntity } from "../../ports/entity-resolver.ts";
import type { VaultRepository } from "../../ports/vault-repository.ts";

export class VaultEntityResolver implements EntityResolver {
  private readonly library: string;
  private readonly vault: VaultRepository;

  constructor(library: string, vault: VaultRepository) {
    this.library = library;
    this.vault = vault;
  }

  async resolve(hits: RetrievalHit[]): Promise<EntityResolution> {
    const snapshot = await this.vault.snapshot();
    const knowledge = new Map(snapshot.knowledge.map((note) => [note.id, note]));
    const sources = new Map(snapshot.sources.map((source) => [source.id, source]));
    const resolved: ResolvedEntity[] = [];
    const missing: RetrievalHit[] = [];

    for (const hit of hits) {
      if (hit.entityType === "knowledge") {
        const note = knowledge.get(hit.id);
        if (!note) {
          missing.push(hit);
          continue;
        }
        resolved.push({
          library: this.library,
          entityType: "knowledge",
          id: note.id,
          path: note.path,
          title: note.frontmatter.title,
          type: note.frontmatter.type,
          body: note.body,
          summary: note.frontmatter.summary,
          related: (note.frontmatter.related ?? []).map((id) => {
            const target = knowledge.get(id);
            return target ? { id, title: target.frontmatter.title } : { id };
          }),
          sourceRefs: note.frontmatter.source_refs ?? [],
        });
        continue;
      }
      const source = sources.get(hit.id);
      if (!source) {
        missing.push(hit);
        continue;
      }
      resolved.push({
        library: this.library,
        entityType: "source",
        id: source.id,
        path: source.path,
        title: source.frontmatter.title,
        body: source.body,
        related: [],
        sourceRefs: [],
        authors: source.frontmatter.authors,
        publishedAt: source.frontmatter.published_at,
        ingestedAt: source.frontmatter.ingested_at,
        originalPath: source.originalPath,
      });
    }

    return { resolved, missing };
  }
}
