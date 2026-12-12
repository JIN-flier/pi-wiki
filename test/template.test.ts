import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createServices } from "../core/bootstrap/create-services.ts";
import { TEMPLATE_ROOT } from "../core/bootstrap/config.ts";
import { resolveVaultRoot } from "../core/bootstrap/libraries.ts";
import { initialiseVault } from "../core/application/init-service.ts";
import { knowledgeMarkdown, sourceMarkdown } from "./helpers/vault.ts";

const PACKAGE_ROOT = resolve(import.meta.dirname, "..");

test("template holds the whole vault and nothing else", async () => {
  const entries = (await readdir(TEMPLATE_ROOT)).sort();
  assert.deepEqual(entries, [".gitignore", ".obsidian", ".wiki", "inbox", "index.md", "maps", "sources", "wiki"]);
  assert.ok((await readdir(join(TEMPLATE_ROOT, "wiki"))).includes("concepts"));
  assert.ok((await readdir(join(TEMPLATE_ROOT, ".wiki"))).includes("config.yaml"));
});

test("root resolution picks a real vault, else the package template inside the package", async (t) => {
  assert.equal(resolveVaultRoot(PACKAGE_ROOT), TEMPLATE_ROOT);
  const outside = await mkdtemp(join(tmpdir(), "pi-wiki-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  assert.equal(resolveVaultRoot(outside), outside);

  const explicit = await mkdtemp(join(tmpdir(), "pi-wiki-explicit-"));
  t.after(() => rm(explicit, { recursive: true, force: true }));
  assert.equal(resolveVaultRoot(PACKAGE_ROOT, explicit), explicit);
});

test("a copied template is a working vault: lint passes and an ingest commits", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "pi-wiki-init-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const target = join(scratch, "my-knowledge-base");
  const created = await initialiseVault(target, { templateRoot: TEMPLATE_ROOT });
  assert.equal(created.kind, "initialised");
  assert.deepEqual(created.entries, [".gitignore", ".obsidian", ".wiki", "inbox", "index.md", "maps", "sources", "wiki"]);

  const services = await createServices({ root: target });
  t.after(() => services.close());

  const lintBefore = await services.lintService.lint({ scope: "vault" });
  assert.equal(lintBefore.ok, true, JSON.stringify(lintBefore.errors));

  const input = join(target, "inbox", "first.md");
  await writeFile(input, "# First document\n\nBody about the copied vault.\n", "utf8");
  const run = await services.ingestService.prepareNext();
  if (run.kind !== "prepared") throw new Error("prepareNext found nothing to ingest");
  await services.ingestService.stage({
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      id: run.source_id,
      sha256: run.input_sha256,
      originalFile: run.input_original_name,
    }),
  });
  const note = await services.ingestService.allocateKnowledgeId("concept");
  await services.ingestService.stage({
    kind: "knowledge",
    action: "create",
    type: "concept",
    id: note.id,
    content: knowledgeMarkdown({
      id: note.id,
      type: "concept",
      title: "Copied Vault",
      sourceRefs: [run.source_id],
    }),
  });
  const committed = await services.ingestService.commit(run.run_id);
  assert.equal(committed.ok, true, committed.error);

  const snapshot = await services.vault.snapshot();
  assert.equal(snapshot.sources.length, 1);
  assert.equal(snapshot.knowledge.length, 1);
  assert.equal((await services.indexService.collect()).length, 2);
});

test("init refuses a non-empty directory and the template itself", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "pi-wiki-refuse-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await writeFile(join(scratch, "keep.txt"), "x", "utf8");

  const refused = await initialiseVault(scratch, { templateRoot: TEMPLATE_ROOT });
  assert.equal(refused.kind, "refused");
  assert.deepEqual(refused.kind === "refused" ? refused.blocking : [], ["keep.txt"]);
  assert.deepEqual(await readdir(scratch), ["keep.txt"]);

  await assert.rejects(() => initialiseVault(TEMPLATE_ROOT, { templateRoot: TEMPLATE_ROOT }), /shipped template/);
});
