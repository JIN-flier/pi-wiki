/**
 * SQLite FTS5 index adapter.
 *
 * "qmd" here is the SQLite FTS5 substrate qmd uses: one database, BM25 ranking,
 * incremental upserts, full rebuild from Markdown at any time. No external CLI,
 * no server, no network.
 */
import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sha256Text } from "../validation/hash.ts";
import type { IndexDocument, IndexStatus, Indexer } from "../../ports/indexer.ts";

/** The three answers to "can I read this vault's index?". */
export type IndexOpen =
  | { status: "ready"; store: QmdStore }
  | { status: "missing"; message: string }
  | { status: "unusable"; message: string };

export interface SearchRow {
  id: string;
  entityType: "knowledge" | "source";
  path: string;
  title: string;
  summary: string;
  body: string;
  score: number;
}

/** Stop words carry no signal for BM25 and only add OR branches. */
const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "do", "does", "for", "from", "how", "in",
  "is", "it", "of", "on", "or", "that", "the", "this", "to", "was", "what", "when", "where",
  "which", "who", "why", "with",
]);

export function toFtsQuery(query: string): string {
  const terms = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter((term) => term.length > 1 && !STOP_WORDS.has(term));
  if (terms.length === 0) return "";
  // Quoting each term keeps FTS5 operators out of user input.
  return terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(" OR ");
}

