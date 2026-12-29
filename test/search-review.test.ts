import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { registerQueryCommand } from "../commands/wiki-query.ts";
import { createWikiCore } from "../core/application/core.ts";
import { publishedVault } from "../core/application/read-published.ts";
import { MarkdownVault } from "../core/adapters/markdown/markdown-vault.ts";
import { QmdRetriever } from "../core/adapters/qmd/qmd-retriever.ts";
import { WikiRetriever } from "../core/adapters/retrieval/wiki-retriever.ts";
import { readTools } from "../mcp/tools/read.ts";
import { registerStagingTools } from "../tools/wiki-staging.ts";
import { commandContext, fakePi, toolContext } from "./helpers/pi.ts";
import { knowledgeMarkdown, knowledgePath, newKnowledgeId, seedVault } from "./helpers/vault.ts";
import { makeHome, makeMinimalVault, tempDir, writeProjectConfig, writeRegistry } from "./helpers/core.ts";

function note(body: string, id = newKnowledgeId()) {
  return {
    path: knowledgePath("concept", id, "narwhal"),
    content: knowledgeMarkdown({ id, title: "Narwhal", type: "concept", sourceRefs: [], body }),
  };
}

async function world(t: TestContext) {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-search-");
  const root = await makeMinimalVault(t, base, "vault");
  await writeRegistry(home, { test: root });
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeProjectConfig(project, { managed: ["test"] });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  return { home, root, project, core };
}

