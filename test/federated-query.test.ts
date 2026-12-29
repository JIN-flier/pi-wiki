/**
 * Federated query over labelled libraries: provenance, degradation, duplicate
 * policy, context budget and read-only containers.
 */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { FederatedEntityResolver } from "../core/adapters/markdown/federated-entity-resolver.ts";
import { VaultEntityResolver } from "../core/adapters/markdown/vault-entity-resolver.ts";
import { publishedVault } from "../core/application/read-published.ts";
import { MarkdownVault } from "../core/adapters/markdown/markdown-vault.ts";
import { dedupeAcrossLibraries } from "../core/domain/duplicates.ts";
import { createLibraryFusion } from "../core/adapters/retrieval/library-fusion.ts";
import { ContextBuilder } from "../core/application/context-builder.ts";
import { FederatedQueryService } from "../core/application/federated-query-service.ts";
import { createQueryContainer } from "../core/bootstrap/create-query-container.ts";
import { createWikiCore } from "../core/application/core.ts";
import { knowledgePath, newKnowledgeId } from "../core/domain/identity.ts";
import type { RetrievalHit } from "../core/domain/retrieval.ts";
import { registerStagingTools } from "../tools/wiki-staging.ts";
import { fakePi, toolContext } from "./helpers/pi.ts";
import { hashTree, knowledgeMarkdown, seedVault } from "./helpers/vault.ts";
import {
  makeHome,
  makeMinimalVault,
  tempDir,
  writeProjectConfig,
  writeRegistry,
} from "./helpers/core.ts";

function note(id: string, title: string, body: string, pathId = id) {
  return {
    path: knowledgePath("concept", pathId, title.toLowerCase().replace(/\s+/g, "-")),
    content: knowledgeMarkdown({
      id,
      type: "concept",
      title,
      summary: `${title}, in one line.`,
      sourceRefs: [],
      body,
    }),
  };
}

async function twoVaultWorld(t: TestContext) {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-fed-");
  const localRoot = await makeMinimalVault(t, base, "local");
  const alphaRoot = await makeMinimalVault(t, base, "alpha");
  await writeRegistry(home, { local: localRoot, alpha: alphaRoot });
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeProjectConfig(project, { managed: ["local"], linked: ["alpha"] });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  return { home, base, localRoot, alphaRoot, project, core };
}

test("two labelled libraries answer one question and both keep their provenance", async (t) => {
  const w = await twoVaultWorld(t);
  const localNote = newKnowledgeId();
  const alphaNote = newKnowledgeId();
  await seedVault(w.localRoot, [note(localNote, "Motor Imagery Decoding", "# Definition\n\nThe local note.\n")]);
  await seedVault(w.alphaRoot, [note(alphaNote, "Graph Neural Simulator", "# Definition\n\nThe linked note.\n")]);
  const result = await w.core.search({
    query: "motor imagery decoding graph neural simulator",
    top_k: 10,
    project: { root: w.project },
  });
  assert.deepEqual(
    result.reports.map((report) => [report.library.label, report.status]).sort(),
    [["alpha", "ok"], ["local", "ok"]],
  );
  assert.ok(result.hits.some((hit) => hit.library === "local" && hit.id === localNote));
  assert.ok(result.hits.some((hit) => hit.library === "alpha" && hit.id === alphaNote));
  const text = result.context.text;
  assert.match(text, /^Libraries:/);
  assert.ok(text.includes(`local (${w.localRoot}, managed)`), text.slice(0, 400));
  assert.ok(text.includes(`alpha (${w.alphaRoot}, linked)`), text.slice(0, 400));
  assert.ok(text.includes(`alpha:${alphaNote}`), "the metadata line names the library");
  assert.ok(text.includes(`local:${localNote}`));
  assert.equal(result.context.missing.length, 0);
});