export class QmdStore {
  private readonly db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Open for writing, creating the database and its schema when absent. */
  static create(dbPath: string): QmdStore {
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS docs (
        id TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL,
        path TEXT NOT NULL,
        title TEXT NOT NULL,
        tags TEXT NOT NULL,
        aliases TEXT NOT NULL,
        summary TEXT NOT NULL,
        body TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        content_hash TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
        id UNINDEXED, title, tags, aliases, summary, body,
        tokenize='porter unicode61'
      );
    `);
    return new QmdStore(db);
  }

  /**
   * Open an index this process does not own, read-only.
   *
   * No directory, no DDL, no journal: a linked vault's `.wiki/` must be
   * byte-identical after a query. A missing file is reported, never created.
   */
  static openExisting(dbPath: string): IndexOpen {
    let isFile = false;
    try {
      isFile = statSync(dbPath).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) return { status: "missing", message: `${dbPath} is not a file` };

    let db: DatabaseSync;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
    } catch (error) {
      return { status: "unusable", message: messageOf(error) };
    }
    try {
      const names = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all() as {
          name: string;
        }[]).map((row) => row.name),
      );
      for (const table of ["docs", "docs_fts"]) {
        if (!names.has(table)) {
          throw new Error(`index has no ${table} table`);
        }
      }
    } catch (error) {
      closeQuietly(db);
      return { status: "unusable", message: messageOf(error) };
    }
    return { status: "ready", store: new QmdStore(db) };
  }

  rebuild(documents: IndexDocument[]): IndexStatus {
    this.db.exec("DELETE FROM docs; DELETE FROM docs_fts;");
    this.write(documents);
    return { documents: this.count(), rebuiltAt: new Date().toISOString() };
  }

  sync(documents: IndexDocument[]): IndexStatus {
    const existing = new Map<string, string>();
    for (const row of this.db.prepare("SELECT id, content_hash FROM docs").all() as {
      id: string;
      content_hash: string;
    }[]) {
      existing.set(row.id, row.content_hash);
    }
    const keep = new Set(documents.map((document) => document.id));
    const stale = [...existing.keys()].filter((id) => !keep.has(id));
    const remove = this.db.prepare("DELETE FROM docs WHERE id = ?");
    const removeFts = this.db.prepare("DELETE FROM docs_fts WHERE id = ?");
    for (const id of stale) {
      remove.run(id);
      removeFts.run(id);
    }
    const changed = documents.filter((document) => existing.get(document.id) !== hashOf(document));
    this.write(changed);
    return { documents: this.count(), rebuiltAt: new Date().toISOString() };
  }

  search(query: string, topK: number): SearchRow[] {
    const match = toFtsQuery(query);
    if (!match) return [];
    const rows = this.db
      .prepare(
        `SELECT d.id, d.entity_type, d.path, d.title, d.summary, d.body,
                bm25(docs_fts, 10.0, 5.0, 5.0, 3.0, 1.0) AS bm25_score
           FROM docs_fts
           JOIN docs d ON d.id = docs_fts.id
          WHERE docs_fts MATCH ?
          ORDER BY bm25_score
          LIMIT ?`,
      )
      .all(match, topK) as {
      id: string;
      entity_type: "knowledge" | "source";
      path: string;
      title: string;
      summary: string;
      body: string;
      bm25_score: number;
    }[];
    return rows.map((row) => ({
      id: row.id,
      entityType: row.entity_type,
      path: row.path,
      title: row.title,
      summary: row.summary,
      body: row.body,
      // bm25() returns a negative number; flip it so larger is better.
      score: -row.bm25_score,
    }));
  }

  count(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM docs").get() as { n: number };
    return Number(row.n);
  }

  close(): void {
    this.db.close();
  }

  private write(documents: IndexDocument[]): void {
    const upsert = this.db.prepare(
      `INSERT INTO docs (id, entity_type, path, title, tags, aliases, summary, body, updated_at, content_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         entity_type = excluded.entity_type,
         path = excluded.path,
         title = excluded.title,
         tags = excluded.tags,
         aliases = excluded.aliases,
         summary = excluded.summary,
         body = excluded.body,
         updated_at = excluded.updated_at,
         content_hash = excluded.content_hash`,
    );
    const dropFts = this.db.prepare("DELETE FROM docs_fts WHERE id = ?");
    const insertFts = this.db.prepare(
      "INSERT INTO docs_fts (id, title, tags, aliases, summary, body) VALUES (?, ?, ?, ?, ?, ?)",
    );
    this.db.exec("BEGIN");
    try {
      for (const document of documents) {
        upsert.run(
          document.id,
          document.entityType,
          document.path,
          document.title,
          document.tags.join(" "),
          document.aliases.join(" "),
          document.summary,
          document.body,
          document.updatedAt,
          hashOf(document),
        );
        dropFts.run(document.id);
        insertFts.run(
          document.id,
          document.title,
          document.tags.join(" "),
          document.aliases.join(" "),
          document.summary,
          document.body,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

function hashOf(document: IndexDocument): string {
  return sha256Text(
    JSON.stringify([
      document.entityType,
      document.path,
      document.title,
      document.tags,
      document.aliases,
      document.summary,
      document.body,
      document.updatedAt,
    ]),
  );
}

function closeQuietly(db: DatabaseSync): void {
  try {
    db.close();
  } catch {
    // A handle we cannot close is already unusable; the message matters more.
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class QmdIndexer implements Indexer {
  private readonly dbPath: string;
  private reader?: QmdStore;
  private writer?: QmdStore;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
  }

  search(query: string, topK: number): SearchRow[] {
    if (this.writer) return this.writer.search(query, topK);
    if (!this.reader) {
      const opened = QmdStore.openExisting(this.dbPath);
      if (opened.status !== "ready") throw new Error(opened.message);
      this.reader = opened.store;
    }
    return this.reader.search(query, topK);
  }

  private writable(): QmdStore {
    this.reader?.close();
    this.reader = undefined;
    return (this.writer ??= QmdStore.create(this.dbPath));
  }

  async rebuild(documents: IndexDocument[]): Promise<IndexStatus> {
    return this.writable().rebuild(documents);
  }

  async sync(documents: IndexDocument[]): Promise<IndexStatus> {
    return this.writable().sync(documents);
  }

  close(): void {
    this.reader?.close();
    this.writer?.close();
    this.reader = undefined;
    this.writer = undefined;
  }
}
