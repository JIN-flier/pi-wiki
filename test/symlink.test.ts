import assert from "node:assert/strict";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createWikiCore } from "../core/application/core.ts";
import { knowledgePath } from "../core/domain/identity.ts";
import { hashTree, knowledgeMarkdown, sourceMarkdown } from "./helpers/vault.ts";
import { makeHome, makeMinimalVault, tempDir, writeProjectConfig, writeRegistry } from "./helpers/core.ts";

async function world(t: TestContext) {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-symlink-");
  const root = await makeMinimalVault(t, base, "vault");
  const outside = join(base, "outside");
  await mkdir(outside, { recursive: true });
  const outsideFile = join(outside, "target.txt");
  await writeFile(outsideFile, "do not touch\n", "utf8");
  await writeRegistry(home, { v: root });
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeProjectConfig(project, { managed: ["v"], linked: [] });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  return { home, base, root, outside, outsideFile, project, core };
}

async function prepareRun(w: Awaited<ReturnType<typeof world>>) {
  await mkdir(join(w.root, "inbox"), { recursive: true });
  await writeFile(join(w.root, "inbox", "doc.md"), "# Document\n\nBody text.\n", "utf8");
  const outcome = await w.core.prepareNext({ vault_label: "v", project: { root: w.project } });
  if (outcome.kind !== "prepared") throw new Error("expected prepared run");
  return outcome;
}

test("navigation reads cannot follow a symlinked maps directory", async (t) => {
  const w = await world(t);
  await writeFile(join(w.outside, "private.md"), "# Outside\n");
  await rm(join(w.root, "maps"), { recursive: true });
  await symlink(w.outside, join(w.root, "maps"));
  for (const path of ["maps/private.md", "maps/"]) {
    await assert.rejects(w.core.read({ vault_label: "v", path }));
  }
});

test("a symlink in managed content is refused and the outside file is untouched", async (t) => {
  const w = await world(t);
  const run = await prepareRun(w);
  const allocated = await w.core.allocateId({
    vault_label: "v",
    run_id: run.run_id,
    type: "concept",
    slug: "escape",
    project: { root: w.project },
  });
  const target = knowledgePath("concept", allocated.id, "escape");
  const absolute = join(w.root, target);
  await mkdir(join(absolute, ".."), { recursive: true });
  await symlink(w.outsideFile, absolute);
  const before = await readFile(w.outsideFile, "utf8");
  await assert.rejects(
    w.core.stageWrite({
      vault_label: "v",
      run_id: run.run_id,
      kind: "knowledge",
      action: "create",
      type: "concept",
      id: allocated.id,
      slug: "escape",
      content: knowledgeMarkdown({ id: allocated.id, type: "concept", title: "Escape", sourceRefs: [run.source_id] }),
      project: { root: w.project },
    }),
    /symbolic link/,
  );
  assert.equal(await readFile(w.outsideFile, "utf8"), before);
});

test("a symlinked staging directory cannot redirect candidate writes outside", async (t) => {
  const w = await world(t);
  const run = await prepareRun(w);
  const runDir = join(w.root, ".wiki", "staging", `ingest-${run.run_id}`);
  await rm(join(runDir, "changes"), { recursive: true, force: true });
  await symlink(w.outside, join(runDir, "changes"));
  await assert.rejects(
    w.core.stageWrite({
      vault_label: "v",
      run_id: run.run_id,
      kind: "map",
      action: "create",
      target: "Atlas",
      content: "# Atlas\n",
      project: { root: w.project },
    }),
    /symbolic link/,
  );
  assert.equal(existsSync(join(w.outside, "maps", "Atlas.md")), false);
});

async function prepareCommit(t: TestContext) {
  const w = await world(t);
  const run = await prepareRun(w);
  const key = { vault_label: "v", run_id: run.run_id, project: { root: w.project } };
  const change = await w.core.stageWrite({
    ...key,
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      id: run.source_id,
      title: "Document",
      sha256: run.input_sha256,
      originalFile: run.input_original_name,
    }),
  });
  return { ...w, key, target: change.target };
}

test("commit refuses a symlinked manifest without changing its target", async (t) => {
  const w = await prepareCommit(t);
  const manifest = join(w.root, ".wiki", "manifest.json");
  await symlink(w.outsideFile, manifest);
  const before = await readFile(w.outsideFile, "utf8");
  await assert.rejects(w.core.commit(w.key), /symbolic link/);
  assert.equal(existsSync(join(w.root, w.target)), false);
  assert.equal(await readFile(w.outsideFile, "utf8"), before);
});

test("commit refuses a symlinked transaction directory before publishing files", async (t) => {
  const w = await prepareCommit(t);
  await symlink(w.outside, join(w.root, ".wiki", "transactions"));
  const before = await hashTree(w.outside);
  await assert.rejects(w.core.commit(w.key), /symbolic link/);
  assert.deepEqual(await hashTree(w.outside), before);
  assert.equal(existsSync(join(w.root, w.target)), false);
});

test("init rejects a linked .wiki directory and a project config link inside the project", async t => {
  const w = await world(t);
  await rm(join(w.root, ".wiki"), { recursive: true });
  await writeFile(join(w.outside, "config.yaml"), "{}");
  await symlink(w.outside, join(w.root, ".wiki"));
  await assert.rejects(w.core.init({ vault_label: "v", vault_path: w.root }), { code: "CONFLICT" });
  await assert.rejects(w.core.index({ vault_label: "v" }), { code: "UNAVAILABLE" });

  const dir = join(w.project, "config");
  await mkdir(dir);
  await rm(join(w.project, ".pi"), { recursive: true });
  await symlink(dir, join(w.project, ".pi"));
  await assert.rejects(w.core.init({
    vault_label: "other", vault_path: "knowledge", project: { root: w.project },
  }), /symbolic link/);
  assert.equal(existsSync(join(dir, "pi-wiki.json")), false);
});

test("config file paths through symlinks are refused without touching the target", async (t) => {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-symlink-config-");
  const project = join(base, "project");
  await mkdir(join(project, ".pi"), { recursive: true });
  await writeRegistry(home, {});
  // Project `.pi` directory is a symlink to outside.
  const outsideDir = join(base, "outside-pi");
  await mkdir(outsideDir, { recursive: true });
  await writeFile(join(outsideDir, "pi-wiki.json"), '{"keep": true}\n', "utf8");
  await rm(join(project, ".pi"), { recursive: true, force: true });
  await symlink(outsideDir, join(project, ".pi"));
  const core = createWikiCore({ home });
  t.after(() => core.close());
  await assert.rejects(
    core.init({ vault_label: "v", vault_path: "knowledge", project: { root: project } }),
    /configuration path escapes|symbolic link/,
  );
  assert.equal(await readFile(join(outsideDir, "pi-wiki.json"), "utf8"), '{"keep": true}\n');
  assert.equal(existsSync(join(project, "knowledge")), false);

  // Global `~/.pi` points outside HOME.
  const home2 = await makeHome(t);
  const outsidePi = join(base, "outside-global-pi");
  await mkdir(outsidePi, { recursive: true });
  await symlink(outsidePi, join(home2, ".pi"));
  const core2 = createWikiCore({ home: home2 });
  t.after(() => core2.close());
  const project2 = join(base, "project2");
  await mkdir(project2, { recursive: true });
  await assert.rejects(
    core2.init({ vault_label: "v", vault_path: "knowledge", project: { root: project2 } }),
    /configuration path escapes|symbolic link/,
  );
  assert.equal(existsSync(join(outsidePi, "pi-wiki.yaml")), false);
  assert.equal(existsSync(join(project2, "knowledge")), false);
});
