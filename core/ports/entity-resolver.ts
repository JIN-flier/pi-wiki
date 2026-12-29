import type { RetrievalHit } from "../domain/retrieval.ts";

export interface ResolvedEntity {
  /** The library the entity lives in, matching the hit that asked for it. */
  library: string;
  entityType: "knowledge" | "source";
  id: string;
  /** Path relative to the library's vault root. */
  path: string;
  title: string;
  body: string;
  /** Knowledge type (`concept`, `method`, ...); absent for sources. */
  type?: string;
  summary?: string;
  /** `related` ids resolved to titles inside the same vault. */
  related: Array<{ id: string; title?: string }>;
  sourceRefs: string[];
  authors?: string[];
  publishedAt?: string;
  ingestedAt?: string;
  originalPath?: string;
}

export interface EntityResolver {
  resolve(hits: RetrievalHit[]): Promise<ResolvedEntity[]>;
}
