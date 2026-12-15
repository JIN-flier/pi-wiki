import { lstatSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CollectionConfig, QMDStore } from "@tobilu/qmd";
import { sha256Text } from "../validation/hash.ts";
import type { ModelSelection } from "./model.ts";

// The SDK can migrate a database on open. Check our writer's format before
// passing any vault path to createStore, even when the container was cached.
export const INDEX_FORMAT = "pi-wiki/qmd-2.9.0/1";

export function loadQmd() {
  // QMD reads the context limit during module initialization.
  process.env.QMD_EMBED_CONTEXT_SIZE ??= "512";
  process.env.QMD_EMBED_PARALLELISM ??= "1";
  return import("@tobilu/qmd");
}

export function indexConfig(path: string, model?: ModelSelection): CollectionConfig {
  const config: CollectionConfig = { collections: { published: { path, pattern: "*.md" } } };
  if (model) {
    config.models = { embed: model.uri };
    if (model.apiKeyEnv) {
      config.models.embedOptions = { apiKeyEnv: model.apiKeyEnv, revision: model.revision };
    }
  }
  return config;
}

export type IndexInspection =
  | { status: "missing" | "unusable"; message: string }
  | { status: "ready"; path: string; fingerprint: string | null; configHash: string };

export function assertIndexFiles(dbPath: string, root: string): boolean {
  const parent = relative(root, dirname(dbPath));
  if (parent.split(sep).includes("..")) throw new Error("Index outside vault");
  let path = resolve(root);
  for (const part of parent.split(sep)) {
    path = resolve(path, part);
    const dir = lstatSync(path, { throwIfNoEntry: false });
    if (dir && !dir.isDirectory()) throw new Error("unsafe SQLite directory");
  }
  let exists = false;
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const file = lstatSync(dbPath + suffix, { throwIfNoEntry: false });
    if (file && (!file.isFile() || file.nlink !== 1)) throw new Error("unsafe SQLite file");
    if (!suffix) exists = !!file;
  }
  return exists;
}

export function inspectIndex(dbPath: string, root: string): IndexInspection {
  try {
    if (!assertIndexFiles(dbPath, root)) return { status: "missing", message: `${dbPath} is missing` };
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare(`
        SELECT p.format, p.fingerprint, c.path, h.value AS configHash
          FROM pi_wiki_index p, store_collections c, store_config h
         WHERE c.name = 'published' AND h.key = 'config_hash'
           AND (SELECT value FROM store_config WHERE key = 'fts_cjk_normalized_version') = '1'
           AND (SELECT count(*) FROM store_collections) = 1
           AND (SELECT count(*) FROM sqlite_master WHERE type = 'table'
             AND name IN ('documents','content','documents_fts','content_vectors')) = 4
           AND (SELECT user_version FROM pragma_user_version) = 2
           AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('path_contexts','collections'))
      `).get();
      if (row?.format !== INDEX_FORMAT || typeof row.path !== "string" ||
          typeof row.configHash !== "string" || !(row.fingerprint === null || typeof row.fingerprint === "string")) {
        throw new Error("incompatible QMD index");
      }
      return { status: "ready", path: row.path, fingerprint: row.fingerprint, configHash: row.configHash };
    } finally {
      db.close();
    }
  } catch (error) {
    return { status: "unusable", message: `${dbPath}: ${String(error)}. Rebuild the index in its owning vault.` };
  }
}

type SearchIndex = Pick<QMDStore, "searchLex" | "searchVector">;

export async function withIndex<T>(
  dbPath: string,
  root: string,
  model: ModelSelection | undefined,
  callback: (store: SearchIndex) => Promise<T>,
): Promise<T> {
  const { createStore } = await loadQmd();
  const index = inspectIndex(dbPath, root);
  if (index.status !== "ready") throw new Error(index.message);
  // DB-only opening never syncs a collection config. Vector mode needs
  // models.embed, so only pass the exact config certified by the writer.
  const config = model ? indexConfig(index.path, model) : undefined;
  if (model && (index.fingerprint !== model.identity ||
      sha256Text(JSON.stringify(config)) !== index.configHash)) {
    throw new Error("Vector index unavailable or model changed. Sync the owning vault.");
  }
  const store = await createStore({ dbPath, config });
  try {
    return await callback({
      searchLex: store.searchLex,
      searchVector: store.searchVector,
    });
  } finally {
    await store.close();
  }
}
