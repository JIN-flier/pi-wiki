import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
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

  const result = await vault.services.queryService.query("neural relational inference graph", {
    topK: 10,
  });
  assert.deepEqual(result.failures, []);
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

  const { QmdRetriever } = await import("../core/adapters/qmd/qmd-retriever.ts");
  const { QmdStore } = await import("../core/adapters/qmd/qmd-indexer.ts");
  const { ContextBuilder } = await import("../core/application/context-builder.ts");
  const { QueryService } = await import("../core/application/query-service.ts");
  const { RetrievalService } = await import("../core/application/retrieval-service.ts");
  const { VaultEntityResolver } = await import("../core/adapters/markdown/vault-entity-resolver.ts");
  const store = QmdStore.create(join(vault.root, ".wiki/index.db"));
  const query = new QueryService(
    new RetrievalService(
      [
        {
          retriever: new QmdRetriever(store, vault.services.vault, 10),
          topK: 10,
          enabled: true,
        },
        { retriever: fakeRetriever("unused", []), topK: 10, enabled: false },
      ],
      new RrfFusion(60),
      { fusedTopK: 5 },
    ),
    new ContextBuilder(new VaultEntityResolver("local", vault.services.vault)),
  );
  const result = await query.query("Neural Relational Inference", { topK: 5 });
  assert.deepEqual(result.failures, []);
  assert.ok(result.hits.some((hit) => hit.id === sourceId));
  store.close();
});

test("a new retriever plugs in without touching the query service", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  await seed(vault.root, [{ path: knowledgePath("concept", conceptId), content: CONCEPT_DOC }]);

  const { ContextBuilder } = await import("../core/application/context-builder.ts");
  const { QueryService } = await import("../core/application/query-service.ts");
  const { RetrievalService } = await import("../core/application/retrieval-service.ts");
  const { VaultEntityResolver } = await import("../core/adapters/markdown/vault-entity-resolver.ts");
  const resolver = new VaultEntityResolver("local", vault.services.vault);
  const query = new QueryService(
    new RetrievalService(
      [{ retriever: fakeRetriever("test", [conceptId]), topK: 5, enabled: true }],
      new RrfFusion(60),
      { fusedTopK: 5 },
    ),
    new ContextBuilder(resolver),
  );
  const result = await query.query("anything", { topK: 5 });
  assert.equal(result.hits.length, 1);
  assert.deepEqual(result.hits[0]?.retrievedBy, ["test"]);
  assert.equal(result.hits[0]?.rank, 1);

  const failing = new QueryService(
    new RetrievalService(
      [{ retriever: { name: "boom", search: async () => Promise.reject(new Error("nope")) }, topK: 5, enabled: true }],
      new RrfFusion(60),
    ),
    new ContextBuilder(resolver),
  );
  const degraded = await failing.query("anything");
  assert.equal(degraded.hits.length, 0);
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

  const result = await vault.services.queryService.query("Renamed Relational Model", { topK: 5 });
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
