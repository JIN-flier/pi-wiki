import assert from "node:assert/strict";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createWikiCore } from "../core/application/core.ts";
import { createServices } from "../core/bootstrap/create-services.ts";
import { isWikiError } from "../core/domain/errors.ts";
import { knowledgePath, newKnowledgeId } from "../core/domain/identity.ts";
import { knowledgeMarkdown, seedVault, sourceMarkdown } from "./helpers/vault.ts";
import { makeHome, makeMinimalVault, tempDir, writeProjectConfig, writeRegistry } from "./helpers/core.ts";

async function world(t: TestContext, options: { managed?: string[]; linked?: string[] } = {}) {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-business-");
  const vault = await makeMinimalVault(t, base, "vault");
  await writeRegistry(home, { v: vault });
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeProjectConfig(project, {
    managed: options.managed ?? ["v"],
    linked: options.linked ?? [],
  });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  return { home, base, vault, project, core };
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<string> {
  try {
    await promise;
    assert.fail(`expected ${code}`);
  } catch (error) {
    assert.equal(isWikiError(error), true, String(error));
    assert.equal((error as { code: string }).code, code);
    return (error as Error).message;
  }
}

test("business errors carry distinct codes and local diagnostics", async (t) => {
  const w = await world(t, { managed: [], linked: ["v"] });
  await expectCode(w.core.search({ query: "x" }), "INVALID_INPUT");
  await expectCode(w.core.search({ vault_label: "v", vault_labels: ["v"], query: "x" }), "AMBIGUOUS_SELECTION");
  const unknown = await expectCode(
    w.core.search({ vault_label: "missing", vault_labels: undefined, query: "x", project: { root: w.project } }),
    "UNKNOWN_LIBRARY",
  );
  assert.doesNotMatch(unknown, /known labels/);
  await expectCode(
    w.core.lint({ vault_label: "v", scope: "staged", run_id: "nope", project: { root: w.project } }),
    "INVALID_INPUT",
  );
  // Linked vault refuses maintenance.
  await expectCode(
    w.core.index({ vault_label: "v", action: "sync", project: { root: w.project } }),
    "INVALID_INPUT",
  );
  // Managed vault missing run id is RUN_NOT_FOUND; unknown id too.
  await writeRegistry(w.home, { v: w.vault });
  await writeProjectConfig(w.project, { managed: ["v"] });
  await expectCode(
    w.core.stageRead({ vault_label: "v", run_id: "missing-run", target: "maps/x.md", project: { root: w.project } }),
    "RUN_NOT_FOUND",
  );
  await expectCode(
    w.core.stageRead({ vault_label: "v", run_id: "", target: "maps/x.md", project: { root: w.project } }),
    "RUN_NOT_FOUND",
  );
  // Missing published entity is NOT_FOUND.
  await expectCode(
    w.core.read({ vault_label: "v", id: "kn-00000000-0000-7000-8000-000000000000", project: { root: w.project } }),
    "NOT_FOUND",
  );
  // Untrusted linked vault is UNAVAILABLE.
  await writeProjectConfig(w.project, { managed: [], linked: ["v"] });
  await expectCode(
    w.core.read({ vault_label: "v", path: "wiki/concepts/x.md", project: { root: w.project, trusted: false } }),
    "UNAVAILABLE",
  );
  // Invalid project config is INVALID_CONFIG and includes the file path.
  await writeFile(join(w.project, ".pi", "pi-wiki.json"), "{ broken", "utf8");
  const message = await expectCode(w.core.listLibraries({ project: { root: w.project } }), "INVALID_CONFIG");
  assert.match(message, /pi-wiki\.json/);
});

test("selecting a label never authorizes remote embeddings; the host profile must list the real vault", async (t) => {
  const w = await world(t);
  const id = newKnowledgeId();
  await seedVault(w.vault, [{
    path: knowledgePath("concept", id, "remote note"),
    content: knowledgeMarkdown({ id, title: "Remote Note", type: "concept", sourceRefs: [], body: "Remote fixture." }),
  }]);
  await writeFile(
    join(w.vault, ".wiki/config.yaml"),
    "schema:\n  version: 1\nretrieval:\n  retrievers:\n    vector:\n      mode: remote\n      profile: approved\n",
    "utf8",
  );
  const previous = process.env.PI_WIKI_MODEL_PROFILES;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WIKI_MODEL_PROFILES;
    else process.env.PI_WIKI_MODEL_PROFILES = previous;
  });

  delete process.env.PI_WIKI_MODEL_PROFILES;
  const missing = await w.core.index({ vault_label: "v", action: "sync", project: { root: w.project } });
  assert.match(missing.vectorError ?? "", /No matching host vector profile/);

  process.env.PI_WIKI_MODEL_PROFILES = JSON.stringify({
    approved: {
      mode: "remote",
      uri: "https://example.org/v1#model-id",
      apiKeyEnv: "EMBED_KEY",
      vaults: [join(w.base, "some-other-vault")],
    },
  });
  const denied = await w.core.index({ vault_label: "v", action: "sync", project: { root: w.project } });
  assert.match(denied.vectorError ?? "", /Remote model not authorized for this library/);
  const searched = await w.core.search({ vault_label: "v", query: "Remote Note", project: { root: w.project } });
  assert.equal(searched.reports.length, 1);
  assert.equal(searched.reports[0]!.status, "degraded");
  assert.deepEqual(searched.reports[0]!.failures, [
    { retriever: "vector", message: "Remote model not authorized for this library" },
  ]);
  assert.ok(searched.hits.some((hit) => hit.id === id));
});

