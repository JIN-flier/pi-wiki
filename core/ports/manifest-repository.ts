/**
 * Port: the rebuildable identity registry.
 *
 * The manifest answers "which id lives at which path, and which original
 * produced it". Losing it costs a scan, never knowledge.
 */
import type { VaultSnapshot } from "./vault-repository.ts";

export type ManifestKind = "source" | "knowledge";
export interface ManifestEntry {
  id: string;
  kind: ManifestKind;
  /** Vault-relative path. */
  path: string;
  /** SHA256 of the original document; sources only. */
  sha256?: string;
  ingested_at?: string;
  schema_version: number;
}

export interface ManifestData {
  schema_version: number;
  updated_at: string;
  sources: ManifestEntry[];
  knowledge: ManifestEntry[];
}

export interface ManifestRepository {
  load(): Promise<ManifestData>;
  save(data: ManifestData): Promise<void>;
  findBySha(sha256: string): Promise<ManifestEntry | undefined>;
  findById(id: string): Promise<ManifestEntry | undefined>;
  /** Reconstruct the registry from published Markdown. */
  rebuild(snapshot: VaultSnapshot): ManifestData;
}
