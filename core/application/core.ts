/**
 * The public Core business interface.
 *
 * Pi commands, Pi tools, the HTTP MCP server and maintenance scripts call only
 * this object. It hides containers, vault adapters, manifests, ledgers,
 * journals, indexers, locks and configuration stores. Every operation resolves
 * a globally registered `vault_label`, checks content changes, takes the
 * per-vault cross-process lock, re-reads configuration after acquiring it and
 * then runs one business action.
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { ContextBuilder } from "./context-builder.ts";
import { FederatedQueryService, type FederatedQueryResult } from "./federated-query-service.ts";
import { readPublished, type ReadEntity } from "./read-published.ts";
import { runInit, type InitResult } from "./vault-init.ts";
import { migrateFilenames, type FilenameMigrationResult } from "./filename-migration.ts";
import { createReadContainer, type ReadContainer } from "../bootstrap/create-read-container.ts";
import { createServices, type WikiServices } from "../bootstrap/create-services.ts";
import { loadConfig } from "../bootstrap/config.ts";
import { createLibraryFusion } from "../adapters/retrieval/library-fusion.ts";
import { FederatedEntityResolver } from "../adapters/markdown/federated-entity-resolver.ts";
import { withLocks } from "../bootstrap/lock.ts";
import {
  canonicalizePath,
  homeDirectory,
  projectConfigPath,
  runtimeStateDir,
} from "../bootstrap/paths.ts";
import {
  assertLabelAccess,
  readProjectConfigDisk,
  validateProjectReferences,
  type ProjectScope,
} from "../bootstrap/project-config.ts";
import { RegistryStore, type RegistrySnapshot } from "../bootstrap/registry.ts";
import {
  DEFAULT_DUPLICATE_POLICY,
  DEFAULT_LIBRARY_FUSION,
  FEDERATED_TOTAL_CHARS,
} from "../bootstrap/federation-defaults.ts";
import { WikiError } from "../domain/errors.ts";
import { INDEX_DOC_PATH } from "../domain/identity.ts";
import { isKnowledgeType } from "../domain/knowledge.ts";
import type { KnowledgeType } from "../domain/knowledge.ts";
import { isReadableVault } from "../domain/vault-layout.ts";
import type { LibraryIssue, LibraryRef } from "../domain/library.ts";
import type { RetrievalHit } from "../domain/retrieval.ts";
import type { ChangeAction, ChangeKind, StagedChange } from "../ports/ingest-workspace.ts";
import type { LintReport } from "./lint-service.ts";
import type { CommitResult, PrepareOutcome } from "./ingest-service.ts";
import type { IndexStatus } from "../ports/indexer.ts";

export interface ProjectContext {
  root: string;
  trusted?: boolean;
}

export interface CoreOptions {
  home?: string;
  /** Port the HTTP server is actually listening on, for change notices. */
  activePort?: number;
}

export interface LibraryStatus {
  label: string;
  available: boolean;
  status: "available" | "missing" | "invalid" | "not-a-vault" | "index-unusable" | "index-missing";
  issues: Array<{ code: string; message: string }>;
  index_status?: "ready" | "missing" | "unusable";
  /** Present for local project-scoped listings. */
  access?: "managed" | "linked";
}

export interface LibraryListing {
  libraries: LibraryStatus[];
  scope: "global" | "project";
  issues: LibraryIssue[];
  notices: string[];
}

export interface SearchInput {
  query: string;
  top_k?: number;
  vault_label?: string;
  vault_labels?: string[];
  project?: ProjectContext;
}

export interface SearchResult extends FederatedQueryResult {
  labels: string[];
  notices: string[];
  ambiguities: string[];
}

export interface ReadInput {
  vault_label: string;
  id?: string;
  path?: string;
  project?: ProjectContext;
}

export interface ReadResult {
  library: string;
  entity: ReadEntity;
  notices: string[];
}

export interface VaultRunInput {
  vault_label: string;
  project?: ProjectContext;
}

export interface RunInput extends VaultRunInput {
  run_id: string;
}

