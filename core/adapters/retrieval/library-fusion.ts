/**
 * Cross-vault fusion.
 *
 * Three strategies, because the tradeoff is real and measurable. `global-rrf`
 * lets a large library drown the others, `quota-rrf` guarantees each library a
 * voice, `normalized-score` compares BM25 magnitudes instead of ranks. A
 * question that only one small vault can answer is the case that separates them.
 *
 * All three share one duplicate rule, so a subject held by several libraries
 * costs one slot instead of one slot each.
 */
import { federatedKey, hitKey, type RetrievalHit } from "../../domain/retrieval.ts";
import type {
  DuplicatePolicy,
  LibraryFusion,
  LibraryFusionName,
  LibraryFusionOptions,
  LibraryList,
} from "../../ports/library-fusion.ts";
import { RrfFusion } from "./rrf-fusion.ts";

const RRF_K = 60;

/** Minimum normalised title length before two titles count as the same subject. */
const MERGE_TITLE_MIN = 8;

/** One ranking over every library's list. Cheapest, and the most skewed. */
export class GlobalRrfFusion implements LibraryFusion {
  readonly name = "global-rrf" as const;

  merge(lists: LibraryList[], options: LibraryFusionOptions): RetrievalHit[] {
    return new RrfFusion(RRF_K).fuse(
      lists.map((list) => list.hits),
      { topK: options.topK },
    );
  }
}

/**
 * Reserve `quota` slots per library before fusing, then top up.
 * With the default quota every slot is already reserved, so the top-up only
 * runs when a caller asks for a smaller quota than the result needs.
 */
export class QuotaRrfFusion implements LibraryFusion {
  readonly name = "quota-rrf" as const;

  merge(lists: LibraryList[], options: LibraryFusionOptions): RetrievalHit[] {
    if (lists.length === 0) return [];
    const quota = options.quota ?? Math.max(3, Math.ceil(options.topK / lists.length));
    const merged = new RrfFusion(RRF_K).fuse(
      lists.map((list) => list.hits.slice(0, quota)),
      { topK: options.topK },
    );
    if (merged.length >= options.topK) return merged;

    const taken = new Set(merged.map(federatedKey));
    const leftovers: RetrievalHit[] = [];
    for (const list of lists) {
      for (const hit of list.hits.slice(quota)) {
        const key = federatedKey(hit);
        if (taken.has(key)) continue;
        taken.add(key);
        leftovers.push(hit);
      }
    }
    const fill = leftovers
      .slice(0, options.topK - merged.length)
      .map((hit, index) => ({ ...hit, rank: merged.length + index + 1 }));
    return [...merged, ...fill];
  }
}

/** Min-max each library's own scores, then rank by the shared scale. */
export class NormalizedScoreFusion implements LibraryFusion {
  readonly name = "normalized-score" as const;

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

/**
 * `keep-all` returns the fused list untouched. `merge-title` collapses hits of
 * the same type whose normalised titles match, keeps the best-ranked one, and
 * records the other libraries in `metadata.alsoIn` so the answer can still say
 * where else the subject lives.
 */
export function dedupeAcrossLibraries(hits: RetrievalHit[], policy: DuplicatePolicy): RetrievalHit[] {
  if (policy === "keep-all") return hits;

  const byTitle = new Map<string, RetrievalHit>();
  const kept: RetrievalHit[] = [];
  for (const hit of hits) {
    const key = titleKey(hit);
    if (!key) {
      kept.push(hit);
      continue;
    }
    const winner = byTitle.get(key);
    if (!winner) {
      byTitle.set(key, hit);
      kept.push(hit);
      continue;
    }
    // Two distinct notes in one vault may share a title; only a copy held by
    // another library is the same subject. Never drop a same-library note.
    if (hit.library === winner.library) {
      kept.push(hit);
      continue;
    }
    winner.retrievedBy = [...new Set([...winner.retrievedBy, ...hit.retrievedBy])].sort();
    if (!winner.snippet && hit.snippet) winner.snippet = hit.snippet;
    const alsoIn = new Set(
      Array.isArray(winner.metadata?.alsoIn) ? (winner.metadata.alsoIn as string[]) : [],
    );
    alsoIn.add(hit.library);
    winner.metadata = { ...winner.metadata, alsoIn: [...alsoIn].sort() };
  }
  return kept;
}

export function createLibraryFusion(name: LibraryFusionName): LibraryFusion {
  switch (name) {
    case "global-rrf":
      return new GlobalRrfFusion();
    case "quota-rrf":
      return new QuotaRrfFusion();
    case "normalized-score":
      return new NormalizedScoreFusion();
  }
}

/** Case, accents and punctuation carry no meaning when matching titles. */
function titleKey(hit: RetrievalHit): string | null {
  const title = hit.metadata?.title;
  if (typeof title !== "string") return null;
  const normalised = title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  if (normalised.length < MERGE_TITLE_MIN) return null;
  return `${hit.entityType}:${normalised}`;
}
