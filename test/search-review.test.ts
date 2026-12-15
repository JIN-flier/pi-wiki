import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { registerQueryCommand } from "../commands/wiki-query.ts";
import { QmdRetriever } from "../core/adapters/qmd/qmd-retriever.ts";
import { WikiRetriever } from "../core/adapters/retrieval/wiki-retriever.ts";
import { ServiceCache } from "../core/bootstrap/create-services.ts";
import { ReadSide } from "../mcp/federation.ts";
import { readTools } from "../mcp/tools/read.ts";
import { registerStagingTools } from "../tools/wiki-staging.ts";
import { commandContext, fakePi, toolContext } from "./helpers/pi.ts";
import { knowledgeMarkdown, knowledgePath, makeVault, newKnowledgeId, seedVault } from "./helpers/vault.ts";

function note(body: string, id = newKnowledgeId()) {
  return {
    path: knowledgePath("concept", id),
    content: knowledgeMarkdown({ id, title: "Narwhal", type: "concept", sourceRefs: [], body }),
  };
}

test("each library keeps its own text and citation when two notes share an id", async (t) => {
  const local = await makeVault();
  const linked = await makeVault();
  t.after(() => local.cleanup());
  t.after(() => linked.cleanup());
  const id = newKnowledgeId();
  await seedVault(local.root, [note("Local observation.", id)]);
  await seedVault(linked.root, [note("Linked observation.", id)]);
  await mkdir(join(local.root, ".pi"));
  await writeFile(join(local.root, ".pi/pi-wiki.json"), JSON.stringify({
    libraries: [{ path: linked.root, label: "linked" }],
  }));

  const cache = new ServiceCache();
  t.after(() => cache.closeAll());
  const service = await cache.federation({ cwd: local.root, isProjectTrusted: () => true });
  const result = await service.query("Narwhal");
  assert.deepEqual(result.hits.map((hit) => hit.library).sort(), ["linked", "local"]);
  const blocks = result.context.text.split(/^### /m);
  for (const hit of result.hits) {
    assert.deepEqual(hit.retrievedBy, ["bm25", "wiki"]);
    const block = blocks.find((text) => text.startsWith(`${hit.library}:${id}`));
    assert.match(block ?? "", hit.library === "local" ? /Local observation/ : /Linked observation/);
  }
});

async function searchFixture(t: TestContext) {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const root = vault.root;
  await writeFile(join(root, ".wiki/config.yaml"), "schema:\n  version: 1\nretrieval:\n  fused_top_k: 1\n");
  await seedVault(root, [note("First observation."), note("Second observation.")]);
  const cache = new ServiceCache();
  const side = new ReadSide();
  t.after(() => cache.closeAll());
  t.after(() => side.closeAll());
  const { pi, tools, commands, sent, notices } = fakePi();
  registerStagingTools(pi as never, cache);
  registerQueryCommand(pi as never, cache);
  const command = commands.get("wiki-query");
  const search = tools.get("wiki_search");
  const mcp = readTools(root, side).find((tool) => tool.name === "wiki_read_search");
  assert.ok(command && search && mcp);
  return {
    mcp,
    async query(query: string, top_k?: number) {
      const params = top_k ? { query, top_k } : { query };
      const local = await search.execute("1", params, undefined, undefined, toolContext(root));
      const remote = await mcp.run(params);
      await command.handler(top_k ? `${query} -k ${top_k}` : query, commandContext(root, notices));
      return { local, remote, prompt: sent.pop() ?? "", notices: notices.splice(0).join("\n") };
    },
    async report() {
      const scope = await side.open(root);
      const result = await scope.query.query("Narwhal");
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
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  await mkdir(join(vault.root, "wiki"));
  const file = join(vault.root, ".wiki/config.yaml");
  await writeFile(file, "ingest: [");
  const side = new ReadSide();
  const cache = new ServiceCache();
  t.after(() => side.closeAll());
  t.after(() => cache.closeAll());
  const { pi, commands, notices } = fakePi();
  registerQueryCommand(pi as never, cache);
  await commands.get("wiki-query")!.handler("Narwhal", commandContext(vault.root, notices));
  assert.ok(notices.join("\n").includes(file));
  const search = readTools(vault.root, side).find(tool => tool.name === "wiki_read_search")!;
  const result = await search.run({ query: "Narwhal" });
  assert.equal(result.isError, true);
  assert.ok(result.text.includes(file));
});

test("Pi reports unavailable retrieval when only BM25 is enabled without an index", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  await writeFile(join(vault.root, ".wiki/config.yaml"), "retrieval: { retrievers: { wiki: { enabled: false } } }");
  const cache = new ServiceCache();
  t.after(() => cache.closeAll());
  const { pi, tools } = fakePi();
  registerStagingTools(pi as never, cache);
  const result = await tools.get("wiki_search")!.execute("1", { query: "Narwhal" }, undefined, undefined, toolContext(vault.root));
  assert.match(result.content[0]!.text, /unavailable.*index.db/i);
});
