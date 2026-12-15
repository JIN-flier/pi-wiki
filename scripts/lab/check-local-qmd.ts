/** Two published notes, no aliases, no network or performance measurements. */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServices } from "../../core/bootstrap/create-services.ts";
import { knowledgeMarkdown, knowledgePath, makeVault, seedVault } from "../../test/helpers/vault.ts";

const cases = [
  {
    id: "kn-019b0000-0000-7000-8000-000000000001",
    title: "Vector search",
    body: "Dense embeddings find semantically similar documents.",
    query: "向量检索",
  },
  {
    id: "kn-019b0000-0000-7000-8000-000000000002",
    title: "事务回滚",
    body: "数据库事务回滚可以撤销未提交的修改。",
    query: "transaction rollback",
  },
];

if (!process.env.PI_WIKI_MODEL_PROFILES) throw new Error("Set a host-approved local profile named smoke");
globalThis.fetch = async () => { throw new Error("Network disabled for this check"); };
const vault = await makeVault();
try {
  await writeFile(join(vault.root, ".wiki/config.yaml"),
    "retrieval: { retrievers: { vector: { mode: local, profile: smoke, top_k: 2 } } }\n");
  const service = await createServices({ root: vault.root });
  try {
    await seedVault(vault.root, cases.map(({ id, title, body }) => ({
      path: knowledgePath("concept", id),
      content: knowledgeMarkdown({ id, title, type: "concept", summary: title, body, sourceRefs: [] })
        .replace("tags:\n  - test", "tags: []"),
    })), { index: false });
    const status = await service.indexService.rebuild();
    assert.equal(status.vectorError, undefined);
    assert.equal(status.documents, cases.length);
    let first = 0;
    for (const { id, query } of cases) {
      const result = await service.queryService.query(query);
      assert.deepEqual(result.failures, []);
      const hits = result.hits.map(h => ({ id: h.id, rank: h.rank, via: h.retrievedBy, score: h.score }));
      const citations = result.context.used.map(h => h.id);
      console.log(JSON.stringify({ query, expected: id, hits, citations }));
      assert.deepEqual(hits.find(h => h.id === id)?.via, ["vector"]);
      assert.ok(citations.includes(id));
      if (hits[0]?.id === id && citations[0] === id) first++;
    }
    console.log("Target ranked first", first, "of", cases.length);
    assert.equal(first, cases.length, "Both directions should rank the target first");
  } finally {
    service.close();
  }
} finally {
  await vault.cleanup();
}