export interface StageWriteInput extends RunInput {
  kind: string;
  action?: string;
  id?: string;
  type?: string;
  target?: string;
  slug?: string;
  content: string;
}

export interface LintInput extends VaultRunInput {
  scope: "staged" | "vault";
  run_id?: string;
  target?: string[];
}

export interface AllocateInput extends RunInput {
  type: string;
  slug?: string;
}

export interface InitInput {
  vault_label: string;
  vault_path: string;
  project?: { root: string };
  source?: "pi" | "mcp" | "cli";
}

export interface IndexInput extends VaultRunInput {
  action?: "sync" | "rebuild";
}

/** The only interface adapters receive. */
export interface WikiCore {
  listLibraries(input?: { project?: ProjectContext }): Promise<LibraryListing>;
  search(input: SearchInput): Promise<SearchResult>;
  read(input: ReadInput): Promise<ReadResult>;
  init(input: InitInput): Promise<InitResult>;
  prepareNext(input: VaultRunInput): Promise<PrepareOutcome & { vault_label: string }>;
  allocateId(input: AllocateInput): Promise<{ vault_label: string; run_id: string; id: string; target?: string }>;
  stageWrite(input: StageWriteInput): Promise<StagedChange & { vault_label: string; run_id: string }>;
  stageRead(input: RunInput & { path?: string; target?: string }): Promise<string>;
  stageList(input: RunInput): Promise<{ vault_label: string; run_id: string; status: string; changes: StagedChange[] }>;
  lint(input: LintInput): Promise<LintReport>;
  commit(input: RunInput): Promise<CommitResult>;
  abandon(input: RunInput): Promise<{ vault_label: string; run_id: string; abandoned: boolean }>;
  index(input: IndexInput): Promise<IndexStatus & { vault_label: string }>;
  /** Internal maintenance operation; not exposed as an MCP or Pi tool. */
  migrateFilenames(input: VaultRunInput & { apply?: boolean }): Promise<FilenameMigrationResult>;
  close(): void;
}

interface WriteEntry {
  kind: "write";
  label: string;
  root: string;
  configHash: string;
  services: WikiServices;
  users: number;
  retired: boolean;
}

interface ReadEntry {
  kind: "read";
  label: string;
  root: string;
  configHash: string;
  container: ReadContainer;
  users: number;
  retired: boolean;
}

type CacheEntry = WriteEntry | ReadEntry;

function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createWikiCore(options: CoreOptions = {}): WikiCore {
  return new Core(options);
}

class Core implements WikiCore {
  private readonly home: string;
  private readonly stateDir: string;
  private readonly registryStore: RegistryStore;
  private readonly activePort: number | undefined;
  private readonly cache = new Map<string, CacheEntry>();
  private closed = false;

  constructor(options: CoreOptions) {
    this.home = options.home ?? homeDirectory();
    this.stateDir = runtimeStateDir(this.home);
    this.registryStore = new RegistryStore({ home: this.home });
    this.activePort = options.activePort;
  }

  async listLibraries(input: { project?: ProjectContext } = {}): Promise<LibraryListing> {
    this.assertLegacyEnvironment();
    const { snapshot, notices } = await this.refreshRegistry();
    const issues: LibraryIssue[] = [];
    const projectScope = input.project ? await this.projectScope(input.project) : null;
    if (projectScope?.config) {
      const known = new Set(Object.keys(snapshot.config.vaults));
      for (const [key, labels] of [
        ["managed-vaults", projectScope.config.managed],
        ["linked-vaults", projectScope.config.linked],
      ] as const) {
        for (const label of labels) {
          if (!known.has(label)) {
            issues.push({
              root: projectScope.file,
              code: "CONFIG_INVALID",
              message: `${key} references unknown vault label "${label}"`,
            });
          }
        }
      }
    }
    const labels = projectScope?.config
      ? [...projectScope.config.managed, ...projectScope.config.linked]
      : Object.keys(snapshot.config.vaults);
    const libraries: LibraryStatus[] = [];
    for (const label of labels) {
      const entry = snapshot.config.vaults[label];
      const root = snapshot.canonical[label];
      const access = projectScope?.config
        ? projectScope.config.managed.includes(label) ? "managed" as const : "linked" as const
        : undefined;
      if (!entry || !root) {
        libraries.push({
          label,
          available: false,
          status: "invalid",
          issues: [{ code: "UNKNOWN_LIBRARY", message: `unknown vault label "${label}"` }],
          ...(access ? { access } : {}),
        });
        continue;
      }
      const status = await this.inspectVault(label, root);
      libraries.push({
        label,
        available: status.available,
        status: status.status,
        issues: status.issues,
        ...(status.indexStatus ? { index_status: status.indexStatus } : {}),
        ...(access ? { access } : {}),
      });
    }
    return {
      libraries,
      scope: projectScope ? "project" : "global",
      issues,
      notices: [...notices, ...this.portNotices(snapshot)],
    };
  }

