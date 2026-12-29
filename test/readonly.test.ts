import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createWikiCore } from "../core/application/core.ts";
import { createReadContainer } from "../core/bootstrap/create-read-container.ts";
import { knowledgePath, newKnowledgeId, newSourceId, sourceDocPath } from "../core/domain/identity.ts";
import { readTools } from "../mcp/tools/read.ts";
import { writeTools } from "../mcp/tools/write.ts";
import { registerLintTool } from "../tools/wiki-lint.ts";
import { registerStagingTools } from "../tools/wiki-staging.ts";
import { fakePi, toolContext } from "./helpers/pi.ts";
import { hashTree, knowledgeMarkdown, seedVault, sourceMarkdown } from "./helpers/vault.ts";
import { makeHome, makeMinimalVault, tempDir, writeProjectConfig, writeRegistry } from "./helpers/core.ts";

function note(title: string) {
  const id = newKnowledgeId();
  return {
    id,
    path: knowledgePath("concept", id, title.toLowerCase()),
    content: knowledgeMarkdown({ id, title, type: "concept", sourceRefs: [] }),
  };
}

async function setup(t: TestContext, vaults: Record<string, string> = {}) {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-read-");
  const root = await makeMinimalVault(t, base, "vault");
  const entries = Object.keys(vaults).length > 0 ? vaults : {};
  await writeRegistry(home, { test: root, ...entries });
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeProjectConfig(project, { managed: ["test"], linked: Object.keys(vaults) });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  return { home, base, root, project, core };
}

function piTools(core: ReturnType<typeof createWikiCore>) {
  const { pi, tools } = fakePi();
  registerStagingTools(pi as never, core);
  registerLintTool(pi as never, core);
  return (name: string, args: Record<string, unknown>, project: string) =>
    tools.get(name)!.execute("test", args, undefined, undefined, toolContext(project));
}

for (const surface of ["Pi", "MCP"] as const) {
  test(`${surface} reads published notes and navigation without exposing private files`, async (t) => {
    const world = await setup(t);
    const first = note("Narwhal");
    const draft = note("Unpublished");
    const source = newSourceId();
    const path = sourceDocPath(source, "fixture document");
    const index = "# Topics\n\n- [[maps/EEG]]\n";
    const map = `# EEG\n\n- [[${first.id}]]\n`;
    await seedVault(world.root, [
      first,
      { path: "index.md", content: index },
      { path: "maps/EEG.md", content: map },
      { path: "maps/AI.md", content: "# AI\n" },
      { path: "maps/private.txt", content: "not a map" },
      { path: "maps/draft.md", content: "---\nstatus: draft\n---\n# Draft\n" },
      { path: draft.path, content: draft.content.replace("status: published", "status: draft") },
      { path, content: sourceMarkdown({ id: source, originalFile: "paper.md", sha256: "a".repeat(64) }) },
      { path: "inbox/unprocessed.md", content: first.content },
    ], { index: false });
    const pi = piTools(world.core);
    const read = async (args: Record<string, unknown>) => {
      if (surface === "Pi") {
        return (await pi("wiki_read", { vault_label: "test", ...args }, world.project)).content[0]!.text;
      }
      const tool = readTools(world.core).find((candidate) => candidate.name === "wiki_read_get")!;
      return (await tool.run({ vault_label: "test", ...args })).text;
    };
    const before = await hashTree(world.root);
    assert.match(await read({ path: first.path }), /Narwhal/);
    assert.match(await read({ id: source, path }), /Fixture Document/);
    assert.equal(await read({ path: "index.md" }), index);
    assert.equal(await read({ path: "maps/" }), "maps/AI.md\nmaps/EEG.md");
    assert.equal(await read({ path: "maps/EEG.md" }), map);
    await assert.rejects(read({ id: first.id, path: "maps/EEG.md" }));
    await assert.rejects(read({ id: first.id, path }));
    await assert.rejects(read({ id: draft.id }));
    for (const denied of [
      "inbox/unprocessed.md", ".wiki/config.yaml", "../index.md", draft.path,
      "maps/../inbox/unprocessed.md", "maps/private.txt", "maps/missing.md", "maps/draft.md",
    ]) {
      await assert.rejects(read({ path: denied }));
    }
    assert.deepEqual(await hashTree(world.root), before);
  });

  test(`${surface} vault lint leaves an unindexed vault byte-identical`, async (t) => {
    const world = await setup(t);
    const before = await hashTree(world.root);
    if (surface === "Pi") {
      const lint = await piTools(world.core)("wiki_lint", { vault_label: "test", scope: "vault" }, world.project);
      assert.match(lint.content[0]!.text, /PASS/);
    } else {
      const lint = writeTools(world.core).find((tool) => tool.name === "wiki_write_lint")!;
      assert.match((await lint.run({ vault_label: "test", scope: "vault" })).text, /PASS/);
    }
    assert.deepEqual(await hashTree(world.root), before);
  });
}

