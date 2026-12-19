import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { loadConfig } from "../core/bootstrap/config.ts";
import { createServices } from "../core/bootstrap/create-services.ts";
import { createWikiCore } from "../core/application/core.ts";
import { makeHome, writeProjectConfig, writeRegistry } from "./helpers/core.ts";

async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-wiki-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".wiki"));
  return root;
}

test("only an absent config gets defaults, an unreadable file fails", async (t) => {
  const root = await scratch(t);
  assert.equal((await loadConfig(root)).ingest.max_attempts, 2);
  await mkdir(join(root, ".wiki/config.yaml"));
  await assert.rejects(loadConfig(root), /config\.yaml.*EISDIR/);
});

test("invalid configuration stops writes before creating the index", async (t) => {
  const root = await scratch(t);
  const file = join(root, ".wiki/config.yaml");
  const cases: [string, RegExp][] = [
    ["ingest: [", /YAML/],
    ["[]", /config must be object/],
    ["ingest: null", /ingest must be object/],
    ["retrieval: { retrievers: { unknown: { enabled: true } } }", /unknown.enabled/],
    ["retrieval: { retrievers: [] }", /retrieval.retrievers must be object/],
    ["ingest: { max_attempts: false }", /ingest.max_attempts.*integer/],
    ["retrieval: { retrievers: { wiki: { enabled: 1 } } }", /wiki.enabled.*boolean/],
    ["schema: { version: 42 }", /schema version 42/],
    ["vault: { root: elsewhere }", /vault.root/],
    ["paths: { transactions: ../other }", /paths.transactions/],
    ["paths: { staging: wiki/drafts }", /paths.staging/],
    ["paths: { transactions: sources/history }", /paths.transactions/],
    ["paths: { transactions: .wiki/staging/history }", /paths.transactions/],
    ["index: { database: .wiki/config.yaml }", /index.database/],
    ["index: { database: .wiki/search.db }", /index.database.*fixed/],
    ...["inbox", "sources", "wiki", "maps"].map((key): [string, RegExp] =>
      [`paths: { ${key}: elsewhere }`, new RegExp(`paths\\.${key}`)]),
  ];
  for (const [yaml, diagnostic] of cases) {
    await writeFile(file, yaml);
    await assert.rejects(async () => (await createServices({ root })).close(), (error) => {
      assert.ok(error instanceof Error && error.message.includes(file));
      assert.match(error.message, diagnostic);
      return true;
    }, yaml);
    assert.equal(existsSync(join(root, ".wiki/index.db")), false);
  }
});

test("partial configs can relocate staging and transactions with the fixed index", async (t) => {
  const root = await scratch(t);
  await writeFile(join(root, ".wiki/config.yaml"), [
    "paths: { staging: .wiki/drafts, transactions: .wiki/history }",
    "retrieval: { retrievers: { wiki: { top_k: 3 }, experimental: { enabled: false } } }",
  ].join("\n"));
  await mkdir(join(root, "inbox"));
  await writeFile(join(root, "inbox/sample.txt"), "sample");
  const services = await createServices({ root });
  t.after(() => services.close());
  const run = await services.ingestService.prepareNext();
  assert.equal(run.kind, "prepared");
  assert.ok(existsSync(join(root, ".wiki/drafts", `ingest-${run.run_id}`, "state.json")));
  assert.equal(services.journal.backupDir(run.run_id), join(root, ".wiki/history", run.run_id, "backups"));
  await services.indexService.rebuild();
  assert.ok(existsSync(join(root, ".wiki/index.db")));
  assert.equal(services.config.retrieval.retrievers.experimental?.enabled, false);
  assert.equal(services.config.retrieval.retrievers.wiki?.top_k, 3);
  assert.equal(services.config.retrieval.retrievers.bm25?.top_k, 20);
});

test("federation skips broken vault configs and keeps healthy libraries", async (t) => {
  const root = await scratch(t);
  const bad = await scratch(t);
  const good = await scratch(t);
  for (const dir of [root, bad, good]) await mkdir(join(dir, "wiki"));
  await writeFile(join(root, ".wiki/config.yaml"), "ingest: [");
  await writeFile(join(bad, ".wiki/config.yaml"), "schema: { version: nope }");
  await writeFile(join(good, ".wiki/config.yaml"), "schema: { version: 1 }");
  const home = await makeHome(t);
  await writeRegistry(home, { local: root, bad, good });
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeProjectConfig(project, { managed: ["local"], linked: ["bad", "good"] });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  const result = await core.search({ query: "anything", project: { root: project } });
  assert.deepEqual(result.labels, ["local", "bad", "good"]);
  assert.equal(result.issues.length, 2);
  assert.deepEqual(result.issues.map((issue) => issue.code), ["CONFIG_INVALID", "CONFIG_INVALID"]);
  for (const issue of result.issues) assert.match(issue.message, /\.wiki\/config\.yaml/);
});
