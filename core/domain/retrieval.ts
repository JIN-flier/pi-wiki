/**
 * Retrieval contracts shared by every retriever and the fusion step.
 * A hit is an identity plus the evidence of who found it and where it ranked.
 */

export type RetrievalEntityType = "knowledge" | "source";

export interface RetrievalOptions {
  topK?: number;
}

export interface RetrievalHit {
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
