import assert from "node:assert/strict";
import { readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createQueryContainer } from "../core/bootstrap/create-query-container.ts";
import { createServices } from "../core/bootstrap/create-services.ts";
import { hashTree, knowledgeMarkdown, knowledgePath, makeVault, newKnowledgeId, seedVault } from "./helpers/vault.ts";

function note(title: string, body: string) {
  const id = newKnowledgeId();
  const path = knowledgePath("concept", id);
  const content = knowledgeMarkdown({ id, title, type: "concept", body, summary: title, sourceRefs: [] });
  return { id, path, content };
}

function indexState(root: string) {
  const db = new DatabaseSync(join(root, ".wiki/index.db"), { readOnly: true });
  try {
    return {
      documents: db.prepare("SELECT * FROM documents WHERE active = 1 ORDER BY id").all(),
      content: db.prepare("SELECT * FROM content ORDER BY hash").all(),
      vectors: db.prepare("SELECT * FROM content_vectors ORDER BY hash, seq").all(),
      collections: db.prepare("SELECT * FROM store_collections ORDER BY name").all(),
    };
  } finally {
    db.close();
  }
}

test("linked queries preserve QMD index content and reject stale hits before owner sync", async (t) => {
  const { root, services, cleanup } = await makeVault();
  t.after(cleanup);
  const zh = note("事务恢复", "数据库事务回滚可以撤销未提交的修改。");
  const en = note("Vector search", "Dense embeddings retrieve similar documents.");
  await seedVault(root, [zh, en], { index: false });
  assert.equal((await services.indexService.rebuild()).documents, 2);
  const before = indexState(root);
  assert.equal(before.documents.length, 2);
  assert.deepEqual(before.vectors, [], "vectors are disabled by default");
  const linked = await createQueryContainer({ id: "other", origin: "linked", root, label: "other" });
  t.after(() => linked.close());
  const search = async (question: string) => {
    const result = await linked.retrieval.retrieve(question);
    assert.deepEqual(result.failures, []);
    return result.hits;
  };

  // Only the body contains these words, so the wiki seed matcher cannot mask a missing BM25 hit.
  const hits = await search("如何撤销数据库里未提交的修改？");
  assert.equal(hits[0]?.id, zh.id);
  assert.equal(hits[0]?.library, "other");
  assert.deepEqual(hits[0]?.retrievedBy, ["bm25"]);
  assert.equal((await search("embeddings"))[0]?.id, en.id);
  assert.deepEqual(indexState(root), before);
  assert.equal(await readFile(join(root, zh.path), "utf8"), zh.content);

  await writeFile(join(root, zh.path), zh.content.replace("status: published", "status: draft"));
  await rm(join(root, en.path));
  assert.deepEqual(await search("撤销修改"), []);
  assert.deepEqual(await search("embeddings"), []);
  assert.deepEqual(indexState(root), before, "linked queries cannot refresh the index");
  assert.equal((await services.indexService.sync()).documents, 0);
  assert.deepEqual(indexState(root).documents, []);
});

test("a query never upgrades a legacy FTS database, but an explicit rebuild replaces the index", async (t) => {
  const { root, services, cleanup } = await makeVault();
  t.after(cleanup);
  const doc = note("Recovery", "数据库回滚可以撤销未提交的修改。");
  await seedVault(root, [doc], { index: false });
  const db = new DatabaseSync(join(root, ".wiki/index.db"));
  try {
    db.exec("CREATE TABLE docs(id TEXT PRIMARY KEY); CREATE VIRTUAL TABLE docs_fts USING fts5(id UNINDEXED, body)");
  } finally {
    db.close();
  }
  const before = await hashTree(root);
  const container = await createQueryContainer({ id: "old", origin: "linked", root, label: "old" });
  try {
    assert.equal(container.indexStatus, "unusable");
    const result = await container.retrieval.retrieve("Recovery");
    assert.deepEqual(result.hits[0]?.retrievedBy, ["wiki"]);
  } finally {
    container.close();
  }
  assert.deepEqual(await hashTree(root), before);
  assert.equal((await services.indexService.rebuild()).documents, 1);
  const backup = (await readdir(join(root, ".wiki"))).find(name => name.startsWith("previous-index-"));
  assert.ok(backup);
  const legacy = new DatabaseSync(join(root, ".wiki", backup, "index.db"), { readOnly: true });
  try {
    assert.deepEqual(legacy.prepare("SELECT * FROM docs_fts").all(), []);
  } finally {
    legacy.close();
  }
  const result = await services.queryService.query("撤销修改");
  assert.ok(result.hits.some((hit) => hit.id === doc.id && hit.retrievedBy.includes("bm25")));
  assert.equal(await readFile(join(root, doc.path), "utf8"), doc.content);
});

