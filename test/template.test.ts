import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServices } from "../core/bootstrap/create-services.ts";
import { TEMPLATE_ROOT } from "../core/bootstrap/config.ts";
import { runInit } from "../core/application/vault-init.ts";
import { inspectIndex } from "../core/adapters/qmd/qmd-database.ts";
import { knowledgeMarkdown, sourceMarkdown } from "./helpers/vault.ts";

test("template holds the whole vault and nothing else", async () => {
  const entries = (await readdir(TEMPLATE_ROOT)).sort();
  assert.deepEqual(entries, [".gitignore", ".obsidian", ".wiki", "inbox", "index.md", "maps", "sources", "wiki"]);
  assert.ok((await readdir(join(TEMPLATE_ROOT, "wiki"))).includes("concepts"));
  assert.deepEqual((await readdir(join(TEMPLATE_ROOT, ".wiki"))).sort(), ["config.yaml", "index.db"]);
  assert.equal(inspectIndex(join(TEMPLATE_ROOT, ".wiki", "index.db"), TEMPLATE_ROOT).status, "ready");
});

test("a copied template is a working vault: lint passes and an ingest commits", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "pi-wiki-init-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const target = join(scratch, "my-knowledge-base");
  const created = await runInit({ vault_label: "fresh", vault_path: target, source: "cli" }, { home: scratch });
  assert.equal(created.vault_status, "created");
  assert.deepEqual((await readdir(target)).sort(), [".gitignore", ".obsidian", ".wiki", "inbox", "index.md", "maps", "sources", "wiki"]);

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
  }, run.run_id);
  const note = await services.ingestService.allocateKnowledgeId("concept", run.run_id);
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
  }, run.run_id);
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

  const home = await mkdtemp(join(tmpdir(), "pi-wiki-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const init = (vault_path: string) => runInit({ vault_label: "fresh", vault_path, source: "cli" }, { home });
  await assert.rejects(init(scratch), /not empty.*keep\.txt/);
  assert.deepEqual(await readdir(scratch), ["keep.txt"]);
  await assert.rejects(init(TEMPLATE_ROOT), /shipped template/);
});
