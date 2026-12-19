/** Read published Markdown only. The SDK may use SQLite cache and journal files. */
import { join } from "node:path";
import { MarkdownVault } from "../adapters/markdown/markdown-vault.ts";
import { QmdRetriever, VectorRetriever } from "../adapters/qmd/qmd-retriever.ts";
import { inspectIndex, type IndexInspection } from "../adapters/qmd/qmd-database.ts";
import { RrfFusion } from "../adapters/retrieval/rrf-fusion.ts";
import { WikiRetriever } from "../adapters/retrieval/wiki-retriever.ts";
import type { QueryableLibrary } from "../application/federated-query-service.ts";
import { RetrievalService, type RetrieverRegistration } from "../application/retrieval-service.ts";
import { publishedVault } from "../application/read-published.ts";
import type { VaultReader } from "../ports/vault-repository.ts";
import type { LibraryRef } from "../domain/library.ts";
import { loadConfig, type WikiConfig } from "./config.ts";

export interface QueryContainer extends QueryableLibrary {
  fusedTopK: number;
}

export async function openQueryVault(root: string) {
  const config = await loadConfig(root);
  const rawVault = new MarkdownVault(root);
  const published = publishedVault(rawVault);
  const opened = inspectIndex(join(root, config.index.database), root);
  return { config, rawVault, published, opened };
}

/** Standalone readers (e.g. the benchmark) can observe edits between requests. */
export async function createQueryContainer(ref: LibraryRef): Promise<QueryContainer> {
  const { config, published, opened } = await openQueryVault(ref.root);
  return buildQueryContainer(ref, config, published, opened);
}

export function buildQueryContainer(ref: LibraryRef, config: WikiConfig, vault: VaultReader, opened: IndexInspection): QueryContainer {
  const retrieval = createRetrieval(config, ref.root, ref.id, vault, opened.status === "ready");
  return {
    ref,
    vault,
    indexStatus: opened.status,
    ...(opened.status === "ready" ? {} : { indexMessage: opened.message }),
    retrieval,
    fusedTopK: config.retrieval.fused_top_k,
  };
}

function createRetrieval(
  config: WikiConfig, root: string, library: string, vault: VaultReader, indexed: boolean,
): RetrievalService {
  const dbPath = join(root, config.index.database);
  const registrations: RetrieverRegistration[] = [];
  const bm25 = config.retrieval.retrievers.bm25;
  if (bm25.enabled && indexed) {
    registrations.push({
      retriever: new QmdRetriever(dbPath, vault, root, bm25.top_k, library),
      topK: bm25.top_k,
    });
  }
  const wiki = config.retrieval.retrievers.wiki;
  if (wiki.enabled) {
    registrations.push({
      retriever: new WikiRetriever(vault, { defaultTopK: wiki.top_k, library }),
      topK: wiki.top_k,
    });
  }

  const vector = config.retrieval.retrievers.vector;
  if (indexed && vector.mode !== "off") {
    registrations.push({
      retriever: new VectorRetriever(dbPath, vault, vector, root, library),
      topK: vector.top_k,
    });
  }
  return new RetrievalService(registrations, new RrfFusion(config.retrieval.fusion.rrf_k), {
    fusedTopK: config.retrieval.fused_top_k,
  });
}
