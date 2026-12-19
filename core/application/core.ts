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
import { searchLibraries } from "../bootstrap/search.ts";
import type { FederatedQueryResult } from "./federated-query-service.ts";
import { readPublished, type ReadEntity } from "./read-published.ts";
import { runInit, type InitResult } from "./vault-init.ts";
import { createReadContainer, type ReadContainer } from "../bootstrap/create-read-container.ts";
import { createServices, type WikiServices } from "../bootstrap/create-services.ts";
import { loadConfig } from "../bootstrap/config.ts";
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
  type ProjectAccessKind,
} from "../bootstrap/project-config.ts";
import { RegistryStore, type RegistrySnapshot } from "../bootstrap/registry.ts";
import { WikiError } from "../domain/errors.ts";
import { isKnowledgeType } from "../domain/knowledge.ts";
import type { KnowledgeType } from "../domain/knowledge.ts";
import { isReadableVault } from "../domain/vault-layout.ts";
import type { LibraryIssue } from "../domain/library.ts";
import type { QueryContainer } from "../bootstrap/create-query-container.ts";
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
  abandon(input: RunInput & { failure_reason?: string }): Promise<{ vault_label: string; run_id: string; abandoned: boolean }>;
  index(input: IndexInput): Promise<IndexStatus & { vault_label: string }>;
  close(): void;
}

interface CacheMetadata {
  label: string;
  root: string;
  configHash: string;
  users: number;
  retired: boolean;
}

type WriteEntry = CacheMetadata & { kind: "write"; services: WikiServices };
type ReadEntry = CacheMetadata & { kind: "read"; container: ReadContainer };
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

export async function startServerCore(home = homeDirectory()): Promise<{ core: WikiCore; port: number }> {
  const registry = new RegistryStore({ home });
  const { port } = (await registry.loadInitial()).config.server;
  return { core: new Core({ home, activePort: port }, registry), port };
}

class Core implements WikiCore {
  private readonly home: string;
  private readonly stateDir: string;
  private readonly registryStore: RegistryStore;
  private readonly activePort: number | undefined;
  private readonly cache = new Map<string, CacheEntry>();
  private closed = false;

  constructor(options: CoreOptions, registry?: RegistryStore) {
    this.home = options.home ?? homeDirectory();
    this.stateDir = runtimeStateDir(this.home);
    this.registryStore = registry ?? new RegistryStore({ home: this.home });
    this.activePort = options.activePort;
  }

  async listLibraries(input: { project?: ProjectContext } = {}): Promise<LibraryListing> {
    const { snapshot, notices } = await this.refreshRegistry();
    const issues: LibraryIssue[] = [];
    const projectScope = input.project ? await this.projectScope(input.project) : null;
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
    if (typeof input.query !== "string") throw new WikiError("INVALID_INPUT", "query must be a string");
    if (input.top_k !== undefined && (!Number.isSafeInteger(input.top_k) || input.top_k < 1)) {
      throw new WikiError("INVALID_INPUT", "top_k must be a positive integer");
    }
    const scope = input.project ? await this.projectScope(input.project) : null;
    const notices: string[] = [];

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

    if (labels.length === 0) throw new WikiError("UNKNOWN_LIBRARY", "no available library to answer from");
    return this.withVaultLocks(labels, scope, "read", async (snapshot, currentScope, warnings) => {
      notices.push(...warnings);
      const containers: QueryContainer[] = [];
      const issues: LibraryIssue[] = [];
      const releases: Array<() => void> = [];
      try {
        for (const label of labels) {
          const root = snapshot.canonical[label]!;
          try {
            const entry = await this.acquire("read", label, root);
            releases.push(() => this.release(entry));
            const origin = currentScope?.config
              ? currentScope.config.managed.includes(label) ? "managed" : "linked"
              : "registered";
            containers.push(entry.container.forQuery({ id: label, label, root, origin }));
          } catch (error) {
            issues.push({
              root: snapshot.config.vaults[label]?.path ?? label,
              code: error instanceof WikiError && error.code === "INVALID_CONFIG" ? "CONFIG_INVALID" : "NOT_A_VAULT",
              message: `${label}: ${messageOf(error)}`,
            });
          }
        }

        const result = await searchLibraries(containers, issues, input.query, input.top_k);
        return { ...result, labels, notices };
      } finally {
        for (const release of releases.reverse()) release();
      }
    });
  }

