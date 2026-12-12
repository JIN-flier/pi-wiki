/**
 * Answer one question from every library the project knows about.
 *
 * Each library is asked in parallel and reports for itself, so one missing
 * index or one throwing retriever degrades one library instead of the answer.
 * The fused list is then deduplicated and rendered once, which is what keeps
 * three libraries from producing three copies of the same paragraph.
 */
import type { BuiltContext, ContextBuilder } from "./context-builder.ts";
import type { RetrievalService, RetrieverFailure } from "./retrieval-service.ts";
import { dedupeAcrossLibraries } from "../adapters/retrieval/library-fusion.ts";
import type { LibraryIssue, LibraryRef } from "../domain/library.ts";
import type { RetrievalHit } from "../domain/retrieval.ts";
import type { DuplicatePolicy, LibraryFusion, LibraryList } from "../ports/library-fusion.ts";

/** Thrown when the project offers nothing to answer from. */
export const NO_LIBRARY_MESSAGE = "no library is available for this project";

export interface LibraryReport {
  library: LibraryRef;
  status: "ok" | "degraded" | "failed";
  hits: number;
  detail?: string;
  /** Retrievers that threw inside this library; the rest of it still answered. */
  failures?: RetrieverFailure[];
}

export interface FederatedQueryResult {
  question: string;
  hits: RetrievalHit[];
  context: BuiltContext;
  reports: LibraryReport[];
  issues: LibraryIssue[];
}

/** What the service needs from a container: reads, and the index's own state. */
export interface QueryableLibrary {
  ref: LibraryRef;
  indexStatus: "ready" | "missing" | "unusable";
  indexMessage?: string;
  retrieval: RetrievalService;
}

export interface FederatedQueryServiceOptions {
  containers: QueryableLibrary[];
  issues: LibraryIssue[];
  fusion: LibraryFusion;
  context: ContextBuilder;
  duplicatePolicy: DuplicatePolicy;
  fusedTopK?: number;
}

export class FederatedQueryService {
  private readonly options: FederatedQueryServiceOptions;

  constructor(options: FederatedQueryServiceOptions) {
    this.options = options;
  }

  async query(question: string, options: { topK?: number } = {}): Promise<FederatedQueryResult> {
    const { containers, issues, fusion, context, duplicatePolicy } = this.options;
    if (containers.length === 0) throw new Error(NO_LIBRARY_MESSAGE);

    const topK = options.topK ?? this.options.fusedTopK ?? 10;
    const settled = await Promise.allSettled(
      containers.map((container) => container.retrieval.retrieve(question, { topK })),
    );

    const lists: LibraryList[] = [];
    const reports: LibraryReport[] = [];
    settled.forEach((outcome, index) => {
      const container = containers[index];
      if (!container) return;
      if (outcome.status === "rejected") {
        reports.push({
          library: container.ref,
          status: "failed",
          hits: 0,
          detail: messageOf(outcome.reason),
        });
        return;
      }
      lists.push({ library: container.ref, hits: outcome.value.hits });
      const degraded = container.indexStatus !== "ready";
      reports.push({
        library: container.ref,
        status: degraded ? "degraded" : "ok",
        hits: outcome.value.hits.length,
        ...(degraded ? { detail: container.indexMessage ?? "no usable index" } : {}),
        ...(outcome.value.failures.length > 0 ? { failures: outcome.value.failures } : {}),
      });
    });

    const hits = dedupeAcrossLibraries(fusion.merge(lists, { topK }), duplicatePolicy);
    // A library that failed produced nothing to cite, so it does not turn the
    // answer into a multi-library citation style on its own.
    const answered = reports.filter((report) => report.status !== "failed");
    const built = await context.build(question, hits, {
      ...(answered.length >= 2 ? { libraries: reportLines(answered, issues) } : {}),
    });
    return { question, hits, context: built, reports, issues };
  }
}

/** One line per answered library, plus every library that was skipped. */
export function reportLines(reports: LibraryReport[], issues: LibraryIssue[]): string[] {
  return [
    ...reports.map(({ library }) => `${library.label} (${library.root}, ${library.origin})`),
    ...issues.map((issue) => `skipped: ${issue.root} — ${issue.message}`),
  ];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
