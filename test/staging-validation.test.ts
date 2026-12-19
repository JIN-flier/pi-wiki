import assert from "node:assert/strict";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { knowledgeMarkdown, knowledgePath, makeVault, sourceDocPath, sourceMarkdown } from "./helpers/vault.ts";

async function prepare(t: TestContext) {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const input = await vault.writeInbox("sample.md", "Original");
  const ingest = vault.services.ingestService;
  const run = await ingest.prepareNext();
  assert.equal(run.kind, "prepared");
  const workspace = await vault.services.openWorkspace(run.run_id);
  assert.ok(workspace);
  const source = (title = "First") => ingest.stage({
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      id: run.source_id,
      sha256: run.input_sha256,
      originalFile: run.input_original_name,
      title,
    }),
  }, run.run_id);
  return { vault, input, ingest, run, workspace, source };
}

test("staged lint requires every requested target or staged path to exist", async (t) => {
  const { ingest, source, run } = await prepare(t);
  const change = await source();
  for (const path of [change.target, change.staged_path]) {
    const valid = await ingest.lint(run.run_id, [path]);
    assert.equal(valid.ok, true);
    assert.equal(valid.checked, 1);
  }
  for (const paths of [["typo.md"], [change.target, "typo.md"]]) {
    const report = await ingest.lint(run.run_id, paths);
    assert.equal(report.ok, false);
    assert.equal(report.checked, paths.length - 1);
    assert.deepEqual(report.errors.map(({ code, file }) => [code, file]), [["TARGET_MISSING", "typo.md"]]);
  }
});

test("damaged vault manifests block publication without overwriting the original", async (t) => {
  const { vault, ingest, source, run } = await prepare(t);
  await source();
  const file = join(vault.root, ".wiki", "manifest.json");
  for (const text of ["{", '{"schema_version":1,"updated_at":"","sources":{},"knowledge":[]}']) {
    await writeFile(file, text);
    await assert.rejects(ingest.commit(run.run_id), /JSON|Invalid manifest/);
    assert.equal(await readFile(file, "utf8"), text);
    assert.equal((await vault.services.vault.snapshot()).documents.size, 0);
    assert.equal(await vault.services.journal.read(run.run_id), null);
  }
});

test("invalid directories and unreadable candidates are not treated as missing", async (t) => {
  const { vault, workspace, source } = await prepare(t);
  const change = await source();
  const path = join(workspace.runDir, change.staged_path);
  await rm(path);
  assert.equal(await workspace.readCandidate(change.staged_path), null);
  await mkdir(path);
  await assert.rejects(workspace.readCandidate(change.staged_path), { code: "EISDIR" });
  await writeFile(join(vault.root, "wiki"), "not a directory");
  await assert.rejects(vault.services.vault.snapshot(), { code: "ENOTDIR" });
  await rm(vault.services.stagingRoot, { recursive: true });
  await writeFile(vault.services.stagingRoot, "not a directory");
  await assert.rejects(vault.services.listRuns(), { code: "ENOTDIR" });
});

for (const fault of ["missing", "truncated", "unreadable", "wrong run", "malformed entry"]) {
  test(`change manifest (${fault}) blocks publication and preserves candidates`, async (t) => {
    const { ingest, workspace, source, vault, run } = await prepare(t);
    const change = await source();
    const file = join(workspace.runDir, "change-manifest.json");
    const saved = await readFile(file, "utf8");
    await rm(file);
    if (fault === "truncated") await writeFile(file, "{");
    if (fault === "unreadable") await mkdir(file);
    if (fault === "wrong run") await writeFile(file, saved.replace(run.run_id, "other"));
    if (fault === "malformed entry") await writeFile(file, saved.replace('"source"', '"bogus"'));
    await assert.rejects(ingest.commit(run.run_id), /change-manifest\.json/);
    await assert.rejects(ingest.prepareNext(), /change-manifest\.json/);
    assert.equal((await vault.services.vault.snapshot()).documents.size, 0);
    assert.match(await readFile(join(workspace.runDir, change.staged_path), "utf8"), /First/);
    await rm(file, { force: true, recursive: true });
    await writeFile(file, saved);
    assert.equal((await ingest.commit(run.run_id)).ok, true);
  });
}

test("staged lint requires every requested target or staged path to exist", async (t) => {
  const { ingest, source, run } = await prepare(t);
  const change = await source();
  for (const path of [change.target, change.staged_path]) {
    const valid = await ingest.lint(run.run_id, [path]);
    assert.equal(valid.ok, true);
    assert.equal(valid.checked, 1);
  }
  for (const paths of [["typo.md"], [change.target, "typo.md"]]) {
    const report = await ingest.lint(run.run_id, paths);
    assert.equal(report.ok, false);
    assert.equal(report.checked, paths.length - 1);
    assert.deepEqual(report.errors.map(({ code, file }) => [code, file]), [["TARGET_MISSING", "typo.md"]]);
  }
});

