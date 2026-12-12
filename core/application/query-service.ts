/**
 * Query: retrieve, then build the context. Two steps, two owners.
 *
 * Everything about running retrievers and fusing them lives in
 * `RetrievalService`, so a second vault or a second fusion strategy never
 * touches this file.
 */
import type { RetrievalHit } from "../domain/retrieval.ts";
import type { BuiltContext, ContextBuilder } from "./context-builder.ts";
import type { RetrievalService, RetrieverFailure } from "./retrieval-service.ts";

export interface QueryResult {
  question: string;
  hits: RetrievalHit[];
  context: BuiltContext;
  failures: RetrieverFailure[];
}

export class QueryService {
  private readonly retrieval: RetrievalService;
  private readonly contextBuilder: ContextBuilder;

  constructor(retrieval: RetrievalService, contextBuilder: ContextBuilder) {
    this.retrieval = retrieval;
    this.contextBuilder = contextBuilder;
  }

  async query(question: string, options: { topK?: number } = {}): Promise<QueryResult> {
    const { hits, failures } = await this.retrieval.retrieve(question, options);
    const context = await this.contextBuilder.build(question, hits);
    return { question, hits, context, failures };
  }
}
