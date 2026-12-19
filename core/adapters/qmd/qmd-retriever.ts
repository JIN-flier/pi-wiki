import { basename } from "node:path";
import type { IndexDocument } from "../../domain/index-documents.ts";
import { DEFAULT_RETRIEVER_TOP_K, type RetrievalHit, type RetrievalOptions } from "../../domain/retrieval.ts";
import type { Retriever } from "../../ports/retriever.ts";
import type { VaultReader } from "../../ports/vault-repository.ts";
import { queryTerms } from "../retrieval/text-analyzer.ts";
import { withModel, type VectorConfig } from "./model.ts";
import { projectedDocuments } from "./projection.ts";
import { withIndex } from "./qmd-database.ts";

function hit(doc: IndexDocument, score: number, rank: number, library: string, retriever: string): RetrievalHit {
  const text = doc.summary.trim() || doc.body.replace(/\s+/g, " ").trim();
  return {
    library, id: doc.id, entityType: doc.entityType, rank, score,
    snippet: text.length > 240 ? text.slice(0, 237) + "..." : text,
    retrievedBy: [retriever],
    metadata: { path: doc.path, title: doc.title },
  };
}

export class QmdRetriever implements Retriever {
  readonly name = "bm25";
  private readonly dbPath: string;
  private readonly vault: VaultReader;
  private readonly defaultTopK: number;
  private readonly library: string;
  private readonly root: string;

  constructor(dbPath: string, vault: VaultReader, root: string, defaultTopK = DEFAULT_RETRIEVER_TOP_K, library = "local") {
    this.dbPath = dbPath;
    this.vault = vault;
    this.root = root;
    this.defaultTopK = defaultTopK;
    this.library = library;
  }

  async search(query: string, options: RetrievalOptions = {}): Promise<RetrievalHit[]> {
    const terms = queryTerms(query);
    if (!terms.length) return [];
    const limit = options.topK ?? this.defaultTopK;
    const documents = projectedDocuments(await this.vault.snapshot());
    if (limit < 1) return [];
    return withIndex(this.dbPath, this.root, undefined, async store => {
      // QMD joins words with AND. Search each literal and count its best
      // matching chunk once per note, even when chunks overlap.
      const scores = new Map<IndexDocument, number>();
      for (const term of terms) {
        const best = new Map<IndexDocument, number>();
        let window = limit;
        while (true) {
          const rows = await store.searchLex(`"${term}"`, { limit: window, collection: "published" });
          for (const row of rows) {
            const doc = documents.get(basename(row.displayPath));
            if (doc && !best.has(doc)) best.set(doc, row.score);
            if (best.size === limit) break;
          }
          if (best.size === limit || rows.length < window || window >= documents.size) break;
          window = Math.min(window * 2, documents.size);
        }
        for (const [doc, score] of best) {
          scores.set(doc, (scores.get(doc) ?? 0) + 1 + score / terms.length);
        }
      }
      return [...scores].sort(([a, x], [b, y]) => y - x || a.id.localeCompare(b.id))
        .slice(0, limit).map(([doc, score], i) => hit(doc, score, i + 1, this.library, this.name));
    });
  }
}

export class VectorRetriever implements Retriever {
  readonly name = "vector";
  private readonly dbPath: string;
  private readonly vault: VaultReader;
  private readonly vector: VectorConfig;
  private readonly root: string;
  private readonly library: string;

  constructor(dbPath: string, vault: VaultReader, vector: VectorConfig, root: string, library = "local") {
    this.dbPath = dbPath;
    this.vault = vault;
    this.vector = vector;
    this.root = root;
    this.library = library;
  }

  async search(query: string, options: RetrievalOptions = {}): Promise<RetrievalHit[]> {
    if (this.vector.mode === "off" || !query.trim()) return [];
    const limit = options.topK ?? this.vector.top_k;
    const signal = AbortSignal.timeout(this.vector.timeout_ms);
    const search = withModel(this.vector, this.root, model =>
      withIndex(this.dbPath, this.root, model, async store => {
        signal.throwIfAborted();
        const rows = await store.searchVector(query, { limit, signal, collection: "published" });
        signal.throwIfAborted();
        return rows;
      }), signal);
    // Native model loading can outlive cancellation. Keep the lease until close.
    const candidates = await Promise.race([
      search,
      new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    ]);
    const documents = projectedDocuments(await this.vault.snapshot());
    const hits = new Map<string, RetrievalHit>();
    for (const row of candidates) {
      const doc = documents.get(basename(row.displayPath));
      if (doc && !hits.has(doc.id)) hits.set(doc.id, hit(doc, row.score, hits.size + 1, this.library, this.name));
    }
    return [...hits.values()];
  }
}
