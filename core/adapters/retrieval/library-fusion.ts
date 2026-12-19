/**
 * Cross-vault fusion.
 *
 * Two shipped strategies. `global-rrf` ranks every library's hits on one scale
 * and lets a large library drown the others; `normalized-score` compares BM25
 * magnitudes instead of ranks. A question only one small vault can answer is
 * the case that separates them.
 *
 * A third candidate reserved a fixed number of slots per library first. It
 * measured row for row identical to `global-rrf` on the bench, because RRF
 * already interleaves by rank, and no longer exists.
 *
 * Both share one duplicate rule, so a subject held by several libraries costs
 * one slot instead of one slot each.
 */
import { DEFAULT_RRF_K as RRF_K, hitKey, type RetrievalHit } from "../../domain/retrieval.ts";
import type {
  LibraryFusion,
  LibraryFusionName,
  LibraryFusionOptions,
  LibraryList,
} from "../../ports/library-fusion.ts";
import { RrfFusion } from "./rrf-fusion.ts";

/** One ranking over every library's list. Cheapest, and the most skewed. */
export class GlobalRrfFusion implements LibraryFusion {
  merge(lists: LibraryList[], options: LibraryFusionOptions): RetrievalHit[] {
    return new RrfFusion(RRF_K).fuse(
      lists.map((list) => list.hits),
      { topK: options.topK },
    );
  }
}

/** Min-max each library's own scores, then rank by the shared scale. */
export class NormalizedScoreFusion implements LibraryFusion {
  merge(lists: LibraryList[], options: LibraryFusionOptions): RetrievalHit[] {
    const scored: RetrievalHit[] = [];
    for (const list of lists) {
      if (list.hits.length === 0) continue;
      const scores = list.hits.map(
        (hit) => hit.score ?? 1 / (RRF_K + (hit.rank > 0 ? hit.rank : 1)),
      );
      const min = Math.min(...scores);
      const max = Math.max(...scores);
      const range = max - min;
      list.hits.forEach((hit, index) => {
        const score = scores[index] ?? min;
        scored.push({ ...hit, fusionScore: range > 0 ? (score - min) / range : 1 });
      });
    }
    return scored
      .sort(
        (a, b) =>
          (b.fusionScore ?? 0) - (a.fusionScore ?? 0) ||
          a.rank - b.rank ||
          a.library.localeCompare(b.library) ||
          hitKey(a).localeCompare(hitKey(b)),
      )
      .slice(0, options.topK)
      .map((hit, index) => ({ ...hit, rank: index + 1 }));
  }
}

export function createLibraryFusion(name: LibraryFusionName): LibraryFusion {
  switch (name) {
    case "global-rrf":
      return new GlobalRrfFusion();
    case "normalized-score":
      return new NormalizedScoreFusion();
  }
}