test("a linked vault with no index answers from Markdown and gains no file", async (t) => {
  const w = await twoVaultWorld(t);
  const alphaNote = newKnowledgeId();
  await seedVault(w.alphaRoot, [note(alphaNote, "Graph Neural Simulator", "# Definition\n\nUnindexed.\n")], {
    index: false,
  });
  const before = await hashTree(w.alphaRoot);
  const result = await w.core.search({
    query: "graph neural simulator",
    top_k: 10,
    project: { root: w.project },
  });
  const alpha = result.reports.find((report) => report.library.id === "alpha");
  assert.equal(alpha?.status, "degraded");
  assert.ok(alpha?.detail);
  assert.ok(result.hits.some((hit) => hit.library === "alpha" && hit.id === alphaNote));
  assert.deepEqual(await hashTree(w.alphaRoot), before);
});

test("an open library failing retrieval preserves the other library's global RRF score", async (t) => {
  const base = await tempDir(t, "pi-wiki-fed-throw-");
  const root = await makeMinimalVault(t, base, "local");
  const localNote = newKnowledgeId();
  await seedVault(root, [note(localNote, "Motor Imagery Decoding", "# Definition\n\nStill here.\n")]);
  const good = await createQueryContainer({ id: "local", label: "local", root, origin: "local" });
  const broken = await createQueryContainer({
    id: "broken",
    label: "broken",
    root: await makeMinimalVault(t, base, "broken"),
    origin: "linked",
  });
  const failing = { async retrieve() { throw new Error("nope"); } };
  const service = new FederatedQueryService({
    containers: [good, { ...broken, retrieval: failing }],
    issues: [],
    fusion: createLibraryFusion("global-rrf"),
    context: new ContextBuilder(new FederatedEntityResolver(new Map([["local", good.vault]]))),
    duplicatePolicy: "merge-title",
    fusedTopK: 10,
  });
  const result = await service.query("motor imagery decoding", { topK: 5 });
  assert.equal(result.reports.find((report) => report.library.id === "broken")?.status, "failed");
  assert.match(result.reports.find((report) => report.library.id === "broken")?.detail ?? "", /nope/);
  assert.equal(result.reports.find((report) => report.library.id === "local")?.status, "ok");
  assert.equal(result.hits[0]?.id, localNote);
  assert.deepEqual(result.hits[0]?.retrievedBy, ["bm25", "wiki"]);
  assert.equal(result.hits[0]?.fusionScore, 1 / 61);
  assert.doesNotMatch(result.context.text, /^Libraries:/m);
});

test("the same title in two vaults keeps both copies, each with its library", async (t) => {
  const w = await twoVaultWorld(t);
  const localNote = newKnowledgeId();
  const alphaNote = newKnowledgeId();
  await seedVault(w.localRoot, [note(localNote, "Motor Imagery Decoding", "# Definition\n\nLocal copy.\n")]);
  await seedVault(w.alphaRoot, [note(alphaNote, "Motor Imagery Decoding", "# Definition\n\nLinked copy.\n")]);
  const result = await w.core.search({ query: "motor imagery decoding", top_k: 10, project: { root: w.project } });
  const same = result.hits.filter((hit) => hit.metadata?.title === "Motor Imagery Decoding");
  assert.equal(same.length, 2, JSON.stringify(same));
  assert.deepEqual([...new Set(same.map((hit) => hit.library))].sort(), ["alpha", "local"]);
});

test("the same entity id with different content in two libraries is reported as ambiguous", async (t) => {
  const w = await twoVaultWorld(t);
  const sharedId = newKnowledgeId();
  await seedVault(w.localRoot, [
    { path: knowledgePath("concept", sharedId, "shared"), content: knowledgeMarkdown({ id: sharedId, type: "concept", title: "Zebra Local", summary: "Local zebra.", sourceRefs: [], body: "# Definition\n\nLocal version.\n" }) },
  ]);
  await seedVault(w.alphaRoot, [
    { path: knowledgePath("concept", sharedId, "shared"), content: knowledgeMarkdown({ id: sharedId, type: "concept", title: "Zebra Alpha", summary: "Alpha zebra.", sourceRefs: [], body: "# Definition\n\nAlpha version.\n" }) },
  ]);
  const result = await w.core.search({ query: "zebra", project: { root: w.project } });
  assert.ok(result.ambiguities.some((line) => line.includes(sharedId) && line.includes("local") && line.includes("alpha")));
});

