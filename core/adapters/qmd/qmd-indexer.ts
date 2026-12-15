import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { backup, DatabaseSync } from "node:sqlite";
import type { IndexDocument, IndexStatus, Indexer } from "../../ports/indexer.ts";
import { INDEX_FORMAT, assertIndexFiles, indexConfig, inspectIndex, loadQmd } from "./qmd-database.ts";
import { withModel, type VectorConfig } from "./model.ts";
import { projections } from "./projection.ts";

// SQLite backup takes a consistent snapshot including WAL and publishes it
// in one destination transaction. Never copy or rename an open WAL database.
async function copyIndex(source: string, target: string): Promise<void> {
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(db, target);
  } finally {
    db.close();
  }
}

async function prepareLegacy(dbPath: string): Promise<void> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    if (!(names.has("docs") && names.has("docs_fts")) && !names.has("pi_wiki_index")) {
      throw new Error(`Refusing to replace an unrelated database: ${dbPath}`);
    }
  } finally {
    db.close();
  }
  const dir = await mkdtemp(join(dirname(dbPath), "previous-index-"));
  await copyIndex(dbPath, join(dir, basename(dbPath)));
}

export class QmdIndexer implements Indexer {
  private readonly dbPath: string;
  private readonly vector: VectorConfig;
  private readonly root: string;

  constructor(dbPath: string, vector: VectorConfig, root: string) {
    this.dbPath = dbPath;
    this.vector = vector;
    this.root = root;
  }

  rebuild(documents: IndexDocument[]): Promise<IndexStatus> {
    return this.write(documents, true);
  }

  sync(documents: IndexDocument[]): Promise<IndexStatus> {
    return this.write(documents, false);
  }

  close(): void {
    // Each operation owns and awaits its SDK handles, including failed runs.
  }

  private async write(documents: IndexDocument[], rebuild: boolean): Promise<IndexStatus> {
    const { createStore } = await loadQmd();
    assertIndexFiles(this.dbPath, this.root);
    const current = inspectIndex(this.dbPath, this.root);
    if (current.status === "unusable") await prepareLegacy(this.dbPath);
    const scratch = await mkdtemp(join(tmpdir(), "pi-wiki-qmd-"));
    try {
      const dbPath = join(scratch, "next.db");
      if (!rebuild && current.status === "ready") await copyIndex(this.dbPath, dbPath);
      // Never scan the vault. QMD only sees the projections of the published
      // snapshot. Content-addressed paths also avoid stale CJK update triggers.
      const path = join(scratch, "published");
      await mkdir(path);
      let count = 0;
      for (const document of documents) {
        for (const { filename, markdown } of projections(document)) {
          if (basename(filename) !== filename) throw new Error("Invalid projection filename");
          await writeFile(join(path, filename), markdown, { flag: "wx" });
          count++;
        }
      }
      const store = await createStore({ dbPath, config: indexConfig(path) });
      try {
        const result = await store.update();
        if (result.skipped || (await store.getStatus()).totalDocuments !== count) {
          throw new Error("QMD did not index the complete published snapshot");
        }
      } finally {
        await store.close();
      }

      let fingerprint: string | null = null;
      let vectorError: string | undefined;
      if (this.vector.mode !== "off" && count > 0) {
        try {
          fingerprint = await withModel(this.vector, this.root, async model => {
            const { identity } = model;
            const same = current.status === "ready" && current.fingerprint === identity;
            const embedding = await createStore({ dbPath, config: indexConfig(path, model) });
            try {
              const signal = AbortSignal.timeout(this.vector.timeout_ms);
              const result = await embedding.embed({ maxDocsPerBatch: 1, force: !same, signal });
              signal.throwIfAborted();
              if (result.errors) throw new Error("Embedding failed for one or more documents");
              return identity;
            } finally {
              await embedding.close();
            }
          });
        } catch (error) {
          vectorError = error instanceof Error ? error.message : String(error);
        }
      }
      const db = new DatabaseSync(dbPath);
      try {
        db.exec("CREATE TABLE IF NOT EXISTS pi_wiki_index(format TEXT PRIMARY KEY, fingerprint TEXT)");
        db.prepare("INSERT OR REPLACE INTO pi_wiki_index VALUES (?, ?)").run(INDEX_FORMAT, fingerprint);
      } finally {
        db.close();
      }
      assertIndexFiles(this.dbPath, this.root);
      await mkdir(dirname(this.dbPath), { recursive: true });
      await copyIndex(dbPath, this.dbPath);
      return { documents: documents.length, rebuiltAt: new Date().toISOString(), ...(vectorError ? { vectorError } : {}) };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}
