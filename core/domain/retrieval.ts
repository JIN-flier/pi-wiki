/**
 * Retrieval contracts shared by every retriever and the fusion step.
 * A hit is an identity plus the evidence of who found it and where it ranked.
 *
 * A hit also names the library it came from. One question can be answered from
 * several vaults, and `kn-abc` in one of them says nothing about `kn-abc` in
 * another, so identity is only unique once the library is part of the key.
 */

export const DEFAULT_RETRIEVER_TOP_K = 20;
export const DEFAULT_FUSED_TOP_K = 10;
export const DEFAULT_RRF_K = 60;

export type RetrievalEntityType = "knowledge" | "source";

export interface RetrievalOptions {
  topK?: number;
}

export interface RetrievalHit {
  /** The library that produced this hit. */
  library: string;
  id: string;
  entityType: RetrievalEntityType;
  /** Rank inside the retriever (or inside the fused list) that produced it. */
  rank: number;
  score?: number;
  fusionScore?: number;
  snippet?: string;
  retrievedBy: string[];
  metadata?: Record<string, unknown>;
}

/** Deduplication key: a source and a knowledge note may share no namespace. */
export function hitKey(hit: Pick<RetrievalHit, "entityType" | "id">): string {
  return `${hit.entityType}:${hit.id}`;
}

/** Deduplication key across vaults: the same note id in two libraries is two notes. */
export function federatedKey(hit: Pick<RetrievalHit, "library" | "entityType" | "id">): string {
  return `${hit.library}:${hit.entityType}:${hit.id}`;
}
