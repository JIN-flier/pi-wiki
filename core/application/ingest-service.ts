/**
 * Ingest lifecycle: prepare, stage, validate, commit, recover.
 *
 * The skill/LLM decides knowledge; this service decides identity, paths,
 * publication order and what a crash leaves behind. Nothing is published that
 * staged lint has not approved.
 */
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  INDEX_DOC_PATH,
  isSafeRelativePath,
  knowledgePath,
  mapPath,
  newKnowledgeId,
  newSourceId,
  sourceDocPath,
  sourceOriginalPath,
  uuidv7,
} from "../domain/identity.ts";
import { isKnowledgeType } from "../domain/knowledge.ts";
import type { KnowledgeType } from "../domain/knowledge.ts";
import { sha256Document, sha256File } from "../adapters/validation/hash.ts";
import { parseMarkdown } from "../adapters/validation/frontmatter.ts";
import type { LintReport, LintService } from "./lint-service.ts";
import type { IndexService } from "./index-service.ts";
import type {
  ChangeAction,
  ChangeKind,
  IngestState,
  IngestWorkspace,
  StagedChange,
} from "../ports/ingest-workspace.ts";
import type { ManifestEntry, ManifestRepository } from "../ports/manifest-repository.ts";
import type { CommitJournal, JournalStep, TransactionStore } from "../ports/transaction-store.ts";
import type { VaultRepository } from "../ports/vault-repository.ts";

export interface IngestConfig {
  schemaVersion: number;
  maxLintRetries: number;
  recoverIncompleteRuns: boolean;
  keepTransactions: boolean;
  inboxDir: string;
}

export interface PreparedRun {
  kind: "prepared";
  run_id: string;
  source_id: string;
  input_path: string;
  input_sha256: string;
  input_original_name: string;
  from_inbox: boolean;
}

export interface DuplicateInput {
  kind: "duplicate";
  input_path: string;
  input_sha256: string;
  existing: { id: string; path: string };
}

export type PrepareOutcome = PreparedRun | DuplicateInput;

export interface StageRequest {
  kind: ChangeKind;
  action: ChangeAction;
  id?: string;
  type?: KnowledgeType;
  /** Explicit name or path for map candidates. */
  target?: string;
  content: string;
}

export interface CommitResult {
  ok: boolean;
  run_id: string;
  status: IngestState["status"];
  published: string[];
  report?: LintReport;
  index_synced?: boolean;
  error?: string;
}

export interface RecoveryReport {
  completed: string[];
  rolled_back: string[];
  index_retried: string[];
  staging_kept: string[];
}

const OPEN_STATUSES: IngestState["status"][] = [
  "prepared",
  "processing",
  "validating",
  "ready_to_commit",
];

export class IngestService {
  private activeRunId?: string;

  private readonly vault: VaultRepository;
  private readonly manifest: ManifestRepository;
  private readonly journal: TransactionStore;
  private readonly indexService: IndexService;
  private readonly lintService: LintService;
  private readonly openWorkspace: (runId: string) => Promise<IngestWorkspace | null>;
  private readonly createWorkspace: (state: IngestState) => Promise<IngestWorkspace>;
  private readonly listRuns: () => Promise<string[]>;
  private readonly config: IngestConfig;

  constructor(
    vault: VaultRepository,
    manifest: ManifestRepository,
    journal: TransactionStore,
    indexService: IndexService,
    lintService: LintService,
    openWorkspace: (runId: string) => Promise<IngestWorkspace | null>,
    createWorkspace: (state: IngestState) => Promise<IngestWorkspace>,
    listRuns: () => Promise<string[]>,
    config: IngestConfig,
  ) {
    this.vault = vault;
    this.manifest = manifest;
    this.journal = journal;
    this.indexService = indexService;
    this.lintService = lintService;
    this.openWorkspace = openWorkspace;
    this.createWorkspace = createWorkspace;
    this.listRuns = listRuns;
    this.config = config;
  }

