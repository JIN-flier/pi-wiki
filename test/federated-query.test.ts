/**
 * A federated query: every library the project can read answers, one fused list
 * comes back, and the prompt says where each claim came from.
 *
 * The properties worth pinning are the ones a user notices: both provenances
 * survive, one broken library degrades instead of emptying the answer, a
 * duplicate subject costs one slot, the context has a ceiling, and no link is
 * written to.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { FederatedEntityResolver } from "../core/adapters/markdown/federated-entity-resolver.ts";
import { VaultEntityResolver } from "../core/adapters/markdown/vault-entity-resolver.ts";
import { MarkdownVault } from "../core/adapters/markdown/markdown-vault.ts";
import { createLibraryFusion, dedupeAcrossLibraries } from "../core/adapters/retrieval/library-fusion.ts";
import { RrfFusion } from "../core/adapters/retrieval/rrf-fusion.ts";
import { ContextBuilder } from "../core/application/context-builder.ts";
import { FederatedQueryService } from "../core/application/federated-query-service.ts";
import { RetrievalService } from "../core/application/retrieval-service.ts";
import { initialiseVault } from "../core/application/init-service.ts";
import { TEMPLATE_ROOT } from "../core/bootstrap/config.ts";
import { createQueryContainer } from "../core/bootstrap/create-query-container.ts";
import { ServiceCache } from "../core/bootstrap/create-services.ts";
import { LIBRARIES_FILE } from "../core/bootstrap/libraries.ts";
import { knowledgePath, newKnowledgeId } from "../core/domain/identity.ts";
import type { LibraryRef } from "../core/domain/library.ts";
import type { RetrievalHit } from "../core/domain/retrieval.ts";
import { registerStagingTools } from "../tools/wiki-staging.ts";
import { fakePi, toolContext } from "./helpers/pi.ts";
import { hashTree, knowledgeMarkdown, seedVault } from "./helpers/vault.ts";

async function scratch(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pi-wiki-fed-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** The project's own vault: initialised from the template, so it has a config. */
async function project(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const root = await scratch(t);
  await initialiseVault(root, { templateRoot: TEMPLATE_ROOT });
  return root;
}

/** A linked vault, initialised from the same template, the way a user would make one. */
async function linkedVault(root: string, name: string): Promise<string> {
  const path = join(root, ".pi", name);
  await initialiseVault(path, { templateRoot: TEMPLATE_ROOT });
  return path;
}

async function link(root: string, entries: unknown[]): Promise<void> {
  const dir = join(root, ".pi");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, LIBRARIES_FILE), JSON.stringify({ libraries: entries }), "utf8");
}

