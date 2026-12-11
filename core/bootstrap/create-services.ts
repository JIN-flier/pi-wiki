/**
 * Composition root. This is the only place that knows which concrete adapter
 * implements which port, and the only place that reads config.yaml.
 */
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MarkdownVault } from "../adapters/markdown/markdown-vault.ts";
import { StagingWorkspace } from "../adapters/markdown/staging-workspace.ts";
import { ManifestJson } from "../adapters/manifest/manifest-json.ts";
import { IngestLedgerJson } from "../adapters/manifest/ingest-ledger-json.ts";
import { JsonTransactionJournal } from "../adapters/transaction/json-transaction-journal.ts";
import { QmdIndexer, QmdStore } from "../adapters/qmd/qmd-indexer.ts";
import { QmdRetriever } from "../adapters/qmd/qmd-retriever.ts";
import { WikiRetriever } from "../adapters/retrieval/wiki-retriever.ts";
import { RrfFusion } from "../adapters/retrieval/rrf-fusion.ts";
import { loadSchemas } from "../adapters/validation/schema-validator.ts";
import { IndexService } from "../application/index-service.ts";
import { IngestService } from "../application/ingest-service.ts";
import { LintService } from "../application/lint-service.ts";
import { ContextBuilder } from "../application/context-builder.ts";
import { QueryService } from "../application/query-service.ts";
import type { RetrieverRegistration } from "../application/query-service.ts";
import type { IngestState, IngestWorkspace } from "../ports/ingest-workspace.ts";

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

export interface WikiServices {
  root: string;
  config: WikiConfig;
  vault: MarkdownVault;
  manifest: ManifestJson;
  journal: JsonTransactionJournal;
  ledger: IngestLedgerJson;
  indexer: QmdIndexer;
  indexService: IndexService;
  lintService: LintService;
  ingestService: IngestService;
  queryService: QueryService;
  openWorkspace(runId: string): Promise<IngestWorkspace | null>;
  listRuns(): Promise<string[]>;
  stagingRoot: string;
  close(): void;
}

const PACKAGE_ROOT = resolve(import.meta.dirname, "..", "..");

/** Vault skeleton shipped with the package. A new knowledge base is a copy of it. */
export const TEMPLATE_ROOT = join(PACKAGE_ROOT, "template");

/**
 * A vault is a directory with `.wiki/config.yaml`.
 * Explicit root wins, then PI_WIKI_ROOT, then the current project. Inside this
 * package there is no vault of its own, so the shipped template is the default.
 */
export function resolveVaultRoot(cwd: string, override?: string): string {
  if (override) return resolve(override);
  const fromEnv = process.env.PI_WIKI_ROOT;
  if (fromEnv) return resolve(fromEnv);
  if (looksLikeVault(cwd)) return resolve(cwd);
  if (isInside(PACKAGE_ROOT, cwd) && looksLikeVault(TEMPLATE_ROOT)) return TEMPLATE_ROOT;
  return resolve(cwd);
}

function looksLikeVault(root: string): boolean {
  return existsSync(join(root, ".wiki", "config.yaml"));
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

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

function workspaceDir(root: string, config: WikiConfig): string {
  return join(root, config.paths.staging);
}

export async function createServices(options: {
  cwd?: string;
  root?: string;
} = {}): Promise<WikiServices> {
  const root = resolveVaultRoot(options.cwd ?? process.cwd(), options.root);
  const config = await loadConfig(root);
  const schemas = await loadSchemas();

  const vault = new MarkdownVault(root);
  const manifest = new ManifestJson(root);
  const journal = new JsonTransactionJournal(root, config.paths.transactions);
  const ledger = new IngestLedgerJson(root);
  const store = new QmdStore(join(root, config.index.database));
  const indexer = new QmdIndexer(store);
  const stagingRoot = workspaceDir(root, config);

  const indexService = new IndexService(indexer, vault);
  const openWorkspace = (runId: string) => StagingWorkspace.open(stagingRoot, runId);
  const createWorkspace = (state: IngestState) => StagingWorkspace.create(stagingRoot, state);
  const listRuns = () => StagingWorkspace.listRuns(stagingRoot);

  const lintService = new LintService(vault, manifest, schemas, openWorkspace);
  const ingestService = new IngestService(
    vault,
    manifest,
    journal,
    ledger,
    indexService,
    lintService,
    openWorkspace,
    createWorkspace,
    listRuns,
    {
      schemaVersion: config.schema.version,
      maxLintRetries: config.ingest.max_lint_retries,
      maxAttempts: config.ingest.max_attempts,
      recoverIncompleteRuns: config.ingest.recover_incomplete_runs,
      keepTransactions: config.ingest.keep_transactions,
    },
  );

  const registrations: RetrieverRegistration[] = [];
  const bm25 = config.retrieval.retrievers.bm25;
  if (bm25?.enabled !== false) {
    registrations.push({
      retriever: new QmdRetriever(store, bm25?.top_k ?? 20),
      topK: bm25?.top_k ?? 20,
      enabled: true,
    });
  }
  const wiki = config.retrieval.retrievers.wiki;
  if (wiki?.enabled !== false) {
    registrations.push({
      retriever: new WikiRetriever(vault, { defaultTopK: wiki?.top_k ?? 20 }),
      topK: wiki?.top_k ?? 20,
      enabled: true,
    });
  }

  const fusion = new RrfFusion(config.retrieval.fusion.rrf_k);
  const queryService = new QueryService(registrations, fusion, new ContextBuilder(vault), {
    fusedTopK: config.retrieval.fused_top_k,
  });

  return {
    root,
    config,
    vault,
    manifest,
    journal,
    ledger,
    indexer,
    indexService,
    lintService,
    ingestService,
    queryService,
    openWorkspace,
    listRuns,
    stagingRoot,
    close: () => indexer.close(),
  };
}

/**
 * One service container per project directory, created on first use so loading
 * the extension never touches the vault.
 */
export class ServiceCache {
  private readonly byRoot = new Map<string, Promise<WikiServices>>();

  get(ctx: Pick<ExtensionContext, "cwd">, root?: string): Promise<WikiServices> {
    const key = resolveVaultRoot(ctx.cwd, root);
    let entry = this.byRoot.get(key);
    if (!entry) {
      entry = createServices({ cwd: ctx.cwd, root });
      this.byRoot.set(key, entry);
    }
    return entry;
  }

  closeAll(): void {
    for (const entry of this.byRoot.values()) {
      entry.then((services) => services.close()).catch(() => undefined);
    }
    this.byRoot.clear();
  }
}