  /** Pick an input, refuse duplicates, open a staging run. */
  async prepare(inputPath?: string): Promise<PrepareOutcome> {
    if (this.config.recoverIncompleteRuns) await this.recover();

    const input = inputPath ? this.resolveInput(inputPath) : await this.pickInbox();
    const info = await stat(input);
    if (!info.isFile()) throw new Error(`${input} is not a file`);

    const sha = await sha256File(input);
    const duplicate = await this.findDuplicate(sha);
    if (duplicate) {
      return { kind: "duplicate", input_path: input, input_sha256: sha, existing: duplicate };
    }

    const now = new Date().toISOString();
    const state: IngestState = {
      run_id: uuidv7(),
      status: "prepared",
      input_path: input,
      input_sha256: sha,
      input_original_name: basename(input),
      source_id: newSourceId(),
      created_at: now,
      updated_at: now,
      lint_rounds: 0,
    };
    await this.createWorkspace(state);
    this.activeRunId = state.run_id;
    return {
      kind: "prepared",
      run_id: state.run_id,
      source_id: state.source_id,
      input_path: state.input_path,
      input_sha256: state.input_sha256,
      input_original_name: state.input_original_name,
      from_inbox: this.isInInbox(state.input_path),
    };
  }

  /** Write one candidate Markdown file into the run's staging area. */
  async stage(request: StageRequest, runId?: string): Promise<StagedChange> {
    const { workspace, state } = await this.loadRun(runId);
    if (!OPEN_STATUSES.includes(state.status)) {
      throw new Error(`run ${state.run_id} is ${state.status}; its staging area is closed`);
    }
    if (!request.content.trim()) throw new Error("candidate content is empty");

    const target = await this.resolveTarget(request, state, workspace);
    const published = await this.vault.read(target);
    const action: ChangeAction = request.action === "update" ? "update" : "create";
    if (action === "update" && !published) throw new Error(`${target} is not in the vault; stage it as create`);
    if (action === "create" && published) throw new Error(`${target} already exists; stage it as update`);

    const change = await workspace.writeCandidate({
      kind: request.kind,
      action,
      target,
      content: request.content,
      ...(request.id ? { id: request.id } : {}),
    });
    if (action === "update" && published) {
      await workspace.recordBaseHashes(new Map([[target, sha256Document(published)]]));
      change.base_sha256 = sha256Document(published);
    }

    state.status = "processing";
    state.updated_at = new Date().toISOString();
    await workspace.saveState(state);
    return change;
  }

  async listStage(runId?: string): Promise<{
    run_id: string;
    status: IngestState["status"];
    changes: StagedChange[];
  }> {
    const { workspace, state } = await this.loadRun(runId);
    return { run_id: state.run_id, status: state.status, changes: await workspace.listChanges() };
  }

  /** Allocate a knowledge id before the note is written, so it can be linked. */
  async allocateKnowledgeId(
    type: KnowledgeType,
    runId?: string,
  ): Promise<{ id: string; target: string }> {
    const { workspace, state } = await this.loadRun(runId);
    if (!OPEN_STATUSES.includes(state.status)) {
      throw new Error(`run ${state.run_id} is ${state.status}; cannot allocate ids`);
    }
    const id = newKnowledgeId();
    state.allocated_ids = [...(state.allocated_ids ?? []), id];
    state.updated_at = new Date().toISOString();
    await workspace.saveState(state);
    return { id, target: knowledgePath(type, id) };
  }

  async readStage(stagedPath: string, runId?: string): Promise<string | null> {
    const { workspace } = await this.loadRun(runId);
    return workspace.readCandidate(stagedPath);
  }

  async readCandidateByTarget(target: string, runId?: string): Promise<string | null> {
    const { workspace } = await this.loadRun(runId);
    return workspace.readCandidateByTarget(target);
  }

  async lint(runId?: string, target?: string[]): Promise<LintReport> {
    const { state } = await this.loadRun(runId);
    return this.lintService.lint({ scope: "staged", runId: state.run_id, target });
  }

