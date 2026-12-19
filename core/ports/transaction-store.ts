/**
 * Port: the commit journal.
 *
 * A filesystem cannot publish N files atomically. The journal records what was
 * about to happen plus a backup, so a crash mid-commit is finished or undone on
 * the next run instead of guessed at.
 */

export interface JournalFile {
  /** Null means the target did not exist. */
  before_sha256: string | null;
  backup_path?: string;
  applied?: boolean;
}

export interface JournalStep extends JournalFile {
  sha256: string;
  target: string;
  /** Absolute path of the candidate that becomes `target`. */
  staged_path: string;
  action: "create" | "update";
}

export interface JournalOriginal extends JournalFile {
  /** Absolute path of the input document. */
  from: string;
  /** Vault-relative destination. */
  to: string;
}

export type JournalStatus = "committing" | "rolling_back" | "index_pending" | "committed" | "rolled_back";

export interface CommitJournal {
  run_id: string;
  /** Older journals predate scoped receipts. */
  vault_label?: string;
  vault_root?: string;
  status: JournalStatus;
  created_at: string;
  updated_at: string;
  steps: JournalStep[];
  originals: JournalOriginal[];
  input_path: string;
  input_sha256: string;
  source_id: string;
}

export interface JournalError {
  run_id: string;
  error: string;
}

export interface TransactionStore {
  recordCommitted(runId: string): Promise<void>;
  /** Verify the receipt or restore it from a completed journal for this vault. */
  confirmCommitted(runId: string): Promise<boolean>;
  backupDir(runId: string): string;
  begin(journal: CommitJournal): Promise<void>;
  save(journal: CommitJournal): Promise<void>;
  read(runId: string): Promise<CommitJournal | null>;
  list(): Promise<Array<CommitJournal | JournalError>>;
  /**
   * Delete the journal and backups only for a committed or rolled-back run.
   * The ingest service skips this when keep_transactions retains them for audit.
   */
  retire(runId: string): Promise<void>;
}
