import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { createWikiCore } from "../core/application/core.ts";
import { createServices } from "../core/bootstrap/create-services.ts";
import { TEMPLATE_ROOT } from "../core/bootstrap/config.ts";
import { isInitialisedVault } from "../core/domain/vault-layout.ts";
import { DERIVED_VAULT_PATHS, describeInit, initialiseVault } from "../core/application/init-service.ts";
import { registerInitCommand } from "../commands/wiki-init.ts";
import { commandContext, fakePi } from "./helpers/pi.ts";
import { knowledgeMarkdown, sourceMarkdown } from "./helpers/vault.ts";
import { makeHome, readProject, writeRegistry } from "./helpers/core.ts";

const PACKAGE_ROOT = resolve(import.meta.dirname, "..");

async function scratch(t: TestContext, prefix = "pi-wiki-init-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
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
  assert.equal(existsSync(join(root, ".wiki", "index.db")), false);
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
  const shipped = await files(TEMPLATE_ROOT);
  const landed = await files(root);
  const expected = shipped.filter((path) => !DERIVED_VAULT_PATHS.some((derived) => path === derived || path.startsWith(`${derived}/`)));
  assert.deepEqual(landed, expected);
  for (const derived of DERIVED_VAULT_PATHS) assert.equal(existsSync(join(root, derived)), false, `${derived} must not be copied`);
});

test("derived files in the template working tree are never copied", async (t) => {
  const template = await scratch(t, "pi-wiki-template-");
  await mkdir(join(template, ".wiki", "staging"), { recursive: true });
  await mkdir(join(template, "inbox"), { recursive: true });
  await writeFile(join(template, "index.md"), "# Vault\n", "utf8");
  await writeFile(join(template, ".wiki", "config.yaml"), "schema:\n  version: 1\n", "utf8");
  await writeFile(join(template, ".wiki", "index.db"), "stale index", "utf8");
  await writeFile(join(template, ".wiki", "manifest.json"), "{}", "utf8");
  await writeFile(join(template, ".wiki", "ingest-ledger.json"), "{}", "utf8");
  await writeFile(join(template, ".wiki", "staging", "leftover.json"), "{}", "utf8");
  const target = join(template, "..", `${(await readdir(template)).length}-target-${process.pid}`);
  const outcome = await initialiseVault(target, { templateRoot: template });
  t.after(() => rm(target, { recursive: true, force: true }));
  assert.equal(outcome.kind, "initialised");
  assert.deepEqual(await files(target), [".wiki/config.yaml", "index.md"]);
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
    const before = await files(target);
    const core = createWikiCore({ home });
    t.after(() => core.close());
    await assert.rejects(
      core.init({ vault_label: "fresh", vault_path: target, project: { root: project }, source: "pi" }),
      new RegExp(expected.replace(".", "\\.")),
      label,
    );
    assert.deepEqual(await files(target), before, `${label}: nothing written`);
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
  if (process.getuid?.() === 0) {
    t.skip("permission injection does not work as root");
    return;
  }
  const template = await scratch(t, "pi-wiki-broken-template-");
  await mkdir(join(template, "wiki", "concepts"), { recursive: true });
  await writeFile(join(template, "index.md"), "# Vault\n", "utf8");
  await writeFile(join(template, "wiki", "concepts", "unreadable.md"), "secret\n", "utf8");
  await chmod(join(template, "wiki", "concepts", "unreadable.md"), 0o000);
  const target = await scratch(t);
  await assert.rejects(() => initialiseVault(target, { templateRoot: template }));
  assert.deepEqual(await readdir(target), []);
  await chmod(join(template, "wiki", "concepts", "unreadable.md"), 0o644);
  const retried = await initialiseVault(target, { templateRoot: template });
  assert.equal(retried.kind, "initialised");
});

test("the CLI init takes a label and path and reports the old single-path form", async (t) => {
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

  let failure: { status: number; stderr: string } | undefined;
  try {
    execFileSync(process.execPath, [join(PACKAGE_ROOT, "scripts", "init-vault.ts"), join(project, "knowledge")], {
      cwd: project,
      env: { ...process.env, HOME: home },
      encoding: "utf8",
      stdio: "pipe",
    });
  } catch (error) {
    const err = error as { status: number; stderr: string };
    failure = { status: err.status, stderr: String(err.stderr) };
  }
  assert.ok(failure, "old single-path invocation must fail");
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /single-path form is gone/);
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

test("low-level init keeps the documented refusal rendering", async (t) => {
  const dir = await scratch(t);
  await writeFile(join(dir, "notes.md"), "x", "utf8");
  const outcome = await initialiseVault(dir, { templateRoot: TEMPLATE_ROOT });
  assert.equal(outcome.kind, "refused");
  assert.match(describeInit(outcome).lines[0] ?? "", /not empty/);
});
