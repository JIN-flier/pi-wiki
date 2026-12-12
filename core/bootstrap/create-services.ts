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
import { FederatedQueryService } from "../application/federated-query-service.ts";
import { createLibraryFusion } from "../adapters/retrieval/library-fusion.ts";
import { FederatedEntityResolver } from "../adapters/markdown/federated-entity-resolver.ts";
import type { DuplicatePolicy, LibraryFusionName } from "../ports/library-fusion.ts";
import type { LibraryRef } from "../domain/library.ts";
import { loadConfig, type WikiConfig } from "./config.ts";
import { resolveLibraries, resolveVaultRoot } from "./libraries.ts";
import { createQueryContainer, type QueryContainer } from "./create-query-container.ts";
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
  const store = QmdStore.create(join(root, config.index.database));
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
      retriever: new QmdRetriever(store, bm25?.top_k ?? 20, "local"),
      topK: bm25?.top_k ?? 20,
      enabled: true,
    });
  }
  const wiki = config.retrieval.retrievers.wiki;
  if (wiki?.enabled !== false) {
    registrations.push({
      retriever: new WikiRetriever(vault, { defaultTopK: wiki?.top_k ?? 20, library: "local" }),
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
 * Fusion used when a project links other vaults. Exported so a bench can override it.
 *
 * Measured on three vaults (24/10/3 notes): `global-rrf` beats
 * `normalized-score` by 3% of owner top-3 coverage. A third strategy that
 * reserved slots per library first landed within run-to-run noise of
 * `global-rrf` because RRF already interleaves by rank, so it was dropped
 * instead of shipped; the bench (`scripts/lab/multi-vault-bench.ts`) still
 * measures the two survivors.
 */
export const DEFAULT_LIBRARY_FUSION: LibraryFusionName = "global-rrf";
/**
 * Duplicate rule used when a project links other vaults.
 *
 * `merge-title` saved 0.4 slots and 8% of context but cost 3% of owner top-3
 * coverage, so the shipped default keeps both copies and their provenance.
 */
export const DEFAULT_DUPLICATE_POLICY: DuplicatePolicy = "keep-all";

/**
 * Body-character ceiling for a federated answer. A project-only query keeps no
 * ceiling, so linking a vault can only add an upper bound, never change the
 * single-vault prompt.
 */
const FEDERATED_TOTAL_CHARS = 24_000;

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
  private readonly byLibrary = new Map<string, Promise<QueryContainer>>();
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
    }
    return entry;
  }

  /**
   * A query service over every library this project can read.
   *
   * Libraries are re-resolved on every call because the config file can change
   * mid-session; the containers behind them are not, because opening an index
   * is the expensive part and a query must not pay it twice.
   */
  async federation(
    ctx: Pick<ExtensionContext, "cwd" | "isProjectTrusted">,
  ): Promise<FederatedQueryService> {
    const libraries = await resolveLibraries(ctx.cwd, {
      configDirName: this.configDirName,
      trusted: ctx.isProjectTrusted(),
    });
    const refs: LibraryRef[] = [...(libraries.local ? [libraries.local] : []), ...libraries.linked];
    const containers = await Promise.all(refs.map((ref) => this.container(ref)));
    const vaults = new Map(containers.map((container) => [container.ref.id, container.vault]));
    const local = containers.find((container) => container.ref.origin === "local") ?? containers[0];

    return new FederatedQueryService({
      containers,
      issues: libraries.issues,
      fusion: createLibraryFusion(DEFAULT_LIBRARY_FUSION),
      context: new ContextBuilder(new FederatedEntityResolver(vaults), {
        totalChars: FEDERATED_TOTAL_CHARS,
      }),
      duplicatePolicy: DEFAULT_DUPLICATE_POLICY,
      fusedTopK: local?.fusedTopK ?? 10,
    });
  }

  closeAll(): void {
    for (const entry of this.byRoot.values()) {
      entry.then((services) => services.close()).catch(() => undefined);
    }
    for (const entry of this.byLibrary.values()) {
      entry.then((container) => container.close()).catch(() => undefined);
    }
    this.byRoot.clear();
    this.byLibrary.clear();
  }

  /**
   * Keyed by root and id: a relabelled library is a different citation name,
   * so it gets a container whose `ref` matches what the prompt will say.
   */
  private container(ref: LibraryRef): Promise<QueryContainer> {
    const key = `${ref.root}\u0000${ref.id}`;
    let entry = this.byLibrary.get(key);
    if (!entry) {
      entry = createQueryContainer(ref);
      this.byLibrary.set(key, entry);
    }
    return entry;
  }
}
