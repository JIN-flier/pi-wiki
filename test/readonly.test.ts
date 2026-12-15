import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ServiceCache } from "../core/bootstrap/create-services.ts";
import { knowledgePath, newKnowledgeId, newSourceId, sourceDocPath } from "../core/domain/identity.ts";
import { readCapability } from "../mcp/capabilities/read.ts";
import { writeCapability } from "../mcp/capabilities/write.ts";
import { ReadSide } from "../mcp/federation.ts";
import { registerLintTool } from "../tools/wiki-lint.ts";
import { registerStagingTools } from "../tools/wiki-staging.ts";
import { fakePi, toolContext } from "./helpers/pi.ts";
import { hashTree, knowledgeMarkdown, seedVault, sourceMarkdown } from "./helpers/vault.ts";

async function vault(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-wiki-read-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".wiki"));
  await mkdir(join(root, "wiki"));
  await writeFile(join(root, ".wiki/config.yaml"), "schema:\n  version: 1\n");
  return root;
}

function piTools(t: TestContext, cwd: string) {
  const { pi, tools } = fakePi();
  const cache = new ServiceCache();
  t.after(() => cache.closeAll());
  registerStagingTools(pi as never, cache);
  registerLintTool(pi as never, cache);
  return (name: string, args: Record<string, unknown>) =>
    tools.get(name)!.execute("test", args, undefined, undefined, toolContext(cwd));
}

function note(title: string) {
  const id = newKnowledgeId();
  return {
    id,
    path: knowledgePath("concept", id),
    content: knowledgeMarkdown({ id, title, type: "concept", sourceRefs: [] }),
  };
}

async function link(root: string, linked: string) {
  await mkdir(join(root, ".pi"));
  await writeFile(join(root, ".pi/pi-wiki.json"), JSON.stringify({ libraries: [{ path: linked, label: "other" }] }));
}

for (const surface of ["Pi", "MCP"]) {
  test(`${surface} only reads published sources and knowledge matching both selectors`, async (t) => {
    const root = await vault(t);
    const first = note("Narwhal");
    const draft = note("Unpublished");
    const source = newSourceId();
    const path = sourceDocPath(source);
    await seedVault(root, [
      first,
      { path: draft.path, content: draft.content.replace("status: published", "status: draft") },
      { path, content: sourceMarkdown({ id: source, originalFile: "paper.md", sha256: "a".repeat(64) }) },
      { path: "inbox/unprocessed.md", content: first.content },
    ], { index: false });

    const api = readCapability(root);
    t.after(() => api.close());
    const pi = piTools(t, root);
    const get = api.tools.find((tool) => tool.name === "wiki_read_get")!;
    const read = async (args: Record<string, unknown>) => surface === "Pi"
      ? (await pi("wiki_read", args)).content[0]!.text
      : (await get.run(args)).text;
    const before = await hashTree(root);
    assert.match(await read({ path: first.path }), /Narwhal/);
    assert.match(await read({ id: source, path }), /Fixture Document/);
    await assert.rejects(read({ id: first.id, path }));
    await assert.rejects(read({ id: draft.id }));
    for (const denied of ["inbox/unprocessed.md", ".wiki/config.yaml", "../index.md", draft.path]) {
      await assert.rejects(read({ path: denied }));
    }
    assert.deepEqual(await hashTree(root), before);
  });

  test(`${surface} vault lint leaves an unindexed vault byte-identical`, async (t) => {
    const root = await vault(t);
    const before = await hashTree(root);
    if (surface === "Pi") {
      const lint = await piTools(t, root)("wiki_lint", { scope: "vault" });
      assert.match(lint.content[0]!.text, /PASS/);
    } else {
      const write = writeCapability(root);
      t.after(() => write.close());
      const lint = write.tools.find((tool) => tool.name === "wiki_write_lint")!;
      assert.match((await lint.run({ scope: "vault" })).text, /PASS/);
    }
    assert.deepEqual(await hashTree(root), before);
  });
}

