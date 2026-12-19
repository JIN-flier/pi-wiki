/**
 * Manifest JSON adapter.
 *
 * The file is a registry, not a source of truth: `rebuild` reconstructs it from
 * the published Markdown, so a lost or stale manifest is recoverable.
 */
import { Type } from "typebox";
import { Value } from "typebox/value";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeJsonAtomic } from "../atomic-json.ts";
import { assertConfinedAbsoluteSync } from "../../bootstrap/paths.ts";
import type { ManifestData, ManifestEntry, ManifestRepository } from "../../ports/manifest-repository.ts";
import type { VaultSnapshot } from "../../ports/vault-repository.ts";

const SCHEMA_VERSION = 1;
const entries = <K extends ManifestEntry["kind"]>(kind: K) => Type.Array(Type.Object({
  id: Type.String(),
  kind: Type.Literal(kind),
  path: Type.String(),
  schema_version: Type.Literal(SCHEMA_VERSION),
  sha256: Type.Optional(Type.String()),
  ingested_at: Type.Optional(Type.String()),
}));
const manifestSchema = Type.Object({
  schema_version: Type.Literal(SCHEMA_VERSION),
  updated_at: Type.String(),
  sources: entries("source"),
  knowledge: entries("knowledge"),
});

export class ManifestJson implements ManifestRepository {
  private readonly file: string;
  private readonly root: string;

  constructor(root: string, fileName = ".wiki/manifest.json") {
    this.root = root;
    this.file = join(root, fileName);
  }

  async load(): Promise<ManifestData> {
    assertConfinedAbsoluteSync(this.root, this.file, "manifest path");
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { schema_version: SCHEMA_VERSION, updated_at: "", sources: [], knowledge: [] };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      throw new Error(`Invalid manifest: ${this.file}`, { cause });
    }
    if (!Value.Check(manifestSchema, parsed)) throw new Error(`Invalid manifest: ${this.file}`);
    return parsed;
  }

  async save(data: ManifestData): Promise<void> {
    assertConfinedAbsoluteSync(this.root, this.file, "manifest path");
    await writeJsonAtomic(this.file, data);
  }

  async findBySha(sha256: string): Promise<ManifestEntry | undefined> {
    const data = await this.load();
    return data.sources.find((entry) => entry.sha256 === sha256);
  }

  async findById(id: string): Promise<ManifestEntry | undefined> {
    const data = await this.load();
    return [...data.sources, ...data.knowledge].find((entry) => entry.id === id);
  }

  /** Reconstruct the registry from published Markdown. */
  rebuild(snapshot: VaultSnapshot): ManifestData {
    const sources: ManifestEntry[] = snapshot.sources.map((source) => {
      const entry: ManifestEntry = {
        id: source.id,
        kind: "source",
        path: source.path,
        schema_version: SCHEMA_VERSION,
      };
      if (typeof source.frontmatter.sha256 === "string") entry.sha256 = source.frontmatter.sha256;
      if (typeof source.frontmatter.ingested_at === "string") {
        entry.ingested_at = source.frontmatter.ingested_at;
      }
      return entry;
    });
    const knowledge: ManifestEntry[] = snapshot.knowledge.map((note) => ({
      id: note.id,
      kind: "knowledge",
      path: note.path,
      schema_version: SCHEMA_VERSION,
    }));
    return {
      schema_version: SCHEMA_VERSION,
      updated_at: new Date().toISOString(),
      sources,
      knowledge,
    };
  }

  /** Overlay freshly committed entries without discarding unrelated ones. */
  static merge(
    current: ManifestData,
    additions: ManifestEntry[],
    removals: string[] = [],
  ): ManifestData {
    const merged = new Map<string, ManifestEntry>();
    for (const entry of [...current.sources, ...current.knowledge]) merged.set(entry.id, entry);
    for (const id of removals) merged.delete(id);
    for (const entry of additions) merged.set(entry.id, entry);
    const entries = [...merged.values()];
    return {
      schema_version: SCHEMA_VERSION,
      updated_at: new Date().toISOString(),
      sources: entries.filter((entry) => entry.kind === "source"),
      knowledge: entries.filter((entry) => entry.kind === "knowledge"),
    };
  }
}
