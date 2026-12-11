import assert from "node:assert/strict";
import { chmod, readdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { knowledgeMarkdown, makeVault, sourceMarkdown } from "./helpers/vault.ts";

/** The directory a run's source note lives in, read from its staged target. */
function sourceDirOf(changes: Array<{ kind: string; target: string }>, fallbackId: string): string {
  const target = changes.find((change) => change.kind === "source")?.target;
  return target ? target.split("/").slice(0, 2).join("/") : `sources/${fallbackId}`;
}

const DOCUMENT = `# Neural Relational Inference

A paper about learning interaction graphs with a graph neural network.
`;

test("rewriting a staged note with a new title keeps one candidate and one name", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const ingest = vault.services.ingestService;

  await vault.writeInbox("nri.md", DOCUMENT);
  const run = await ingest.prepareNext();
  assert.equal(run.kind, "prepared");
  if (run.kind !== "prepared") return;
  await ingest.stage({
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      id: run.source_id,
      title: "Neural Relational Inference",
      sha256: run.input_sha256,
      originalFile: run.input_original_name,
    }),
  });

  const note = await ingest.allocateKnowledgeId("concept");
  const first = await ingest.stage({
    kind: "knowledge",
    action: "create",
    type: "concept",
    id: note.id,
    content: knowledgeMarkdown({
      id: note.id,
      type: "concept",
      title: "Interaction graph",
      sourceRefs: [run.source_id],
    }),
  });
  // The writer rewrites the same candidate with a better title.
  const second = await ingest.stage({
    kind: "knowledge",
    action: "create",
    type: "concept",
    id: note.id,
    content: knowledgeMarkdown({
      id: note.id,
      type: "concept",
      title: "Latent interaction graph",
      sourceRefs: [run.source_id],
    }),
  });

  assert.equal(second.target, first.target, "the file name is fixed by the first write");
  const staged = (await ingest.listStage(run.run_id)).changes.filter((change) => change.id === note.id);
  assert.equal(staged.length, 1, "one candidate per id, not one per title");

  const committed = await ingest.commit(run.run_id);
  assert.equal(committed.ok, true, committed.ok ? "" : JSON.stringify(committed.report?.errors));
  const published = await vault.services.vault.snapshot();
  assert.equal(published.knowledge.length, 1);
  assert.match(published.knowledge[0]?.path ?? "", /kn-interaction-graph-/);
});

test("ingest publishes source and knowledge only after lint passes", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const ingest = vault.services.ingestService;

  await vault.writeInbox("nri.md", DOCUMENT);
  const run = await ingest.prepareNext();
  assert.equal(run.kind, "prepared");
  if (run.kind !== "prepared") return;

  await ingest.stage({
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      id: run.source_id,
      title: "Neural Relational Inference",
      sha256: run.input_sha256,
      originalFile: run.input_original_name,
    }),
  });
  const note = await ingest.allocateKnowledgeId("concept");
  await ingest.stage({
    kind: "knowledge",
    action: "create",
    type: "concept",
    id: note.id,
    content: knowledgeMarkdown({
      id: note.id,
      type: "concept",
      title: "Neural Relational Inference",
      sourceRefs: [run.source_id],
    }),
  });

  // Staged work is invisible: the vault and the index are untouched.
  let snapshot = await vault.services.vault.snapshot();
  assert.equal(snapshot.sources.length, 0);
  assert.equal(snapshot.knowledge.length, 0);
  assert.equal((await vault.services.indexService.collect()).length, 0);

  const report = await ingest.lint(run.run_id);
  assert.equal(report.ok, true, JSON.stringify(report.errors));

  const result = await ingest.commit(run.run_id);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.index_synced, true);

  snapshot = await vault.services.vault.snapshot();
  assert.equal(snapshot.sources.length, 1);
  assert.equal(snapshot.knowledge.length, 1);
  assert.equal(snapshot.knowledge[0]?.frontmatter.source_refs?.[0], run.source_id);

  const sourcePath = snapshot.sources[0]?.path ?? "";
  const sourceDir = join(vault.root, dirname(sourcePath));
  const stored = await readdir(sourceDir);
  assert.deepEqual(stored.sort(), [run.input_original_name, basename(sourcePath)].sort());
  assert.equal(await readFile(join(sourceDir, run.input_original_name), "utf8"), DOCUMENT);
  // The inbox is a log of imported material: the file stays, byte for byte.
  assert.deepEqual(await readdir(join(vault.root, "inbox")), ["nri.md"]);
  assert.equal(await readFile(join(vault.root, "inbox", "nri.md"), "utf8"), DOCUMENT);

  const manifest = await vault.services.manifest.load();
  assert.equal(manifest.sources.length, 1);
  assert.equal(manifest.sources[0]?.sha256, run.input_sha256);
  assert.equal(manifest.knowledge.length, 1);
  assert.equal((await vault.services.indexService.collect()).length, 2);

  // Staging and journal are cleaned up after a successful commit.
  assert.deepEqual(await vault.services.listRuns(), []);
});

