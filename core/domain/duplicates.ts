import type { RetrievalHit } from "./retrieval.ts";
export type DuplicatePolicy = "keep-all" | "merge-title";

/** Minimum normalised title length before two titles count as the same subject. */
const MERGE_TITLE_MIN = 8;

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
