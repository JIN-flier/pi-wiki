import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { RetrievalService } from "../core/application/retrieval-service.ts";
import { queryTerms } from "../core/adapters/retrieval/text-analyzer.ts";
import { RrfFusion } from "../core/adapters/retrieval/rrf-fusion.ts";
import { knowledgePath, newKnowledgeId, newSourceId, sourceDocPath } from "../core/domain/identity.ts";
import type { RetrievalHit } from "../core/domain/retrieval.ts";
import { knowledgeMarkdown, makeVault } from "./helpers/vault.ts";

async function seed(
  root: string,
  documents: Array<{ path: string; content: string }>,
): Promise<void> {
  for (const doc of documents) {
    const target = join(root, doc.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, doc.content, "utf8");
  }
}

const sourceId = newSourceId();
const conceptId = newKnowledgeId();
const methodId = newKnowledgeId();

const SOURCE_DOC = `---
id: ${sourceId}
type: source
title: Neural Relational Inference for Interacting Systems
authors:
  - Kipf
published_at: 2018-02-22
ingested_at: 2026-01-03
original_file: nri.pdf
sha256: ${"a".repeat(64)}
tags:
  - graph
status: published
---

# Summary

Learns latent interaction graphs between particles with a graph neural network.
`;

const CONCEPT_DOC = knowledgeMarkdown({
  id: conceptId,
  type: "concept",
  title: "Neural Relational Inference",
  summary: "Infers interaction graphs jointly with a graph neural network dynamics model.",
  sourceRefs: [sourceId],
  related: [methodId],
  body: "# Definition\n\nNeural relational inference learns the edges of an interaction graph.\n",
});

const METHOD_DOC = knowledgeMarkdown({
  id: methodId,
  type: "method",
  title: "Graph Neural Network Simulator",
  summary: "Rolls out particle dynamics on a learned graph.",
  sourceRefs: [sourceId],
  body: "# Goal\n\nPredict trajectories from a learned graph structure.\n",
});

test("bm25 and wiki retrievers fuse without losing provenance", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  await seed(vault.root, [
    { path: sourceDocPath(sourceId), content: SOURCE_DOC },
    { path: knowledgePath("concept", conceptId), content: CONCEPT_DOC },
    { path: knowledgePath("method", methodId), content: METHOD_DOC },
  ]);
  await vault.services.indexService.sync();

  const result = await vault.search("neural relational inference graph", 10);
  assert.equal(result.reports[0]?.status, "ok");
  const ids = result.hits.map((hit) => hit.id);
  assert.ok(ids.includes(conceptId), ids.join(","));

  const conceptHit = result.hits.find((hit) => hit.id === conceptId);
  assert.ok(conceptHit);
  assert.ok(result.hits.every((hit) => hit.library === "local"), "every hit names its library");
  assert.deepEqual(conceptHit.retrievedBy, ["bm25", "wiki"]);
  assert.equal(result.hits.filter((hit) => hit.id === conceptId).length, 1);

  // The relation walk reaches the method note and the source.
  assert.ok(ids.includes(methodId), ids.join(","));
  assert.ok(ids.includes(sourceId), ids.join(","));

  const sourceHit = result.hits.find((hit) => hit.id === sourceId);
  assert.equal(sourceHit?.entityType, "source");

  assert.match(result.context.text, /Retrieved Knowledge:/);
  assert.ok(result.context.text.includes(conceptId));
  assert.match(result.context.text, /Retrieval Metadata:/);
});

test("disabling a retriever still answers from the other one", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  await seed(vault.root, [{ path: sourceDocPath(sourceId), content: SOURCE_DOC }]);
  await vault.services.indexService.sync();

  await writeFile(join(vault.root, ".wiki/config.yaml"), "retrieval: { retrievers: { wiki: { enabled: false } } }");
  const result = await vault.search("Neural Relational Inference", 5);
  assert.equal(result.reports[0]?.status, "ok");
  assert.deepEqual(result.hits.find(hit => hit.id === sourceId)?.retrievedBy, ["bm25"]);
});

test("retrieval preserves provenance and reports a failed retriever", async () => {
  const retrieval = new RetrievalService([
    { retriever: fakeRetriever("test", [conceptId]), topK: 5 },
  ], new RrfFusion());
  const result = await retrieval.retrieve("anything");
  assert.deepEqual(result.hits.map(h => [h.id, h.retrievedBy, h.rank]), [[conceptId, ["test"], 1]]);

  const failing = new RetrievalService([
    { retriever: { name: "boom", search: async () => { throw new Error("nope"); } }, topK: 5 },
  ], new RrfFusion());
  const degraded = await failing.retrieve("anything");
  assert.equal(degraded.status, "failed");
  assert.deepEqual(degraded.hits, []);
  assert.equal(degraded.failures[0]?.retriever, "boom");
});

