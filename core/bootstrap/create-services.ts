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
import { RetrievalService } from "../application/retrieval-service.ts";
import type { RetrieverRegistration } from "../application/retrieval-service.ts";
import { VaultEntityResolver } from "../adapters/markdown/vault-entity-resolver.ts";
import { loadConfig, type WikiConfig } from "./config.ts";
import { resolveVaultRoot } from "./libraries.ts";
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
  const retrieval = new RetrievalService(registrations, fusion, {
    library: "local",
    fusedTopK: config.retrieval.fused_top_k,
  });
  const queryService = new QueryService(
    retrieval,
    new ContextBuilder(new VaultEntityResolver("local", vault)),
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
