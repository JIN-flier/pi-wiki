/**
 * Port: turn retrieval ids into entities a reader can quote.
 *
 * Retrieval knows ids, ranks and evidence. Something has to open the vault a
 * hit came from and bring back the body, the title and the neighbours. That is
 * a resolver, so the context builder never learns what a vault or a library is.
 */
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

export interface EntityResolution {
  resolved: ResolvedEntity[];
  missing: RetrievalHit[];
}

export interface EntityResolver {
  resolve(hits: RetrievalHit[]): Promise<EntityResolution>;
}
