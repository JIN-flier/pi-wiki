import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { registerQueryCommand } from "../commands/wiki-query.ts";
import { createWikiCore } from "../core/application/core.ts";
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

test("retrieval failures stay distinct from a successful empty search", async (t) => {
  const { query, report } = await searchFixture(t);
  const empty = await query("xylophone");
  assert.match(empty.remote.text, /No retrieval hits/);
  assert.match(empty.notices, /No retrieval hits/);

  t.mock.method(QmdRetriever.prototype, "search", async () => { throw new Error("index offline"); });
  assert.equal((await report())?.status, "degraded");
  const partial = await query("Narwhal");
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

test("an invalid sole vault reports the config path instead of suggesting init", async (t) => {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-search-bad-");
  const root = await makeMinimalVault(t, base, "vault");
  await writeFile(join(root, ".wiki/config.yaml"), "ingest: [");
  await writeRegistry(home, { test: root });
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeProjectConfig(project, { managed: ["test"] });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  const { pi, commands, notices } = fakePi();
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
