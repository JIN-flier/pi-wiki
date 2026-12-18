/**
 * Ingest lifecycle: plan, prepare, stage, validate, commit, recover.
 *
 * The skill/LLM decides knowledge; this service decides which inbox file is
 * next, identity, paths, publication order and what a crash leaves behind.
 * Nothing is published that staged lint has not approved, and no inbox file is
 * ever deleted or moved: the manifest and the ledger decide what is done.
 */
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  INDEX_DOC_PATH,
  isSafeRelativePath,
  knowledgePath,
  mapPath,
  newKnowledgeId,
  newSourceId,
  parseEntityStem,
  slugify,
  sourceDocPath,
  sourceOriginalPath,
  uuidv7,
} from "../domain/identity.ts";
import { isKnowledgeType } from "../domain/knowledge.ts";
import { WikiError } from "../domain/errors.ts";
import type { KnowledgeType } from "../domain/knowledge.ts";
import { fileDigest, sha256Document, sha256File, sha256Text } from "../adapters/validation/hash.ts";
import { parseMarkdown } from "../adapters/validation/frontmatter.ts";
import { planIngest } from "../domain/ingest-queue.ts";
import type { InboxFile, IngestPlan } from "../domain/ingest-queue.ts";
import type { IngestLedger } from "../ports/ingest-ledger.ts";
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
import type { CommitJournal, JournalError, JournalFile, JournalStep, TransactionStore } from "../ports/transaction-store.ts";
import type { VaultRepository } from "../ports/vault-repository.ts";

export interface IngestConfig {
  /** Directory for small committed-run markers used for idempotent commit retries. */
  committedDir?: string;
  schemaVersion: number;
  maxLintRetries: number;
  maxAttempts: number;
  recoverIncompleteRuns: boolean;
  keepTransactions: boolean;
}

export interface PreparedRun {
  kind: "prepared";
  run_id: string;
  source_id: string;
  input_path: string;
  input_sha256: string;
  input_original_name: string;
  /** Inbox files this batch still has to offer after this one. */
  remaining: number;
}

/** Nothing to do: every inbox file is ingested, quarantined or already open. */
export interface EmptyPlan {
  kind: "empty";
  plan: IngestPlan;
}

export type PrepareOutcome = PreparedRun | EmptyPlan;

export interface StageRequest {
  kind: ChangeKind;
  action: ChangeAction;
  id?: string;
  type?: KnowledgeType;
  /** Explicit name or path for map candidates. */
  target?: string;
  /** Readable half of the file name when the title has no Latin letters. */
  slug?: string;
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
  index_pending: string[];
  errors: JournalError[];
  staging_kept: string[];
}

const OPEN_STATUSES: IngestState["status"][] = [
  "prepared",
  "processing",
  "validating",
  "ready_to_commit",
];

export class IngestService {
  /**
   * Hash per inbox file, kept while size and mtime are unchanged. `commit`
   * re-hashes the input before publishing, so a stale entry here can only
   * mis-order the queue, never publish bytes nobody read.
   */
  private readonly hashCache = new Map<string, { size: number; mtimeMs: number; sha256: string }>();

