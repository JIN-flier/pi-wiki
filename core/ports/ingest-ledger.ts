/**
 * Port: the ingest ledger.
 *
 * Markdown and the manifest already answer "is this document ingested?"; what
 * they cannot reproduce is how often a file failed. The ledger records failure
 * attempts only, so nothing here is knowledge: losing it costs one retry.
 */

export interface LedgerEntry {
  /** Inbox file name the attempts belong to, for reports. */
  file: string;
  attempts: number;
  status: "failed" | "quarantined";
  last_error?: string;
  /** A retry after an interrupted cleanup must not count the same run twice. */
  last_run_id?: string;
  updated_at: string;
}

export interface IngestLedgerData {
  version: 1;
  updated_at: string;
  entries: Record<string, LedgerEntry>;
}

export interface IngestLedger {
  load(): Promise<IngestLedgerData>;
  /** Count one failed attempt; `quarantined` once attempts reach `maxAttempts`. */
  recordAttempt(input: {
    run_id: string;
    sha256: string;
    file: string;
    error: string;
    maxAttempts: number;
  }): Promise<LedgerEntry>;
  /** Drop the entry: the document is committed, so its failures no longer matter. */
  clear(sha256: string): Promise<void>;
}