  async search(input: SearchInput): Promise<SearchResult> {
    this.assertLegacyEnvironment();
    if (typeof input.query !== "string") throw new WikiError("INVALID_INPUT", "query must be a string");
    const scope = input.project ? await this.projectScope(input.project) : null;
    const registryResult = await this.refreshRegistry();
    let snapshot = registryResult.snapshot;
    const notices = [...registryResult.notices, ...this.portNotices(snapshot)];

    let labels: string[];
    if (input.vault_label !== undefined || input.vault_labels !== undefined) {
      if (input.vault_label !== undefined && input.vault_labels !== undefined) {
        throw new WikiError("AMBIGUOUS_SELECTION", "pass either vault_label or vault_labels, not both");
      }
      labels = input.vault_labels !== undefined ? [...input.vault_labels] : [input.vault_label!];
      if (labels.length === 0) throw new WikiError("INVALID_INPUT", "vault_labels must not be empty");
      if (new Set(labels).size !== labels.length) {
        throw new WikiError("AMBIGUOUS_SELECTION", "vault_labels contains a duplicate label");
      }
      if (scope) {
        for (const label of labels) assertLabelAccess(scope, label, "read");
      }
    } else if (scope) {
      if (!scope.config) {
        throw new WikiError("UNKNOWN_LIBRARY", `no project config at ${scope.file}; nothing to query`);
      }
      labels = [
        ...scope.config.managed,
        ...(scope.trusted ? scope.config.linked : []),
      ];
      if (!scope.trusted && scope.config.linked.length > 0) {
        notices.push("project is not trusted, so linked vaults were skipped");
      }
    } else {
      throw new WikiError("INVALID_INPUT", "vault_label is required");
    }

    for (const label of labels) {
      if (!snapshot.config.vaults[label]) {
        throw new WikiError(
          "UNKNOWN_LIBRARY",
          `unknown vault label "${label}"; known labels: ${Object.keys(snapshot.config.vaults).join(", ") || "(none)"}`,
        );
      }
    }

    const lockTargets: string[] = [];
    for (const label of labels) {
      const root = snapshot.canonical[label];
      if (root) lockTargets.push(root);
    }

    return withLocks(lockTargets, async () => {
      // Re-read configuration and project scope after waiting for every lock.
      const refreshed = await this.refreshRegistry();
      snapshot = refreshed.snapshot;
      if (scope) {
        const scopeAgain = await this.projectScope(input.project!);
        for (const label of labels) assertLabelAccess(scopeAgain, label, "read");
      }
      for (const label of labels) {
        const beforeRoot = lockTargets[labels.indexOf(label)];
        const afterRoot = snapshot.canonical[label];
        if (!afterRoot || afterRoot !== beforeRoot) {
          throw new WikiError(
            "CONFLICT",
            `vault label "${label}" was remapped while waiting for its lock; retry the operation`,
          );
        }
      }
      this.pruneCaches(snapshot);

      const containers: Array<{ label: string; entry: ReadEntry; ref: LibraryRef }> = [];
      const issues: LibraryIssue[] = [];
      const releases: Array<() => void> = [];
      try {
        for (const label of labels) {
          const root = snapshot.canonical[label]!;
          try {
            const entry = await this.acquireRead(label, root);
            releases.push(() => this.release(entry));
            const origin = scope?.config
              ? scope.config.managed.includes(label) ? "managed" : "linked"
              : "registered";
            containers.push({
              label,
              entry,
              ref: { id: label, label, root, origin },
            });
          } catch (error) {
            issues.push({
              root: snapshot.config.vaults[label]?.path ?? label,
              code: error instanceof WikiError && error.code === "INVALID_CONFIG" ? "CONFIG_INVALID" : "NOT_A_VAULT",
              message: `${label}: ${messageOf(error)}`,
            });
          }
        }

        const queryable = containers.map(({ entry, ref }) => ({
          ref,
          indexStatus: entry.container.indexStatus,
          ...(entry.container.indexMessage ? { indexMessage: entry.container.indexMessage } : {}),
          retrieval: entry.container.retrieval,
        }));
        const vaultMap = new Map(containers.map(({ label, entry }) => [label, entry.container.vault]));
        const service = new FederatedQueryService({
          containers: queryable,
          issues,
          fusion: createLibraryFusion(DEFAULT_LIBRARY_FUSION),
          context: new ContextBuilder(new FederatedEntityResolver(vaultMap), {
            totalChars: FEDERATED_TOTAL_CHARS,
          }),
          duplicatePolicy: DEFAULT_DUPLICATE_POLICY,
          fusedTopK: containers[0]?.entry.container.fusedTopK ?? 10,
        });
        let result: FederatedQueryResult;
        try {
          result = await service.query(input.query, { ...(input.top_k !== undefined ? { topK: input.top_k } : {}) });
        } catch (error) {
          if (containers.length === 0 && issues.length === 0) {
            throw new WikiError(
              "UNKNOWN_LIBRARY",
              `no available library to answer from (${labels.join(", ")})`,
            );
          }
          throw error;
        }
        const ambiguities = await findAmbiguities(containers, result.hits);
        return {
          ...result,
          labels,
          notices,
          ambiguities,
        };
      } finally {
        for (const release of releases.reverse()) release();
      }
    }, { stateDir: this.stateDir });
  }