function note(id: string, title: string, body: string) {
  return {
    path: knowledgePath("concept", id),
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

const trusted = (cwd: string) => ({ cwd, isProjectTrusted: () => true });

test("two libraries answer one question and both keep their provenance", async (t) => {
  const root = await project(t);
  const alphaRoot = await linkedVault(root, "alpha");
  const localNote = newKnowledgeId();
  const alphaNote = newKnowledgeId();
  await seedVault(root, [note(localNote, "Motor Imagery Decoding", "# Definition\n\nThe local note.\n")]);
  await seedVault(alphaRoot, [note(alphaNote, "Graph Neural Simulator", "# Definition\n\nThe linked note.\n")]);
  await link(root, [{ path: "alpha" }]);

  const cache = new ServiceCache();
  t.after(() => cache.closeAll());
  const service = await cache.federation(trusted(root));
  const result = await service.query("motor imagery decoding graph neural simulator", { topK: 10 });

  assert.deepEqual(
    result.reports.map((report) => [report.library.label, report.status]).sort(),
    [
      ["alpha", "ok"],
      [basename(root), "ok"],
    ].sort(),
  );
  assert.ok(
    result.hits.some((hit) => hit.library === "local" && hit.id === localNote),
    JSON.stringify(result.hits),
  );
  assert.ok(
    result.hits.some((hit) => hit.library === "alpha" && hit.id === alphaNote),
    JSON.stringify(result.hits),
  );

  const text = result.context.text;
  assert.match(text, /^Libraries:/);
  assert.ok(text.includes(`${basename(root)} (${root}, local)`), text.slice(0, 400));
  assert.ok(text.includes(`alpha (${alphaRoot}, linked)`), text.slice(0, 400));
  assert.ok(text.includes(`alpha:${alphaNote}`), "the metadata line names the library");
  assert.ok(text.includes(`local:${localNote}`));
  assert.equal(result.context.missing.length, 0);
});

test("a linked vault with no index answers from Markdown and gains no file", async (t) => {
  const root = await project(t);
  const alphaRoot = await linkedVault(root, "alpha");
  const alphaNote = newKnowledgeId();
  await seedVault(alphaRoot, [note(alphaNote, "Graph Neural Simulator", "# Definition\n\nUnindexed.\n")], {
    index: false,
  });
  await link(root, [{ path: "alpha" }]);
  const before = await hashTree(alphaRoot);

  const cache = new ServiceCache();
  t.after(() => cache.closeAll());
  const service = await cache.federation(trusted(root));
  const result = await service.query("graph neural simulator", { topK: 10 });

  const alpha = result.reports.find((report) => report.library.id === "alpha");
  assert.equal(alpha?.status, "degraded");
  assert.ok(alpha?.detail, "a degraded library says why");
  assert.ok(
    result.hits.some((hit) => hit.library === "alpha" && hit.id === alphaNote),
    JSON.stringify(result.hits),
  );
  assert.deepEqual(await hashTree(alphaRoot), before, "the linked vault is byte-identical");
});

test("one library throwing does not take the answer with it", async (t) => {
  const root = await project(t);
  const localNote = newKnowledgeId();
  await seedVault(root, [note(localNote, "Motor Imagery Decoding", "# Definition\n\nStill here.\n")]);

  const good = await createQueryContainer({
    id: "local",
    label: "local",
    root,
    origin: "local",
  });
  t.after(() => good.close());
  const broken: LibraryRef = {
    id: "broken",
    label: "broken",
    root: join(root, "not-mounted"),
    origin: "linked",
  };
  const failing = new RetrievalService(
    [
      {
        retriever: { name: "boom", search: async () => Promise.reject(new Error("nope")) },
        topK: 5,
        enabled: true,
      },
    ],
    new RrfFusion(60),
    { failFast: true },
  );
  const service = new FederatedQueryService({
    containers: [
      good,
      { ref: broken, indexStatus: "ready", retrieval: failing },
    ],
    issues: [],
    fusion: createLibraryFusion("global-rrf"),
    context: new ContextBuilder(new FederatedEntityResolver(new Map([["local", good.vault]]))),
    duplicatePolicy: "merge-title",
    fusedTopK: 10,
  });

  const result = await service.query("motor imagery decoding", { topK: 5 });

  const failed = result.reports.find((report) => report.library.id === "broken");
  assert.equal(failed?.status, "failed");
  assert.match(failed?.detail ?? "", /nope/);
  assert.equal(result.reports.find((report) => report.library.id === "local")?.status, "ok");
  assert.ok(result.hits.some((hit) => hit.id === localNote));
  assert.doesNotMatch(result.context.text, /^Libraries:/m, "one answered library keeps the plain form");
});

test("the same title in two vaults keeps both copies, each with its library", async (t) => {
  const root = await project(t);
  const alphaRoot = await linkedVault(root, "alpha");
  const localNote = newKnowledgeId();
  const alphaNote = newKnowledgeId();
  await seedVault(root, [note(localNote, "Motor Imagery Decoding", "# Definition\n\nLocal copy.\n")]);
  await seedVault(alphaRoot, [
    note(alphaNote, "Motor Imagery Decoding", "# Definition\n\nLinked copy.\n"),
  ]);
  await link(root, [{ path: "alpha" }]);

  const cache = new ServiceCache();
  t.after(() => cache.closeAll());
  const service = await cache.federation(trusted(root));
  const result = await service.query("motor imagery decoding", { topK: 10 });

  // The shipped duplicate rule keeps both: collapsing them cost 3% of owner
  // top-3 coverage on the bench, and one slot is cheaper than one answer.
  const same = result.hits.filter(
    (hit) => hit.metadata?.title === "Motor Imagery Decoding",
  );
  assert.equal(same.length, 2, JSON.stringify(same));
  assert.deepEqual(
    [...new Set(same.map((hit) => hit.library))].sort(),
    ["alpha", "local"],
  );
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
  assert.equal(merged[0]?.library, "alpha", "the best-ranked hit is kept");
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
  const root = await project(t);
  const first = newKnowledgeId();
  const second = newKnowledgeId();
  await seedVault(root, [
    note(first, "First Long Note", `# Definition\n\n${"a".repeat(40)}\n`),
    note(second, "Second Long Note", `# Definition\n\n${"b".repeat(40)}\n`),
  ]);
  const builder = new ContextBuilder(new VaultEntityResolver("local", new MarkdownVault(root)), {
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

  assert.deepEqual(
    built.used.map((hit) => hit.id),
    [first],
  );
  assert.deepEqual(
    built.truncated.map((hit) => hit.id),
    [second],
  );
  assert.ok(built.text.includes(first));
  assert.ok(!built.text.includes(second), "a truncated note adds no body");
});

async function protectedFiles(root: string) {
  return (await hashTree(root)).filter(({ path }) =>
    !/^(?:\.pi\/alpha\/)?\.wiki\/index\.db(?:-(?:wal|shm|journal))?$/.test(path));
}

test("a federated query preserves every file outside the two SQLite indexes", async (t) => {
  const root = await project(t);
  const alphaRoot = await linkedVault(root, "alpha");
  const localNote = newKnowledgeId();
  const alphaNote = newKnowledgeId();
  await seedVault(root, [note(localNote, "Motor Imagery Decoding", "# Definition\n\nLocal.\n")]);
  await seedVault(alphaRoot, [note(alphaNote, "Graph Neural Simulator", "# Definition\n\nLinked.\n")]);
  await link(root, [{ path: "alpha" }]);

  const cache = new ServiceCache();
  t.after(() => cache.closeAll());
  const service = await cache.federation(trusted(root));
  const localBefore = await protectedFiles(root);
  const alphaBefore = await protectedFiles(alphaRoot);

  await service.query("motor imagery decoding graph neural simulator", { topK: 10 });

  assert.deepEqual(await protectedFiles(root), localBefore);
  assert.deepEqual(await protectedFiles(alphaRoot), alphaBefore);
});

test("the read-only container holds nothing that can write to a linked vault", async (t) => {
  const root = await project(t);
  const alphaRoot = await linkedVault(root, "alpha");
  await seedVault(alphaRoot, [note(newKnowledgeId(), "Graph Neural Simulator", "# Definition\n\nX.\n")]);

  const container = await createQueryContainer({
    id: "alpha",
    label: "alpha",
    root: alphaRoot,
    origin: "linked",
  });
  t.after(() => container.close());

  // Read capability, and no ingest, lint, index-write, manifest, journal or staging.
  assert.deepEqual(Object.keys(container).sort(), [
    "close",
    "fusedTopK",
    "indexStatus",
    "ref",
    "retrieval",
    "vault",
  ]);
  assert.equal(container.indexStatus, "ready");
});

test("a project with no vault answers from a linked one under its own label", async (t) => {
  const root = await scratch(t);
  const alphaRoot = await linkedVault(root, "alpha");
  const alphaNote = newKnowledgeId();
  await seedVault(alphaRoot, [note(alphaNote, "Graph Neural Simulator", "# Definition\n\nLinked.\n")]);
  await link(root, [{ path: "alpha", label: "notes" }]);

  const cache = new ServiceCache();
  t.after(() => cache.closeAll());
  const service = await cache.federation(trusted(root));
  const result = await service.query("graph neural simulator", { topK: 5 });

  assert.equal(result.reports.length, 1);
  assert.equal(result.reports[0]?.library.label, "notes");
  assert.ok(result.hits.every((hit) => hit.library === "notes"));
  assert.ok(result.hits.some((hit) => hit.id === alphaNote));
});

test("wiki_search keeps answering from the project's own vault", async (t) => {
  const root = await project(t);
  const alphaRoot = await linkedVault(root, "alpha");
  const alphaNote = newKnowledgeId();
  await seedVault(alphaRoot, [note(alphaNote, "Graph Neural Simulator", "# Definition\n\nLinked.\n")]);
  await link(root, [{ path: "alpha" }]);

  const cache = new ServiceCache();
  t.after(() => cache.closeAll());
  const { pi, tools } = fakePi();
  registerStagingTools(pi as never, cache);
  const search = tools.get("wiki_search");
  assert.ok(search);
  const outcome = await search.execute("1", { query: "graph neural simulator" }, undefined, undefined, toolContext(root) as never);

  const details = outcome.details as { hits: RetrievalHit[] };
  assert.ok(
    !details.hits.some((hit) => hit.id === alphaNote),
    "a linked vault never reaches the search tool",
  );
  assert.ok(details.hits.every((hit) => hit.library === "local"));
});