test("a second prepare on an already ingested document reports nothing left", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const ingest = vault.services.ingestService;
  await vault.writeInbox("dup.md", DOCUMENT);

  const first = await ingest.prepareNext();
  assert.equal(first.kind, "prepared");
  if (first.kind !== "prepared") return;
  await ingest.stage({
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      id: first.source_id,
      sha256: first.input_sha256,
      originalFile: first.input_original_name,
    }),
  });
  const committed = await ingest.commit(first.run_id);
  assert.equal(committed.ok, true, committed.error);

  // The same bytes under another name are still the same document.
  await vault.writeInbox("copy.md", DOCUMENT);
  const again = await ingest.prepareNext();
  assert.equal(again.kind, "empty");
  if (again.kind === "empty") {
    assert.equal(again.plan.already_ingested, 2);
    assert.equal(again.plan.pending, 0);
    assert.equal(again.plan.next, undefined);
  }
});

test("lint blocks commit on a wrong hash and on a dangling link", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const ingest = vault.services.ingestService;

  await vault.writeInbox("paper.md", DOCUMENT);
  const run = await ingest.prepareNext();
  if (run.kind !== "prepared") throw new Error("prepare failed");

  await ingest.stage({
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      id: run.source_id,
      sha256: "0".repeat(64),
      originalFile: run.input_original_name,
    }),
  });
  const note = await ingest.allocateKnowledgeId("concept");
  await ingest.stage({
    kind: "knowledge",
    action: "create",
    type: "concept",
    id: note.id,
    content: knowledgeMarkdown({
      id: note.id,
      type: "concept",
      title: "Broken Note",
      sourceRefs: [run.source_id],
      related: ["kn-00000000-0000-7000-8000-000000000000"],
    }),
  });

  const report = await ingest.lint(run.run_id);
  const codes = report.errors.map((error) => error.code);
  assert.ok(codes.includes("HASH_MISMATCH"), codes.join(","));
  assert.ok(codes.includes("LINK_NOT_FOUND"), codes.join(","));

  const commit = await ingest.commit(run.run_id);
  assert.equal(commit.ok, false);
  assert.ok(commit.report);

  const snapshot = await vault.services.vault.snapshot();
  assert.equal(snapshot.sources.length, 0);
  assert.equal(snapshot.knowledge.length, 0);
  // The input is still in the inbox and the run is still recoverable.
  assert.equal((await vault.services.vault.listInbox()).length, 1);
  assert.deepEqual(await vault.services.listRuns(), [run.run_id]);
});

test("a knowledge note filed under the wrong type directory fails lint", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const ingest = vault.services.ingestService;

  await vault.writeInbox("paper.md", DOCUMENT);
  const run = await ingest.prepareNext();
  if (run.kind !== "prepared") throw new Error("prepare failed");
  await ingest.stage({
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      id: run.source_id,
      sha256: run.input_sha256,
      originalFile: run.input_original_name,
    }),
  });
  const note = await ingest.allocateKnowledgeId("concept");
  await ingest.stage({
    kind: "knowledge",
    action: "create",
    type: "concept",
    id: note.id,
    content: knowledgeMarkdown({
      id: note.id,
      type: "method",
      title: "Misfiled",
      sourceRefs: [run.source_id],
    }),
  });

  const report = await ingest.lint(run.run_id);
  const codes = report.errors.map((error) => error.code);
  assert.ok(codes.includes("PATH_CONVENTION") || codes.includes("FILENAME_MISMATCH"), codes.join(","));
});