  async read(input: ReadInput): Promise<ReadResult> {
    this.assertLegacyEnvironment();
    if (!input.vault_label) throw new WikiError("INVALID_INPUT", "vault_label is required");
    if (!input.id && !input.path) throw new WikiError("INVALID_INPUT", "pass id or path");
    return this.withRead(input.vault_label, input.project, async (entry, notices) => {
      let entity: ReadEntity;
      try {
        const { id, path } = input;
        if (id === undefined && path !== undefined && (path === INDEX_DOC_PATH || path.startsWith("maps/"))) {
          const body = await entry.container.readNavigation(path);
          if (body === null) throw new WikiError("NOT_FOUND", "no published navigation page matches the given path");
          entity = { path, body };
        } else {
          entity = await readPublished([entry.container.vault], { id, path });
        }
      } catch (error) {
        if (error instanceof WikiError) throw error;
        throw new WikiError("INVALID_INPUT", messageOf(error));
      }
      return { library: input.vault_label, entity, notices };
    });
  }

  async init(input: InitInput): Promise<InitResult> {
    this.assertLegacyEnvironment();
    const result = await runInit(
      {
        vault_label: input.vault_label,
        vault_path: input.vault_path,
        ...(input.project ? { project: input.project } : {}),
        source: input.source ?? "cli",
      },
      { home: this.home, registryStore: this.registryStore },
    );
    // Prove the label is usable without restarting this process.
    const snapshot = this.registryStore.snapshot();
    const root = snapshot.canonical[input.vault_label];
    if (!root) {
      throw new WikiError("CONFLICT", `init verification failed: label "${input.vault_label}" is not visible to Core`);
    }
    const container = await this.acquireRead(input.vault_label, root);
    this.release(container);
    return result;
  }