test("damaged vault manifests block publication without overwriting the original", async (t) => {
  const { vault, ingest, source, run } = await prepare(t);
  await source();
  const file = join(vault.root, ".wiki", "manifest.json");
  for (const text of ["{", '{"schema_version":1,"updated_at":"","sources":{},"knowledge":[]}']) {
    await writeFile(file, text);
    await assert.rejects(ingest.commit(run.run_id), /JSON|Invalid manifest/);
    assert.equal(await readFile(file, "utf8"), text);
    assert.equal((await vault.services.vault.snapshot()).documents.size, 0);
    assert.equal(await vault.services.journal.read(run.run_id), null);
  }
});

test("invalid directories and unreadable candidates are not treated as missing", async (t) => {
  const { vault, workspace, source } = await prepare(t);
  const change = await source();
  const path = join(workspace.runDir, change.staged_path);
  await rm(path);
  assert.equal(await workspace.readCandidate(change.staged_path), null);
  await mkdir(path);
  await assert.rejects(workspace.readCandidate(change.staged_path), { code: "EISDIR" });
  await writeFile(join(vault.root, "wiki"), "not a directory");
  await assert.rejects(vault.services.vault.snapshot(), { code: "ENOTDIR" });
  await rm(vault.services.stagingRoot, { recursive: true });
  await writeFile(vault.services.stagingRoot, "not a directory");
  await assert.rejects(vault.services.listRuns(), { code: "ENOTDIR" });
});

for (const fault of ["missing", "unreadable"]) {
  test(`a temporarily ${fault} input can be retried without a failure penalty`, async (t) => {
    const { input, ingest, vault, run, source } = await prepare(t);
    await source();
    await rename(input, input + ".saved");
    if (fault === "unreadable") await mkdir(input);
    const result = await ingest.commit(run.run_id);
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /ENOENT|EISDIR/);
    assert.equal((await ingest.status(run.run_id)).lint_rounds, 0);
    assert.equal((await vault.services.ledger.load()).entries[run.input_sha256], undefined);
    if (fault === "unreadable") await rm(input, { recursive: true });
    await rename(input + ".saved", input);
    assert.equal((await ingest.commit(run.run_id)).ok, true);
  });
}

test("failure reporting can retry ledger and cleanup errors without losing or double-counting attempts", async t => {
  const { vault, ingest, run } = await prepare(t);
  const file = join(vault.root, ".wiki/ingest-ledger.json");
  await mkdir(file);
  await assert.rejects(ingest.abandon(run.run_id, "empty input"), /ingest-ledger/);
  await rm(file, { recursive: true });
  const ledger = vault.services.ledger;
  const record = ledger.recordAttempt.bind(ledger);
  const interrupted = t.mock.method(ledger, "recordAttempt", async (input: Parameters<typeof record>[0]) => {
    await record(input);
    throw new Error("interrupted after recording");
  });
  await assert.rejects(ingest.abandon(run.run_id, "empty input"), /interrupted after recording/);
  interrupted.mock.restore();
  await ingest.abandon(run.run_id, "empty input");
  assert.equal((await ledger.load()).entries[run.input_sha256]?.attempts, 1);
  assert.deepEqual(await vault.services.listRuns(), []);
});

test("ledger damage blocks planning and new attempts without overwriting the evidence", async (t) => {
  const { vault, ingest, run } = await prepare(t);
  const { ledger } = vault.services;
  const attempt = { run_id: run.run_id, file: run.input_original_name, sha256: run.input_sha256, error: "bad source", maxAttempts: 1 };
  await ledger.recordAttempt(attempt);
  const file = join(vault.root, ".wiki/ingest-ledger.json");
  const saved = await readFile(file, "utf8");
  for (const damaged of ["{", saved.replace('"quarantined"', '"other"'), saved.replace('"attempts": 1', '"attempts": -1')]) {
    await writeFile(file, damaged);
    await assert.rejects(ingest.plan(), /ingest-ledger\.json/);
    await assert.rejects(ledger.recordAttempt({ ...attempt, sha256: "0".repeat(64) }), /ingest-ledger\.json/);
    assert.equal(await readFile(file, "utf8"), damaged);
  }
  await writeFile(file, saved);
  assert.equal((await ingest.plan()).quarantined, 1);
});

