import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { documentKind, isSafeRelativePath, isSourceId, stemBelongsToId } from "../../domain/identity.ts";
import type { CommitJournal, JournalError, JournalFile, TransactionStore } from "../../ports/transaction-store.ts";
import { writeJsonAtomic } from "../atomic-json.ts";
import { assertConfinedAbsoluteSync } from "../../bootstrap/paths.ts";

function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export class JsonTransactionJournal implements TransactionStore {
  private readonly dir: string;
  private readonly root: string;

  constructor(root: string, dirName = ".wiki/transactions") {
    this.root = root;
    this.dir = join(root, dirName);
  }

  backupDir(runId: string): string {
    return join(this.runDir(runId), "backups");
  }

  runDir(runId: string): string {
    if (!isSafeRelativePath(runId) || runId.includes("/")) throw new Error(`invalid transaction id: ${runId}`);
    return assertConfinedAbsoluteSync(this.root, join(this.dir, runId), "transaction path");
  }

  async begin(journal: CommitJournal): Promise<void> {
    assertConfinedAbsoluteSync(this.root, this.dir, "transaction path");
    await mkdir(this.dir, { recursive: true });
    await mkdir(this.runDir(journal.run_id));
    await this.save(journal);
  }

  async save(journal: CommitJournal): Promise<void> {
    const dir = this.runDir(journal.run_id);
    await writeJsonAtomic(assertConfinedAbsoluteSync(this.root, join(dir, "journal.json"), "transaction path"), journal);
  }

  async read(runId: string): Promise<CommitJournal | null> {
    const dir = this.runDir(runId);
    try {
      await stat(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const file = join(dir, "journal.json");
    const journal: CommitJournal = JSON.parse(await readFile(file, "utf8"));
    const validFile = (entry: JournalFile, target: string) =>
      typeof target === "string" && isSafeRelativePath(target) &&
      (entry.before_sha256 === null
        ? entry.backup_path === undefined
        : isDigest(entry.before_sha256) && entry.backup_path === join(this.backupDir(runId), target));
    if (
      journal?.run_id !== runId || typeof journal.created_at !== "string" ||
      !["committing", "rolling_back", "index_pending", "committed", "rolled_back"].includes(journal.status) ||
      !isDigest(journal.input_sha256) || typeof journal.input_path !== "string" ||
      typeof journal.source_id !== "string" || !isSourceId(journal.source_id) ||
      !Array.isArray(journal.steps) || !journal.steps.every(step =>
        validFile(step, step.target) && typeof step.staged_path === "string" &&
        step.action === (step.before_sha256 === null ? "create" : "update") && isDigest(step.sha256)) ||
      !Array.isArray(journal.originals) || journal.originals.length !== 1 || !journal.originals.every(original =>
        validFile(original, original.to) && original.from === journal.input_path)
    ) throw new Error(`Invalid transaction journal: ${file}`);
    const sources = journal.steps.filter(step => documentKind(step.target) === "source");
    const source = sources[0]?.target;
    const original = journal.originals[0]!.to;
    if (!source || sources.length !== 1 || !stemBelongsToId(basename(source, ".md"), journal.source_id, "src") ||
        dirname(original) !== dirname(source) || basename(original) !== basename(journal.input_path) || original === source) {
      throw new Error(`Inconsistent source or original in ${file}`);
    }
    return journal;
  }

  async list(): Promise<Array<CommitJournal | JournalError>> {
    let entries;
    try {
      entries = await readdir(this.dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const journals: CommitJournal[] = [];
    const errors: JournalError[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const journal = await this.read(entry.name);
        if (journal) journals.push(journal);
      } catch (error) {
        errors.push({ run_id: entry.name, error: String(error) });
      }
    }
    journals.sort((a, b) => a.created_at.localeCompare(b.created_at));
    return [...journals, ...errors];
  }

  async retire(runId: string): Promise<void> {
    const journal = await this.read(runId);
    if (journal?.status !== "committed" && journal?.status !== "rolled_back") return;
    await rm(this.runDir(runId), { recursive: true, force: true });
  }
}
