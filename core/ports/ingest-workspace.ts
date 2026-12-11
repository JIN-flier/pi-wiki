/**
 * Port: the restricted staging area handed to the ingest skill.
 *
 * The workspace owns candidate files only. It cannot publish, touch the
 * manifest, or write the SQLite index; those belong to the ingest service.
 */

export type ChangeKind = "source" | "knowledge" | "map" | "index";
export type ChangeAction = "create" | "update";

export interface StagedChange {
  /** Vault-relative path the candidate will take after commit. */
  target: string;
  action: ChangeAction;
  kind: ChangeKind;
  /** Entity id for source/knowledge candidates. */
  id?: string;
  /** Hash of the published file this candidate is based on, for update checks. */
  base_sha256?: string;
  /** Path of the candidate file, relative to the staging run directory. */
  staged_path: string;
}

export type IngestStatus =
  | "prepared"
  | "processing"
  | "validating"
  | "ready_to_commit"
  | "committing"
  | "committed"
  | "index_pending"
  | "failed";

export interface IngestState {
  run_id: string;
  status: IngestStatus;
  /** Absolute path of the input document. */
  input_path: string;
  input_sha256: string;
  /** Basename of the input document, stored next to the source note. */
  input_original_name: string;
  source_id: string;
  created_at: string;
  updated_at: string;
  lint_rounds: number;
  last_lint_errors?: number;
  error?: string;
  index_pending?: boolean;
  /** Knowledge ids Core handed out before their notes were written. */
  allocated_ids?: string[];
}

export interface CandidateInput {
  kind: ChangeKind;
  action: ChangeAction;
  id?: string;
  target: string;
  content: string;
}

export interface IngestWorkspace {
  readonly runId: string;
  readonly runDir: string;
  readState(): Promise<IngestState>;
  saveState(state: IngestState): Promise<void>;
  listChanges(): Promise<StagedChange[]>;
  readCandidate(stagedPath: string): Promise<string | null>;
  readCandidateByTarget(target: string): Promise<string | null>;
  writeCandidate(input: CandidateInput): Promise<StagedChange>;
  /** Record the published-version hash used by the update staleness check. */
  recordBaseHashes(base: Map<string, string | undefined>): Promise<void>;
  removeCandidate(stagedPath: string): Promise<void>;
  /** Absolute paths of every candidate file on disk. */
  candidatePaths(): Promise<string[]>;
  cleanup(): Promise<void>;
}