  async prepareNext(input: VaultRunInput): Promise<PrepareOutcome & { vault_label: string }> {
    this.assertLegacyEnvironment();
    return this.withMaintain(input.vault_label, input.project, async (entry) => {
      const outcome = await entry.services.ingestService.prepareNext();
      return { ...outcome, vault_label: input.vault_label };
    });
  }

  async allocateId(input: AllocateInput): Promise<{ vault_label: string; run_id: string; id: string; target?: string }> {
    this.assertLegacyEnvironment();
    if (!isKnowledgeType(input.type)) {
      throw new WikiError("INVALID_INPUT", "type must be concept, method, topic or question");
    }
    return this.withMaintain(input.vault_label, input.project, async (entry) => {
      const allocated = await entry.services.ingestService.allocateKnowledgeId(
        input.type as KnowledgeType,
        input.run_id,
        input.slug,
      );
      return { ...allocated, vault_label: input.vault_label, run_id: input.run_id };
    });
  }

  async stageWrite(input: StageWriteInput): Promise<StagedChange & { vault_label: string; run_id: string }> {
    this.assertLegacyEnvironment();
    const kinds: ChangeKind[] = ["source", "knowledge", "map", "index"];
    if (!kinds.includes(input.kind as ChangeKind)) throw new WikiError("INVALID_INPUT", `kind must be one of ${kinds.join(", ")}`);
    const action = (input.action ?? "create") as ChangeAction;
    if (action !== "create" && action !== "update") {
      throw new WikiError("INVALID_INPUT", "action must be create or update");
    }
    if (input.type !== undefined && !isKnowledgeType(input.type)) {
      throw new WikiError("INVALID_INPUT", "type must be concept, method, topic or question");
    }
    return this.withMaintain(input.vault_label, input.project, async (entry) => {
      const change = await entry.services.ingestService.stage(
        {
          kind: input.kind as ChangeKind,
          action,
          content: input.content,
          ...(input.id ? { id: input.id } : {}),
          ...(input.type !== undefined ? { type: input.type as KnowledgeType } : {}),
          ...(input.target ? { target: input.target } : {}),
          ...(input.slug ? { slug: input.slug } : {}),
        },
        input.run_id,
      );
      return { ...change, vault_label: input.vault_label, run_id: input.run_id };
    });
  }

  async stageRead(input: RunInput & { path?: string; target?: string }): Promise<string> {
    this.assertLegacyEnvironment();
    return this.withMaintain(input.vault_label, input.project, async (entry) => {
      const content = input.path
        ? await entry.services.ingestService.readStage(input.path, input.run_id)
        : input.target
          ? await entry.services.ingestService.readCandidateByTarget(input.target, input.run_id)
          : null;
      if (content === null) throw new WikiError("NOT_FOUND", "candidate not found; pass target or path");
      return content;
    });
  }

  async stageList(input: RunInput): Promise<{ vault_label: string; run_id: string; status: string; changes: StagedChange[] }> {
    this.assertLegacyEnvironment();
    return this.withMaintain(input.vault_label, input.project, async (entry) => {
      const result = await entry.services.ingestService.listStage(input.run_id);
      return { ...result, vault_label: input.vault_label };
    });
  }

  async lint(input: LintInput): Promise<LintReport> {
    this.assertLegacyEnvironment();
    if (input.scope !== "staged" && input.scope !== "vault") {
      throw new WikiError("INVALID_INPUT", "scope must be staged or vault");
    }
    if (input.scope === "vault") {
      return this.withRead(input.vault_label, input.project, async (entry) =>
        entry.container.lintService.lint({ scope: "vault" }),
      );
    }
    if (!input.run_id) {
      throw new WikiError("RUN_NOT_FOUND", "run_id is required for staged lint");
    }
    return this.withMaintain(input.vault_label, input.project, async (entry) =>
      entry.services.ingestService.lint(input.run_id!, input.target),
    );
  }

  async commit(input: RunInput): Promise<CommitResult> {
    this.assertLegacyEnvironment();
    return this.withMaintain(input.vault_label, input.project, async (entry) =>
      entry.services.ingestService.commit(input.run_id),
    );
  }