  /** Validate then publish. Refuses on any lint error or a changed input. */
  async commit(runId?: string): Promise<CommitResult> {
    const { workspace, state } = await this.loadRun(runId);
    if (state.status === "committed" || state.status === "index_pending") {
      return { ok: true, run_id: state.run_id, status: state.status, published: [] };
    }
    if (!OPEN_STATUSES.includes(state.status)) {
      return {
        ok: false,
        run_id: state.run_id,
        status: state.status,
        published: [],
        error: `run is ${state.status}; recover it before committing again`,
      };
    }

    const currentSha = await sha256File(state.input_path).catch(() => "");
    if (currentSha !== state.input_sha256) {
      state.status = "failed";
      state.error = "input document changed after prepare";
      state.updated_at = new Date().toISOString();
      await workspace.saveState(state);
      return { ok: false, run_id: state.run_id, status: state.status, published: [], error: state.error };
    }

    state.status = "validating";
    state.lint_rounds += 1;
    state.updated_at = new Date().toISOString();
    await workspace.saveState(state);

    const report = await this.lintService.lint({ scope: "staged", runId: state.run_id });
    state.last_lint_errors = report.errors.length;
    await workspace.saveState(state);
    if (!report.ok) {
      if (state.lint_rounds >= this.config.maxLintRetries) {
        state.status = "failed";
        state.error = `lint failed ${state.lint_rounds} times; retry limit reached (staging kept for inspection)`;
        await workspace.saveState(state);
        return {
          ok: false,
          run_id: state.run_id,
          status: state.status,
          published: [],
          report,
          error: state.error,
        };
      }
      return { ok: false, run_id: state.run_id, status: state.status, published: [], report };
    }

    const changes = await workspace.listChanges();
    const contents = new Map<string, string>();
    for (const change of changes) {
      const text = await workspace.readCandidate(change.staged_path);
      if (text === null) throw new Error(`staged candidate ${change.staged_path} disappeared`);
      contents.set(change.target, text);
    }

    const backupDir = this.backupDir(state.run_id);
    const steps: JournalStep[] = changes.map((change) => {
      const step: JournalStep = {
        target: change.target,
        staged_path: join(workspace.runDir, change.staged_path),
        action: change.action,
      };
      if (change.action === "update") step.backup_path = join(backupDir, change.target);
      return step;
    });

    const journal: CommitJournal = {
      run_id: state.run_id,
      status: "committing",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      steps,
      originals: [
        { from: state.input_path, to: sourceOriginalPath(state.source_id, state.input_original_name) },
      ],
      input_path: state.input_path,
      input_sha256: state.input_sha256,
      source_id: state.source_id,
      remove_inbox: this.isInInbox(state.input_path),
    };

    await this.journal.begin(journal);
    state.status = "committing";
    state.updated_at = new Date().toISOString();
    await workspace.saveState(state);

    try {
      await this.vault.publish(
        changes.map((change) => ({ target: change.target, content: contents.get(change.target) ?? "" })),
        { backupDir },
      );
      for (const original of journal.originals) {
        await this.vault.copyIntoVault(original.from, original.to);
      }
      await this.mergeManifest(state, changes, contents);
    } catch (error) {
      // Keep the journal at "committing"; recovery finishes or undoes the run.
      state.error = messageOf(error);
      await workspace.saveState(state);
      return { ok: false, run_id: state.run_id, status: state.status, published: [], error: state.error };
    }

    journal.status = "committed";
    journal.updated_at = new Date().toISOString();
    await this.journal.save(journal);

    state.status = "committed";
    state.updated_at = new Date().toISOString();
    await workspace.saveState(state);

    const indexSynced = await this.syncIndex(state, workspace);

    if (journal.remove_inbox) {
      await this.vault.remove(this.vault.toRelative(state.input_path)).catch(() => undefined);
    }
    await workspace.cleanup();
    if (!this.config.keepTransactions) await this.journal.retire(state.run_id);

    return {
      ok: true,
      run_id: state.run_id,
      status: state.status,
      published: changes.map((change) => change.target),
      index_synced: indexSynced,
    };
  }

  /**
   * Finish or undo runs left mid-commit, retry pending index syncs, and report
   * work still waiting in staging so a human can decide.
   */
  async recover(): Promise<RecoveryReport> {
    const report: RecoveryReport = { completed: [], rolled_back: [], index_retried: [], staging_kept: [] };

    for (const journal of await this.journal.list()) {
      if (journal.status === "committing") {
        if (await this.rollForward(journal)) report.completed.push(journal.run_id);
        else {
          await this.rollBack(journal);
          report.rolled_back.push(journal.run_id);
        }
      } else if (!this.config.keepTransactions) {
        await this.journal.retire(journal.run_id);
      }
    }

    for (const runId of await this.listRuns()) {
      const workspace = await this.openWorkspace(runId);
      if (!workspace) continue;
      const state = await workspace.readState();
      if (state.status === "index_pending") {
        if (await this.syncIndex(state, workspace)) {
          report.index_retried.push(runId);
          await workspace.cleanup();
          await this.journal.retire(runId);
        }
      } else if (state.status === "committed") {
        await workspace.cleanup();
        await this.journal.retire(runId);
      } else if (OPEN_STATUSES.includes(state.status)) {
        report.staging_kept.push(runId);
      }
    }
    return report;
  }

