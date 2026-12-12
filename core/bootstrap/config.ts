/**
 * Vault configuration: the shape of `.wiki/config.yaml`, its defaults, and the
 * package paths that bound a vault.
 *
 * It lives alone because two compositions read it now: the full service
 * container that owns a vault, and the read-only container that only queries
 * one. A single reader of the file is what keeps their defaults identical.
 */
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

export interface RetrievalConfigEntry {
  enabled?: boolean;
  top_k?: number;
}

export interface WikiConfig {
  vault: { root: string };
  paths: {
    inbox: string;
    sources: string;
    wiki: string;
    maps: string;
    staging: string;
    transactions: string;
  };
  index: { provider: string; database: string };
  retrieval: {
    retrievers: Record<string, RetrievalConfigEntry>;
    fusion: { strategy: string; rrf_k: number };
    fused_top_k: number;
  };
  ingest: {
    max_lint_retries: number;
    max_attempts: number;
    recover_incomplete_runs: boolean;
    keep_transactions: boolean;
  };
  schema: { version: number };
}

export const DEFAULT_CONFIG: WikiConfig = {
  vault: { root: "." },
  paths: {
    inbox: "inbox",
    sources: "sources",
    wiki: "wiki",
    maps: "maps",
    staging: ".wiki/staging",
    transactions: ".wiki/transactions",
  },
  index: { provider: "qmd", database: ".wiki/index.db" },
  retrieval: {
    retrievers: {
      bm25: { enabled: true, top_k: 20 },
      wiki: { enabled: true, top_k: 20 },
    },
    fusion: { strategy: "rrf", rrf_k: 60 },
    fused_top_k: 10,
  },
  ingest: {
    max_lint_retries: 3,
    max_attempts: 2,
    recover_incomplete_runs: true,
    keep_transactions: false,
  },
  schema: { version: 1 },
};

export const PACKAGE_ROOT = resolve(import.meta.dirname, "..", "..");

/** Vault skeleton shipped with the package. A new knowledge base is a copy of it. */
export const TEMPLATE_ROOT = join(PACKAGE_ROOT, "template");

/**
 * A missing or unreadable config file is a valid state: the defaults describe
 * the vault layout. Only the keys a file actually sets can change anything.
 */
export async function loadConfig(root: string): Promise<WikiConfig> {
  const file = join(root, ".wiki", "config.yaml");
  let parsed: Partial<WikiConfig> = {};
  try {
    parsed = (parseYaml(await readFile(file, "utf8")) ?? {}) as Partial<WikiConfig>;
  } catch {
    // No config file is a valid state: the defaults describe the vault layout.
  }
  return {
    vault: { ...DEFAULT_CONFIG.vault, ...parsed.vault },
    paths: { ...DEFAULT_CONFIG.paths, ...parsed.paths },
    index: { ...DEFAULT_CONFIG.index, ...parsed.index },
    retrieval: {
      retrievers: { ...DEFAULT_CONFIG.retrieval.retrievers, ...parsed.retrieval?.retrievers },
      fusion: { ...DEFAULT_CONFIG.retrieval.fusion, ...parsed.retrieval?.fusion },
      fused_top_k: parsed.retrieval?.fused_top_k ?? DEFAULT_CONFIG.retrieval.fused_top_k,
    },
    ingest: { ...DEFAULT_CONFIG.ingest, ...parsed.ingest },
    schema: { ...DEFAULT_CONFIG.schema, ...parsed.schema },
  };
}