test("index sync follows markdown and drops deleted notes", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  await seed(vault.root, [{ path: knowledgePath("concept", conceptId), content: CONCEPT_DOC }]);
  const first = await vault.services.indexService.sync();
  assert.equal(first.documents, 1);

  const updated = CONCEPT_DOC.replace("Neural Relational Inference", "Renamed Relational Model");
  await seed(vault.root, [{ path: knowledgePath("concept", conceptId), content: updated }]);
  await vault.services.indexService.sync();

  const result = await vault.search("Renamed Relational Model", 5);
  assert.ok(result.hits.some((hit) => hit.id === conceptId));

  await rm(join(vault.root, knowledgePath("concept", conceptId)));
  const after = await vault.services.indexService.sync();
  assert.equal(after.documents, 0);

  const rebuilt = await vault.services.indexService.rebuild();
  assert.equal(rebuilt.documents, 0);
});

test("rrf ranks by reciprocal rank and keeps every retriever name", () => {
  const fusion = new RrfFusion(60);
  const hit = (id: string, rank: number, name: string): RetrievalHit => ({
    library: "local",
    id,
    entityType: "knowledge",
    rank,
    retrievedBy: [name],
  });
  const fused = fusion.fuse([
    [hit("kn-a", 1, "bm25"), hit("kn-b", 2, "bm25")],
    [hit("kn-b", 1, "wiki"), hit("kn-c", 3, "wiki")],
  ], { topK: 10 });

  assert.deepEqual(
    fused.map((entry) => entry.id),
    ["kn-b", "kn-a", "kn-c"],
  );
  assert.deepEqual(fused[0]?.retrievedBy, ["bm25", "wiki"]);
  assert.ok(Math.abs((fused[1]?.fusionScore ?? 0) - 1 / 61) < 1e-12);
  assert.equal(fused[0]?.rank, 1);
  assert.equal(fused[2]?.rank, 3);
});

function fakeRetriever(name: string, ids: string[]) {
  return {
    name,
    async search() {
      return ids.map((id, index) => ({
        library: "local",
        id,
        entityType: "knowledge" as const,
        rank: index + 1,
        retrievedBy: [name],
      }));
    },
  };
}

test("query terms preserve mixed identifiers, adjacent Han pairs and single-character questions", () => {
  const terms = queryTerms("如何用BM25检索中文文档？BGE-M3 foo_bar BM25");
  for (const term of ["bm25", "检索", "中文", "文档", "bge-m3", "foo_bar"]) assert.ok(terms.includes(term), term);
  assert.equal(terms.filter(term => term === "bm25").length, 1);
  assert.deepEqual(queryTerms("图？"), ["图"]);
  assert.deepEqual(queryTerms('how OR "the" -'), []);
  assert.ok(queryTerms("学习率预热有什么作用").includes("预热"));
});

test("Chinese words rank by coverage, with current Markdown as the only snippet source", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const path = knowledgePath("concept", conceptId);
  const note = knowledgeMarkdown({
    id: conceptId, type: "concept", title: "粒子轨迹", sourceRefs: [],
    summary: "图神经网络可以预测粒子运动轨迹", body: "预测来自图上的消息传递。",
  });
  const other = knowledgeMarkdown({
    id: methodId, type: "method", title: "天气预测", sourceRefs: [],
    summary: "预测明天的天气", body: "预测降水概率。",
  });
  await seed(vault.root, [{ path, content: note }, { path: knowledgePath("method", methodId), content: other }]);
  const { indexService } = vault.services;
  await indexService.sync();
  const result = await vault.search("如何用图神经网络预测轨迹？");
  assert.equal(result.reports[0]?.status, "ok");
  assert.equal(result.hits[0]?.id, conceptId);
  assert.deepEqual(result.hits[0]?.retrievedBy, ["bm25", "wiki"]);
  assert.equal(result.hits[0]?.snippet, "图神经网络可以预测粒子运动轨迹");
  assert.match(result.context.text, /预测来自图上的消息传递/);
  await seed(vault.root, [{ path, content: note.replace("图神经网络", "物理模型") }]);
  assert.deepEqual((await vault.search("神经网络")).hits, [], "obsolete content is not exposed before sync");
});