test("recovery rolls a crashed commit forward from the journal", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const ingest = vault.services.ingestService;

  await vault.writeInbox("crash.md", DOCUMENT);
  const run = await ingest.prepareNext();
  if (run.kind !== "prepared") throw new Error("prepare failed");
  await ingest.stage({
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      id: run.source_id,
      sha256: run.input_sha256,
      originalFile: run.input_original_name,
    }),
  });

  const workspace = await vault.services.openWorkspace(run.run_id);
  if (!workspace) throw new Error("workspace missing");
  const changes = await workspace.listChanges();
  const { writeFile, mkdir } = await import("node:fs/promises");
  const runDir = join(vault.root, ".wiki", "transactions", run.run_id);
  await mkdir(join(runDir, "backups"), { recursive: true });
  await writeFile(
    join(runDir, "journal.json"),
    JSON.stringify({
      run_id: run.run_id,
      status: "committing",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      steps: changes.map((change) => ({
        target: change.target,
        staged_path: join(workspace.runDir, change.staged_path),
        action: change.action,
      })),
      originals: [
        {
          from: run.input_path,
          to: `${sourceDirOf(changes, run.source_id)}/${run.input_original_name}`,
        },
      ],
      input_path: run.input_path,
      input_sha256: run.input_sha256,
      source_id: run.source_id,
    }),
    "utf8",
  );

  const recovery = await ingest.recover();
  assert.deepEqual(recovery.completed, [run.run_id]);

  const snapshot = await vault.services.vault.snapshot();
  assert.equal(snapshot.sources.length, 1);
  const manifest = await vault.services.manifest.load();
  assert.equal(manifest.sources[0]?.id, run.source_id);
  // Recovery copies the original and leaves it in the inbox.
  assert.deepEqual(await readdir(join(vault.root, "inbox")), ["crash.md"]);
  assert.equal(await readFile(join(vault.root, "inbox", "crash.md"), "utf8"), DOCUMENT);
});

test("a document edited after prepare fails the run without leaking staging", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const ingest = vault.services.ingestService;

  const path = await vault.writeInbox("edit.md", DOCUMENT);
  const run = await ingest.prepareNext();
  if (run.kind !== "prepared") throw new Error("prepare failed");
  await ingest.stage({
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      id: run.source_id,
      sha256: run.input_sha256,
      originalFile: run.input_original_name,
    }),
  });

  const { writeFile } = await import("node:fs/promises");
  await writeFile(path, `${DOCUMENT}\nAn edit that arrived after prepare.\n`, "utf8");

  const commit = await ingest.commit(run.run_id);
  assert.equal(commit.ok, false);
  assert.match(commit.error ?? "", /input document changed after prepare/);

  // Nothing published, nothing left in staging, the edited file still in inbox.
  assert.equal((await vault.services.vault.snapshot()).sources.length, 0);
  assert.deepEqual(await vault.services.listRuns(), []);
  assert.deepEqual(await readdir(join(vault.root, "inbox")), ["edit.md"]);

  const ledger = await vault.services.ledger.load();
  const entry = ledger.entries[run.input_sha256];
  assert.equal(entry?.attempts, 1);
  assert.equal(entry?.status, "failed");
});

test("recovery rolls back when a staged candidate is gone", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const ingest = vault.services.ingestService;

  await vault.writeInbox("rollback.md", DOCUMENT);
  const run = await ingest.prepareNext();
  if (run.kind !== "prepared") throw new Error("prepare failed");
  await ingest.stage({
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      id: run.source_id,
      sha256: run.input_sha256,
      originalFile: run.input_original_name,
    }),
  });

  const workspace = await vault.services.openWorkspace(run.run_id);
  if (!workspace) throw new Error("workspace missing");
  const changes = await workspace.listChanges();
  const { writeFile, mkdir, rm } = await import("node:fs/promises");
  const runDir = join(vault.root, ".wiki", "transactions", run.run_id);
  await mkdir(join(runDir, "backups"), { recursive: true });
  const steps = changes.map((change) => ({
    target: change.target,
    staged_path: join(workspace.runDir, change.staged_path),
    action: change.action,
  }));
  await writeFile(
    join(runDir, "journal.json"),
    JSON.stringify({
      run_id: run.run_id,
      status: "committing",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      steps,
      originals: [
        { from: run.input_path, to: `${sourceDirOf(changes, run.source_id)}/${run.input_original_name}` },
      ],
      input_path: run.input_path,
      input_sha256: run.input_sha256,
      source_id: run.source_id,
    }),
    "utf8",
  );
  for (const step of steps) await rm(step.staged_path, { force: true });

  const recovery = await ingest.recover();
  assert.deepEqual(recovery.rolled_back, [run.run_id]);
  const snapshot = await vault.services.vault.snapshot();
  assert.equal(snapshot.sources.length, 0);
  assert.equal((await vault.services.vault.listInbox()).length, 1);
  assert.deepEqual(await readdir(join(vault.root, "inbox")), ["rollback.md"]);
});

