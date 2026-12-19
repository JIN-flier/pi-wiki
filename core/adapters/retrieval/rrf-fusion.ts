/**
 * Reciprocal Rank Fusion.
 *
 * RRF merges ranks, not scores, so a BM25 score and a graph-walk score never
 * need a shared scale. k damps the weight of top ranks; 60 is the usual default.
 */
import { DEFAULT_RRF_K, federatedKey, type RetrievalHit } from "../../domain/retrieval.ts";
import type { FusionOptions, FusionStrategy } from "../../ports/fusion-strategy.ts";

export class RrfFusion implements FusionStrategy {
  readonly name = "rrf";

  private readonly k: number;

  constructor(k = DEFAULT_RRF_K) {
    this.k = k;
  }

  fuse(resultSets: RetrievalHit[][], options: FusionOptions = {}): RetrievalHit[] {
    const merged = new Map<string, RetrievalHit & { scoreSum: number }>();

    for (const hits of resultSets) {
      hits.forEach((hit, index) => {
        const rank = hit.rank > 0 ? hit.rank : index + 1;
        const key = federatedKey(hit);
        const contribution = 1 / (this.k + rank);
        const existing = merged.get(key);
        if (!existing) {
          merged.set(key, {
            ...hit,
            scoreSum: contribution,
            fusionScore: contribution,
            retrievedBy: [...hit.retrievedBy],
          });
          return;
        }
        existing.scoreSum += contribution;
        existing.fusionScore = existing.scoreSum;
        existing.retrievedBy = [
          ...new Set([...existing.retrievedBy, ...hit.retrievedBy]),
        ];
        if (hit.snippet && !existing.snippet) existing.snippet = hit.snippet;
        existing.metadata = { ...hit.metadata, ...existing.metadata };
      });
    }

    const fused = [...merged.values()]
      .sort(
        (a, b) =>
          (b.fusionScore ?? 0) - (a.fusionScore ?? 0) ||
          a.entityType.localeCompare(b.entityType) ||
          a.id.localeCompare(b.id),
      )
      .slice(0, options.topK ?? Number.POSITIVE_INFINITY);

    return fused.map(({ scoreSum: _scoreSum, ...hit }, index) => ({
      ...hit,
      rank: index + 1,
      retrievedBy: [...new Set(hit.retrievedBy)].sort(),
    }));
  }
}
