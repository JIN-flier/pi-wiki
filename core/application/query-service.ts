/**
 * Query orchestration: run the enabled retrievers in parallel, fuse once, build
 * context. Adding a retriever or a fusion algorithm touches no code here.
 */
import type { RetrievalHit } from "../domain/retrieval.ts";
import type { FusionStrategy } from "../ports/fusion-strategy.ts";
import type { Retriever } from "../ports/retriever.ts";
import type { BuiltContext, ContextBuilder } from "./context-builder.ts";

export interface RetrieverRegistration {
  retriever: Retriever;
  topK: number;
  enabled: boolean;
}

export interface RetrieverFailure {
  retriever: string;
  message: string;
}

export interface QueryResult {
  question: string;
  hits: RetrievalHit[];
  context: BuiltContext;
  failures: RetrieverFailure[];
}

export interface QueryServiceOptions {
  fusedTopK?: number;
  /** Fail the whole query when one retriever throws, instead of degrading. */
  failFast?: boolean;
}

export class QueryService {
  private readonly retrievers: RetrieverRegistration[];
  private readonly fusion: FusionStrategy;
  private readonly contextBuilder: ContextBuilder;
  private readonly options: QueryServiceOptions;

  constructor(
    retrievers: RetrieverRegistration[],
    fusion: FusionStrategy,
    contextBuilder: ContextBuilder,
    options: QueryServiceOptions = {},
  ) {
    this.retrievers = retrievers;
    this.fusion = fusion;
    this.contextBuilder = contextBuilder;
    this.options = options;
  }

  async query(question: string, options: { topK?: number } = {}): Promise<QueryResult> {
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

    const fused = this.fusion.fuse(resultSets, {
      topK: options.topK ?? this.options.fusedTopK ?? 10,
    });
    const context = await this.contextBuilder.build(question, fused);
    return { question, hits: fused, context, failures };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