test("manifest can be rebuilt from published markdown", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const ingest = vault.services.ingestService;

  await vault.writeInbox("rebuild.md", DOCUMENT);
  const run = await ingest.prepareNext();
  if (run.kind !== "prepared") throw new Error("prepare failed");
  await ingest.stage({
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      id: run.source_id,
      sha256: run.input_sha256,
      originalFile: run.input_original_name,
    }),
  });
  assert.equal((await ingest.commit(run.run_id)).ok, true);

  const { rm } = await import("node:fs/promises");
  await rm(join(vault.root, ".wiki", "manifest.json"));

  const rebuilt = vault.services.manifest.rebuild(await vault.services.vault.snapshot());
  assert.equal(rebuilt.sources.length, 1);
  assert.equal(rebuilt.sources[0]?.sha256, run.input_sha256);
  await vault.services.manifest.save(rebuilt);
  assert.equal((await vault.services.manifest.findBySha(run.input_sha256))?.id, run.source_id);
});

test("an unreadable inbox file is reported without stopping the batch", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const ingest = vault.services.ingestService;

  await vault.writeInbox("a-readable.md", DOCUMENT);
  const locked = await vault.writeInbox("b-locked.md", "# Locked\n\nNever readable.\n");
  await chmod(locked, 0o000);
  t.after(async () => {
    await chmod(locked, 0o644).catch(() => undefined);
  });

  // The batch works on the readable file; the locked one is a reported verdict.
  const run = await ingest.prepareNext();
  assert.equal(run.kind, "prepared");
  if (run.kind !== "prepared") return;
  assert.equal(run.input_original_name, "a-readable.md");

  const plan = await ingest.plan();
  assert.equal(plan.unreadable, 1);
  assert.deepEqual(
    plan.verdicts.map((verdict) => verdict.kind),
    ["stale-run", "unreadable"],
  );
});

test("a lost manifest does not make ingested documents new again", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const ingest = vault.services.ingestService;

  await vault.writeInbox("keep.md", DOCUMENT);
  const run = await ingest.prepareNext();
  if (run.kind !== "prepared") throw new Error("prepare failed");
  await ingest.stage({
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      id: run.source_id,
      sha256: run.input_sha256,
      originalFile: run.input_original_name,
    }),
  });
  assert.equal((await ingest.commit(run.run_id)).ok, true);

  // The manifest is rebuildable metadata, so losing it must not re-ingest.
  await rm(join(vault.root, ".wiki", "manifest.json"), { force: true });

  const outcome = await ingest.prepareNext();
  assert.equal(outcome.kind, "empty");
  if (outcome.kind === "empty") assert.equal(outcome.plan.already_ingested, 1);
  assert.equal((await vault.services.vault.snapshot()).sources.length, 1);
});

test("vault lint stays green after ingesting a Markdown document", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const ingest = vault.services.ingestService;

  // The stored original is raw material, not a source note: it must not be
  // parsed as Markdown frontmatter by vault-scope lint.
  await vault.writeInbox("note.md", DOCUMENT);
  const run = await ingest.prepareNext();
  if (run.kind !== "prepared") throw new Error("prepare failed");
  await ingest.stage({
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      id: run.source_id,
      sha256: run.input_sha256,
      originalFile: run.input_original_name,
    }),
  });
  assert.equal((await ingest.commit(run.run_id)).ok, true);

  const report = await vault.services.lintService.lint({ scope: "vault" });
  assert.equal(report.ok, true, JSON.stringify(report.errors));
});
