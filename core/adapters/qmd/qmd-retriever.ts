/**
 * BM25 retriever: the keyword arm of hybrid search.
 * It never merges lists and never builds context; it only recalls ranked ids.
 */
import type { RetrievalHit, RetrievalOptions } from "../../domain/retrieval.ts";
import type { VaultReader } from "../../ports/vault-repository.ts";
import type { Retriever } from "../../ports/retriever.ts";
import type { QmdStore, SearchRow } from "./qmd-indexer.ts";

export class QmdRetriever implements Retriever {
  readonly name = "bm25";

  private readonly store: Pick<QmdStore, "search">;
  private readonly vault: VaultReader;
  private readonly defaultTopK: number;
  private readonly library: string;

  constructor(store: Pick<QmdStore, "search">, vault: VaultReader, defaultTopK = 20, library = "local") {
    this.store = store;
    this.vault = vault;
    this.defaultTopK = defaultTopK;
    this.library = library;
  }

  async search(query: string, options: RetrievalOptions = {}): Promise<RetrievalHit[]> {
    const rows = this.store.search(query, options.topK ?? this.defaultTopK);
    if (rows.length === 0) return [];
    // Markdown can change before a stale index is rebuilt.
    const { sources, knowledge } = await this.vault.snapshot();
    const paths = new Map([...sources, ...knowledge].map((entry) => [entry.id, entry.path]));
    return rows
      .filter((row) => paths.get(row.id) === row.path)
      .map((row, index) => toHit(row, index, this.name, this.library));
  }
}

function toHit(row: SearchRow, index: number, retrieverName: string, library: string): RetrievalHit {
  return {
    library,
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
