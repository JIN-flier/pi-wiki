/**
 * Port: the commit journal.
 *
 * A filesystem cannot publish N files atomically. The journal records what was
 * about to happen plus a backup, so a crash mid-commit is finished or undone on
 * the next run instead of guessed at.
 */

export interface JournalStep {
  target: string;
  /** Absolute path of the candidate that becomes `target`. */
  staged_path: string;
  action: "create" | "update";
  /** Absolute path of the pre-commit copy of `target`, when it existed. */
  backup_path?: string;
}

export interface JournalOriginal {
  /** Absolute path of the input document. */
  from: string;
  /** Vault-relative destination. */
  to: string;
}

export type JournalStatus = "committing" | "committed" | "rolled_back";

export interface CommitJournal {
  run_id: string;
  status: JournalStatus;
  created_at: string;
  updated_at: string;
  steps: JournalStep[];
  originals: JournalOriginal[];
  input_path: string;
  input_sha256: string;
  source_id: string;
  /** Whether the input file is an inbox file that must leave the inbox. */
  remove_inbox: boolean;
}

export interface TransactionStore {
  begin(journal: CommitJournal): Promise<void>;
  save(journal: CommitJournal): Promise<void>;
  read(runId: string): Promise<CommitJournal | null>;
  list(): Promise<CommitJournal[]>;
  /** Keep the journal file for auditing but stop treating it as pending. */
  retire(runId: string): Promise<void>;
}
