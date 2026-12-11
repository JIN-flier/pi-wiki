/**
 * Port: merge several ranked lists into one. Kept separate from retrievers so a
 * new algorithm (weighted RRF, learned fusion) needs no retriever change.
 */
import type { RetrievalHit } from "../domain/retrieval.ts";

export interface FusionOptions {
  topK?: number;
}

export interface FusionStrategy {
  readonly name: string;
  fuse(resultSets: RetrievalHit[][], options?: FusionOptions): RetrievalHit[];
}
