/**
 * Query: retrieve, then build the context. Two steps, two owners.
 *
 * Everything about running retrievers and fusing them lives in
 * `RetrievalService`, so a second vault or a second fusion strategy never
 * touches this file.
 */
import type { BuiltContext, ContextBuilder } from "./context-builder.ts";
import type { RetrievalResult, RetrievalService } from "./retrieval-service.ts";

export interface QueryResult extends RetrievalResult {
  question: string;
  context: BuiltContext;
}

export class QueryService {
  private readonly retrieval: RetrievalService;
  private readonly contextBuilder: ContextBuilder;

  constructor(retrieval: RetrievalService, contextBuilder: ContextBuilder) {
    this.retrieval = retrieval;
    this.contextBuilder = contextBuilder;
  }

  async query(question: string, options: { topK?: number } = {}): Promise<QueryResult> {
    const result = await this.retrieval.retrieve(question, options);
    const context = await this.contextBuilder.build(question, result.hits);
    return { question, ...result, context };
  }
}
