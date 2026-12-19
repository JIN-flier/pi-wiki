/**
 * Port: the published Markdown vault.
 *
 * Reads are cheap scans over `sources/`, `wiki/` and `maps/`. Writes are applied
 * one target at a time through a temporary file plus rename, so an interrupted
 * publish leaves either the old file or the new one, never a half-written one.
 */
import type { KnowledgeEntity } from "../domain/knowledge.ts";
import type { SourceEntity } from "../domain/source.ts";

export interface VaultDocument {
  /** Vault-relative path. */
  path: string;
  frontmatter: Record<string, unknown>;
  body: string;
  /** Set when the frontmatter could not be read as a YAML mapping. */
  parseError?: string;
  /** False for plain Markdown such as maps and index.md. */
  hasFrontmatter: boolean;
}

export interface MapEntity {
  name: string;
  path: string;
  title: string;
  body: string;
}

export interface VaultSnapshot {
  root: string;
  sources: SourceEntity[];
  knowledge: KnowledgeEntity[];
  maps: MapEntity[];
  /** Every Markdown document in the vault, keyed by vault-relative path. */
  documents: Map<string, VaultDocument>;
}

export interface VaultChange {
  target: string;
  content: string | { sourcePath: string };
}

export interface PublishOptions {
  /** Directory receiving a copy of every file about to be replaced. */
  backupDir?: string;
  beforeSha256?: string | null;
  sha256?: string;
}

export interface VaultReader {
  snapshot(): Promise<Pick<VaultSnapshot, "sources" | "knowledge">>;
}

export interface PublishedReader extends VaultReader {
  readNavigation(path: string): Promise<string | null>;
}

export interface VaultRepository extends PublishedReader {
  readonly root: string;
  /** Absolute path for a vault-relative path. Throws on unsafe input. */
  absolute(relPath: string): string;
  /** Vault-relative path when inside the vault, otherwise the absolute input. */
  toRelative(pathOrRelative: string): string;
  snapshot(): Promise<VaultSnapshot>;
  read(relPath: string): Promise<VaultDocument | null>;
  digest(relPath: string): Promise<string | null>;
  exists(relPath: string): Promise<boolean>;
  listInbox(): Promise<string[]>;
  publish(changes: VaultChange[], options?: PublishOptions): Promise<void>;
  /** Copy a file from disk (an original document) to a vault-relative target. */
  copyIntoVault(sourcePath: string, target: string, options?: PublishOptions): Promise<void>;
  remove(relPath: string): Promise<void>;
}
