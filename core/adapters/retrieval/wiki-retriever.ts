/**
 * Wiki retriever: the structure arm of hybrid search.
 *
 * It seeds on title/alias/tag matches, then walks `related` and `source_refs`
 * in both directions. Depth and node count are capped so a hub note cannot pull
 * the whole vault into one answer.
 */
import type { RetrievalHit, RetrievalOptions } from "../../domain/retrieval.ts";
import type { KnowledgeEntity } from "../../domain/knowledge.ts";
import type { SourceEntity } from "../../domain/source.ts";
import type { Retriever } from "../../ports/retriever.ts";
import type { VaultRepository } from "../../ports/vault-repository.ts";

export interface WikiRetrieverOptions {
  defaultTopK?: number;
  /** Library this vault belongs to; stamped on every hit. */
  library?: string;
  /** How many relation hops to follow from a seed note. */
  maxDepth?: number;
  /** Hard cap on entities returned, whatever the topK. */
  maxNodes?: number;
}

export class WikiRetriever implements Retriever {
  readonly name = "wiki";

  private readonly vault: VaultRepository;
  private readonly options: WikiRetrieverOptions;

  constructor(vault: VaultRepository, options: WikiRetrieverOptions = {}) {
    this.vault = vault;
    this.options = options;
  }

  async search(query: string, options: RetrievalOptions = {}): Promise<RetrievalHit[]> {
    const snapshot = await this.vault.snapshot();
    const tokens = tokenize(query);
    if (tokens.length === 0) return [];

    const library = this.options.library ?? "local";
    const topK = options.topK ?? this.options.defaultTopK ?? 20;
    const maxDepth = this.options.maxDepth ?? 2;
    const maxNodes = Math.max(topK, Math.min(this.options.maxNodes ?? 60, topK * 3));

    const knowledgeById = new Map(snapshot.knowledge.map((note) => [note.id, note]));
    const sourceById = new Map(snapshot.sources.map((source) => [source.id, source]));
    const incoming = incomingLinks(snapshot.knowledge);

    const seeds = snapshot.knowledge
      .map((note) => ({ note, score: matchScore(note, tokens) }))
      .filter((candidate) => candidate.score > 0)
      .sort((a, b) => b.score - a.score || a.note.id.localeCompare(b.note.id))
      .slice(0, topK);

    const ranked: RetrievalHit[] = [];
    const seen = new Set<string>();
    const push = (hit: RetrievalHit): boolean => {
      const key = `${hit.entityType}:${hit.id}`;
      if (seen.has(key) || ranked.length >= maxNodes) return false;
      seen.add(key);
      ranked.push({ ...hit, rank: ranked.length + 1 });
      return true;
    };

    for (const seed of seeds) {
      push({
        library,
        id: seed.note.id,
        entityType: "knowledge",
        rank: 0,
        score: seed.score,
        snippet: seed.note.frontmatter.summary,
        retrievedBy: [this.name],
        metadata: { path: seed.note.path, title: seed.note.frontmatter.title, hop: 0 },
      });
    }

    // Breadth-first relation walk, one hop per level.
    let frontier = seeds.map((seed) => seed.note);
    for (let depth = 1; depth <= maxDepth; depth += 1) {
      const next: KnowledgeEntity[] = [];
      for (const note of frontier) {
        for (const relatedId of note.frontmatter.related ?? []) {
          const related = knowledgeById.get(relatedId);
          if (related && push(hopHit(related, depth, "related", library))) next.push(related);
        }
        for (const sourceId of note.frontmatter.source_refs ?? []) {
          const source = sourceById.get(sourceId);
          if (source) push(sourceHit(source, depth, "source_refs", library));
        }
        for (const referrerId of incoming.get(note.id) ?? []) {
          const referrer = knowledgeById.get(referrerId);
          if (referrer && push(hopHit(referrer, depth, "backlink", library))) next.push(referrer);
        }
      }
      if (ranked.length >= maxNodes) break;
      frontier = dedupe(next);
      if (frontier.length === 0) break;
    }

    return ranked;
  }
}

function tokenize(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter((token) => token.length > 1);
}

function matchScore(note: KnowledgeEntity, tokens: string[]): number {
  const { title, aliases, tags, summary } = note.frontmatter;
  const haystacks: Array<[string, number]> = [
    [title ?? "", 3],
    [(aliases ?? []).join(" "), 2],
    [(tags ?? []).join(" "), 2],
    [summary ?? "", 1],
  ];
  let score = 0;
  for (const token of tokens) {
    for (const [text, weight] of haystacks) {
      if (text.toLowerCase().includes(token)) score += weight;
    }
  }
  return score;
}

function incomingLinks(notes: KnowledgeEntity[]): Map<string, string[]> {
  const incoming = new Map<string, string[]>();
  for (const note of notes) {
    for (const target of note.frontmatter.related ?? []) {
      const list = incoming.get(target) ?? [];
      list.push(note.id);
      incoming.set(target, list);
    }
  }
  return incoming;
}

function hopHit(
  note: KnowledgeEntity,
  hop: number,
  reason: string,
  library: string,
): RetrievalHit {
  return {
    library,
    id: note.id,
    entityType: "knowledge",
    rank: 0,
    retrievedBy: ["wiki"],
    snippet: note.frontmatter.summary,
    metadata: { path: note.path, title: note.frontmatter.title, hop, reason },
  };
}

function sourceHit(
  source: SourceEntity,
  hop: number,
  reason: string,
  library: string,
): RetrievalHit {
  return {
    library,
    id: source.id,
    entityType: "source",
    rank: 0,
    retrievedBy: ["wiki"],
    snippet: firstBodyText(source.body),
    metadata: { path: source.path, title: source.frontmatter.title, hop, reason },
  };
}

function firstBodyText(body: string): string {
  const text = body
    .split("\n")
    .filter((line) => line.trim() && !line.startsWith("#"))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

function dedupe(notes: KnowledgeEntity[]): KnowledgeEntity[] {
  const byId = new Map(notes.map((note) => [note.id, note]));
  return [...byId.values()];
}