  /** Drop a run that will never be committed, keeping nothing behind. */
  async abandon(runId?: string): Promise<{ run_id: string; abandoned: boolean }> {
    const { workspace, state } = await this.loadRun(runId);
    if (state.status === "committing") {
      throw new Error(`run ${state.run_id} is mid-commit; recover it instead of abandoning it`);
    }
    await workspace.cleanup();
    await this.journal.retire(state.run_id);
    return { run_id: state.run_id, abandoned: true };
  }

  async status(runId?: string): Promise<IngestState> {
    const { state } = await this.loadRun(runId);
    return state;
  }

  private async rollForward(journal: CommitJournal): Promise<boolean> {
    const contents: Array<{ target: string; content: string }> = [];
    for (const step of journal.steps) {
      try {
        contents.push({ target: step.target, content: await readFile(step.staged_path, "utf8") });
      } catch {
        return false; // Candidate gone: roll back instead of guessing.
      }
    }
    await this.vault.publish(contents, { backupDir: this.backupDir(journal.run_id) });
    for (const original of journal.originals) {
      await this.vault.copyIntoVault(original.from, original.to);
    }
    await this.manifest.save(this.manifest.rebuild(await this.vault.snapshot()));
    journal.status = "committed";
    journal.updated_at = new Date().toISOString();
    await this.journal.save(journal);
    if (journal.remove_inbox) {
      await this.vault.remove(this.vault.toRelative(journal.input_path)).catch(() => undefined);
    }
    try {
      await this.indexService.sync();
    } catch {
      // Index is rebuildable; recovery still counts as complete.
    }
    const workspace = await this.openWorkspace(journal.run_id);
    if (workspace) {
      const state = await workspace.readState();
      state.status = "committed";
      state.updated_at = new Date().toISOString();
      await workspace.saveState(state);
      await workspace.cleanup();
    }
    if (!this.config.keepTransactions) await this.journal.retire(journal.run_id);
    return true;
  }

  private async rollBack(journal: CommitJournal): Promise<void> {
    for (const step of journal.steps) {
      if (step.action === "update" && step.backup_path) {
        try {
          const content = await readFile(step.backup_path, "utf8");
          await this.vault.publish([{ target: step.target, content }]);
        } catch {
          // No backup means the file was never replaced; nothing to undo.
        }
      } else if (step.action === "create") {
        await this.vault.remove(step.target).catch(() => undefined);
      }
    }
    journal.status = "rolled_back";
    journal.updated_at = new Date().toISOString();
    await this.journal.save(journal);
    const workspace = await this.openWorkspace(journal.run_id);
    if (workspace) {
      const state = await workspace.readState();
      state.status = "failed";
      state.error = "commit was rolled back during recovery";
      state.updated_at = new Date().toISOString();
      await workspace.saveState(state);
    }
  }

  private async mergeManifest(
    state: IngestState,
    changes: StagedChange[],
    contents: Map<string, string>,
  ): Promise<void> {
    const current = await this.manifest.load();
    const entries = new Map<string, ManifestEntry>();
    for (const entry of [...current.sources, ...current.knowledge]) entries.set(entry.id, entry);

    entries.set(state.source_id, {
      id: state.source_id,
      kind: "source",
      path: sourceDocPath(state.source_id),
      sha256: state.input_sha256,
      ingested_at: new Date().toISOString().slice(0, 10),
      schema_version: this.config.schemaVersion,
    });

    for (const change of changes) {
      if (change.kind !== "knowledge") continue;
      const parsed = parseMarkdown(contents.get(change.target) ?? "");
      const id = parsed.frontmatter.id;
      if (typeof id !== "string") continue;
      entries.set(id, {
        id,
        kind: "knowledge",
        path: change.target,
        schema_version: this.config.schemaVersion,
      });
    }

    const all = [...entries.values()];
    await this.manifest.save({
      schema_version: this.config.schemaVersion,
      updated_at: new Date().toISOString(),
      sources: all.filter((entry) => entry.kind === "source"),
      knowledge: all.filter((entry) => entry.kind === "knowledge"),
    });
  }