  async abandon(input: RunInput): Promise<{ vault_label: string; run_id: string; abandoned: boolean }> {
    this.assertLegacyEnvironment();
    return this.withMaintain(input.vault_label, input.project, async (entry) => {
      const result = await entry.services.ingestService.abandon(input.run_id);
      return { ...result, vault_label: input.vault_label };
    });
  }

  async index(input: IndexInput): Promise<IndexStatus & { vault_label: string }> {
    this.assertLegacyEnvironment();
    const action = input.action ?? "sync";
    if (action !== "sync" && action !== "rebuild") {
      throw new WikiError("INVALID_INPUT", "action must be sync or rebuild");
    }
    return this.withMaintain(input.vault_label, input.project, async (entry) => {
      const status = action === "rebuild"
        ? await entry.services.indexService.rebuild()
        : await entry.services.indexService.sync();
      return { ...status, vault_label: input.vault_label };
    });
  }

  async migrateFilenames(input: VaultRunInput & { apply?: boolean }): Promise<FilenameMigrationResult> {
    this.assertLegacyEnvironment();
    return this.withMaintain(input.vault_label, input.project, async (entry) =>
      migrateFilenames(entry.services, input.apply === true),
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.cache.values()) {
      entry.retired = true;
      if (entry.users === 0) this.closeEntry(entry);
    }
    this.cache.clear();
  }

  // ----- internal ---------------------------------------------------------

  private assertLegacyEnvironment(): void {
    if (process.env.PI_WIKI_ROOT) {
      throw new WikiError(
        "INVALID_INPUT",
        "PI_WIKI_ROOT is no longer supported; register the vault under a label in ~/.pi/pi-wiki.yaml and pass vault_label",
      );
    }
  }

  private async refreshRegistry(): Promise<{ snapshot: RegistrySnapshot; notices: string[] }> {
    const { snapshot, warning } = await this.registryStore.refresh();
    this.pruneCaches(snapshot);
    return { snapshot, notices: warning ? [warning] : [] };
  }

  private portNotices(snapshot: RegistrySnapshot): string[] {
    if (this.activePort === undefined) return [];
    const configured = snapshot.config.server.port;
    if (configured !== this.activePort) {
      return [
        `server.port changed to ${configured}; the HTTP server is still listening on ${this.activePort}. Restart it to apply the new port.`,
      ];
    }
    return [];
  }

  private async projectScope(project: ProjectContext): Promise<ProjectScope> {
    const rawRoot = project.root;
    let info;
    try {
      info = await stat(rawRoot);
    } catch {
      throw new WikiError("INVALID_INPUT", `project directory does not exist: ${rawRoot}`);
    }
    if (!info.isDirectory()) throw new WikiError("INVALID_INPUT", `project path is not a directory: ${rawRoot}`);
    const root = await canonicalizePath(rawRoot);
    const file = projectConfigPath(root);
    const read = await readProjectConfigDisk(file);
    if (read.status === "invalid") throw read.error;
    const config = read.status === "ok" ? read.config : null;
    const scope: ProjectScope = { root, config, trusted: project.trusted ?? true, file };
    if (config) {
      const { snapshot } = await this.registryStore.refresh();
      validateProjectReferences(config, snapshot);
    }
    return scope;
  }

  private async inspectVault(_label: string, root: string): Promise<{
    available: boolean;
    status: LibraryStatus["status"];
    issues: Array<{ code: string; message: string }>;
    indexStatus?: "ready" | "missing" | "unusable";
  }> {
    let config;
    try {
      const info = await stat(root);
      if (!info.isDirectory()) {
        return { available: false, status: "not-a-vault", issues: [{ code: "PATH_MISSING", message: `${root} is not a directory` }] };
      }
      if (!isReadableVault(root)) {
        return {
          available: false,
          status: "not-a-vault",
          issues: [{ code: "NOT_A_VAULT", message: `${root} has no .wiki/config.yaml or content directories` }],
        };
      }
      try {
        config = await loadConfig(root);
      } catch (error) {
        return {
          available: false,
          status: "invalid",
          issues: [{ code: "CONFIG_INVALID", message: messageOf(error) }],
        };
      }
      const { inspectIndex } = await import("../adapters/qmd/qmd-database.ts");
      const index = inspectIndex(join(root, config.index.database), root);
      const issues: Array<{ code: string; message: string }> = [];
      if (index.status !== "ready") {
        issues.push({
          code: index.status === "missing" ? "INDEX_MISSING" : "INDEX_UNUSABLE",
          message: index.message,
        });
      }
      return {
        available: true,
        status: index.status === "ready" ? "available" : index.status === "missing" ? "index-missing" : "index-unusable",
        issues,
        indexStatus: index.status,
      };
    } catch (error) {
      return { available: false, status: "missing", issues: [{ code: "PATH_MISSING", message: messageOf(error) }] };
    }
  }

