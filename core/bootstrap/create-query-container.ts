/**
 * Read-only composition for one library.
 *
 * Everything a query needs and nothing that can write: no manifest, no journal,
 * no ledger, no staging, no lint, no ingest, no `QmdIndexer`, no `mkdir`. A
 * linked vault's files can not change because this container holds no code that
 * changes them, whatever the caller does with it.
 */
import { join } from "node:path";
import { MarkdownVault } from "../adapters/markdown/markdown-vault.ts";
import { QmdRetriever } from "../adapters/qmd/qmd-retriever.ts";
import { QmdStore, type IndexOpen } from "../adapters/qmd/qmd-indexer.ts";
import { RrfFusion } from "../adapters/retrieval/rrf-fusion.ts";
import { WikiRetriever } from "../adapters/retrieval/wiki-retriever.ts";
import { RetrievalService, type RetrieverRegistration } from "../application/retrieval-service.ts";
import { publishedVault } from "../application/read-published.ts";
import type { VaultReader } from "../ports/vault-repository.ts";
import type { LibraryRef } from "../domain/library.ts";
import { loadConfig } from "./config.ts";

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
  const opened: IndexOpen = QmdStore.openExisting(join(ref.root, config.index.database));
  const store = opened.status === "ready" ? opened.store : null;

  const registrations: RetrieverRegistration[] = [];
  const bm25 = config.retrieval.retrievers.bm25;
  if (bm25?.enabled !== false && store) {
    registrations.push({
      retriever: new QmdRetriever(store, vault, bm25?.top_k ?? 20, ref.id),
      topK: bm25?.top_k ?? 20,
      enabled: true,
    });
  }
  const wiki = config.retrieval.retrievers.wiki;
  if (wiki?.enabled !== false) {
    registrations.push({
      retriever: new WikiRetriever(vault, { defaultTopK: wiki?.top_k ?? 20, library: ref.id }),
      topK: wiki?.top_k ?? 20,
      enabled: true,
    });
  }

  const retrieval = new RetrievalService(registrations, new RrfFusion(config.retrieval.fusion.rrf_k), {
    fusedTopK: config.retrieval.fused_top_k,
  });

  return {
    ref,
    vault,
    indexStatus: opened.status,
    ...(opened.status === "ready" ? {} : { indexMessage: opened.message }),
    retrieval,
    fusedTopK: config.retrieval.fused_top_k,
    close: () => store?.close(),
  };
}
