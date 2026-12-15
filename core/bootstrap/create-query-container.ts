/** Read published Markdown only. The SDK may use SQLite cache and journal files. */
import { join } from "node:path";
import { MarkdownVault } from "../adapters/markdown/markdown-vault.ts";
import { QmdRetriever, VectorRetriever } from "../adapters/qmd/qmd-retriever.ts";
import { inspectIndex } from "../adapters/qmd/qmd-database.ts";
import { RrfFusion } from "../adapters/retrieval/rrf-fusion.ts";
import { WikiRetriever } from "../adapters/retrieval/wiki-retriever.ts";
import { RetrievalService, type RetrieverRegistration } from "../application/retrieval-service.ts";
import { publishedVault } from "../application/read-published.ts";
import type { VaultReader } from "../ports/vault-repository.ts";
import type { LibraryRef } from "../domain/library.ts";
import { loadConfig, type WikiConfig } from "./config.ts";

export interface QueryContainer {
  ref: LibraryRef;
  vault: VaultReader;
  indexStatus: "ready" | "missing" | "unusable";
  indexMessage?: string;
  retrieval: RetrievalService;
  fusedTopK: number;
  close(): void;
}

export async function createQueryContainer(ref: LibraryRef): Promise<QueryContainer> {
  const config = await loadConfig(ref.root);
  const vault = publishedVault(new MarkdownVault(ref.root));
  const opened = inspectIndex(join(ref.root, config.index.database), ref.root);
  const retrieval = createRetrieval(config, ref.root, ref.id, vault, opened.status === "ready");
  return {
    ref,
    vault,
    indexStatus: opened.status,
    ...(opened.status === "ready" ? {} : { indexMessage: opened.message }),
    retrieval,
    fusedTopK: config.retrieval.fused_top_k,
    close() {},
  };
}

export function createRetrieval(
  config: WikiConfig, root: string, library: string, vault: VaultReader, indexed = true,
): RetrievalService {
  const dbPath = join(root, config.index.database);
  const registrations: RetrieverRegistration[] = [];
  const bm25 = config.retrieval.retrievers.bm25;
  if (bm25?.enabled !== false && indexed) {
    registrations.push({
      retriever: new QmdRetriever(dbPath, vault, root, bm25?.top_k ?? 20, library),
      topK: bm25?.top_k ?? 20,
      enabled: true,
    });
  }
  const wiki = config.retrieval.retrievers.wiki;
  if (wiki?.enabled !== false) {
    registrations.push({
      retriever: new WikiRetriever(vault, { defaultTopK: wiki?.top_k ?? 20, library }),
      topK: wiki?.top_k ?? 20,
      enabled: true,
    });
  }

  const vector = config.retrieval.retrievers.vector;
  if (indexed && vector.mode !== "off") {
    registrations.push({
      retriever: new VectorRetriever(dbPath, vault, vector, root, library),
      topK: vector.top_k,
      enabled: true,
    });
  }
  return new RetrievalService(registrations, new RrfFusion(config.retrieval.fusion.rrf_k), {
    fusedTopK: config.retrieval.fused_top_k,
  });
}