  private async withRead<T>(
    label: string,
    project: ProjectContext | undefined,
    fn: (entry: ReadEntry, notices: string[]) => Promise<T>,
  ): Promise<T> {
    const scope = project ? await this.projectScope(project) : null;
    const registry = await this.refreshRegistry();
    if (!registry.snapshot.config.vaults[label]) {
      throw new WikiError(
        "UNKNOWN_LIBRARY",
        `unknown vault label "${label}"; known labels: ${Object.keys(registry.snapshot.config.vaults).join(", ") || "(none)"}`,
      );
    }
    if (scope) assertLabelAccess(scope, label, "read");
    const root = registry.snapshot.canonical[label]!;
    return withLocks([root], async () => {
      const refreshed = await this.refreshRegistry();
      if (refreshed.snapshot.canonical[label] !== root) {
        throw new WikiError("CONFLICT", `vault label "${label}" was remapped while waiting for its lock; retry`);
      }
      if (project) {
        const scopeAgain = await this.projectScope(project);
        assertLabelAccess(scopeAgain, label, "read");
      }
      this.pruneCaches(refreshed.snapshot);
      const entry = await this.acquireRead(label, root);
      try {
        return await fn(entry, [...refreshed.notices, ...this.portNotices(refreshed.snapshot)]);
      } finally {
        this.release(entry);
      }
    }, { stateDir: this.stateDir });
  }

  private async withMaintain<T>(
    label: string,
    project: ProjectContext | undefined,
    fn: (entry: WriteEntry) => Promise<T>,
  ): Promise<T> {
    const scope = project ? await this.projectScope(project) : null;
    const registry = await this.refreshRegistry();
    if (!registry.snapshot.config.vaults[label]) {
      throw new WikiError(
        "UNKNOWN_LIBRARY",
        `unknown vault label "${label}"; known labels: ${Object.keys(registry.snapshot.config.vaults).join(", ") || "(none)"}`,
      );
    }
    if (scope) assertLabelAccess(scope, label, "maintain");
    const root = registry.snapshot.canonical[label]!;
    return withLocks([root], async () => {
      const refreshed = await this.refreshRegistry();
      if (refreshed.snapshot.canonical[label] !== root) {
        throw new WikiError(
          "CONFLICT",
          `vault label "${label}" was remapped while waiting for its lock; refusing to write to the old path`,
        );
      }
      if (project) {
        const scopeAgain = await this.projectScope(project);
        assertLabelAccess(scopeAgain, label, "maintain");
      }
      this.pruneCaches(refreshed.snapshot);
      const entry = await this.acquireWrite(label, root);
      try {
        return await fn(entry);
      } finally {
        this.release(entry);
      }
    }, { stateDir: this.stateDir });
  }

  private configHash(root: string): Promise<string> {
    return readFile(join(root, ".wiki", "config.yaml")).then(
      (bytes) => sha256(bytes),
      (error: NodeJS.ErrnoException) => `missing:${error.code ?? "ERR"}`,
    );
  }

  private pruneCaches(snapshot: RegistrySnapshot): void {
    for (const [key, entry] of this.cache) {
      if (snapshot.canonical[entry.label] !== entry.root) {
        entry.retired = true;
        this.cache.delete(key);
        if (entry.users === 0) this.closeEntry(entry);
      }
    }
  }