test("missing local model configuration degrades only the vector channel", async (t) => {
  const { root, cleanup } = await makeVault();
  t.after(cleanup);
  await writeFile(join(root, ".wiki/config.yaml"), [
    "retrieval:",
    "  retrievers:",
    "    vector: { mode: local, profile: missing }",
  ].join("\n"));
  const services = await createServices({ root });
  t.after(() => services.close());
  const doc = note("Recovery", "Database rollback.");
  await seedVault(root, [doc], { index: false });
  const status = await services.indexService.rebuild();
  assert.equal(status.documents, 1);
  assert.match(status.vectorError ?? "", /host vector profile/);
  const result = await services.queryService.query("rollback");
  assert.equal(result.status, "degraded");
  assert.deepEqual(result.failures.map((failure) => failure.retriever), ["vector"]);
  assert.ok(result.hits.some((hit) => hit.id === doc.id && hit.retrievedBy.includes("bm25")));
});

test("sync replaces bilingual aliases in both directions without changing the note IDs", async (t) => {
  const { root, services, cleanup } = await makeVault();
  t.after(cleanup);
  const zh = note("事务回滚", "撤销未提交的修改");
  const en = note("Vector search", "Find similar documents");
  await seedVault(root, [zh, en], { index: false });
  await services.indexService.sync();
  const aliases = [[zh, "transaction rollback"], [en, "向量检索"]] as const;
  const lexical = async (query: string) => {
    const result = await services.queryService.query(query);
    assert.deepEqual(result.failures, []);
    return result.hits.filter(hit => hit.retrievedBy.includes("bm25")).map(hit => hit.id);
  };
  for (const [doc, alias] of aliases) {
    assert.deepEqual(await lexical(alias), []);
    await writeFile(join(root, doc.path), doc.content.replace("aliases: []", `aliases: ["${alias}"]`));
  }
  for (let pass = 0; pass < 2; pass++) {
    await services.indexService.sync();
    for (const [doc, alias] of aliases) assert.deepEqual(await lexical(alias), [doc.id]);
  }
  for (const [doc] of aliases) await writeFile(join(root, doc.path), doc.content);
  await services.indexService.sync();
  for (const [, alias] of aliases) assert.deepEqual(await lexical(alias), []);
});

test("index writes refuse a linked database, unsafe journal or unrelated SQLite file", async (t) => {
  const { root, services, cleanup } = await makeVault();
  t.after(cleanup);
  const path = join(root, ".wiki/index.db");
  const other = join(root, "other.db");
  const db = new DatabaseSync(other);
  db.exec("CREATE TABLE docs(id); CREATE VIRTUAL TABLE docs_fts USING fts5(body)");
  db.close();
  const before = await readFile(other);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    await symlink(other, path + suffix);
    await assert.rejects(services.indexService.rebuild(), /unsafe SQLite/);
    assert.deepEqual(await readFile(other), before);
    await rm(path + suffix);
  }
  const unrelated = new DatabaseSync(path);
  unrelated.exec("CREATE TABLE unrelated(id)");
  unrelated.close();
  await assert.rejects(services.indexService.sync(), /unrelated database/);
});

test("a long note gets one BM25 vote per term and cannot fill the candidate window", async (t) => {
  const { root, services, cleanup } = await makeVault();
  t.after(cleanup);
  const long = note("Retrieval", "quasar ".repeat(220) + "nebula");
  const short = note("Sky", "quasar nebula");
  await seedVault(root, [long, short], { index: false });
  await services.indexService.sync();
  const result = await services.queryService.query("quasar nebula");
  assert.deepEqual(result.failures, []);
  assert.equal(result.hits.length, 2);
  for (const hit of result.hits) assert.ok(hit.score !== undefined && hit.score >= 2 && hit.score < 3);
  await writeFile(join(root, ".wiki/config.yaml"), "retrieval: { retrievers: { bm25: { top_k: 2 } } }\n");
  const linked = await createQueryContainer({ id: "other", origin: "linked", root, label: "other" });
  t.after(() => linked.close());
  const repeated = await linked.retrieval.retrieve("quasar");
  assert.equal(repeated.hits.length, 2);
});