  async read(input: ReadInput): Promise<ReadResult> {
    if (!input.vault_label) throw new WikiError("INVALID_INPUT", "vault_label is required");
    return this.withRead(input.vault_label, input.project, async (entry, notices) => {
      const entity = await readPublished(entry.container.vault, input);
      return { library: input.vault_label, entity, notices };
    });
  }

  async init(input: InitInput): Promise<InitResult> {
    const result = await runInit(input, { home: this.home, registryStore: this.registryStore });
    // Prove the label is usable without restarting this process.
    const snapshot = this.registryStore.snapshot();
    const root = snapshot.canonical[input.vault_label];
    if (!root) {
      throw new WikiError("CONFLICT", `init verification failed: label "${input.vault_label}" is not visible to Core`);
    }
    const container = await this.acquire("read", input.vault_label, root);
    this.release(container);
    return result;
  }

  async prepareNext(input: VaultRunInput): Promise<PrepareOutcome & { vault_label: string }> {
    return this.withMaintain(input.vault_label, input.project, async (entry) => {
      const outcome = await entry.services.ingestService.prepareNext();
      return { ...outcome, vault_label: input.vault_label };
    });
  }

  async allocateId(input: AllocateInput): Promise<{ vault_label: string; run_id: string; id: string; target?: string }> {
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
    return this.withMaintain(input.vault_label, input.project, async (entry) => {
      const result = await entry.services.ingestService.listStage(input.run_id);
      return { ...result, vault_label: input.vault_label };
    });
  }