test("each library keeps its own text and citation when two notes share an id", async (t) => {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-search-pair-");
  const localRoot = await makeMinimalVault(t, base, "local");
  const linkedRoot = await makeMinimalVault(t, base, "linked");
  const id = newKnowledgeId();
  await seedVault(localRoot, [note("Local observation.", id)]);
  await seedVault(linkedRoot, [note("Linked observation.", id)]);
  await writeRegistry(home, { local: localRoot, linked: linkedRoot });
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeProjectConfig(project, { managed: ["local"], linked: ["linked"] });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  const result = await core.search({ query: "Narwhal", project: { root: project } });
  assert.deepEqual(result.hits.map((hit) => hit.library).sort(), ["linked", "local"]);
  const blocks = result.context.text.split(/^### /m);
  for (const hit of result.hits) {
    assert.deepEqual(hit.retrievedBy, ["bm25", "wiki"]);
    const block = blocks.find((text) => text.startsWith(`${hit.library}:${id}`));
    assert.match(block ?? "", hit.library === "local" ? /Local observation/ : /Linked observation/);
  }
  assert.ok(result.ambiguities.some((line) => line.includes(id)));
  const first = await core.search({ query: "Narwhal", project: { root: project }, top_k: 1 });
  assert.equal(first.hits.length, 1);
  assert.deepEqual(first.ambiguities, result.ambiguities);
});

test("federation respects each vault's limit regardless of order, and explicit top_k wins", async (t) => {
  const { home, root, core } = await world(t);
  const other = await makeMinimalVault(t, home, "other");
  await writeRegistry(home, { test: root, other });
  for (const [dir, limit] of [[root, 1], [other, 3]] as const) {
    await writeFile(join(dir, ".wiki/config.yaml"), JSON.stringify({ retrieval: { fused_top_k: limit } }));
    await seedVault(dir, [note("one"), note("two"), note("three")]);
  }
  for (const vault_labels of [["test", "other"], ["other", "test"]]) {
    const input = { query: "Narwhal", vault_labels };
    const { hits } = await core.search(input);
    assert.deepEqual(hits.map(h => h.library).sort(), ["other", "other", "other", "test"]);
    assert.equal((await core.search({ ...input, top_k: 5 })).hits.length, 5);
  }
  await rm(root, { recursive: true });
  const degraded = await core.search({ query: "Narwhal", vault_labels: ["test", "other"] });
  assert.equal(degraded.issues.length, 1);
  assert.deepEqual(degraded.hits.map(hit => hit.library), ["other", "other", "other"]);
});

async function searchFixture(t: TestContext) {
  const w = await world(t);
  await writeFile(join(w.root, ".wiki/config.yaml"), "schema:\n  version: 1\nretrieval:\n  fused_top_k: 1\n");
  await seedVault(w.root, [note("First observation."), note("Second observation.")]);
  const { pi, tools, commands, sent, notices } = fakePi();
  registerStagingTools(pi as never, w.core);
  registerQueryCommand(pi as never, w.core);
  const command = commands.get("wiki-query");
  const search = tools.get("wiki_search");
  const mcp = readTools(w.core).find((tool) => tool.name === "wiki_read_search");
  assert.ok(command && search && mcp);
  return {
    ...w,
    mcp,
    async query(query: string, top_k?: number) {
      const params = { vault_label: "test", query, ...(top_k !== undefined ? { top_k } : {}) };
      const local = await search.execute("1", params, undefined, undefined, toolContext(w.project));
      const mcpParams = top_k !== undefined ? { vault_label: "test", query, top_k } : { vault_label: "test", query };
      const remote = await mcp.run(mcpParams);
      await command.handler(top_k ? `${query} -k ${top_k}` : query, commandContext(w.project, notices));
      return { local, remote, prompt: sent.pop() ?? "", notices: notices.splice(0).join("\n") };
    },
    async report() {
      const result = await w.core.search({ vault_label: "test", query: "Narwhal", project: { root: w.project } });
      return result.reports[0];
    },
  };
}

test("Pi and MCP search respect fused_top_k and explicit overrides", async (t) => {
  const { mcp, query } = await searchFixture(t);
  for (const topK of [undefined, 2]) {
    const { local, remote, prompt } = await query("Narwhal", topK);
    const expected = topK ?? 1;
    assert.equal((local.details as { hits: unknown[] }).hits.length, expected);
    for (const text of [remote.text, prompt]) {
      assert.equal(text.match(/^### kn-/gm)?.length, expected);
    }
  }
  const input = mcp.input as { properties: { top_k: object } };
  assert.equal("default" in input.properties.top_k, false);
});

test("Core and the command reject invalid hit limits without running a search", async (t) => {
  const { core, project } = await world(t);
  for (const top_k of [0, -1, 0.5, NaN, Infinity]) {
    await assert.rejects(core.search({ query: "Narwhal", vault_label: "test", top_k }), { code: "INVALID_INPUT" });
  }
  const { pi, commands, notices, sent } = fakePi();
  registerQueryCommand(pi as never, core);
  for (const option of ["--top-k=0", "--top-k 0", "-k 0.5", "--top-k", "--top-k=-1"]) {
    await commands.get("wiki-query")!.handler(`Narwhal ${option}`, commandContext(project, notices));
    assert.match(notices.pop() ?? "", /top_k must be a positive integer/);
  }
  assert.deepEqual(sent, []);
});

test("a single vault keeps its own context budget and wiki traversal obeys maxNodes", async (t) => {
  const { core, root } = await world(t);
  await seedVault(root, Array.from({ length: 5 }, () => note("observation ".repeat(510))), { index: false });
  const result = await core.search({ query: "Narwhal", vault_label: "test" });
  assert.equal(result.context.used.length, 5);
  assert.deepEqual(result.context.truncated, []);
  const wiki = new WikiRetriever(publishedVault(new MarkdownVault(root)), { maxNodes: 1 });
  assert.equal((await wiki.search("Narwhal", { topK: 10 })).length, 1);
});

test("wiki top_k limits seeds and allows at most three nodes per seed slot", async (t) => {
  const { root } = await world(t);
  const seed = newKnowledgeId();
  const related = Array.from({ length: 4 }, () => newKnowledgeId());
  await seedVault(root, [
    {
      path: knowledgePath("concept", seed, "narwhal"),
      content: knowledgeMarkdown({ id: seed, title: "Narwhal", type: "concept", sourceRefs: [], related }),
    },
    ...related.map(id => ({
      path: knowledgePath("concept", id, "habitat"),
      content: knowledgeMarkdown({ id, title: "Habitat", type: "concept", sourceRefs: [] }),
    })),
  ], { index: false });
  const wiki = new WikiRetriever(publishedVault(new MarkdownVault(root)));
  const hits = await wiki.search("Narwhal", { topK: 1 });
  assert.deepEqual(hits.map(hit => hit.id), [seed, related[0], related[1]]);
});

test("a server restart notice does not turn a successful empty search into a failure", async (t) => {
  const { home, root } = await world(t);
  await seedVault(root, [note("An observation.")]);
  const core = createWikiCore({ home, activePort: 43128 });
  t.after(() => core.close());
  const search = readTools(core).find((tool) => tool.name === "wiki_read_search")!;
  const result = await search.run({ vault_label: "test", query: "xylophone" });
  assert.match(result.text, /Restart/);
  assert.match(result.text, /No retrieval hits/);
  assert.doesNotMatch(result.text, /incomplete/);
});

test("retrieval failures stay distinct from a successful empty search", async (t) => {
  const { query, report } = await searchFixture(t);
  const empty = await query("xylophone");
  assert.equal((empty.local.details as { status: string }).status, "ok");
  assert.match(empty.remote.text, /No retrieval hits/);
  assert.match(empty.notices, /No retrieval hits/);

  t.mock.method(QmdRetriever.prototype, "search", async () => { throw new Error("index offline"); });
  assert.equal((await report())?.status, "degraded");
  const partial = await query("Narwhal");
  assert.equal((partial.local.details as { status: string }).status, "degraded");
  for (const text of [partial.prompt, partial.remote.text]) {
    assert.match(text, /observation/);
    assert.match(text, /index offline/);
  }
  const uncertain = await query("xylophone");
  for (const text of [uncertain.notices, uncertain.remote.text]) {
    assert.match(text, /index offline/);
    assert.doesNotMatch(text, /No retrieval hits/);
  }

  t.mock.method(WikiRetriever.prototype, "search", async () => { throw new Error("wiki offline"); });
  assert.equal((await report())?.status, "failed");
  const failed = await query("Narwhal");
  assert.equal(failed.remote.isError, true);
  for (const text of [failed.remote.text, failed.notices, failed.local.content[0]?.text ?? ""]) {
    assert.match(text, /unavailable/i);
    assert.match(text, /index offline/);
    assert.match(text, /wiki offline/);
    assert.doesNotMatch(text, /No retrieval hits|no matches/i);
  }
  assert.doesNotMatch(failed.prompt, /no basis/);
});

test("an unreadable config is a configuration error on every Core entry", async (t) => {
  const { core, root } = await world(t);
  const config = join(root, ".wiki", "config.yaml");
  await rm(config);
  await mkdir(config);
  const result = await core.search({ query: "q", vault_label: "test" });
  assert.equal(result.issues[0]?.code, "CONFIG_INVALID");
  assert.match(result.issues[0]!.message, /config\.yaml.*EISDIR/);
  await assert.rejects(core.read({ vault_label: "test", path: "index.md" }), { code: "INVALID_CONFIG" });
  await assert.rejects(core.index({ vault_label: "test" }), { code: "INVALID_CONFIG" });
});

test("an invalid sole vault reports the config path instead of suggesting init", async (t) => {
  const { core, root, project } = await world(t);
  await writeFile(join(root, ".wiki/config.yaml"), "ingest: [");
  const { pi, tools, commands, notices } = fakePi();
  registerStagingTools(pi as never, core);
  const local = await tools.get("wiki_search")!.execute("1", { vault_label: "test", query: "Narwhal" }, undefined, undefined, toolContext(project));
  assert.equal((local.details as { status: string }).status, "failed");
  assert.match(local.content[0]!.text, /Retrieval unavailable/);
  registerQueryCommand(pi as never, core);
  await commands.get("wiki-query")!.handler("Narwhal", commandContext(project, notices));
  assert.ok(notices.join("\n").includes(join(root, ".wiki", "config.yaml")));
  const search = readTools(core).find((tool) => tool.name === "wiki_read_search")!;
  const result = await search.run({ vault_label: "test", query: "Narwhal" });
  assert.equal(result.isError, true);
  assert.ok(result.text.includes(join(root, ".wiki", "config.yaml")));
});

test("Pi reports unavailable retrieval when only BM25 is enabled without an index", async (t) => {
  const w = await world(t);
  await writeFile(join(w.root, ".wiki/config.yaml"), "retrieval: { retrievers: { wiki: { enabled: false } } }");
  await seedVault(w.root, [note("An observation.")], { index: false });
  const { pi, tools } = fakePi();
  registerStagingTools(pi as never, w.core);
  const result = await tools.get("wiki_search")!.execute(
    "1",
    { vault_label: "test", query: "Narwhal" },
    undefined,
    undefined,
    toolContext(w.project),
  );
  assert.match(result.content[0]!.text, /unavailable|no retriever/i);
});

test("single-vault fusion preserves both retrievers' contributions and the configured k", async t => {
  const { core, root } = await world(t);
  await seedVault(root, [note("Narwhal observation")]);
  for (const [k, expected] of [[60, 2 / 61], [0, 2]] as const) {
    await writeFile(join(root, ".wiki/config.yaml"), `retrieval: { fusion: { rrf_k: ${k} } }`);
    const result = await core.search({ query: "Narwhal", vault_label: "test" });
    assert.deepEqual(result.hits[0]?.retrievedBy, ["bm25", "wiki"]);
    assert.equal(result.hits[0]?.fusionScore, expected);
    assert.ok(result.context.text.includes("fusion " + expected.toFixed(4)));
  }
});