async function stagedPaper(t: TestContext) {
  const w = await world(t);
  await writeFile(join(w.vault, "inbox", "paper.md"), "# Paper\n\nBody of the paper.\n", "utf8");
  const project = { root: w.project };
  const run = await w.core.prepareNext({ vault_label: "v", project });
  if (run.kind !== "prepared") throw new Error("expected prepared");
  await w.core.stageWrite({
    vault_label: "v",
    run_id: run.run_id,
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      id: run.source_id,
      title: "Paper",
      sha256: run.input_sha256,
      originalFile: run.input_original_name,
    }),
    project,
  });
  return { w, run, project };
}

test("a stale manifest cannot hide an inbox file after its published source disappears", async (t) => {
  const { w, run } = await stagedPaper(t);
  const result = await w.core.commit({ vault_label: "v", run_id: run.run_id });
  assert.equal(result.status, "committed");
  await rm(join(w.vault, result.published[0]!));
  const next = await w.core.prepareNext({ vault_label: "v" });
  assert.equal(next.kind, "prepared");
  assert.equal(next.input_sha256, run.input_sha256);
});

for (const status of ["draft", "archived"]) {
  test(`a committed ${status} source stays private without requeueing its input`, async t => {
    const { w, run } = await stagedPaper(t);
    const key = { vault_label: "v", run_id: run.run_id };
    const content = sourceMarkdown({
      id: run.source_id, title: "Paper", sha256: run.input_sha256, originalFile: run.input_original_name,
    }).replace("status: published", `status: ${status}`);
    await w.core.stageWrite({ ...key, kind: "source", content });
    assert.equal((await w.core.commit(key)).status, "committed");
    await expectCode(w.core.read({ vault_label: "v", id: run.source_id }), "NOT_FOUND");
    assert.equal((await w.core.prepareNext({ vault_label: "v" })).kind, "empty");
  });
}

test("maintenance refuses a missing vault even after priming the write cache", async (t) => {
  const w = await world(t);
  const key = { vault_label: "v" };
  await w.core.index(key);
  await rm(w.vault, { recursive: true });
  await expectCode(w.core.index(key), "UNAVAILABLE");
  assert.equal(existsSync(w.vault), false);
  await mkdir(w.vault);
  await expectCode(w.core.index(key), "UNAVAILABLE");
  assert.equal(existsSync(join(w.vault, ".wiki")), false);
});

test("commit retries are scoped to both label and canonical vault root", async (t) => {
  const { w, run } = await stagedPaper(t);
  const key = { vault_label: "v", run_id: run.run_id };
  assert.equal((await w.core.commit(key)).status, "committed");
  const other = await makeMinimalVault(t, w.base, "other");
  await writeRegistry(w.home, { v: w.vault, other });
  await expectCode(w.core.commit({ ...key, vault_label: "other" }), "RUN_NOT_FOUND");
  await writeRegistry(w.home, { v: other });
  await expectCode(w.core.commit(key), "RUN_NOT_FOUND");
  await writeRegistry(w.home, { renamed: w.vault });
  await expectCode(w.core.commit({ ...key, vault_label: "renamed" }), "RUN_NOT_FOUND");
});

