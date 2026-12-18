/**
 * Read-only container for one labelled vault.
 *
 * It holds nothing that can write published content, staging, manifest,
 * ledger, journal or the index. Search may open the SQLite index through the
 * SDK (which can touch SQLite cache/journal files), but cannot create, rebuild
 * or repair it, and reads never trigger transaction recovery.
 */
import { join } from "node:path";
import { MarkdownVault } from "../adapters/markdown/markdown-vault.ts";
import { ManifestJson } from "../adapters/manifest/manifest-json.ts";
import { inspectIndex } from "../adapters/qmd/qmd-database.ts";
import { loadSchemas } from "../adapters/validation/schema-validator.ts";
import { LintService } from "../application/lint-service.ts";
import { publishedVault } from "../application/read-published.ts";
import { RetrievalService } from "../application/retrieval-service.ts";
import type { VaultReader } from "../ports/vault-repository.ts";
import { loadConfig, type WikiConfig } from "./config.ts";
import { createRetrieval } from "./create-query-container.ts";

export interface ReadContainer {
  label: string;
  root: string;
  config: WikiConfig;
  /** Published-only reader: drafts never leak through read/search. */
  vault: VaultReader;
  readNavigation(path: string): Promise<string | null>;
  indexStatus: "ready" | "missing" | "unusable";
  indexMessage?: string;
  retrieval: RetrievalService;
  lintService: LintService;
  fusedTopK: number;
  close(): void;
}

export async function createReadContainer(label: string, root: string): Promise<ReadContainer> {
  const config = await loadConfig(root);
  const rawVault = new MarkdownVault(root);
  const published = publishedVault(rawVault);
  const opened = inspectIndex(join(root, config.index.database), root);
  const retrieval = createRetrieval(config, root, label, published, opened.status === "ready");
  const schemas = await loadSchemas();
  const lintService = new LintService(rawVault, new ManifestJson(root), schemas, async () => null);
  return {
    label,
    root,
    config,
    vault: published,
    readNavigation: (path) => rawVault.readNavigation(path),
    indexStatus: opened.status,
    ...(opened.status === "ready" ? {} : { indexMessage: opened.message }),
    retrieval,
    lintService,
    fusedTopK: config.retrieval.fused_top_k,
    close() {},
  };
}