  private async syncIndex(state: IngestState, workspace: IngestWorkspace): Promise<boolean> {
    try {
      await this.indexService.sync();
      state.index_pending = false;
      state.updated_at = new Date().toISOString();
      await workspace.saveState(state);
      return true;
    } catch (error) {
      state.index_pending = true;
      state.status = "index_pending";
      state.updated_at = new Date().toISOString();
      await workspace.saveState(state);
      void error;
      return false;
    }
  }

  private async resolveTarget(
    request: StageRequest,
    state: IngestState,
    workspace: IngestWorkspace,
  ): Promise<string> {
    switch (request.kind) {
      case "source":
        return sourceDocPath(state.source_id);
      case "index":
        return INDEX_DOC_PATH;
      case "map":
        return mapPathFor(request);
      case "knowledge":
        return this.resolveKnowledgeTarget(request, workspace, state);
    }
  }

  private async resolveKnowledgeTarget(
    request: StageRequest,
    workspace: IngestWorkspace,
    state: IngestState,
  ): Promise<string> {
    if (request.action === "update") {
      if (!request.id) throw new Error("knowledge updates need the published id");
      const type = await this.publishedType(request.id, request.type);
      return knowledgePath(type, request.id);
    }
    if (!isKnowledgeType(request.type)) {
      throw new Error("knowledge candidates need a type: concept, method, topic or question");
    }
    if (request.id) {
      const staged = await workspace.listChanges();
      const known =
        staged.some((change) => change.kind === "knowledge" && change.id === request.id) ||
        (state.allocated_ids ?? []).includes(request.id);
      if (!known) {
        throw new Error(
          `unknown knowledge id ${request.id}; call wiki_allocate_id first and pass the id it returns`,
        );
      }
      return knowledgePath(request.type, request.id);
    }
    return knowledgePath(request.type, newKnowledgeId());
  }

  private async publishedType(id: string, requested?: KnowledgeType): Promise<KnowledgeType> {
    if (isKnowledgeType(requested)) return requested;
    const snapshot = await this.vault.snapshot();
    const note = snapshot.knowledge.find((candidate) => candidate.id === id);
    if (note && isKnowledgeType(note.frontmatter.type)) return note.frontmatter.type;
    throw new Error(`cannot determine the type of ${id}`);
  }

  private async loadRun(runId?: string): Promise<{ workspace: IngestWorkspace; state: IngestState }> {
    const id = await this.resolveRunId(runId);
    const workspace = await this.openWorkspace(id);
    if (!workspace) throw new Error(`unknown ingest run: ${id}`);
    return { workspace, state: await workspace.readState() };
  }

  private async resolveRunId(runId?: string): Promise<string> {
    if (runId) return runId;
    if (this.activeRunId) return this.activeRunId;
    const newest = (await this.listRuns()).at(-1);
    if (!newest) throw new Error("no ingest run is open; start one with /wiki-ingest");
    return newest;
  }

  private async findDuplicate(sha: string): Promise<{ id: string; path: string } | undefined> {
    const fromManifest = await this.manifest.findBySha(sha);
    if (fromManifest) return { id: fromManifest.id, path: fromManifest.path };
    const source = (await this.vault.snapshot()).sources.find(
      (candidate) => candidate.frontmatter.sha256 === sha,
    );
    return source ? { id: source.id, path: source.path } : undefined;
  }

  private async pickInbox(): Promise<string> {
    const first = (await this.vault.listInbox())[0];
    if (!first) throw new Error(`inbox is empty (${this.config.inboxDir}/); pass a file path`);
    return first;
  }

  private resolveInput(inputPath: string): string {
    return isAbsolute(inputPath) ? inputPath : resolve(this.vault.root, inputPath);
  }

  private isInInbox(path: string): boolean {
    const rel = relative(this.vault.root, path).split("\\").join("/");
    return rel.startsWith(`${this.config.inboxDir}/`);
  }

  private backupDir(runId: string): string {
    return join(this.vault.root, ".wiki", "transactions", runId, "backups");
  }
}

function mapPathFor(request: StageRequest): string {
  const raw = (request.target ?? request.id ?? "").replace(/^maps\//, "").replace(/\.md$/, "");
  if (!raw || !isSafeRelativePath(raw)) throw new Error("map candidates need a plain name, e.g. AI");
  return mapPath(raw);
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? "original";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