test("a legacy or linked receipt cannot prove a commit", async (t) => {
  const { w, run } = await stagedPaper(t);
  const key = { vault_label: "v", run_id: run.run_id };
  assert.equal((await w.core.commit(key)).status, "committed");
  const receipt = join(w.home, ".pi/pi-wiki/committed", `${run.run_id}.json`);
  const copy = join(w.home, "copy.json");
  await writeFile(copy, await readFile(receipt));
  await writeFile(receipt, JSON.stringify({ run_id: run.run_id, status: "committed" }));
  await expectCode(w.core.commit(key), "RUN_NOT_FOUND");
  await rm(receipt);
  await symlink(copy, receipt);
  await assert.rejects(w.core.commit(key), /Invalid commit receipt/);
});

for (const action of ["prepare", "commit"]) {
  test(`a failed receipt write is repaired after restart via ${action}`, async (t) => {
    const { w, run } = await stagedPaper(t);
    const key = { vault_label: "v", run_id: run.run_id };
    const blocked = join(w.home, ".pi/pi-wiki/committed");
    await writeFile(blocked, "obstruction");
    await assert.rejects(w.core.commit(key), /EEXIST|ENOTDIR/);
    const before = await readFile(join(w.vault, ".wiki/manifest.json"));
    w.core.close();
    await rm(blocked);
    const restarted = createWikiCore({ home: w.home });
    t.after(() => restarted.close());
    if (action === "prepare") assert.equal((await restarted.prepareNext({ vault_label: "v" })).kind, "empty");
    const retry = await restarted.commit(key);
    assert.equal(retry.status, "committed");
    assert.deepEqual(retry.published, []);
    assert.equal((await restarted.commit(key)).status, "committed");
    assert.deepEqual(await readFile(join(w.vault, ".wiki/manifest.json")), before);
  });
}

test("receipt repair uses the original vault identity even if staging is no longer visible", async t => {
  const { w, run } = await stagedPaper(t);
  const key = { vault_label: "v", run_id: run.run_id };
  const blocked = join(w.home, ".pi/pi-wiki/committed");
  await writeFile(blocked, "obstruction");
  await assert.rejects(w.core.commit(key), /EEXIST|ENOTDIR/);
  await rm(blocked);
  await writeRegistry(w.home, { renamed: w.vault });
  await expectCode(w.core.commit({ ...key, vault_label: "renamed" }), "RUN_NOT_FOUND");
  await writeRegistry(w.home, { v: w.vault });
  await writeFile(join(w.vault, ".wiki/config.yaml"), "paths: { staging: .wiki/other-staging }");
  assert.equal((await w.core.prepareNext({ vault_label: "v" })).kind, "empty");
  assert.equal((await w.core.commit(key)).status, "committed");
  await writeFile(join(w.vault, ".wiki/config.yaml"), "{}");
  assert.equal((await w.core.prepareNext({ vault_label: "v" })).kind, "empty");
  assert.equal((await w.core.commit(key)).status, "committed");
});

test("commit is idempotent and a committed run refuses staging", async (t) => {
  const { w, run, project } = await stagedPaper(t);
  const committed = await w.core.commit({ vault_label: "v", run_id: run.run_id, project });
  assert.equal(committed.ok, true, committed.error);
  assert.equal(committed.status, "committed");
  const before = await readFile(join(w.vault, ".wiki", "manifest.json"), "utf8");

  const repeated = await w.core.commit({ vault_label: "v", run_id: run.run_id, project });
  assert.equal(repeated.ok, true);
  assert.deepEqual(repeated.published, [], "repeated commit publishes nothing");
  assert.equal(await readFile(join(w.vault, ".wiki", "manifest.json"), "utf8"), before);

  await expectCode(
    w.core.stageWrite({
      vault_label: "v",
      run_id: run.run_id,
      kind: "map",
      target: "Later",
      content: "# Later\n",
      project,
    }),
    "RUN_NOT_FOUND",
  );
});

