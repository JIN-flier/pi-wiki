/**
 * JSON transaction journal adapter.
 *
 * Layout: `.wiki/transactions/<run-id>/journal.json` plus `backups/` holding the
 * pre-commit copy of every file the run replaces.
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CommitJournal, TransactionStore } from "../../ports/transaction-store.ts";

export class JsonTransactionJournal implements TransactionStore {
  private readonly dir: string;

  constructor(root: string, dirName = ".wiki/transactions") {
    this.dir = join(root, dirName);
  }

  backupDir(runId: string): string {
    return join(this.dir, runId, "backups");
  }

  runDir(runId: string): string {
    return join(this.dir, runId);
  }

  async begin(journal: CommitJournal): Promise<void> {
    await mkdir(this.backupDir(journal.run_id), { recursive: true });
    await this.save(journal);
  }

  async save(journal: CommitJournal): Promise<void> {
    const file = this.fileFor(journal.run_id);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(journal, null, 2)}\n`, "utf8");
  }

  async read(runId: string): Promise<CommitJournal | null> {
    try {
      return JSON.parse(await readFile(this.fileFor(runId), "utf8")) as CommitJournal;
    } catch {
      return null;
    }
  }

  async list(): Promise<CommitJournal[]> {
    let entries;
    try {
      entries = await readdir(this.dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const journals: CommitJournal[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const journal = await this.read(entry.name);
      if (journal) journals.push(journal);
    }
    return journals.sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  async retire(runId: string): Promise<void> {
    const journal = await this.read(runId);
    if (!journal || journal.status === "committing") return;
    await rm(this.runDir(runId), { recursive: true, force: true });
  }

  private fileFor(runId: string): string {
    return join(this.dir, runId, "journal.json");
  }
}