  async lint(input: LintInput): Promise<LintReport> {
    if (input.scope !== "staged" && input.scope !== "vault") {
      throw new WikiError("INVALID_INPUT", "scope must be staged or vault");
    }
    if (input.scope === "vault") {
      return this.withRead(input.vault_label, input.project, async (entry, _notices, linked) =>
        entry.container.lintService.lint({ scope: "vault", publishedOnly: linked }),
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
    return this.withMaintain(input.vault_label, input.project, async (entry) =>
      entry.services.ingestService.commit(input.run_id),
    );
  }

  async abandon(input: RunInput & { failure_reason?: string }): Promise<{ vault_label: string; run_id: string; abandoned: boolean }> {
    return this.withMaintain(input.vault_label, input.project, async (entry) => {
      const result = await entry.services.ingestService.abandon(input.run_id, input.failure_reason);
      return { ...result, vault_label: input.vault_label };
    });
  }

  async index(input: IndexInput): Promise<IndexStatus & { vault_label: string }> {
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

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [key, entry] of this.cache) this.retire(key, entry);
  }

  // ----- internal ---------------------------------------------------------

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
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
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

  private async withVaultLocks<T>(
    labels: string[],
    scope: ProjectScope | null,
    access: ProjectAccessKind,
    fn: (snapshot: RegistrySnapshot, current: ProjectScope | null, notices: string[]) => Promise<T>,
  ): Promise<T> {
    const { snapshot } = await this.refreshRegistry();
    const roots = labels.map(label => {
      if (scope) assertLabelAccess(scope, label, access);
      if (!Object.hasOwn(snapshot.canonical, label)) {
        throw new WikiError("UNKNOWN_LIBRARY",
          `unknown vault label "${label}"; known labels: ${Object.keys(snapshot.canonical).join(", ") || "(none)"}`);
      }
      return snapshot.canonical[label]!;
    });
    return withLocks(roots, async () => {
      const refreshed = await this.refreshRegistry();
      const current = scope ? await this.projectScope(scope) : null;
      for (const label of labels) {
        if (refreshed.snapshot.canonical[label] !== snapshot.canonical[label]) {
          throw new WikiError("CONFLICT", `vault label "${label}" was remapped while waiting for its lock; retry`);
        }
        if (current) assertLabelAccess(current, label, access);
      }
      return fn(refreshed.snapshot, current, [...refreshed.notices, ...this.portNotices(refreshed.snapshot)]);
    }, { stateDir: this.stateDir });
  }

  private async withRead<T>(
    label: string,
    project: ProjectContext | undefined,
    fn: (entry: ReadEntry, notices: string[], linked: boolean) => Promise<T>,
  ): Promise<T> {
    const scope = project ? await this.projectScope(project) : null;
    return this.withVaultLocks([label], scope, "read", async (snapshot, current, notices) => {
      const entry = await this.acquire("read", label, snapshot.canonical[label]!);
      try {
        return await fn(entry, notices, current?.config?.linked.includes(label) ?? false);
      } finally {
        this.release(entry);
      }
    });
  }

  private async withMaintain<T>(
    label: string,
    project: ProjectContext | undefined,
    fn: (entry: WriteEntry) => Promise<T>,
  ): Promise<T> {
    const scope = project ? await this.projectScope(project) : null;
    return this.withVaultLocks([label], scope, "maintain", async snapshot => {
      const entry = await this.acquire("write", label, snapshot.canonical[label]!);
      try {
        return await fn(entry);
      } finally {
        this.release(entry);
      }
    });
  }

  private async configHash(root: string): Promise<string> {
    if (!isReadableVault(root)) throw new WikiError("UNAVAILABLE", `${root} is not a readable vault`);
    const file = join(root, ".wiki", "config.yaml");
    try {
      return sha256(await readFile(file));
    } catch (error) {
      throw new WikiError("INVALID_CONFIG", `${file}: ${messageOf(error)}`, { cause: error });
    }
  }

  private pruneCaches(snapshot: RegistrySnapshot): void {
    for (const [key, entry] of this.cache) {
      if (snapshot.canonical[entry.label] !== entry.root) {
        this.retire(key, entry);
      }
    }
  }

  private acquire(kind: "read", label: string, root: string): Promise<ReadEntry>;
  private acquire(kind: "write", label: string, root: string): Promise<WriteEntry>;
  private async acquire(kind: CacheEntry["kind"], label: string, root: string): Promise<CacheEntry> {
    const configHash = await this.configHash(root);
    const key = `${kind}\0${label}\0${root}`;
    const existing = this.cache.get(key);
    if (existing?.configHash === configHash) {
      existing.users += 1;
      return existing;
    }
    if (existing) this.retire(key, existing);

    const metadata = { label, root, configHash, users: 1, retired: false };
    let entry: CacheEntry;
    try {
      if (kind === "read") {
        const container = await createReadContainer(root);
        entry = { ...metadata, kind, container };
        // Retry a missing or unusable index next time, after an owner rebuild.
        if (container.indexStatus !== "ready") return entry;
      } else {
        const services = await createServices({ root, label, committedDir: join(this.stateDir, "committed") });
        entry = { ...metadata, kind, services };
      }
    } catch (error) {
      throw new WikiError("INVALID_CONFIG", `cannot open vault "${label}" at ${root}: ${messageOf(error)}`, { cause: error });
    }
    this.cache.set(key, entry);
    return entry;
  }

  private retire(key: string, entry: CacheEntry): void {
    this.cache.delete(key);
    entry.retired = true;
    if (entry.users === 0) this.closeEntry(entry);
  }

  private release(entry: CacheEntry): void {
    entry.users -= 1;
    if (entry.users === 0 && entry.retired) this.closeEntry(entry);
  }

  private closeEntry(entry: CacheEntry): void {
    if (entry.kind === "write") entry.services.close();
  }
}
