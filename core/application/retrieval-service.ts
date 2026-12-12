/**
 * Retrieval orchestration: run the enabled retrievers in parallel, fuse once,
 * and stamp every fused hit with the library it came from.
 *
 * It stops at the hit list. Turning hits into prose is the context builder's
 * job, and fusing several libraries is the federated service's job, so this
 * class only ever knows about one vault's retrievers.
 */
import type { RetrievalHit } from "../domain/retrieval.ts";
import type { FusionStrategy } from "../ports/fusion-strategy.ts";
import type { Retriever } from "../ports/retriever.ts";

export interface RetrieverRegistration {
  retriever: Retriever;
  topK: number;
  enabled: boolean;
}

export interface RetrieverFailure {
  retriever: string;
  message: string;
}

export interface RetrievalResult {
  hits: RetrievalHit[];
  failures: RetrieverFailure[];
}

export interface RetrievalServiceOptions {
  /** Library every fused hit belongs to. Defaults to the project's own vault. */
  library?: string;
  fusedTopK?: number;
  /** Fail the whole query when one retriever throws, instead of degrading. */
  failFast?: boolean;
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
    const enabled = this.retrievers.filter((registration) => registration.enabled);
    if (enabled.length === 0) throw new Error("no retriever is enabled");

    const failures: RetrieverFailure[] = [];
    const settled = await Promise.allSettled(
      enabled.map(async (registration) => ({
        name: registration.retriever.name,
        hits: await registration.retriever.search(question, { topK: registration.topK }),
      })),
    );

    const resultSets: RetrievalHit[][] = [];
    settled.forEach((outcome, index) => {
      const name = enabled[index]?.retriever.name ?? "unknown";
      if (outcome.status === "fulfilled") {
        resultSets.push(outcome.value.hits);
        return;
      }
      failures.push({ retriever: name, message: messageOf(outcome.reason) });
      if (this.options.failFast) {
        throw new Error(`retriever ${name} failed: ${messageOf(outcome.reason)}`);
      }
    });

    const library = this.options.library ?? "local";
    const hits = this.fusion
      .fuse(resultSets, { topK: options.topK ?? this.options.fusedTopK ?? 10 })
      .map((hit) => ({ ...hit, library }));
    return { hits, failures };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