test("the duplicate rule keeps everything when asked to", () => {
  const hit = (library: string, id: string, name: string): RetrievalHit => ({
    library,
    id,
    entityType: "knowledge",
    rank: 1,
    retrievedBy: [name],
    metadata: { title: "Motor Imagery Decoding" },
  });
  const lists = [hit("alpha", "kn-1", "bm25"), hit("beta", "kn-2", "wiki")];
  assert.equal(dedupeAcrossLibraries(lists, "keep-all").length, 2);
  const merged = dedupeAcrossLibraries(lists, "merge-title");
  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.library, "alpha");
  assert.deepEqual(merged[0]?.retrievedBy, ["bm25", "wiki"]);
  assert.deepEqual(merged[0]?.metadata?.alsoIn, ["beta"]);
});

test("short titles are not merged, because eight characters is the floor", () => {
  const hit = (id: string): RetrievalHit => ({
    library: "alpha",
    id,
    entityType: "knowledge",
    rank: 1,
    retrievedBy: ["bm25"],
    metadata: { title: "GNN" },
  });
  assert.equal(dedupeAcrossLibraries([hit("kn-1"), hit("kn-2")], "merge-title").length, 2);
});

test("the context stays inside its character budget and says what it dropped", async (t) => {
  const base = await tempDir(t, "pi-wiki-fed-budget-");
  const root = await makeMinimalVault(t, base, "local");
  const first = newKnowledgeId();
  const second = newKnowledgeId();
  await seedVault(root, [
    { path: knowledgePath("concept", first, "first"), content: knowledgeMarkdown({ id: first, type: "concept", title: "First Long Note", summary: "First.", sourceRefs: [], body: `# Definition\n\n${"a".repeat(40)}\n` }) },
    { path: knowledgePath("concept", second, "second"), content: knowledgeMarkdown({ id: second, type: "concept", title: "Second Long Note", summary: "Second.", sourceRefs: [], body: `# Definition\n\n${"b".repeat(40)}\n` }) },
  ]);
  const builder = new ContextBuilder(new VaultEntityResolver("local", publishedVault(new MarkdownVault(root))), {
    maxBodyChars: 10,
    totalChars: 15,
  });
  const hits: RetrievalHit[] = [first, second].map((id, index) => ({
    library: "local",
    id,
    entityType: "knowledge",
    rank: index + 1,
    retrievedBy: ["bm25"],
  }));
  const built = await builder.build("anything", hits);
  assert.deepEqual(built.used.map((hit) => hit.id), [first]);
  assert.deepEqual(built.truncated.map((hit) => hit.id), [second]);
  assert.ok(built.text.includes(first));
  assert.ok(!built.text.includes(second));
});

async function protectedFiles(root: string) {
  return (await hashTree(root)).filter(({ path }) =>
    !/^(?:\.pi\/alpha\/)?\.wiki\/index\.db(?:-(?:wal|shm|journal))?$/.test(path));
}

