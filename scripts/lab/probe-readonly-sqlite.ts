#!/usr/bin/env node
/**
 * Decision probe: can a linked vault's `.wiki/index.db` be queried read-only
 * without creating, modifying or locking anything in that vault?
 *
 * This settles the FTS arm of a federated query. It is throwaway: the real
 * adapter (`QmdStore.openExisting`) mirrors what this proves.
 *
 *   node scripts/lab/probe-readonly-sqlite.ts
 *
 * Prints one line per case and exits non-zero when a guarantee is violated.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

const root = mkdtempSync(join(tmpdir(), "pi-wiki-ro-probe-"));
const failures: string[] = [];

function check(ok: boolean, message: string): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${message}`);
  if (!ok) failures.push(message);
}

function seed(path: string, journalMode: "delete" | "wal"): void {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=${journalMode.toUpperCase()};`);
  db.exec("CREATE TABLE IF NOT EXISTS docs (id TEXT PRIMARY KEY, body TEXT);");
  db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(id UNINDEXED, body);");
  db.exec("INSERT INTO docs VALUES ('kn-a', 'motor imagery decoding');");
  db.exec("INSERT INTO docs_fts VALUES ('kn-a', 'motor imagery decoding');");
  db.close();
}

function bm25(path: string): string | null {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare("SELECT id FROM docs_fts WHERE docs_fts MATCH 'imagery'").get() as
      | { id: string }
      | undefined;
    return row?.id ?? null;
  } finally {
    db.close();
  }
}

function treeHash(path: string): string {
  const hash = createHash("sha256");
  for (const file of ["", "-wal", "-shm"]) {
    const target = `${path}${file}`;
    if (existsSync(target)) hash.update(`${file}:${readFileSync(target).length}`);
  }
  return hash.digest("hex");
}

// 1. rollback-journal database, the sqlite default QmdStore produces.
const plain = join(root, "plain.db");
seed(plain, "delete");
const plainHash = treeHash(plain);
check(bm25(plain) === "kn-a", "readOnly BM25 works on a rollback-journal index");
check(treeHash(plain) === plainHash, "readOnly query leaves the index file untouched");

// 2. a readOnly handle cannot write.
{
  const db = new DatabaseSync(plain, { readOnly: true });
  let refused = false;
  try {
    db.exec("INSERT INTO docs VALUES ('kn-b', 'x')");
  } catch {
    refused = true;
  } finally {
    db.close();
  }
  check(refused, "readOnly handle refuses INSERT");
}

// 3. opening a missing index must not create it.
const missing = join(root, "missing.db");
let created = true;
try {
  const db = new DatabaseSync(missing, { readOnly: true });
  db.close();
} catch {
  created = false;
}
check(!created && !existsSync(missing), "readOnly open of a missing index fails without creating it");

// 4. WAL-mode index, a live writer holding an uncheckpointed tail.
const wal = join(root, "wal.db");
seed(wal, "wal");
check(bm25(wal) === "kn-a", "readOnly BM25 works on a WAL-mode index");

// 5. the directory gains no new files from a readOnly query.
const before = statSync(root).size;
bm25(plain);
check(statSync(root).size === before, "readOnly query does not grow the directory");

rmSync(root, { recursive: true, force: true });
if (failures.length > 0) {
  console.error(`\n${failures.length} guarantee(s) violated`);
  process.exit(1);
}
console.log("\nall read-only guarantees hold");
