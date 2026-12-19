import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { createWikiCore } from "../core/application/core.ts";
import { createServices } from "../core/bootstrap/create-services.ts";
import { readRegistryDisk } from "../core/bootstrap/registry.ts";
import { TEMPLATE_ROOT } from "../core/bootstrap/config.ts";
import { isInitialisedVault } from "../core/domain/vault-layout.ts";
import { runInit } from "../core/application/vault-init.ts";
import { inspectIndex } from "../core/adapters/qmd/qmd-database.ts";
import { registerInitCommand } from "../commands/wiki-init.ts";
import { commandContext, fakePi } from "./helpers/pi.ts";
import { hashTree, knowledgeMarkdown, sourceMarkdown } from "./helpers/vault.ts";
import { makeHome, readProject, writeRegistry } from "./helpers/core.ts";

const PACKAGE_ROOT = resolve(import.meta.dirname, "..");

async function scratch(t: TestContext, prefix = "pi-wiki-init-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function shippedFiles() {
  return (await hashTree(TEMPLATE_ROOT)).filter(
    ({ path }) => !path.startsWith(".wiki/") || path === ".wiki/config.yaml" || path === ".wiki/index.db",
  );
}

async function files(dir: string, out: string[] = [], root = dir): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await files(path, out, root);
    else out.push(relative(root, path));
  }
  return out.sort();
}

async function runCommand(core: ReturnType<typeof createWikiCore>, project: string, args: string) {
  const { pi, commands, sent } = fakePi();
  registerInitCommand(pi as never, core);
  const notices: string[] = [];
  await commands.get("wiki-init")?.handler(args, commandContext(project, notices));
  return { notices, sent };
}

test("Pi /wiki-init takes explicit label and path and updates both configs", async (t) => {
  const home = await makeHome(t);
  await writeRegistry(home, {});
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const core = createWikiCore({ home });
  t.after(() => core.close());

  const { notices, sent } = await runCommand(core, project, "review-notes knowledge");
  assert.deepEqual(sent, []);
  assert.match(notices[0] ?? "", /verified: true/);
  const root = join(project, "knowledge");
  assert.equal(isInitialisedVault(root), true);
  assert.equal(existsSync(join(root, ".wiki", "index.db")), true);
  const registry = await readFile(join(home, ".pi", "pi-wiki.yaml"), "utf8");
  assert.match(registry, /review-notes:/);
  assert.match(registry, /knowledge/);
  assert.deepEqual(await readProject(project), {
    status: "ok",
    file: join(project, ".pi", "pi-wiki.json"),
    config: {
      managed: ["review-notes"],
      linked: [],
      hadManagedKey: true,
      hadLinkedKey: true,
    },
  });
  assert.equal(existsSync(join(project, ".pi", "pi-wiki.json")) && JSON.stringify(JSON.parse(await readFile(join(project, ".pi", "pi-wiki.json"), "utf8"))), JSON.stringify({ "managed-vaults": ["review-notes"], "linked-vaults": [] }));
  assert.deepEqual((await readdir(root)).sort(), [".gitignore", ".obsidian", ".wiki", "inbox", "index.md", "maps", "sources", "wiki"]);
});

test("the initialised directory equals the shipped template and holds no runtime state", async (t) => {
  const home = await makeHome(t);
  await writeRegistry(home, {});
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  await core.init({ vault_label: "fresh", vault_path: "knowledge", project: { root: project }, source: "pi" });
  const root = join(project, "knowledge");
  assert.deepEqual(await hashTree(root), await shippedFiles());
});

test("derived runtime files in the template working tree are never copied", async (t) => {
  const template = await scratch(t, "pi-wiki-template-");
  await cp(TEMPLATE_ROOT, template, { recursive: true });
  await mkdir(join(template, ".wiki", "staging"), { recursive: true });
  await writeFile(join(template, ".wiki", "manifest.json"), "{}", "utf8");
  await writeFile(join(template, ".wiki", "ingest-ledger.json"), "{}", "utf8");
  await writeFile(join(template, ".wiki", "staging", "leftover.json"), "{}", "utf8");
  const home = await makeHome(t);
  const target = join(home, "vault");
  const result = await runInit({ vault_label: "fresh", vault_path: target, source: "cli" }, { home, templateRoot: template });
  assert.equal(result.vault_status, "created");
  assert.deepEqual(await hashTree(target), await shippedFiles());
});