  private readonly vault: VaultRepository;
  private readonly manifest: ManifestRepository;
  private readonly journal: TransactionStore;
  private readonly ledger: IngestLedger;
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
    ledger: IngestLedger,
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
    this.ledger = ledger;
    this.indexService = indexService;
    this.lintService = lintService;
    this.openWorkspace = openWorkspace;
    this.createWorkspace = createWorkspace;
    this.listRuns = listRuns;
    this.config = config;
  }

  /**
   * Decide what the inbox still owes, from disk. Recovers interrupted runs
   * first, so a crashed commit is finished or undone before it counts.
   */
  async plan(): Promise<IngestPlan> {
    if (this.config.recoverIncompleteRuns) {
      const { errors } = await this.recover();
      if (errors.length) {
        throw new Error(errors.map((e) => `Recovery failed for ${e.run_id}: ${e.error}`).join("\n"));
      }
    }

    const inbox: InboxFile[] = [];
    for (const path of await this.vault.listInbox()) {
      inbox.push(await this.describeInboxFile(path));
    }

    const openRuns: Array<{ run_id: string; input_sha256: string }> = [];
    for (const runId of await this.listRuns()) {
      const workspace = await this.openWorkspace(runId);
      if (!workspace) continue;
      const state = await workspace.readState();
      if (!OPEN_STATUSES.includes(state.status)) continue;
      // Validate the run's change manifest while planning; a damaged staging
      // area is reported instead of being silently replaced.
      await workspace.listChanges();
      openRuns.push({ run_id: state.run_id, input_sha256: state.input_sha256 });
    }

    return planIngest({
      inbox,
      ingested: await this.ingestedShas(inbox),
      ledger: (await this.ledger.load()).entries,
      openRuns,
      maxAttempts: this.config.maxAttempts,
    });
  }

  /**
   * Open one staging run for the next new inbox file. The queue comes from
   * disk every time, so no batch position has to be remembered anywhere.
   */
  async prepareNext(): Promise<PrepareOutcome> {
    const plan = await this.plan();
    if (!plan.next) return { kind: "empty", plan };

    const input = plan.next.path;
    const sha = plan.next.sha256;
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
    return {
      kind: "prepared",
      run_id: state.run_id,
      source_id: state.source_id,
      input_path: state.input_path,
      input_sha256: state.input_sha256,
      input_original_name: state.input_original_name,
      remaining: plan.next.remaining,
    };
  }

  /** Write one candidate Markdown file into the run's staging area. */
  async stage(request: StageRequest, runId: string): Promise<StagedChange> {
    const { workspace, state } = await this.loadRun(runId);
    if (!OPEN_STATUSES.includes(state.status)) {
      throw new Error(`run ${state.run_id} is ${state.status}; its staging area is closed`);
    }
    if (!request.content.trim()) throw new Error("candidate content is empty");

    // The first write fixes the file name. A rewrite of the same id reuses it,
    // so an edited title cannot leave a second candidate for one id behind.
    if (request.kind === "source" && request.id !== undefined && request.id !== state.source_id) {
      throw new Error(`source id must match this run's source ${state.source_id}`);
    }
    const id = request.kind === "source" ? state.source_id : request.kind === "knowledge" ? request.id : undefined;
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
      ...(id ? { id } : {}),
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

  async listStage(runId: string): Promise<{
    run_id: string;
    status: IngestState["status"];
    changes: StagedChange[];
  }> {
    const { workspace, state } = await this.loadRun(runId);
    return { run_id: state.run_id, status: state.status, changes: await workspace.listChanges() };
  }

  /**
   * Allocate a knowledge id before the note is written, so it can be linked.
   *
   * `target` is advisory: it is derived from the `type` and, when given, the
   * `slug`. `stage` decides the real name from the candidate's title, so a slug
   * passed here and a title passed there can disagree; the staged target wins.
   */
  async allocateKnowledgeId(
    type: KnowledgeType,
    runId: string,
    slug?: string,
  ): Promise<{ id: string; target?: string }> {
    const { workspace, state } = await this.loadRun(runId);
    if (!OPEN_STATUSES.includes(state.status)) {
      throw new Error(`run ${state.run_id} is ${state.status}; cannot allocate ids`);
    }
    const id = newKnowledgeId();
    state.allocated_ids = [...(state.allocated_ids ?? []), id];
    state.updated_at = new Date().toISOString();
    await workspace.saveState(state);
    const readable = normalizeSlug(slug);
    return readable ? { id, target: knowledgePath(type, id, readable) } : { id };
  }

  async readStage(stagedPath: string, runId: string): Promise<string | null> {
    const { workspace } = await this.loadRun(runId);
    return workspace.readCandidate(stagedPath);
  }

  async readCandidateByTarget(target: string, runId: string): Promise<string | null> {
    const { workspace } = await this.loadRun(runId);
    return workspace.readCandidateByTarget(target);
  }

  async lint(runId: string, target?: string[]): Promise<LintReport> {
    const { state } = await this.loadRun(runId);
    return this.lintService.lint({ scope: "staged", runId: state.run_id, target });
  }

  /** Validate then publish. Refuses on any lint error or a changed input. */
  async commit(runId: string): Promise<CommitResult> {
    let loaded: { workspace: IngestWorkspace; state: IngestState };
    try {
      loaded = await this.loadRun(runId);
    } catch (error) {
      if (error instanceof WikiError && error.code === "RUN_NOT_FOUND" && await this.wasCommitted(runId)) {
        return { ok: true, run_id: runId, status: "committed", published: [], index_synced: true };
      }
      throw error;
    }
    const { workspace, state } = loaded;
    if (state.status === "committed" || state.status === "index_pending") {
      return {
        ok: true,
        run_id: state.run_id,
        status: state.status,
        published: [],
        index_synced: state.status === "committed",
      };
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

    let currentSha: string;
    try {
      currentSha = await sha256File(state.input_path);
    } catch (error) {
      return {
        ok: false,
        run_id: state.run_id,
        status: state.status,
        published: [],
        error: `Cannot read ${state.input_path}. Restore access and retry: ${messageOf(error)}`,
      };
    }
    if (currentSha !== state.input_sha256) {
      state.status = "failed";
      state.error = "input document changed after prepare";
      state.updated_at = new Date().toISOString();
      await workspace.saveState(state);
      await this.recordFailure(state);
      // The bytes this staging was built from are gone, so no recovery can ever
      // publish it: drop it instead of leaking one directory per edit.
      await this.discardRuns(state.input_sha256);
      return { ok: false, run_id: state.run_id, status: state.status, published: [], error: state.error };
    }

    state.status = "validating";
    state.updated_at = new Date().toISOString();
    await workspace.saveState(state);

    const report = await this.lintService.lint({ scope: "staged", runId: state.run_id });
    state.lint_rounds += 1;
    state.last_lint_errors = report.errors.length;
    await workspace.saveState(state);
    if (!report.ok) {
      if (state.lint_rounds >= this.config.maxLintRetries) {
        state.status = "failed";
        state.error = `lint failed ${state.lint_rounds} times; retry limit reached`;
        await workspace.saveState(state);
        await this.recordFailure(state);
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
    const source = changes.find(change => change.kind === "source");
    if (!source) throw new Error("Source disappeared after validation");
    const sourceOriginalTarget = sourceOriginalPath(
      state.source_id, state.input_original_name, slugOfTarget(source.target),
    );
    if (sourceOriginalTarget === source.target) {
      throw new Error(`Original would overwrite the source note: ${source.target}`);
    }

    const contents = new Map<string, string>();
    const steps: JournalStep[] = [];
    for (const change of changes) {
      const text = await workspace.readCandidate(change.staged_path);
      if (text === null) throw new Error(`staged candidate ${change.staged_path} disappeared`);
      contents.set(change.target, text);
      const before = await this.beforePublish(state.run_id, change.target);
      if ((change.action === "create") !== (before.before_sha256 === null)) {
        throw new Error(`Target changed during validation: ${change.target}`);
      }
      steps.push({
        target: change.target,
        staged_path: join(workspace.runDir, change.staged_path),
        action: change.action,
        sha256: sha256Text(text),
        ...before,
      });
    }

    const journal: CommitJournal = {
      run_id: state.run_id,
      status: "committing",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      steps,
      originals: [{
        from: state.input_path,
        to: sourceOriginalTarget,
        ...await this.beforePublish(state.run_id, sourceOriginalTarget),
      }],
      input_path: state.input_path,
      input_sha256: state.input_sha256,
      source_id: state.source_id,
    };

    await this.journal.begin(journal);
    state.status = "committing";
    state.updated_at = new Date().toISOString();
    await workspace.saveState(state);

    try {
      await this.publishFiles(journal);
      await this.mergeManifest(state, changes, contents);
    } catch (error) {
      // Keep the journal at "committing"; recovery finishes or undoes the run.
      state.error = messageOf(error);
      await workspace.saveState(state);
      return { ok: false, run_id: state.run_id, status: state.status, published: [], error: state.error };
    }

    const indexSynced = await this.finish(journal, workspace);
    return {
      ok: true,
      run_id: state.run_id,
      status: indexSynced ? "committed" : "index_pending",
      published: changes.map((change) => change.target),
      index_synced: indexSynced,
    };
  }

  /**
   * Finish or undo runs left mid-commit, retry pending index syncs, and report
   * work still waiting in staging so a human can decide.
   */
  async recover(): Promise<RecoveryReport> {
    const report: RecoveryReport = {
      completed: [], rolled_back: [], index_retried: [], index_pending: [], staging_kept: [], errors: [],
    };
    const seen = new Set<string>();
    for (const journal of await this.journal.list()) {
      const id = journal.run_id;
      seen.add(id);
      if ("error" in journal) {
        report.errors.push(journal);
        continue;
      }
      try {
        const workspace = await this.openWorkspace(id);
        const retry = journal.status === "index_pending" ||
          (journal.status === "committed" && workspace && (await workspace.readState()).status === "index_pending");
        if (journal.status === "committing") {
          if (await this.canRollForward(journal)) {
            await this.publishFiles(journal);
            await this.manifest.save(this.manifest.rebuild(await this.vault.snapshot()));
          } else {
            journal.status = "rolling_back";
            await this.journal.save(journal);
          }
        }
        if (journal.status === "rolling_back") {
          await this.rollBack(journal, workspace);
          report.rolled_back.push(id);
        } else if (journal.status === "committing" || retry) {
          const synced = await this.finish(journal, workspace);
          if (!retry) report.completed.push(id);
          if (retry && synced) report.index_retried.push(id);
          if (!synced) report.index_pending.push(id);
        } else {
          if (journal.status === "committed") await workspace?.cleanup();
          if (!this.config.keepTransactions) await this.journal.retire(id);
        }
      } catch (error) {
        report.errors.push({ run_id: id, error: messageOf(error) });
      }
    }

    for (const runId of await this.listRuns()) {
      if (seen.has(runId)) continue;
      const workspace = await this.openWorkspace(runId);
      if (!workspace) continue;
      const state = await workspace.readState();
      if (state.status === "committing" || state.status === "index_pending") {
        report.errors.push({ run_id: runId, error: "Missing transaction journal" });
      } else if (state.status === "committed") {
        await workspace.cleanup();
      } else if (OPEN_STATUSES.includes(state.status)) {
        report.staging_kept.push(runId);
      }
    }
    return report;
  }

  /** Discard the staging workspace of an unpublished run. */
  async abandon(runId: string): Promise<{ run_id: string; abandoned: boolean }> {
    const { workspace, state } = await this.loadRun(runId);
    if (state.status === "committing" || state.status === "index_pending") {
      throw new Error(`run ${state.run_id} is mid-commit; recover it instead of abandoning it`);
    }
    await this.discardWorkspace(workspace);
    return { run_id: state.run_id, abandoned: true };
  }

  async status(runId: string): Promise<IngestState> {
    const { state } = await this.loadRun(runId);
    return state;
  }

  private async beforePublish(id: string, target: string): Promise<JournalFile> {
    const hash = await fileDigest(this.vault.absolute(target));
    return {
      before_sha256: hash,
      backup_path: hash ? join(this.journal.backupDir(id), target) : undefined,
    };
  }

  private async canRollForward(journal: CommitJournal): Promise<boolean> {
    for (const step of journal.steps) {
      const candidate = await fileDigest(step.staged_path);
      if (!candidate || (step.sha256 && candidate !== step.sha256)) return false;
      step.sha256 ??= candidate;
    }
    for (const original of journal.originals) {
      if (await fileDigest(this.vault.absolute(original.to)) === journal.input_sha256) continue;
      if (await fileDigest(original.from) !== journal.input_sha256) return false;
    }
    return true;
  }

  private async publishFiles(journal: CommitJournal): Promise<void> {
    for (const { file, target, source, sha256 } of journalFiles(journal)) {
      const current = await fileDigest(this.vault.absolute(target));
      if (current === sha256) continue;
      if (file.before_sha256 === undefined && "action" in file && file.action === "update") {
        throw new Error(`Legacy journal cannot prove the previous contents of ${target}`);
      }
      if (file.applied || current !== (file.before_sha256 ?? null)) {
        throw new Error(`Target changed during recovery: ${target}`);
      }
      await this.vault.copyIntoVault(source, target, {
        backupDir: this.journal.backupDir(journal.run_id),
        beforeSha256: current,
        sha256,
      });
      file.applied = true;
      await this.journal.save(journal);
    }
  }

  private async rollBack(journal: CommitJournal, workspace: IngestWorkspace | null): Promise<void> {
    const failures: string[] = [];
    for (const { file, target, sha256 } of journalFiles(journal)) {
      try {
        const current = await fileDigest(this.vault.absolute(target));
        if (current === file.before_sha256) continue;
        if (file.before_sha256 === undefined && !file.backup_path && current === null) continue;
        if (file.before_sha256 === undefined || (current && current !== sha256)) {
          throw new Error("cannot establish ownership of current bytes");
        }
        if (file.before_sha256 === null) {
          await this.vault.remove(target);
        } else {
          if (!file.backup_path) throw new Error("missing backup path");
          await this.vault.copyIntoVault(file.backup_path, target, {
            sha256: file.before_sha256,
            beforeSha256: current,
          });
        }
        if (await fileDigest(this.vault.absolute(target)) !== file.before_sha256) {
          throw new Error("rollback did not restore the original bytes");
        }
      } catch (error) {
        failures.push(`${target}: ${messageOf(error)}`);
      }
    }
    if (failures.length) throw new Error(failures.join("\n"));
    if (await this.manifest.findById(journal.source_id)) {
      await this.manifest.save(this.manifest.rebuild(await this.vault.snapshot()));
    }
    if (workspace) {
      const state = await workspace.readState();
      state.status = "failed";
      state.error = "commit was rolled back during recovery";
      state.updated_at = new Date().toISOString();
      await workspace.saveState(state);
    }
    journal.status = "rolled_back";
    journal.updated_at = new Date().toISOString();
    await this.journal.save(journal);
    if (!this.config.keepTransactions) await this.journal.retire(journal.run_id);
  }

  private async mergeManifest(
    state: IngestState,
    changes: StagedChange[],
    contents: Map<string, string>,
  ): Promise<void> {
    const current = await this.manifest.load();
    const entries = new Map<string, ManifestEntry>();
    for (const entry of [...current.sources, ...current.knowledge]) entries.set(entry.id, entry);

    const sourceChange = changes.find((change) => change.kind === "source");
    if (sourceChange) {
      entries.set(state.source_id, {
        id: state.source_id,
        kind: "source",
        path: sourceChange.target,
        sha256: state.input_sha256,
        ingested_at: new Date().toISOString().slice(0, 10),
        schema_version: this.config.schemaVersion,
      });
    }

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

  private async finish(journal: CommitJournal, workspace: IngestWorkspace | null): Promise<boolean> {
    journal.status = "index_pending";
    journal.updated_at = new Date().toISOString();
    await this.journal.save(journal);
    await this.ledger.clear(journal.input_sha256);
    try {
      await this.indexService.sync();
    } catch (error) {
      if (workspace) {
        const state = await workspace.readState();
        state.status = "index_pending";
        state.index_pending = true;
        state.error = messageOf(error);
        state.updated_at = new Date().toISOString();
        await workspace.saveState(state);
      }
      return false;
    }
    journal.status = "committed";
    journal.updated_at = new Date().toISOString();
    await this.journal.save(journal);
    await this.recordCommitted(journal.run_id);
    await workspace?.cleanup();
    if (!this.config.keepTransactions) await this.journal.retire(journal.run_id);
    return true;
  }

  private async recordCommitted(runId: string): Promise<void> {
    if (!this.config.committedDir) return;
    try {
      await mkdir(this.config.committedDir, { recursive: true });
      await writeFile(
        join(this.config.committedDir, `${runId}.json`),
        `${JSON.stringify({ run_id: runId, status: "committed", committed_at: new Date().toISOString() })}\n`,
        { encoding: "utf8", flag: "wx" },
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }

  private async wasCommitted(runId: string): Promise<boolean> {
    if (!this.config.committedDir) return false;
    try {
      const parsed = JSON.parse(await readFile(join(this.config.committedDir, `${runId}.json`), "utf8")) as { run_id?: string; status?: string };
      return parsed.run_id === runId && parsed.status === "committed";
    } catch {
      return false;
    }
  }

  private async resolveTarget(
    request: StageRequest,
    state: IngestState,
    workspace: IngestWorkspace,
  ): Promise<string> {
    switch (request.kind) {
      case "source": {
        const first = (await workspace.listChanges()).find((change) => change.kind === "source");
        return first?.target ?? sourceDocPath(state.source_id, this.slugFor(request));
      }
      case "index":
        return INDEX_DOC_PATH;
      case "map":
        return mapPathFor(request);
      case "knowledge":
        return this.resolveKnowledgeTarget(request, workspace, state);
    }
  }

  /**
   * The readable half of a file name: an explicit slug wins, otherwise the
   * title is slugified. A title with no Latin letters has no readable form, so
   * the caller must supply one rather than ship `kn-<tail>`.
   */
  private slugFor(request: StageRequest): string {
    const explicit = normalizeSlug(request.slug);
    if (explicit) return explicit;
    const title = parseMarkdown(request.content).frontmatter.title;
    const derived = typeof title === "string" ? slugify(title) : "";
    if (!derived) {
      throw new Error("this title has no Latin letters; pass slug with an English rendering of the title");
    }
    return derived;
  }

  private async resolveKnowledgeTarget(
    request: StageRequest,
    workspace: IngestWorkspace,
    state: IngestState,
  ): Promise<string> {
    const id = request.id;
    if (!id) throw new Error("knowledge candidates need an id; use a published id or call wiki_allocate_id first");
    const first = (await workspace.listChanges()).find((change) => change.kind === "knowledge" && change.id === id);
    if (first) return first.target;
    if (request.action === "update") return this.publishedPath(id);
    if (!isKnowledgeType(request.type)) {
      throw new Error("knowledge candidates need a type: concept, method, topic or question");
    }
    if (!state.allocated_ids?.includes(id)) {
      throw new Error(`unknown knowledge id ${id}; call wiki_allocate_id first and pass the id it returns`);
    }
    return knowledgePath(request.type, id, this.slugFor(request));
  }

  /**
   * Updates keep the path a note was published at. Deriving it again from the
   * title would rename the file on every wording change, and two places do
   * derive names: `slugFor` for a first write, and `slugOfTarget` for a staged
   * candidate. Both are wrong for an entity that already has a file.
   */
  private async publishedPath(id: string): Promise<string> {
    const snapshot = await this.vault.snapshot();
    const note = snapshot.knowledge.find((candidate) => candidate.id === id);
    if (note) return note.path;
    throw new Error(`cannot find published knowledge ${id}`);
  }

  private async loadRun(runId: string): Promise<{ workspace: IngestWorkspace; state: IngestState }> {
    if (typeof runId !== "string" || runId.trim().length === 0) {
      throw new WikiError("RUN_NOT_FOUND", "run_id is required; Core does not remember or guess a current run");
    }
    const workspace = await this.openWorkspace(runId);
    if (!workspace) throw new WikiError("RUN_NOT_FOUND", `unknown ingest run for this vault: ${runId}`);
    return { workspace, state: await workspace.readState() };
  }

  /**
   * Hash one inbox file. An unreadable file gets a verdict instead of an
   * exception: one bad file must not stop the rest of the batch, and it must
   * not look like "nothing new" either.
   */
  private async describeInboxFile(path: string): Promise<InboxFile> {
    try {
      const info = await stat(path);
      const cached = this.hashCache.get(path);
      if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
        return { path, sha256: cached.sha256 };
      }
      const sha256 = await sha256File(path);
      this.hashCache.set(path, { size: info.size, mtimeMs: info.mtimeMs, sha256 });
      return { path, sha256 };
    } catch (error) {
      return { path, error: messageOf(error) };
    }
  }

  /**
   * Every SHA256 the vault already holds. The manifest answers first; a file it
   * does not know is checked against the published sources, so a lost or
   * partial manifest cannot make ingested documents look new again.
   */
  private async ingestedShas(inbox: InboxFile[]): Promise<Set<string>> {
    const ingested = new Set<string>();
    for (const entry of (await this.manifest.load()).sources) {
      if (entry.sha256) ingested.add(entry.sha256);
    }
    const hashed = inbox.flatMap((file) => ("sha256" in file ? [file.sha256] : []));
    if (hashed.every((sha) => ingested.has(sha))) return ingested;
    for (const source of (await this.vault.snapshot()).sources) {
      const sha = source.frontmatter.sha256;
      if (typeof sha === "string") ingested.add(sha);
    }
    return ingested;
  }

  /**
   * Count one failed attempt against the input. A file that reaches
   * `maxAttempts` is quarantined and its staging is dropped, so neither the
   * file nor its runs can hold the queue hostage.
   */
  private async recordFailure(state: IngestState): Promise<void> {
    const entry = await this.ledger.recordAttempt({
      sha256: state.input_sha256,
      file: state.input_original_name,
      error: state.error ?? "ingest failed",
      maxAttempts: this.config.maxAttempts,
    });
    if (entry.status !== "quarantined") return;
    await this.discardRuns(state.input_sha256);
  }

  private async discardWorkspace(workspace: IngestWorkspace): Promise<void> {
    const journal = await this.journal.read(workspace.runId);
    if (journal && journal.status !== "rolled_back" && journal.status !== "committed") {
      throw new Error(`Recover transaction ${workspace.runId} before discarding it`);
    }
    await workspace.cleanup();
    if (journal && !this.config.keepTransactions) await this.journal.retire(workspace.runId);
  }

  /** Drop every staging run for one document, including earlier failed ones. */
  private async discardRuns(inputSha256: string): Promise<void> {
    for (const runId of await this.listRuns()) {
      const workspace = await this.openWorkspace(runId);
      if (!workspace) continue;
      let staged: IngestState;
      try {
        staged = await workspace.readState();
      } catch {
        continue;
      }
      if (staged.input_sha256 !== inputSha256) continue;
      if (staged.status === "committing" || staged.status === "index_pending") continue;
      await this.discardWorkspace(workspace);
    }
  }
}

function* journalFiles(journal: CommitJournal) {
  for (const file of journal.steps) {
    yield { file, target: file.target, source: file.staged_path, sha256: file.sha256 };
  }
  for (const file of journal.originals) {
    yield { file, target: file.to, source: file.from, sha256: journal.input_sha256 };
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

/** An explicit slug is normalised, never accepted verbatim. */
function normalizeSlug(slug: string | undefined): string {
  if (!slug) return "";
  if (!/^[A-Za-z0-9][A-Za-z0-9 -]*$/.test(slug)) {
    throw new Error(`slug ${JSON.stringify(slug)} must be ASCII letters, digits, spaces or hyphens`);
  }
  return slugify(slug);
}

/** The frozen slug of a staged target like `wiki/methods/kn-<slug>-<tail>.md`. */
function slugOfTarget(target: string): string {
  return parseEntityStem(basename(target).replace(/\.md$/, ""))?.slug ?? "";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
