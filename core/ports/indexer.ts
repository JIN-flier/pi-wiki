/**
 * Port: the rebuildable search index. Losing the database costs a rebuild from
 * Markdown, never knowledge.
 */

export interface IndexDocument {
  id: string;
  entityType: "knowledge" | "source";
  path: string;
  title: string;
  tags: string[];
  aliases: string[];
  summary: string;
  body: string;
  updatedAt: string;
}

export interface IndexStatus {
  documents: number;
  rebuiltAt: string;
  vectorError?: string;
}

export interface Indexer {
  /** Replace the index with the given documents. */
  rebuild(documents: IndexDocument[]): Promise<IndexStatus>;
  /** Bring the index in line with `documents`, touching only what changed. */
  sync(documents: IndexDocument[]): Promise<IndexStatus>;
  close(): void;
}