for (const kind of ["empty", "map", "knowledge"]) {
  test(`staging (${kind}) needs its own source before publication`, async (t) => {
    const { vault, ingest, run } = await prepare(t);
    if (kind === "map") {
      const map = await ingest.stage({ kind: "map", target: "Atlas", action: "create", content: "# Atlas" }, run.run_id);
      assert.equal((await ingest.lint(run.run_id, [map.target])).ok, true);
    }
    if (kind === "knowledge") {
      const { id } = await ingest.allocateKnowledgeId("concept", run.run_id);
      await ingest.stage({
        kind: "knowledge", action: "create", id, type: "concept",
        content: knowledgeMarkdown({ id, type: "concept", title: "Note", sourceRefs: [run.source_id] }),
      }, run.run_id);
    }
    const result = await ingest.commit(run.run_id);
    assert.equal(result.ok, false);
    assert.ok(result.report?.errors.some((error) => error.code === "SOURCE_MISMATCH"));
    assert.equal((await vault.services.vault.snapshot()).documents.size, 0);
  });
}

test("a rewritten source stays at its first path and publishes the latest content once", async (t) => {
  const { vault, ingest, run, source } = await prepare(t);
  const first = await source();
  const last = await source("Revised");
  assert.equal(last.id, run.source_id);
  assert.equal(last.target, first.target);
  assert.equal((await ingest.commit(run.run_id)).ok, true);
  const published = await vault.services.vault.snapshot();
  assert.deepEqual(published.sources.map((doc) => doc.frontmatter.title), ["Revised"]);
  assert.equal((await ingest.prepareNext()).kind, "empty");
});

test("a source must match its run, even if a second source has a valid path", async (t) => {
  const { ingest, run, workspace, source } = await prepare(t);
  const first = await source();
  const content = await workspace.readCandidate(first.staged_path);
  assert.ok(content);
  await assert.rejects(ingest.stage({ kind: "source", action: "create", id: "another-id", content }, run.run_id), /source id/);
  await workspace.writeCandidate({
    kind: "source", action: "create", target: sourceDocPath(run.source_id, "second"), content,
  });
  const result = await ingest.commit(run.run_id);
  assert.equal(result.ok, false);
  assert.ok(result.report?.errors.some((error) => error.code === "SOURCE_MISMATCH"));
  assert.ok(result.report?.errors.some((error) => error.code === "ID_DUPLICATE"));
});

test("a new knowledge note needs an allocated id before it can be linked", async (t) => {
  const { ingest, run } = await prepare(t);
  await assert.rejects(
    ingest.stage({ kind: "knowledge", type: "concept", action: "create", slug: "new", content: "# Note" }, run.run_id),
    /wiki_allocate_id/,
  );
  assert.deepEqual((await ingest.listStage(run.run_id)).changes, []);
});

test("duplicate identity across paths blocks publication but a same-path update passes", async (t) => {
  const { vault, ingest, run, source, workspace } = await prepare(t);
  await source();
  const { id } = await ingest.allocateKnowledgeId("concept", run.run_id);
  const content = knowledgeMarkdown({ id, type: "concept", title: "Note", sourceRefs: [run.source_id] });
  const target = knowledgePath("concept", id, "note");
  await vault.services.vault.publish([{ target, content }]);
  const duplicate = await workspace.writeCandidate({
    id, kind: "knowledge", action: "create", content, target: knowledgePath("concept", id, "other"),
  });
  const rejected = await ingest.commit(run.run_id);
  assert.equal(rejected.ok, false);
  assert.ok(rejected.report?.errors.some((error) => error.code === "ID_DUPLICATE"));
  await workspace.removeCandidate(duplicate.staged_path);
  await ingest.stage({ kind: "knowledge", action: "update", id, content: content + "\nRevised" }, run.run_id);
  assert.equal((await ingest.commit(run.run_id)).ok, true);
  assert.match(await readFile(join(vault.root, target), "utf8"), /Revised/);
});

test("maps and index resolve the same Markdown links and wikilinks before and after publication", async (t) => {
  const { vault, ingest, run, source } = await prepare(t);
  const note = await source();
  const content = `[bad](missing.md) [[absent]] [ok](${note.target}) [web](https://example.org)`;
  const index = await ingest.stage({ kind: "index", action: "create", content }, run.run_id);
  const map = await ingest.stage({ kind: "map", action: "create", target: "Atlas", content }, run.run_id);
  const staged = await ingest.lint(run.run_id);
  const sourceContent = await ingest.readStage(note.staged_path, run.run_id);
  assert.ok(sourceContent);
  await vault.services.vault.publish([
    { target: note.target, content: sourceContent },
    { target: index.target, content },
    { target: map.target, content },
  ]);
  const published = await vault.services.lintService.lint({ scope: "vault" });
  for (const { target } of [index, map]) {
    for (const report of [staged, published]) {
      const missing = report.errors.filter((error) => error.file === target && error.code === "LINK_NOT_FOUND");
      assert.equal(missing.length, 2);
      assert.ok(missing.some((error) => error.message.includes("missing.md")));
      assert.ok(missing.some((error) => error.message.includes("absent")));
    }
  }
});
