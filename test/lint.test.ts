import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { newKnowledgeId, newSourceId, knowledgePath, sourceDir, sourceDocPath } from "../core/domain/identity.ts";
import { sha256Text } from "../core/adapters/validation/hash.ts";
import { StagingWorkspace, STATE_FILE } from "../core/adapters/markdown/staging-workspace.ts";
import { knowledgeMarkdown, makeVault, sourceMarkdown } from "./helpers/vault.ts";

const ORIGINAL = "raw bytes of the original document\n";
const sha = sha256Text(ORIGINAL);

async function put(root: string, path: string, content: string): Promise<void> {  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
}

async function seedValidVault(
  root: string,
): Promise<{ sourceId: string; noteId: string; sourceDir: string; sourcePath: string }> {
  const sourceId = newSourceId();
  const noteId = newKnowledgeId();
  const sourcePath = sourceDocPath(sourceId, "seed document");
  await put(root, sourcePath, sourceMarkdown({
    id: sourceId,
    title: "Seed Document",
    sha256: sha,
    originalFile: "seed.txt",
  }));
  await put(root, `${sourceDir(sourceId, "seed document")}/seed.txt`, ORIGINAL);
  await put(root, knowledgePath("concept", noteId, "seed concept"), knowledgeMarkdown({
    id: noteId,
    type: "concept",
    title: "Seed Concept",
    sourceRefs: [sourceId],
    body: `# Definition\n\nSee [[maps/Seed]] for navigation and [[${sourceId}]] for the source.\n`,
  }));
  await put(root, "maps/Seed.md", `# Seed\n\n- [[${noteId}]]\n`);
  return { sourceId, noteId, sourceDir: sourceDir(sourceId, "seed document"), sourcePath };
}

test("vault lint passes on a consistent vault", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  await seedValidVault(vault.root);
  const report = await vault.services.lintService.lint({ scope: "vault" });
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.ok(report.checked >= 3);
});

test("vault lint distinguishes missing slugs from wrong prefixes and ID tails", async t => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const source = newSourceId();
  const bare = sourceDocPath(source);
  await put(vault.root, bare, sourceMarkdown({ id: source, sha256: sha, originalFile: "paper.txt" }));
  await put(vault.root, `${sourceDir(source)}/paper.txt`, ORIGINAL);

  const first = newKnowledgeId();
  const second = newKnowledgeId();
  const wrongPrefix = knowledgePath("concept", first, "note").replace("/kn-", "/src-");
  const wrongTail = knowledgePath("concept", first, "other");
  for (const [id, path] of [[first, wrongPrefix], [second, wrongTail]] as const) {
    await put(vault.root, path, knowledgeMarkdown({ id, type: "concept", title: "Note", sourceRefs: [source] }));
  }

  const report = await vault.services.lintService.lint({ scope: "vault" });
  assert.deepEqual(report.errors.map(e => [e.file, e.code]).sort(), [
    [bare, "SLUG_REQUIRED"], [wrongPrefix, "FILENAME_MISMATCH"], [wrongTail, "FILENAME_MISMATCH"],
  ].sort());
  assert.deepEqual(report.warnings, []);
});

test("vault lint refuses a note whose file name carries no readable slug", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const { noteId } = await seedValidVault(vault.root);
  const body = await readFile(
    join(vault.root, knowledgePath("concept", noteId, "seed concept")),
    "utf8",
  );
  const bare = knowledgePath("concept", noteId);
  await put(vault.root, bare, body);
  await rm(join(vault.root, knowledgePath("concept", noteId, "seed concept")));

  const report = await vault.services.lintService.lint({ scope: "vault" });
  assert.equal(report.ok, false);
  assert.ok(
    report.errors.some((error) => error.code === "SLUG_REQUIRED"),
    JSON.stringify(report.errors),
  );
});

test("vault lint refuses a full-id file name", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const { noteId } = await seedValidVault(vault.root);
  const body = await readFile(
    join(vault.root, knowledgePath("concept", noteId, "seed concept")),
    "utf8",
  );
  await put(vault.root, `wiki/concepts/${noteId}.md`, body);
  await rm(join(vault.root, knowledgePath("concept", noteId, "seed concept")));

  const report = await vault.services.lintService.lint({ scope: "vault" });
  assert.equal(report.ok, false);
  assert.ok(
    report.errors.some((error) => error.code === "FILENAME_MISMATCH"),
    JSON.stringify(report.errors),
  );
});

