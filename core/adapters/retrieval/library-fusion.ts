import { DEFAULT_RRF_K as RRF_K, hitKey, type RetrievalHit } from "../../domain/retrieval.ts";
import type {
  LibraryFusion,
  LibraryFusionName,
  LibraryFusionOptions,
  LibraryList,
} from "../../ports/library-fusion.ts";
import { RrfFusion } from "./rrf-fusion.ts";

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