test("MCP resolves id and path in the same library", async (t) => {
  const root = await vault(t);
  const linked = await vault(t);
  await link(root, linked);
  const local = note("Local");
  const other = note("Linked");
  await seedVault(root, [local]);
  await seedVault(linked, [{ path: local.path, content: other.content }]);
  const api = readCapability(root, { allowLinked: true });
  t.after(() => api.close());
  const get = api.tools.find((tool) => tool.name === "wiki_read_get")!;
  assert.match((await get.run({ id: other.id })).text, /Linked/);
  await assert.rejects(get.run({ id: other.id, path: local.path, library: "local" }));
});

test("query containers expose a snapshot without file access or writes", async (t) => {
  const root = await vault(t);
  const side = new ReadSide();
  t.after(() => side.closeAll());
  const reader = (await side.open(root)).containers[0]!.vault;
  for (const method of ["read", "publish", "remove", "copyIntoVault"]) {
    assert.equal(method in reader, false, method);
  }
});

test("Pi and MCP recover BM25 after a missing or unusable index without writing during reads", async (t) => {
  const root = await vault(t);
  const doc = note("Narwhal");
  await seedVault(root, [doc], { index: false });
  const side = new ReadSide();
  const cache = new ServiceCache();
  t.after(() => { side.closeAll(); cache.closeAll(); });
  const database = join(root, ".wiki/index.db");
  for (const status of ["missing", "unusable", "ready"]) {
    if (status === "unusable") await writeFile(database, "invalid SQLite");
    if (status === "ready") {
      await rm(database);
      await seedVault(root, []);
    }
    const before = await hashTree(root);
    const scope = await side.open(root);
    assert.equal(scope.containers[0]!.indexStatus, status);
    const pi = await cache.federation({ cwd: root, isProjectTrusted: () => true });
    for (const service of [scope.query, pi]) {
      const result = await service.query("Narwhal");
      assert.equal(result.hits[0]?.id, doc.id);
      assert.equal(result.hits[0]?.retrievedBy.includes("bm25"), status === "ready");
    }
    assert.deepEqual(await hashTree(root), before);
  }
});

test("Pi uses project trust and standalone MCP needs --allow-linked to open linked libraries", async (t) => {
  const root = await vault(t);
  const linked = await vault(t);
  await link(root, linked);
  await seedVault(linked, [note("Narwhal")]);
  const cache = new ServiceCache();
  t.after(() => cache.closeAll());
  for (const allow of [false, true]) {
    const pi = await cache.federation({ cwd: root, isProjectTrusted: () => allow });
    assert.equal((await pi.query("Narwhal")).hits.some((hit) => hit.library === "other"), allow);

    const api = allow ? readCapability(root, { allowLinked: true }) : readCapability(root);
    t.after(() => api.close());
    const catalog = JSON.parse(await api.resources[0]!.read());
    assert.deepEqual(catalog.linked.map((ref: { id: string }) => ref.id), allow ? ["other"] : []);
  }
});

test("stale BM25 hits cannot reveal a draft in Pi search or federated context", async (t) => {
  const root = await vault(t);
  const doc = note("Narwhal");
  await seedVault(root, [doc]);
  const pi = piTools(t, root);
  const side = new ReadSide();
  t.after(() => side.closeAll());
  const query = (await side.open(root)).query;
  const search = () => pi("wiki_search", { query: "Narwhal" });
  assert.match((await search()).content[0]!.text, /Narwhal/);
  assert.match((await query.query("Narwhal")).context.text, /Narwhal is a fixture/);
  await writeFile(join(root, doc.path), doc.content.replace("status: published", "status: draft"));
  assert.doesNotMatch(JSON.stringify(await search()), /Narwhal/);
  const result = await query.query("Narwhal");
  assert.deepEqual(result.hits, []);
  assert.doesNotMatch(result.context.text, /Narwhal is a fixture/);
  await pi("wiki_index", { action: "rebuild" });
  assert.doesNotMatch(JSON.stringify(await search()), /Narwhal/);
});