test("navigation reads never depend on scanning the notes directory", async (t) => {
  const { root, core } = await setup(t);
  await rm(join(root, "wiki"), { recursive: true, force: true });
  await writeFile(join(root, "wiki"), "not a directory");
  await writeFile(join(root, "maps", "draft.md"), "---\nstatus: draft\n---\nprivate");
  for (const path of ["maps/missing.md", "maps/draft.md"]) {
    await assert.rejects(core.read({ vault_label: "test", path }), { code: "NOT_FOUND" });
  }
});

test("read container exposes published snapshots without arbitrary file access or writes", async (t) => {
  const base = await tempDir(t, "pi-wiki-read-container-");
  const root = await makeMinimalVault(t, base, "vault");
  const doc = note("Narwhal");
  await seedVault(root, [doc], { index: false });
  const container = await createReadContainer(root);
  const { knowledge } = await container.vault.snapshot();
  assert.deepEqual(knowledge.map((entry) => entry.id), [doc.id]);
  for (const method of ["read", "publish", "remove", "copyIntoVault"]) {
    assert.equal(method in container.vault, false, method);
  }
});

test("Pi and MCP recover BM25 after a missing or unusable index without writing during reads", async (t) => {
  const world = await setup(t);
  const doc = note("Narwhal");
  await seedVault(world.root, [doc], { index: false });
  const database = join(world.root, ".wiki/index.db");
  const pi = piTools(world.core);
  const mcpSearch = readTools(world.core).find((tool) => tool.name === "wiki_read_search")!;
  for (const status of ["missing", "unusable", "ready"]) {
    if (status === "unusable") await writeFile(database, "invalid SQLite");
    if (status === "ready") {
      await rm(database);
      await seedVault(world.root, []);
    }
    const before = await hashTree(world.root);
    const result = await world.core.search({ vault_label: "test", query: "Narwhal", project: { root: world.project } });
    assert.equal(result.hits[0]?.id, doc.id);
    assert.equal(result.hits[0]?.retrievedBy.includes("bm25"), status === "ready");
    const piResult = await pi("wiki_search", { vault_label: "test", query: "Narwhal" }, world.project);
    assert.match(piResult.content[0]!.text, /Narwhal/);
    const mcpResult = await mcpSearch.run({ vault_label: "test", query: "Narwhal" });
    assert.match(mcpResult.text, /Narwhal/);
    assert.deepEqual(await hashTree(world.root), before);
  }
});

test("MCP does not consult project trust or project files; any registered label is callable", async (t) => {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-read-trust-");
  const root = await makeMinimalVault(t, base, "vault");
  const linkedRoot = await makeMinimalVault(t, base, "linked");
  const id = newKnowledgeId();
  await seedVault(linkedRoot, [{
    path: knowledgePath("concept", id, "linked narwhal"),
    content: knowledgeMarkdown({ id, title: "Linked Narwhal", type: "concept", sourceRefs: [], body: "Linked only." }),
  }]);
  await writeRegistry(home, { test: root, other: linkedRoot });
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeProjectConfig(project, { managed: ["test"], linked: ["other"] });
  const core = createWikiCore({ home });
  t.after(() => core.close());

  // Pi local command uses project trust: untrusted skips linked.
  const { pi, tools } = fakePi();
  registerStagingTools(pi as never, core);
  const untrustedCtx = { cwd: project, hasUI: false, isProjectTrusted: () => false };
  await assert.rejects(
    tools.get("wiki_read")!.execute("1", { vault_label: "other", id }, undefined, undefined, untrustedCtx),
    /not trusted/,
  );

  // MCP has no project identity: the same label answers without project files.
  const mcp = readTools(core).find((tool) => tool.name === "wiki_read_get")!;
  assert.match((await mcp.run({ vault_label: "other", id })).text, /Linked Narwhal/);
  const listing = await core.listLibraries();
  assert.deepEqual(listing.libraries.map((item) => item.label).sort(), ["other", "test"]);
  const resource = await import("../mcp/mcp-server.ts").then((module) => module.librariesJson(core));
  assert.match(resource, /trust_note/);
  assert.match(resource, /no project-level authorization/i);
});

