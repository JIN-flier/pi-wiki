/**
 * Project label resolution under the label-only project contract.
 *
 * The project file lists labels only; the global registry is the single source
 * of paths. managed grants maintenance and reads, linked grants queries,
 * published reads and published lint only. Invalid files are refused, never
 * treated as an empty configuration.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createWikiCore } from "../core/application/core.ts";
import { knowledgePath, newKnowledgeId } from "../core/domain/identity.ts";
import { knowledgeMarkdown, seedVault } from "./helpers/vault.ts";
import {
  makeHome,
  makeMinimalVault,
  readProject,
  tempDir,
  writeProjectConfig,
  writeRegistry,
} from "./helpers/core.ts";

async function world(t: TestContext) {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-libs-");
  const local = await makeMinimalVault(t, base, "local");
  const linked = await makeMinimalVault(t, base, "linked");
  await writeRegistry(home, { local, linked });
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  return { home, base, local, linked, project, core };
}

test("project labels keep order and resolve through the global registry", async (t) => {
  const w = await world(t);
  await writeProjectConfig(w.project, { managed: ["local"], linked: ["linked"] });
  const listing = await w.core.listLibraries({ project: { root: w.project } });
  assert.equal(listing.scope, "project");
  assert.deepEqual(listing.libraries.map((item) => [item.label, item.access]), [
    ["local", "managed"],
    ["linked", "linked"],
  ]);
  assert.deepEqual(listing.issues, []);
});

test("project arrays reject duplicates, cross-group conflicts, invalid labels and unknown references", async (t) => {
  const w = await world(t);
  const cases: Array<[string, RegExp]> = [
    [JSON.stringify({ "managed-vaults": ["local", "local"], "linked-vaults": [] }), /duplicate label "local"/],
    [JSON.stringify({ "managed-vaults": ["local"], "linked-vaults": ["local"] }), /both managed-vaults and linked-vaults/],
    [JSON.stringify({ "managed-vaults": ["Local!"], "linked-vaults": [] }), /not a valid vault label/],
    [JSON.stringify({ "managed-vaults": [], "linked-vaults": ["missing"] }), /unknown vault label "missing"/],
    [JSON.stringify({ "managed-vaults": [], "linked-vaults": [], "extra": [] }), /unknown field "extra"/],
    [JSON.stringify({ "managed-vaults": "local" }), /must be an array/],
    ['{"managed-vaults": ["local"], "managed-vaults": []}', /duplicate key/],
  ];
  for (const [text, pattern] of cases) {
    await mkdir(join(w.project, ".pi"), { recursive: true });
    await writeFile(join(w.project, ".pi", "pi-wiki.json"), text, "utf8");
    await assert.rejects(w.core.listLibraries({ project: { root: w.project } }), pattern, text);
  }
});

test("a legacy libraries file is refused with a migration hint instead of being read", async (t) => {
  const w = await world(t);
  await mkdir(join(w.project, ".pi"), { recursive: true });
  await writeFile(
    join(w.project, ".pi", "pi-wiki.json"),
    JSON.stringify({ libraries: [{ path: w.linked, label: "linked" }] }),
    "utf8",
  );
  await assert.rejects(w.core.listLibraries({ project: { root: w.project } }), /scripts\/migrate-config\.ts/);
});

test("linked access allows read and published lint but refuses maintenance", async (t) => {
  const w = await world(t);
  const noteId = newKnowledgeId();
  await seedVault(w.linked, [
    {
      path: knowledgePath("concept", noteId, "linked only note"),
      content: knowledgeMarkdown({
        id: noteId,
        type: "concept",
        title: "Linked Only Note",
        summary: "Readable through linked.",
        sourceRefs: [],
      }),
    },
  ]);
  await writeProjectConfig(w.project, { managed: [], linked: ["linked"] });
  const project = { root: w.project };
  const read = await w.core.read({ vault_label: "linked", id: noteId, project });
  assert.equal(read.entity.id, noteId);
  const lint = await w.core.lint({ vault_label: "linked", scope: "vault", project });
  assert.equal(lint.ok, true, JSON.stringify(lint.errors));
  await assert.rejects(
    w.core.index({ vault_label: "linked", action: "sync", project }),
    /linked, not managed/,
  );
  await assert.rejects(
    w.core.prepareNext({ vault_label: "linked", project }),
    /linked, not managed/,
  );
  await assert.rejects(
    w.core.lint({ vault_label: "linked", scope: "staged", run_id: "x", project }),
    /linked, not managed/,
  );
});

test("an undeclared label is refused for local project calls", async (t) => {
  const w = await world(t);
  await writeProjectConfig(w.project, { managed: [], linked: [] });
  await assert.rejects(
    w.core.read({ vault_label: "local", id: "kn-x", project: { root: w.project } }),
    /not declared by this project/,
  );
});

test("an untrusted project skips linked vaults but still queries managed ones", async (t) => {
  const w = await world(t);
  const noteId = newKnowledgeId();
  await seedVault(w.local, [
    {
      path: knowledgePath("concept", noteId),
      content: knowledgeMarkdown({
        id: noteId,
        type: "concept",
        title: "Managed Quagga",
        summary: "Managed vault answer.",
        sourceRefs: [],
      }),
    },
  ]);
  await writeProjectConfig(w.project, { managed: ["local"], linked: ["linked"] });
  const result = await w.core.search({ query: "Managed Quagga", project: { root: w.project, trusted: false } });
  assert.deepEqual(result.labels, ["local"]);
  assert.ok(result.notices.some((line) => /not trusted/.test(line)));
  await assert.rejects(
    w.core.read({ vault_label: "linked", id: noteId, project: { root: w.project, trusted: false } }),
    /not trusted/,
  );
});

test("project query reads managed and linked and reports library provenance", async (t) => {
  const w = await world(t);
  const localId = newKnowledgeId();
  const linkedId = newKnowledgeId();
  await seedVault(w.local, [
    {
      path: knowledgePath("concept", localId),
      content: knowledgeMarkdown({
        id: localId,
        type: "concept",
        title: "Local Narwhal",
        summary: "Local vault answer.",
        sourceRefs: [],
      }),
    },
  ]);
  await seedVault(w.linked, [
    {
      path: knowledgePath("concept", linkedId),
      content: knowledgeMarkdown({
        id: linkedId,
        type: "concept",
        title: "Linked Narwhal",
        summary: "Linked vault answer.",
        sourceRefs: [],
      }),
    },
  ]);
  await writeProjectConfig(w.project, { managed: ["local"], linked: ["linked"] });
  const result = await w.core.search({ query: "Narwhal", project: { root: w.project } });
  assert.deepEqual(result.labels, ["local", "linked"]);
  assert.deepEqual(new Set(result.reports.filter((r) => r.status !== "failed").map((r) => r.library.label)), new Set(["local", "linked"]));
  assert.ok(result.hits.some((hit) => hit.library === "local"));
  assert.ok(result.hits.some((hit) => hit.library === "linked"));
  assert.match(result.context.text, /local \(/);
  assert.match(result.context.text, /linked \(/);
});

test("repository helpers leave the on-disk project file untouched when only reading", async (t) => {
  const w = await world(t);
  await writeProjectConfig(w.project, { managed: ["local"] });
  const before = await readProject(w.project);
  assert.equal(before.status, "ok");
  await w.core.listLibraries({ project: { root: w.project } });
  assert.deepEqual(await readProject(w.project), before);
});
