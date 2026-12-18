/**
 * Internal composition root for one writable vault.
 *
 * This module is imported by Core only. Adapters (Pi tools, commands, MCP,
 * scripts) receive the business interface in `core/application/core.ts` and
 * never obtain a writable container, MarkdownVault, manifest, ledger, journal
 * or indexer.
 */
import { join } from "node:path";
import { MarkdownVault } from "../adapters/markdown/markdown-vault.ts";
import { StagingWorkspace } from "../adapters/markdown/staging-workspace.ts";
import { ManifestJson } from "../adapters/manifest/manifest-json.ts";
import { IngestLedgerJson } from "../adapters/manifest/ingest-ledger-json.ts";
import { JsonTransactionJournal } from "../adapters/transaction/json-transaction-journal.ts";
import { QmdIndexer } from "../adapters/qmd/qmd-indexer.ts";
import { loadSchemas } from "../adapters/validation/schema-validator.ts";
import { IndexService } from "../application/index-service.ts";
import { IngestService } from "../application/ingest-service.ts";
import { LintService } from "../application/lint-service.ts";
import { ContextBuilder } from "../application/context-builder.ts";
import { publishedVault } from "../application/read-published.ts";
import { QueryService } from "../application/query-service.ts";
import { VaultEntityResolver } from "../adapters/markdown/vault-entity-resolver.ts";
import { createRetrieval } from "./create-query-container.ts";
import { assertConfinedAbsoluteSync } from "./paths.ts";
import { loadConfig, type WikiConfig } from "./config.ts";
import type { IngestState, IngestWorkspace } from "../ports/ingest-workspace.ts";

export interface WikiServices {
  root: string;
  label: string;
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

function workspaceDir(root: string, config: WikiConfig): string {
  return join(root, config.paths.staging);
}

export async function createServices(options: {
  root: string;
  label?: string;
  committedDir?: string;
}): Promise<WikiServices> {
  const root = options.root;
  const label = options.label ?? "local";
  const config = await loadConfig(root);
  const schemas = await loadSchemas();

  const vault = new MarkdownVault(root);
  const manifest = new ManifestJson(root);
  const journal = new JsonTransactionJournal(root, config.paths.transactions);
  const ledger = new IngestLedgerJson(root);
  const indexer = new QmdIndexer(join(root, config.index.database), config.retrieval.retrievers.vector, root);
  const stagingRoot = workspaceDir(root, config);
  const safeStagingRoot = () => assertConfinedAbsoluteSync(root, stagingRoot, "staging path");

  const published = publishedVault(vault);
  const indexService = new IndexService(indexer, published);
  const openWorkspace = (runId: string) => {
    safeStagingRoot();
    return StagingWorkspace.open(stagingRoot, runId);
  };
  const createWorkspace = (state: IngestState) => {
    safeStagingRoot();
    return StagingWorkspace.create(stagingRoot, state);
  };
  const listRuns = () => {
    safeStagingRoot();
    return StagingWorkspace.listRuns(stagingRoot);
  };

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
      ...(options.committedDir ? { committedDir: options.committedDir } : {}),
      schemaVersion: config.schema.version,
      maxLintRetries: config.ingest.max_lint_retries,
      maxAttempts: config.ingest.max_attempts,
      recoverIncompleteRuns: config.ingest.recover_incomplete_runs,
      keepTransactions: config.ingest.keep_transactions,
    },
  );

  const retrieval = createRetrieval(config, root, label, published);
  const queryService = new QueryService(
    retrieval,
    new ContextBuilder(new VaultEntityResolver(label, published)),
  );

  return {
    root,
    label,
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

export { DEFAULT_DUPLICATE_POLICY, DEFAULT_LIBRARY_FUSION } from "./federation-defaults.ts";