test("stale BM25 hits cannot reveal a draft through Core search", async (t) => {
  const world = await setup(t);
  const doc = note("Narwhal");
  await seedVault(world.root, [doc]);
  const pi = piTools(world.core);
  const search = () => pi("wiki_search", { vault_label: "test", query: "Narwhal" }, world.project);
  assert.match((await search()).content[0]!.text, /Narwhal/);
  const before = await world.core.search({ vault_label: "test", query: "Narwhal", project: { root: world.project } });
  assert.match(before.context.text, /Narwhal is a fixture/);
  await writeFile(join(world.root, doc.path), doc.content.replace("status: published", "status: draft"));
  assert.doesNotMatch(JSON.stringify(await search()), /Narwhal/);
  const result = await world.core.search({ vault_label: "test", query: "Narwhal", project: { root: world.project } });
  assert.deepEqual(result.hits, []);
  assert.doesNotMatch(result.context.text, /Narwhal is a fixture/);
  await pi("wiki_index", { vault_label: "test", action: "rebuild" }, world.project);
  assert.doesNotMatch(JSON.stringify(await search()), /Narwhal/);
});

test("a malformed relation cannot take down federated search or hide lint errors", async t => {
  const other = await makeMinimalVault(t, await makeHome(t), "other");
  const { root, core, project } = await setup(t, { other });
  const good = note("Narwhal");
  const edited = note("Narwhal");
  edited.content = edited.content.replace("related: []", "related: broken\ncustom: preserved\nschema_version: 2")
    .replace("aliases: []", "aliases: [whale, 42]")
    .replace("  - test", "  - ocean\n  - 42");
  await seedVault(root, [good], { index: false });
  await seedVault(other, [edited], { index: false });
  const before = await Promise.all([hashTree(root), hashTree(other)]);
  const result = await core.search({ project: { root: project }, query: "Narwhal" });
  assert.deepEqual(result.context.used.map(hit => hit.id).sort(), [good.id, edited.id].sort());
  const { entity } = await core.read({ vault_label: "other", id: edited.id });
  assert.ok("frontmatter" in entity);
  assert.ok(entity.frontmatter.type !== "source");
  assert.deepEqual(entity.frontmatter.aliases, ["whale"]);
  assert.equal(entity.frontmatter.related, undefined);
  assert.equal(entity.frontmatter.schema_version, 2);
  assert.deepEqual(entity.frontmatter.tags, ["ocean"]);
  assert.equal(Reflect.get(entity.frontmatter, "custom"), "preserved");
  const report = await core.lint({ vault_label: "other", scope: "vault", project: { root: project } });
  for (const field of ["aliases", "tags", "related"]) {
    assert.ok(report.errors.some(issue => issue.code === "FIELD_TYPE" && issue.field === field));
  }
  assert.deepEqual(await Promise.all([hashTree(root), hashTree(other)]), before);
});

test("indexing ignores invalid titles and tolerates malformed source authors", async t => {
  const { root, core } = await setup(t);
  const bad = note("Broken");
  const id = newSourceId();
  const source = sourceMarkdown({ id, title: "Narwhal", originalFile: "paper.md", sha256: "a".repeat(64) })
    .replace("authors:\n  - Test Author", "authors: {name: Someone}")
    .replace("published_at: 2026-01-02", "published_at: 2026\nschema_version: invalid\ncustom: preserved");
  await seedVault(root, [
    { path: bad.path, content: bad.content.replace('title: "Broken"', "title: 123") },
    { path: sourceDocPath(id, "narwhal"), content: source },
  ]);
  await assert.rejects(core.read({ vault_label: "test", id: bad.id }), { code: "NOT_FOUND" });
  const { entity } = await core.read({ vault_label: "test", id });
  assert.ok("frontmatter" in entity && entity.frontmatter.type === "source");
  assert.equal(entity.frontmatter.authors, undefined);
  assert.equal(entity.frontmatter.published_at, undefined);
  assert.equal(entity.frontmatter.schema_version, undefined);
  assert.equal(Reflect.get(entity.frontmatter, "custom"), "preserved");
  assert.deepEqual(entity.frontmatter.tags, ["test"]);
  const result = await core.search({ vault_label: "test", query: "Narwhal" });
  assert.deepEqual(result.context.used.map(hit => hit.id), [id]);
  const report = await core.lint({ vault_label: "test", scope: "vault" });
  for (const field of ["title", "authors", "published_at", "schema_version"]) {
    assert.ok(report.errors.some(issue => issue.code === "FIELD_TYPE" && issue.field === field));
  }
});