test("a federated query preserves every file outside the two SQLite indexes", async (t) => {
  const w = await twoVaultWorld(t);
  const localNote = newKnowledgeId();
  const alphaNote = newKnowledgeId();
  await seedVault(w.localRoot, [note(localNote, "Motor Imagery Decoding", "# Definition\n\nLocal.\n")]);
  await seedVault(w.alphaRoot, [note(alphaNote, "Graph Neural Simulator", "# Definition\n\nLinked.\n")]);
  const localBefore = await protectedFiles(w.localRoot);
  const alphaBefore = await protectedFiles(w.alphaRoot);
  const result = await w.core.search({ query: "motor imagery decoding graph neural simulator", top_k: 10, project: { root: w.project } });
  assert.deepEqual(new Set(result.hits.map(hit => hit.id)), new Set([localNote, alphaNote]));
  assert.ok(result.reports.every(report => report.status === "ok"));
  assert.deepEqual(await protectedFiles(w.localRoot), localBefore);
  assert.deepEqual(await protectedFiles(w.alphaRoot), alphaBefore);
});

test("a project with no vault of its own answers from a linked label", async (t) => {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-fed-linked-");
  const alphaRoot = await makeMinimalVault(t, base, "alpha");
  const alphaNote = newKnowledgeId();
  await seedVault(alphaRoot, [note(alphaNote, "Graph Neural Simulator", "# Definition\n\nLinked.\n")]);
  await writeRegistry(home, { notes: alphaRoot });
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeProjectConfig(project, { managed: [], linked: ["notes"] });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  const result = await core.search({ query: "graph neural simulator", top_k: 5, project: { root: project } });
  assert.equal(result.reports.length, 1);
  assert.equal(result.reports[0]?.library.label, "notes");
  assert.ok(result.hits.every((hit) => hit.library === "notes"));
  assert.ok(result.hits.some((hit) => hit.id === alphaNote));
});

test("wiki_search uses only the explicitly named vault_label", async (t) => {
  const w = await twoVaultWorld(t);
  const localNote = newKnowledgeId();
  const alphaNote = newKnowledgeId();
  await seedVault(w.localRoot, [note(localNote, "Motor Imagery Decoding", "# Definition\n\nLocal.\n")]);
  await seedVault(w.alphaRoot, [note(alphaNote, "Graph Neural Simulator", "# Definition\n\nLinked.\n")]);
  const { pi, tools } = fakePi();
  registerStagingTools(pi as never, w.core);
  const search = tools.get("wiki_search");
  assert.ok(search);
  const localOutcome = await search.execute(
    "1",
    { vault_label: "local", query: "graph neural simulator" },
    undefined,
    undefined,
    toolContext(w.project) as never,
  );
  const localDetails = localOutcome.details as { hits: RetrievalHit[] };
  assert.ok(!localDetails.hits.some((hit) => hit.id === alphaNote));
  assert.ok(localDetails.hits.every((hit) => hit.library === "local"));
  const alphaOutcome = await search.execute(
    "2",
    { vault_label: "alpha", query: "graph neural simulator" },
    undefined,
    undefined,
    toolContext(w.project) as never,
  );
  const alphaDetails = alphaOutcome.details as { hits: RetrievalHit[] };
  assert.ok(alphaDetails.hits.some((hit) => hit.id === alphaNote));
  assert.ok(alphaDetails.hits.every((hit) => hit.library === "alpha"));
});

test("context reports each missing library and entity pair once in hit order", async t => {
  const root = await makeMinimalVault(t, await makeHome(t), "vault");
  const id = newKnowledgeId();
  await seedVault(root, [note(id, "Available", "Text")], { index: false });
  const vault = publishedVault(new MarkdownVault(root));
  const builder = new ContextBuilder(new FederatedEntityResolver(new Map([["local", vault]])));
  const hit: RetrievalHit = { library: "local", entityType: "knowledge", id, rank: 1, retrievedBy: ["wiki"] };
  const unmounted = { ...hit, library: "absent" };
  const deleted = { ...hit, id: newKnowledgeId() };
  const result = await builder.build("test", [unmounted, hit, deleted, deleted, unmounted]);
  assert.deepEqual(result.used, [hit]);
  assert.deepEqual(result.missing, [unmounted, deleted]);
  assert.deepEqual(result.truncated, []);
});