test("vault lint reports hash, original, duplicate id and manifest problems", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const { sourceId, sourceDir: seedDir, sourcePath } = await seedValidVault(vault.root);

  await put(vault.root, `${seedDir}/seed.txt`, "tampered bytes\n");
  let report = await vault.services.lintService.lint({ scope: "vault" });
  assert.ok(report.errors.some((error) => error.code === "HASH_MISMATCH"), JSON.stringify(report.errors));

  await rm(join(vault.root, `${seedDir}/seed.txt`));
  report = await vault.services.lintService.lint({ scope: "vault" });
  assert.ok(report.errors.some((error) => error.code === "ORIGINAL_MISSING"), JSON.stringify(report.errors));

  // A second file claiming the same id.
  const duplicate = knowledgeMarkdown({
    id: newKnowledgeId(),
    type: "method",
    title: "Copy",
    sourceRefs: [sourceId],
  }).replace(/kn-[0-9a-f-]{36}/, newKnowledgeId());
  const firstId = /id: (kn-[0-9a-f-]{36})/.exec(duplicate)?.[1];
  if (firstId) {
    await put(vault.root, knowledgePath("method", firstId, "copy"), duplicate);
    await put(vault.root, knowledgePath("topic", firstId, "copy"), duplicate);
  }
  report = await vault.services.lintService.lint({ scope: "vault" });
  assert.ok(report.errors.some((error) => error.code === "ID_DUPLICATE"), JSON.stringify(report.errors));

  await vault.services.manifest.save({
    schema_version: 1,
    updated_at: new Date().toISOString(),
    sources: [
      {
        id: sourceId,
        kind: "source",
        path: sourcePath,
        schema_version: 1,
      },
      {
        id: newSourceId(),
        kind: "source",
        path: "sources/missing/missing.md",
        schema_version: 1,
      },
    ],
    knowledge: [],
  });
  report = await vault.services.lintService.lint({ scope: "vault" });
  assert.ok(
    report.errors.some((error) => error.code === "MANIFEST_MISMATCH"),
    JSON.stringify(report.errors),
  );
});

test("vault lint catches a dangling wikilink in a map", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  await seedValidVault(vault.root);
  await put(vault.root, "maps/Broken.md", "# Broken\n\n- [[kn-00000000-0000-7000-8000-000000000000]]\n");
  const report = await vault.services.lintService.lint({ scope: "vault" });
  assert.ok(report.errors.some((error) => error.code === "LINK_NOT_FOUND"), JSON.stringify(report.errors));
});

test("staging workspace writes candidates and records base hashes", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const stagingRoot = join(vault.root, ".wiki/staging");
  const workspace = await StagingWorkspace.create(stagingRoot, {
    run_id: "run-1",
    status: "prepared",
    input_path: join(vault.root, "inbox/x.md"),
    input_sha256: "0".repeat(64),
    input_original_name: "x.md",
    source_id: newSourceId(),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    lint_rounds: 0,
  });

  const change = await workspace.writeCandidate({
    kind: "map",
    action: "create",
    target: "maps/Test.md",
    content: "# Test\n",
  });
  assert.equal(change.staged_path, "changes/maps/Test.md");
  assert.equal(await workspace.readCandidateByTarget("maps/Test.md"), "# Test\n");
  assert.deepEqual((await workspace.listChanges()).map((entry) => entry.target), ["maps/Test.md"]);

  await workspace.recordBaseHashes(new Map([["maps/Test.md", "abc"]]));
  assert.equal((await workspace.listChanges())[0]?.base_sha256, "abc");

  await assert.rejects(
    () => workspace.writeCandidate({ kind: "map", action: "create", target: "../escape.md", content: "x" }),
    /unsafe/,
  );

  assert.equal((await StagingWorkspace.listRuns(stagingRoot)).length, 1);
  const reopened = await StagingWorkspace.open(stagingRoot, "run-1");
  assert.ok(reopened);
  assert.equal((await reopened?.readState())?.status, "prepared");
  assert.ok(STATE_FILE);

  await workspace.removeCandidate(change.staged_path);
  assert.deepEqual(await workspace.listChanges(), []);

  await workspace.cleanup();
  assert.deepEqual(await StagingWorkspace.listRuns(stagingRoot), []);
});

test("numeric slugs in older staged and published paths survive commit with vault warnings", async t => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const { ingestService, openWorkspace, lintService } = vault.services;
  await vault.writeInbox("paper.txt", ORIGINAL);
  const run = await ingestService.prepareNext();
  assert.equal(run.kind, "prepared");
  const workspace = await openWorkspace(run.run_id);
  assert.ok(workspace);
  const target = sourceDocPath(run.source_id, "2025");
  const content = sourceMarkdown({ id: run.source_id, title: "2025", originalFile: "paper.txt", sha256: sha });
  await workspace.writeCandidate({ kind: "source", id: run.source_id, target, action: "create", content });
  const rewritten = await ingestService.stage({ kind: "source", action: "create", content }, run.run_id);
  assert.equal(rewritten.target, target);

  const id = newKnowledgeId();
  const path = knowledgePath("concept", id, "2024");
  const original = knowledgeMarkdown({ id, title: "Narwhal", type: "concept", sourceRefs: [run.source_id] });
  await put(vault.root, path, original);
  const update = await ingestService.stage({
    kind: "knowledge", id, action: "update", content: original.replace("Narwhal", "Narwhal revision"),
  }, run.run_id);
  assert.equal(update.target, path);
  const staged = await lintService.lint({ scope: "staged", runId: run.run_id });
  assert.ok(staged.ok, JSON.stringify(staged.errors));
  assert.deepEqual(staged.warnings, []);
  assert.equal((await ingestService.commit(run.run_id)).status, "committed");
  assert.ok((await vault.search("Narwhal")).hits.some(hit => hit.id === id));
  const report = await lintService.lint({ scope: "vault" });
  assert.ok(report.ok, JSON.stringify(report.errors));
  assert.deepEqual(report.warnings.filter(w => w.code === "SLUG_REQUIRED").map(w => w.file).sort(), [target, path].sort());
});