  private async acquireRead(label: string, root: string): Promise<ReadEntry> {
    const hash = await this.configHash(root);
    const key = `read\0${label}\0${root}`;
    const existing = this.cache.get(key);
    if (existing && existing.kind === "read" && existing.configHash === hash && !existing.retired) {
      existing.users += 1;
      return existing;
    }
    if (existing) {
      existing.retired = true;
      this.cache.delete(key);
      if (existing.users === 0) this.closeEntry(existing);
    }
    let container: ReadContainer;
    try {
      container = await createReadContainer(label, root);
    } catch (error) {
      throw new WikiError(
        "INVALID_CONFIG",
        `cannot open vault "${label}" at ${root}: ${messageOf(error)}`,
        { cause: error },
      );
    }
    const entry: ReadEntry = { kind: "read", label, root, configHash: hash, container, users: 1, retired: false };
    // A missing or unusable index is retried on the next query, after its owner
    // may have rebuilt it; only a ready container is cached.
    if (container.indexStatus === "ready") this.cache.set(key, entry);
    return entry;
  }

  private async acquireWrite(label: string, root: string): Promise<WriteEntry> {
    const hash = await this.configHash(root);
    const key = `write\0${label}\0${root}`;
    const existing = this.cache.get(key);
    if (existing && existing.kind === "write" && existing.configHash === hash && !existing.retired) {
      existing.users += 1;
      return existing;
    }
    if (existing) {
      existing.retired = true;
      this.cache.delete(key);
      if (existing.users === 0) this.closeEntry(existing);
    }
    let services: WikiServices;
    try {
      services = await createServices({ root, label, committedDir: join(this.stateDir, "committed") });
    } catch (error) {
      throw new WikiError(
        "INVALID_CONFIG",
        `cannot open vault "${label}" at ${root}: ${messageOf(error)}`,
        { cause: error },
      );
    }
    const entry: WriteEntry = { kind: "write", label, root, configHash: hash, services, users: 1, retired: false };
    this.cache.set(key, entry);
    return entry;
  }

  private release(entry: CacheEntry): void {
    entry.users = Math.max(0, entry.users - 1);
    if (entry.users === 0) {
      // If a newer entry with the same label/root replaced this one, close it.
      const key = `${entry.kind}\0${entry.label}\0${entry.root}`;
      const current = this.cache.get(key);
      if (entry.retired || current !== entry) {
        this.closeEntry(entry);
        if (current === entry) this.cache.delete(key);
      }
    }
  }

  private closeEntry(entry: CacheEntry): void {
    if (entry.kind === "write") entry.services.close();
    else entry.container.close();
  }
}

async function findAmbiguities(
  containers: Array<{ label: string; entry: ReadEntry }>,
  hits: RetrievalHit[],
): Promise<string[]> {
  if (containers.length < 2) return [];
  const byId = new Map<string, RetrievalHit[]>();
  for (const hit of hits) {
    const key = `${hit.entityType}:${hit.id}`;
    const group = byId.get(key);
    if (group) group.push(hit);
    else byId.set(key, [hit]);
  }
  const warnings: string[] = [];
  for (const [key, group] of byId) {
    if (group.length < 2) continue;
    const distinctLibraries = [...new Set(group.map((hit) => hit.library))];
    if (distinctLibraries.length < 2) continue;
    const versions = new Map<string, string[]>();
    for (const hit of group) {
      const container = containers.find((item) => item.label === hit.library);
      if (!container) continue;
      try {
        const entity = await readPublished([container.entry.container.vault], { id: hit.id });
        const digest = sha256(JSON.stringify(entity.frontmatter) + "\0" + entity.body);
        const list = versions.get(digest) ?? [];
        list.push(hit.library);
        versions.set(digest, list);
      } catch {
        // A hit that disappeared is already handled by the resolver.
      }
    }
    if (versions.size > 1) {
      warnings.push(
        `AMBIGUOUS_SELECTION: ${key} differs between libraries ${distinctLibraries.join(", ")}; use an explicit vault_label to read it`,
      );
    }
  }
  return warnings;
}
