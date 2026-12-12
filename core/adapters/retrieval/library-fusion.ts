/**
 * Cross-vault fusion.
 *
 * Two shipped strategies. `global-rrf` ranks every library's hits on one scale
 * and lets a large library drown the others; `normalized-score` compares BM25
 * magnitudes instead of ranks. A question only one small vault can answer is
 * the case that separates them.
 *
 * A third, `quota-rrf`, reserved a fixed number of slots per library first. It
 * measured row for row identical to `global-rrf` on the bench, because RRF
 * already interleaves by rank, so it lives only in the bench now and production
 * does not carry it.
 *
 * Both share one duplicate rule, so a subject held by several libraries costs
 * one slot instead of one slot each.
 */
import { hitKey, type RetrievalHit } from "../../domain/retrieval.ts";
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
