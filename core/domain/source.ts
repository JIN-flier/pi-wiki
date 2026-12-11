/**
 * Source = one ingested original document plus its summary.
 * The Markdown file records provenance (hash, original file) so a duplicate
 * check or a manifest rebuild never needs an external store.
 */

export const ENTITY_STATUSES = ["draft", "published", "archived"] as const;
export type EntityStatus = (typeof ENTITY_STATUSES)[number];

export interface SourceFrontmatter {
  id: string;
  type: "source";
  title: string;
  authors?: string[];
  published_at?: string;
  ingested_at: string;
  original_file: string;
  sha256: string;
  tags?: string[];
  status: EntityStatus;
  schema_version?: number;
}

export interface SourceEntity {
  id: string;
  /** Vault-relative Markdown path. */
  path: string;
  frontmatter: SourceFrontmatter;
  body: string;
  /** Vault-relative path of the stored original file. */
  originalPath: string;
}