test("pending commit does not republish and repeated recovery retries the index", async (t) => {
  const { w, run, project } = await stagedPaper(t);
  const { QmdIndexer } = await import("../core/adapters/qmd/qmd-indexer.ts");
  const sync = t.mock.method(QmdIndexer.prototype, "sync", async () => { throw new Error("index unavailable"); });
  const pending = await w.core.commit({ vault_label: "v", run_id: run.run_id, project });
  assert.equal(pending.ok, true);
  assert.equal(pending.status, "index_pending");
  assert.equal(pending.index_synced, false);
  const pendingAgain = await w.core.commit({ vault_label: "v", run_id: run.run_id, project });
  assert.equal(pendingAgain.status, "index_pending");
  assert.deepEqual(pendingAgain.published, []);
  assert.equal(sync.mock.callCount(), 1);
  const stateFile = join(w.vault, ".wiki", "staging", `ingest-${run.run_id}`, "state.json");
  for (let round = 0; round < 2; round++) {
    assert.equal((await w.core.prepareNext({ vault_label: "v", project })).kind, "empty");
    assert.equal(sync.mock.callCount(), round + 2);
    assert.equal(JSON.parse(await readFile(stateFile, "utf8")).status, "index_pending");
  }
  sync.mock.restore();
  await w.core.prepareNext({ vault_label: "v", project });
  assert.equal(existsSync(stateFile), false);
  assert.equal((await w.core.commit({ vault_label: "v", run_id: run.run_id, project })).status, "committed");
});

test("read-only Core operations do not repair content, recover journals or rebuild indexes", async (t) => {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-readonly-or-");
  const vault = await makeMinimalVault(t, base, "vault");
  await writeRegistry(home, { v: vault });
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeProjectConfig(project, { managed: ["v"] });

  // Prepare a run and stage a source through internal services.
  const services = await createServices({ root: vault, label: "v" });
  await mkdir(join(vault, "inbox"), { recursive: true });
  await writeFile(join(vault, "inbox", "doc.md"), "# Doc\n\nSome body.\n", "utf8");
  const run = await services.ingestService.prepareNext();
  if (run.kind !== "prepared") throw new Error("expected prepared");
  await services.ingestService.stage({
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      id: run.source_id,
      title: "Doc",
      sha256: run.input_sha256,
      originalFile: run.input_original_name,
    }),
  }, run.run_id);
  // Make the manifest unavailable so commit fails after publishing files.
  const save = services.manifest.save;
  services.manifest.save = async () => { throw new Error("manifest unavailable"); };
  const stuck = await services.ingestService.commit(run.run_id);
  services.manifest.save = save;
  assert.equal(stuck.ok, false);
  services.close();
  const journalDir = join(vault, ".wiki", "transactions", run.run_id);
  assert.equal(existsSync(join(journalDir, "journal.json")), true);
  const before = await readFile(join(journalDir, "journal.json"), "utf8");

  const core = createWikiCore({ home });
  t.after(() => core.close());
  await core.search({ vault_label: "v", query: "Doc", project: { root: project } });
  await core.lint({ vault_label: "v", scope: "vault", project: { root: project } });
  await core.listLibraries({ project: { root: project } });
  await core.read({ vault_label: "v", path: "index.md", project: { root: project } });
  assert.equal(await readFile(join(journalDir, "journal.json"), "utf8"), before, "read-only calls did not recover or rewrite the journal");
  assert.equal(existsSync(join(journalDir, "journal.json")), true);
});

test("staged lint is read-only and only explicit failures count toward quarantine", async (t) => {
  const { w, run } = await stagedPaper(t);
  const vault = { vault_label: "v" };
  const key = { ...vault, run_id: run.run_id };
  await w.core.stageWrite({ ...key, kind: "source", content: "# invalid" });
  for (let i = 0; i < 4; i++) {
    assert.equal((await w.core.lint({ ...key, scope: "staged" })).ok, false);
  }
  await w.core.abandon(key);
  for (let i = 0; i < 2; i++) {
    const next = await w.core.prepareNext(vault);
    assert.equal(next.kind, "prepared");
    await w.core.abandon({ ...vault, run_id: next.run_id, failure_reason: "Unreadable document" });
  }
  const done = await w.core.prepareNext(vault);
  assert.equal(done.kind, "empty");
  assert.equal(done.plan.quarantined, 1);
});
