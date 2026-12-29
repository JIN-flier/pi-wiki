/**
 * Answer one question from every library the project knows about.
 *
 * Each library is asked in parallel and reports for itself, so one missing
 * index or one throwing retriever degrades one library instead of the answer.
 */
import { messageOf } from "../domain/errors.ts";
import { isDeepStrictEqual } from "node:util";
import type { VaultReader } from "../ports/vault-repository.ts";
import type { BuiltContext, ContextBuilder } from "./context-builder.ts";
import type { RetrievalResult, RetrievalService, RetrieverFailure } from "./retrieval-service.ts";
import { dedupeAcrossLibraries, type DuplicatePolicy } from "../domain/duplicates.ts";
import type { LibraryIssue, LibraryRef } from "../domain/library.ts";
import { DEFAULT_FUSED_TOP_K, hitKey, type RetrievalHit } from "../domain/retrieval.ts";
import type { LibraryFusion, LibraryList } from "../ports/library-fusion.ts";

/** Thrown when the project offers nothing to answer from. */
export const NO_LIBRARY_MESSAGE = "no library is available for this project";

export interface LibraryReport {
  library: LibraryRef;
  status: RetrievalResult["status"];
  hits: number;
  detail?: string;
  failures?: RetrieverFailure[];
}

export interface FederatedQueryResult {
  question: string;
  ambiguities: string[];
  hits: RetrievalHit[];
  context: BuiltContext;
  reports: LibraryReport[];
  issues: LibraryIssue[];
}

/** What the service needs from a container: reads, and the index's own state. */
export interface QueryableLibrary {
  ref: LibraryRef;
  vault: VaultReader;
  indexStatus: "ready" | "missing" | "unusable";
  indexMessage?: string;
  retrieval: Pick<RetrievalService, "retrieve">;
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
    if (containers.length === 0 && issues.length === 0) throw new Error(NO_LIBRARY_MESSAGE);

    const topK = options.topK ?? this.options.fusedTopK ?? DEFAULT_FUSED_TOP_K;
    const settled = await Promise.allSettled(
      containers.map((container) => container.retrieval.retrieve(question, options)),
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
      const { status, hits, failures } = outcome.value;
      if (status !== "failed") lists.push({ library: container.ref, hits });
      const indexUnavailable = container.indexStatus !== "ready";
      reports.push({
        library: container.ref,
        status: indexUnavailable && status === "ok" ? "degraded" : status,
        hits: hits.length,
        ...(indexUnavailable ? { detail: container.indexMessage ?? "no usable index" } : {}),
        ...(failures.length > 0 ? { failures } : {}),
      });
    });

    // Use the opened vault count so a retriever failure cannot change the scoring scale.
    const ranked = containers.length === 1
      ? (lists[0]?.hits ?? []).slice(0, topK)
      : fusion.merge(lists, { topK });
    const hits = dedupeAcrossLibraries(ranked, duplicatePolicy);
    // A library that failed produced nothing to cite, so it does not turn the
    // answer into a multi-library citation style on its own.
    const answered = reports.filter((report) => report.status !== "failed");
    const built = await context.build(question, hits, {
      ...(answered.length >= 2 ? { libraries: reportLines(answered, issues) } : {}),
    });
    const ambiguities = await findAmbiguities(containers, hits, answered);
    return { question, hits, context: built, reports, issues, ambiguities };
  }
}

async function findAmbiguities(containers: QueryableLibrary[], hits: RetrievalHit[], answered: LibraryReport[]) {
  if (answered.length < 2 || !hits.length) return [];
  const active = new Set(answered.map(report => report.library.id));
  const wanted = new Set(hits.map(hitKey));
  const versions = new Map<string, { body: string; frontmatter: object; labels: string[]; differs: boolean }>();
  for (const { ref, vault } of containers) {
    if (!active.has(ref.id)) continue;
    const { knowledge, sources } = await vault.snapshot();
    for (const entity of [...knowledge, ...sources]) {
      const key = hitKey({ id: entity.id, entityType: entity.frontmatter.type === "source" ? "source" : "knowledge" });
      if (!wanted.has(key)) continue;
      const { body, frontmatter } = entity;
      const seen = versions.get(key);
      if (!seen) {
        versions.set(key, { body, frontmatter, labels: [ref.label], differs: false });
      } else if (!seen.labels.includes(ref.label)) {
        seen.labels.push(ref.label);
        seen.differs ||= seen.body !== body || !isDeepStrictEqual(seen.frontmatter, frontmatter);
      }
    }
  }
  return [...versions].filter(([, v]) => v.differs).map(([key, v]) =>
    `AMBIGUOUS_SELECTION: ${key} differs between libraries ${v.labels.join(", ")}; use an explicit vault_label to read it`);
}

export function queryDiagnostics({ issues, reports }: FederatedQueryResult) {
  const warnings = issues.map((issue) => `${issue.code}: ${issue.root} — ${issue.message}`);
  for (const { library, status, detail, failures } of reports) {
    if (status === "ok") continue;
    const reasons = failures?.map(({ retriever, message }) => `${retriever}: ${message}`) ?? [];
    if (detail) reasons.unshift(detail);
    warnings.push(`${library.label}: ${status} — ${reasons.join("; ")}`);
  }
  const answered = reports.some((report) => report.status !== "failed");
  const status: RetrievalResult["status"] = !answered ? "failed" : warnings.length ? "degraded" : "ok";
  if (status === "failed") warnings.unshift("Retrieval unavailable. All libraries failed.");
  return { warnings, status };
}

/** One line per answered library, plus every library that was skipped. */
export function reportLines(reports: LibraryReport[], issues: LibraryIssue[]): string[] {
  return [
    ...reports.map(({ library }) => `${library.label} (${library.root}, ${library.origin})`),
    ...issues.map((issue) => `skipped: ${issue.root} — ${issue.message}`),
  ];
}
