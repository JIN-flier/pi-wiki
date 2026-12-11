/**
 * Port: one retrieval strategy. Retrievers recall, they never merge each
 * other's results and they never build the final context.
 */
import type { RetrievalHit, RetrievalOptions } from "../domain/retrieval.ts";

export interface Retriever {
  readonly name: string;
  search(query: string, options?: RetrievalOptions): Promise<RetrievalHit[]>;
}
