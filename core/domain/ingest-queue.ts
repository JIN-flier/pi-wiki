/**
 * The inbox queue, derived from disk on every call.
 *
 * No batch position is stored: what to ingest next follows from the inbox, the
 * manifest, the ingest ledger and the open runs, so a restart can neither lose
 * nor repeat a file. Pure: no filesystem, no async, no config reads.
 */

export type QueueVerdict =
  | { kind: "ingest"; path: string; sha256: string }
  | { kind: "already-ingested"; path: string; sha256: string; source_id?: string }
  | { kind: "quarantined"; path: string; sha256: string; attempts: number; last_error?: string }
  | { kind: "stale-run"; path: string; sha256: string; run_id: string }
  | { kind: "unreadable"; path: string; error: string };

/** One inbox file. A file that cannot be read has no hash to reason about. */
export type InboxFile = { path: string } & ({ sha256: string } | { error: string });

export interface IngestPlan {
  /** The file the next run works on: the first unclaimed `ingest` verdict. */
  next?: { path: string; sha256: string; remaining: number };
  /** One verdict per inbox file, in input order. */
  verdicts: QueueVerdict[];
  /** Verdicts that still need a run. */
  pending: number;
  already_ingested: number;
  quarantined: number;
  unreadable: number;
}

export interface PlanIngestInput {
  /** Inbox files in `listInbox()` order (path-sorted). */
  inbox: InboxFile[];
  /** SHA256 of every ingested document. */
  ingested: Set<string>;
  /** Failure attempts per SHA256; success is recorded in the manifest instead. */
  ledger: Record<string, { attempts: number; status: "failed" | "quarantined"; last_error?: string }>;
  /** Runs still open, including ones left behind by a crash. */
  openRuns: Array<{ run_id: string; input_sha256: string }>;
  maxAttempts: number;
}

/** Per file, first match wins: quarantined, already ingested, stale run, ingest. */
export function planIngest(input: PlanIngestInput): IngestPlan {
  const verdicts: QueueVerdict[] = [];

  for (const file of input.inbox) {
    if ("error" in file) {
      verdicts.push({ kind: "unreadable", path: file.path, error: file.error });
      continue;
    }
    const entry = input.ledger[file.sha256];
    // `status` is stored, `attempts` is exact: a file is quarantined by either,
    // so lowering max_attempts cannot resurrect a file the operator gave up on.
    if (entry && (entry.status === "quarantined" || entry.attempts >= input.maxAttempts)) {
      const verdict: QueueVerdict = {
        kind: "quarantined",
        path: file.path,
        sha256: file.sha256,
        attempts: entry.attempts,
      };
      if (entry.last_error !== undefined) verdict.last_error = entry.last_error;
      verdicts.push(verdict);
      continue;
    }
    if (input.ingested.has(file.sha256)) {
      verdicts.push({ kind: "already-ingested", path: file.path, sha256: file.sha256 });
      continue;
    }
    const open = input.openRuns.find((run) => run.input_sha256 === file.sha256);
    if (open) {
      verdicts.push({ kind: "stale-run", path: file.path, sha256: file.sha256, run_id: open.run_id });
      continue;
    }
    verdicts.push({ kind: "ingest", path: file.path, sha256: file.sha256 });
  }

  // An open run already owns its file: another client must never discard its
  // staging. Only files no run has claimed are offered to a new caller.
  const runnable = verdicts.filter((verdict) => verdict.kind === "ingest");
  const plan: IngestPlan = {
    verdicts,
    pending: verdicts.filter((verdict) => verdict.kind === "ingest").length,
    already_ingested: verdicts.filter((verdict) => verdict.kind === "already-ingested").length,
    quarantined: verdicts.filter((verdict) => verdict.kind === "quarantined").length,
    unreadable: verdicts.filter((verdict) => verdict.kind === "unreadable").length,
  };
  const chosen = runnable[0];
  // `remaining` is decided here so the caller never re-derives the queue.
  if (chosen) plan.next = { path: chosen.path, sha256: chosen.sha256, remaining: runnable.length - 1 };
  return plan;
}