test("a freshly initialised vault ships a ready empty search index", async (t) => {
  const home = await makeHome(t);
  await writeRegistry(home, {});
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  await core.init({ vault_label: "fresh", vault_path: "knowledge", project: { root: project }, source: "pi" });
  const root = join(project, "knowledge");
  assert.equal(inspectIndex(join(root, ".wiki", "index.db"), root).status, "ready");
  const result = await core.search({ query: "anything", project: { root: project } });
  assert.deepEqual(result.hits, []);
  assert.ok(!result.notices.some((notice) => /degraded|missing/i.test(notice)), JSON.stringify(result.notices));
});

test("a non-empty directory is refused with diagnostics and left untouched", async (t) => {
  for (const [label, setup, expected] of [
    ["editor noise only", async (dir: string) => writeFile(join(dir, ".DS_Store"), "x"), ".DS_Store"],
    ["a README", async (dir: string) => writeFile(join(dir, "README.md"), "# hi\n"), "README.md"],
  ] as Array<[string, (dir: string) => Promise<unknown>, string]>) {
    const home = await makeHome(t);
    await writeRegistry(home, {});
    const project = join(home, "project");
    await mkdir(project, { recursive: true });
    const target = join(project, "knowledge");
    await mkdir(target, { recursive: true });
    await setup(target);
    const before = await hashTree(target);
    const core = createWikiCore({ home });
    t.after(() => core.close());
    await assert.rejects(
      core.init({ vault_label: "fresh", vault_path: target, project: { root: project }, source: "pi" }),
      new RegExp(expected.replace(".", "\\.")),
      label,
    );
    assert.deepEqual(await hashTree(target), before, `${label}: nothing written`);
    assert.equal(existsSync(join(target, ".wiki")), false);
    assert.equal(existsSync(join(project, ".pi", "pi-wiki.json")), false);
  }
});

test("tooling directories alone do not block init", async (t) => {
  for (const [label, setup] of [
    ["git init", async (dir: string) => execFileSync("git", ["init", "-q", dir])],
    ["project MCP config", async (dir: string) => {
      await mkdir(join(dir, ".pi"), { recursive: true });
      await writeFile(join(dir, ".pi", "mcp.json"), "{}", "utf8");
    }],
    ["agent config", async (dir: string) => {
      await mkdir(join(dir, ".agent"), { recursive: true });
      await writeFile(join(dir, ".agent", "settings.json"), "{}", "utf8");
    }],
  ] as Array<[string, (dir: string) => Promise<unknown>]>) {
    const home = await makeHome(t);
    await writeRegistry(home, {});
    const project = join(home, "project");
    await mkdir(project, { recursive: true });
    const target = join(project, "knowledge");
    await mkdir(target, { recursive: true });
    await setup(target);
    const core = createWikiCore({ home });
    t.after(() => core.close());
    const result = await core.init({ vault_label: "fresh", vault_path: target, project: { root: project }, source: "pi" });
    assert.equal(result.vault_status, "created", label);
    assert.equal(existsSync(join(target, "index.md")), true);
    assert.equal(existsSync(join(target, ".wiki", "config.yaml")), true);
  }
});

test("a half-initialised directory is refused, not mistaken for a vault", async (t) => {
  const home = await makeHome(t);
  await writeRegistry(home, {});
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const target = join(project, "knowledge");
  await mkdir(join(target, ".wiki"), { recursive: true });
  await writeFile(join(target, ".wiki", "config.yaml"), "schema:\n  version: 1\n", "utf8");
  const core = createWikiCore({ home });
  t.after(() => core.close());
  await assert.rejects(
    core.init({ vault_label: "fresh", vault_path: target, project: { root: project }, source: "pi" }),
    /blocking entries: \.wiki|not empty/i,
  );
  assert.equal(existsSync(join(target, "index.md")), false);
});

test("an initialised vault is reported as such and not rewritten", async (t) => {
  const home = await makeHome(t);
  await writeRegistry(home, {});
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  await core.init({ vault_label: "fresh", vault_path: "knowledge", project: { root: project }, source: "pi" });
  const root = join(project, "knowledge");
  const stamp = async () =>
    Object.fromEntries(await Promise.all((await files(root)).map(async (path) => [path, (await stat(join(root, path))).mtimeMs])));
  const before = await stamp();
  const second = await core.init({ vault_label: "fresh", vault_path: "knowledge", project: { root: project }, source: "pi" });
  assert.equal(second.vault_status, "already-initialised");
  assert.equal(second.registry_status, "unchanged");
  assert.equal(second.project_status, "unchanged");
  assert.deepEqual(await stamp(), before);
});

