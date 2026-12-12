/**
 * Port: merge one ranked list per library into one ranked list.
 *
 * Retriever-level fusion (`FusionStrategy`) works inside a vault, where every
 * id is unique. This port works across vaults, where the same subject can
 * answer from three of them and the question is how much each one gets to say.
 *
 * An implementation is one `merge`, and nothing else. The strategy name is the
 * key a factory takes, not a property of the object, so a caller cannot ask a
 * fusion what it is called once it has been built.
 */
import type { LibraryRef } from "../domain/library.ts";
import type { RetrievalHit } from "../domain/retrieval.ts";

export interface LibraryList {
  library: LibraryRef;
  hits: RetrievalHit[];
}

export interface LibraryFusionOptions {
  topK: number;
  /** Per-library slice for the quota strategies. Defaults from topK and list count. */
  quota?: number;
}

export interface LibraryFusion {
  merge(lists: LibraryList[], options: LibraryFusionOptions): RetrievalHit[];
}

export type LibraryFusionName = "global-rrf" | "normalized-score";

/** What to do when two libraries hold what looks like the same note. */
export type DuplicatePolicy = "keep-all" | "merge-title";
