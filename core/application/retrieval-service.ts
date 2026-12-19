/**
 * Retrieval orchestration: run the enabled retrievers in parallel and fuse
 * once. Every hit already carries the library its retriever belongs to, so this
 * class never re-labelled a hit and never guesses which vault it came from.
 *
 * It stops at the hit list. Turning hits into prose is the context builder's
 * job, and fusing several libraries is the federated service's job, so this
 * class only ever knows about one vault's retrievers.
 */
import { DEFAULT_FUSED_TOP_K, type RetrievalHit } from "../domain/retrieval.ts";
import type { FusionStrategy } from "../ports/fusion-strategy.ts";
import type { Retriever } from "../ports/retriever.ts";

export interface RetrieverRegistration {
  retriever: Retriever;
  topK: number;
}

export interface RetrieverFailure {
  retriever: string;
  message: string;
}

export interface RetrievalResult {
  status: "ok" | "degraded" | "failed";
  hits: RetrievalHit[];
  failures: RetrieverFailure[];
}

export interface RetrievalServiceOptions {
  fusedTopK?: number;
}

export class RetrievalService {
  private readonly retrievers: RetrieverRegistration[];
  private readonly fusion: FusionStrategy;
  private readonly options: RetrievalServiceOptions;

  constructor(
    retrievers: RetrieverRegistration[],
    fusion: FusionStrategy,
    options: RetrievalServiceOptions = {},
  ) {
    this.retrievers = retrievers;
    this.fusion = fusion;
    this.options = options;
  }

  async retrieve(question: string, options: { topK?: number } = {}): Promise<RetrievalResult> {
    if (this.retrievers.length === 0) throw new Error("no retriever is enabled");

    const failures: RetrieverFailure[] = [];
    const settled = await Promise.allSettled(
      this.retrievers.map(async ({ retriever, topK }) => retriever.search(question, { topK })),
    );

    const resultSets: RetrievalHit[][] = [];
    settled.forEach((outcome, index) => {
      const name = this.retrievers[index]?.retriever.name ?? "unknown";
      if (outcome.status === "fulfilled") {
        resultSets.push(outcome.value);
        return;
      }
      failures.push({ retriever: name, message: messageOf(outcome.reason) });
    });

    if (resultSets.length === 0) return { status: "failed", hits: [], failures };

    const hits = this.fusion.fuse(resultSets, {
      topK: options.topK ?? this.options.fusedTopK ?? DEFAULT_FUSED_TOP_K,
    });
    return { status: failures.length > 0 ? "degraded" : "ok", hits, failures };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