test("a failed copy leaves nothing behind and can be retried", async (t) => {
  const home = await makeHome(t);
  const template = await scratch(t, "pi-wiki-broken-template-");
  await cp(TEMPLATE_ROOT, template, { recursive: true });
  const link = join(template, "wiki", "concepts", "linked.md");
  await symlink(join(template, "index.md"), link);
  const target = await scratch(t);
  const init = () => runInit({ vault_label: "fresh", vault_path: target, source: "cli" }, { home, templateRoot: template });
  await assert.rejects(init(), { code: "CONFLICT", message: /copying the template/ });
  assert.deepEqual(await readdir(target), []);
  await rm(link);
  const retried = await init();
  assert.equal(retried.vault_status, "created");
  assert.deepEqual(await hashTree(target), await shippedFiles());
});

test("the CLI init takes a label and path and rejects incomplete input", async (t) => {
  const home = await makeHome(t);
  await writeRegistry(home, {});
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const stdout = execFileSync(
    process.execPath,
    [join(PACKAGE_ROOT, "scripts", "init-vault.ts"), "cli-vault", "knowledge"],
    { cwd: project, env: { ...process.env, HOME: home }, encoding: "utf8" },
  );
  assert.match(stdout, /vault label: cli-vault/);
  assert.match(stdout, /verified: true/);
  assert.equal(isInitialisedVault(join(project, "knowledge")), true);
  const projectConfig = await readFile(join(project, ".pi", "pi-wiki.json"), "utf8");
  assert.deepEqual(JSON.parse(projectConfig)["managed-vaults"], ["cli-vault"]);

  const script = join(PACKAGE_ROOT, "scripts", "init-vault.ts");
  const options = { cwd: project, env: { ...process.env, HOME: home }, encoding: "utf8" as const };
  const named = spawnSync(process.execPath, [script, "--path", "more notes", "--label", "second"], options);
  assert.equal(named.status, 0, named.stderr);
  const disk = await readRegistryDisk(join(home, ".pi", "pi-wiki.yaml"), home);
  assert.equal(disk.status, "ok");
  assert.equal(disk.snapshot.canonical.second, join(project, "more notes"));
  const config = await readProject(project);
  assert.equal(config.status, "ok");
  assert.deepEqual(config.config.managed, ["cli-vault", "second"]);
  const before = await hashTree(project);
  for (const args of [["incomplete"], ["--label", "a", "--vault-label", "b", "--path", "notes"]]) {
    const invalid = spawnSync(process.execPath, [script, ...args], options);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /<vault_label> <vault_path>|duplicate option/);
    assert.deepEqual(await hashTree(project), before);
  }
});

test("the copy is ingestible and passes vault lint through Core", async (t) => {
  const home = await makeHome(t);
  await writeRegistry(home, {});
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  const init = await core.init({ vault_label: "fresh", vault_path: "knowledge", project: { root: project }, source: "pi" });
  const dir = init.vault_root;
  const lint = await core.lint({ vault_label: "fresh", scope: "vault", project: { root: project } });
  assert.equal(lint.ok, true, JSON.stringify(lint.errors));

  const services = await createServices({ root: dir });
  t.after(() => services.close());
  await writeFile(join(dir, "inbox", "first.md"), "# First document\n\nBody about the new vault.\n", "utf8");
  const prepared = await services.ingestService.prepareNext();
  if (prepared.kind !== "prepared") throw new Error("prepareNext found nothing to ingest");
  await services.ingestService.stage({
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      id: prepared.source_id,
      sha256: prepared.input_sha256,
      originalFile: prepared.input_original_name,
    }),
  }, prepared.run_id);
  const note = await services.ingestService.allocateKnowledgeId("concept", prepared.run_id, "fresh vault");
  await services.ingestService.stage({
    kind: "knowledge",
    action: "create",
    type: "concept",
    id: note.id,
    content: knowledgeMarkdown({ id: note.id, type: "concept", title: "Fresh Vault", sourceRefs: [prepared.source_id] }),
  }, prepared.run_id);
  const committed = await services.ingestService.commit(prepared.run_id);
  assert.equal(committed.ok, true, committed.ok ? "" : committed.error);
  const published = await readFile(join(dir, note.target!), "utf8");
  assert.match(published, /^---\n/);
  assert.match(published, new RegExp(note.id));
});
