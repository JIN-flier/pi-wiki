/**
 * BM25 retriever: the keyword arm of hybrid search.
 * It never merges lists and never builds context; it only recalls ranked ids.
 */
import type { RetrievalHit, RetrievalOptions } from "../../domain/retrieval.ts";
import type { Retriever } from "../../ports/retriever.ts";
import type { QmdStore, SearchRow } from "./qmd-indexer.ts";

export class QmdRetriever implements Retriever {
  readonly name = "bm25";

  private readonly store: QmdStore;
  private readonly defaultTopK: number;

  constructor(store: QmdStore, defaultTopK = 20) {
    this.store = store;
    this.defaultTopK = defaultTopK;
  }

  async search(query: string, options: RetrievalOptions = {}): Promise<RetrievalHit[]> {
    const rows = this.store.search(query, options.topK ?? this.defaultTopK);
    return rows.map((row, index) => toHit(row, index, this.name));
  }
}

function toHit(row: SearchRow, index: number, retrieverName: string): RetrievalHit {
  return {
    id: row.id,
    entityType: row.entityType,
    rank: index + 1,
    score: row.score,
    snippet: snippetFor(row),
    retrievedBy: [retrieverName],
    metadata: { path: row.path, title: row.title },
  };
}

function snippetFor(row: SearchRow): string {
  const text = row.summary.trim() || row.body.replace(/\s+/g, " ").trim();
  return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}
