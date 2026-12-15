/**
 * Composition root. This is the only place that knows which concrete adapter
 * implements which port, for a vault this process owns and may write to.
 */
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MarkdownVault } from "../adapters/markdown/markdown-vault.ts";
import { StagingWorkspace } from "../adapters/markdown/staging-workspace.ts";
import { ManifestJson } from "../adapters/manifest/manifest-json.ts";
import { IngestLedgerJson } from "../adapters/manifest/ingest-ledger-json.ts";
import { JsonTransactionJournal } from "../adapters/transaction/json-transaction-journal.ts";
import { QmdIndexer } from "../adapters/qmd/qmd-indexer.ts";
import { QmdRetriever } from "../adapters/qmd/qmd-retriever.ts";
import { WikiRetriever } from "../adapters/retrieval/wiki-retriever.ts";
import { RrfFusion } from "../adapters/retrieval/rrf-fusion.ts";
import { loadSchemas } from "../adapters/validation/schema-validator.ts";
import { IndexService } from "../application/index-service.ts";
import { IngestService } from "../application/ingest-service.ts";
import { LintService } from "../application/lint-service.ts";
import { ContextBuilder } from "../application/context-builder.ts";
import { publishedVault } from "../application/read-published.ts";
import { QueryService } from "../application/query-service.ts";
import { RetrievalService } from "../application/retrieval-service.ts";
import type { RetrieverRegistration } from "../application/retrieval-service.ts";
import { VaultEntityResolver } from "../adapters/markdown/vault-entity-resolver.ts";
import type { FederatedQueryService } from "../application/federated-query-service.ts";
import { QueryCache } from "./query-cache.ts";
import { loadConfig, type WikiConfig } from "./config.ts";
import { resolveLibraries, resolveVaultRoot } from "./libraries.ts";
import type { IngestState, IngestWorkspace } from "../ports/ingest-workspace.ts";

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

/** Where a run's staging workspace lives, from the vault's own config. */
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
  const indexer = new QmdIndexer(join(root, config.index.database));
  const stagingRoot = workspaceDir(root, config);

  const published = publishedVault(vault);
  const indexService = new IndexService(indexer, publishedVault(vault));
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
      retriever: new QmdRetriever(indexer, published, bm25?.top_k ?? 20, "local"),
      topK: bm25?.top_k ?? 20,
      enabled: true,
    });
  }
  const wiki = config.retrieval.retrievers.wiki;
  if (wiki?.enabled !== false) {
    registrations.push({
      retriever: new WikiRetriever(published, { defaultTopK: wiki?.top_k ?? 20, library: "local" }),
      topK: wiki?.top_k ?? 20,
      enabled: true,
    });
  }

  const fusion = new RrfFusion(config.retrieval.fusion.rrf_k);
  const retrieval = new RetrievalService(registrations, fusion, {
    fusedTopK: config.retrieval.fused_top_k,
  });
  const queryService = new QueryService(
    retrieval,
    new ContextBuilder(new VaultEntityResolver("local", published)),
  );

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
 * The federation numbers live in a leaf module so the read-only MCP server can
 * use them without importing this file, which owns writers. Re-exported here
 * because a bench and this file both read them by this path.
 */
export { DEFAULT_DUPLICATE_POLICY, DEFAULT_LIBRARY_FUSION } from "./federation-defaults.ts";

/**
 * One service container per project directory, created on first use so loading
 * the extension never touches the vault.
 *
 * It holds two kinds of container. `get` is the full one a project owns and may
 * write to. `federation` builds read-only containers, one per library, cached by
 * root so a session opens each index once.
 */
export class ServiceCache {
  private readonly byRoot = new Map<string, Promise<WikiServices>>();
  private readonly queries = new QueryCache();
  private readonly configDirName: string;

  constructor(options: { configDirName?: string } = {}) {
    this.configDirName = options.configDirName ?? ".pi";
  }

  get(ctx: Pick<ExtensionContext, "cwd">, root?: string): Promise<WikiServices> {
    const key = resolveVaultRoot(ctx.cwd, root);
    let entry = this.byRoot.get(key);
    if (!entry) {
      entry = createServices({ cwd: ctx.cwd, root });
      this.byRoot.set(key, entry);
      entry.catch(() => {
        if (this.byRoot.get(key) === entry) this.byRoot.delete(key);
      });
    }
    return entry;
  }

  async federation(
    ctx: Pick<ExtensionContext, "cwd" | "isProjectTrusted">,
  ): Promise<FederatedQueryService> {
    const libraries = await resolveLibraries(ctx.cwd, {
      configDirName: this.configDirName,
      trusted: ctx.isProjectTrusted(),
    });
    return (await this.queries.open(libraries)).query;
  }

  closeAll(): void {
    for (const entry of this.byRoot.values()) {
      entry.then((services) => services.close()).catch(() => undefined);
    }
    this.byRoot.clear();
    this.queries.closeAll();
  }
}
