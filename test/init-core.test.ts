import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createWikiCore } from "../core/application/core.ts";
import { runInit } from "../core/application/vault-init.ts";
import { runtimeStateDir } from "../core/bootstrap/paths.ts";
import { readRegistryDisk } from "../core/bootstrap/registry.ts";
import { isInitialisedVault } from "../core/domain/vault-layout.ts";
import { hashTree } from "./helpers/vault.ts";
import {
  makeHome,
  makeMinimalVault,
  readProject,
  tempDir,
  writeProjectConfig,
  writeRegistry,
} from "./helpers/core.ts";

const PACKAGE_ROOT = resolve(import.meta.dirname, "..");
const CRASH = resolve(import.meta.dirname, "helpers", "init-crash.mjs");

function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

async function treeHashes(root: string): Promise<Record<string, string>> {
  const entries = await hashTree(root);
  return Object.fromEntries(entries.map((entry) => [entry.path, entry.sha256]));
}

test("the task example results in the documented YAML and project JSON while preserving shared", async (t) => {
  const home = await makeHome(t);
  const project = join(home, "review");
  await mkdir(project, { recursive: true });
  const shared = await makeMinimalVault(t, join(home, "knowledge"), "shared");
  await writeRegistry(home, { shared }, 43127);
  await writeProjectConfig(project, { managed: [], linked: ["shared"] });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  const result = await core.init({
    vault_label: "review-notes",
    vault_path: join(project, "knowledge"),
    project: { root: project },
  });
  assert.equal(result.vault_label, "review-notes");
  assert.equal(result.vault_status, "created");
  assert.equal(result.registry_status, "updated");
  assert.equal(result.project_status, "updated");
  assert.equal(result.verified, true);

  const yaml = await readFile(join(home, ".pi", "pi-wiki.yaml"), "utf8");
  assert.match(yaml, /version: 1/);
  assert.match(yaml, /port: 43127/);
  assert.match(yaml, /review-notes/);
  assert.match(yaml, new RegExp(shared.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const projectJson = JSON.parse(await readFile(join(project, ".pi", "pi-wiki.json"), "utf8"));
  assert.deepEqual(projectJson, { "managed-vaults": ["review-notes"], "linked-vaults": ["shared"] });
  assert.equal(JSON.stringify(projectJson).includes("path"), false, "project config never stores paths");
  assert.equal(isInitialisedVault(join(project, "knowledge")), true);

  // Usable immediately, without restarting Core.
  const listing = await core.listLibraries({ project: { root: project } });
  assert.deepEqual(listing.libraries.map((item) => [item.label, item.access]), [
    ["review-notes", "managed"],
    ["shared", "linked"],
  ]);
});

test("replaying init is idempotent and never rewrites notes or configs", async (t) => {
  const home = await makeHome(t);
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  const first = await core.init({ vault_label: "notes", vault_path: "knowledge", project: { root: project } });
  const root = first.vault_root;
  const noteFile = join(root, "wiki", "concepts", "keep.md");
  await writeFile(noteFile, "# Keep me\n", "utf8");
  const before = await treeHashes(root);
  const registryBefore = await readFile(join(home, ".pi", "pi-wiki.yaml"), "utf8");
  const projectBefore = await readFile(join(project, ".pi", "pi-wiki.json"), "utf8");
  const noteStat = await stat(noteFile);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));

  const second = await core.init({ vault_label: "notes", vault_path: "knowledge", project: { root: project } });
  assert.equal(second.vault_status, "already-initialised");
  assert.equal(second.registry_status, "unchanged");
  assert.equal(second.project_status, "unchanged");
  assert.deepEqual(await treeHashes(root), before);
  assert.equal(await readFile(join(home, ".pi", "pi-wiki.yaml"), "utf8"), registryBefore);
  assert.equal(await readFile(join(project, ".pi", "pi-wiki.json"), "utf8"), projectBefore);
  assert.equal((await stat(noteFile)).mtimeMs, noteStat.mtimeMs);
});

test("a valid vault with a missing registration is repaired without recopying", async (t) => {
  const home = await makeHome(t);
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  const init = await core.init({ vault_label: "notes", vault_path: "knowledge", project: { root: project } });
  const root = init.vault_root;
  await writeFile(join(root, "wiki", "concepts", "note.md"), "# Existing note\n", "utf8");

  // Remove registry entry only.
  await writeRegistry(home, {});
  const repairedRegistry = await core.init({ vault_label: "notes", vault_path: "knowledge", project: { root: project } });
  assert.equal(repairedRegistry.vault_status, "already-initialised");
  assert.equal(repairedRegistry.registry_status, "updated");
  assert.equal(repairedRegistry.project_status, "unchanged");
  assert.equal(await readFile(join(root, "wiki", "concepts", "note.md"), "utf8"), "# Existing note\n");

  // Remove project managed entry only.
  await writeProjectConfig(project, { managed: [], linked: [] });
  const repairedProject = await core.init({ vault_label: "notes", vault_path: "knowledge", project: { root: project } });
  assert.equal(repairedProject.vault_status, "already-initialised");
  assert.equal(repairedProject.registry_status, "unchanged");
  assert.equal(repairedProject.project_status, "updated");
  const projectRead = await readProject(project);
  assert.equal(projectRead.status, "ok");
  if (projectRead.status === "ok") assert.deepEqual(projectRead.config.managed, ["notes"]);
});

test("conflicts refuse before writing and leave protected files byte-identical", async (t) => {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-conflict-");
  const existing = await makeMinimalVault(t, base, "existing");
  await writeRegistry(home, { existing }, 43127);
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeProjectConfig(project, { managed: [], linked: ["existing"] });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  const beforeHome = await treeHashes(home);

  const cases: Array<{ label: string; path: string; pattern: RegExp }> = [
    { label: "existing", path: join(base, "other"), pattern: /already maps to/ },
    { label: "alias", path: existing, pattern: /already registered as "existing"|same real path/ },
    { label: "nested", path: join(existing, "inner"), pattern: /nested/ },
    { label: "parent", path: base, pattern: /nested|not empty/ },
    { label: "existing", path: existing, pattern: /linked|promote/ },
  ];
  for (const item of cases) {
    await assert.rejects(
      core.init({ vault_label: item.label, vault_path: item.path, project: { root: project } }),
      item.pattern,
      `${item.label} -> ${item.path}`,
    );
  }
  const occupied = join(base, "occupied");
  await mkdir(occupied, { recursive: true });
  await writeFile(join(occupied, "notes.md"), "# not a vault\n", "utf8");
  const occupiedBefore = await treeHashes(occupied);
  await assert.rejects(
    core.init({ vault_label: "busy", vault_path: occupied, project: { root: project } }),
    /not empty|blocking entries/,
  );
  assert.deepEqual(await treeHashes(occupied), occupiedBefore);

  const outside = await makeMinimalVault(t, base, "outside");
  const link = join(base, "symlink-target");
  await symlink(outside, link);
  const outsideBefore = await treeHashes(outside);
  await assert.rejects(
    core.init({ vault_label: "linked-path", vault_path: link, project: { root: project } }),
    /symbolic link/,
  );
  assert.deepEqual(await treeHashes(outside), outsideBefore);

  assert.equal(sha256(JSON.stringify(await treeHashes(home))), sha256(JSON.stringify(beforeHome)));
});

test("invalid registry or project config is rejected without overwriting invalid bytes", async (t) => {
  const home = await makeHome(t);
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await mkdir(join(home, ".pi"), { recursive: true });
  const badRegistry = "version: 1\nvaults: [\n";
  await writeFile(join(home, ".pi", "pi-wiki.yaml"), badRegistry, "utf8");
  const core = createWikiCore({ home });
  t.after(() => core.close());
  await assert.rejects(
    core.init({ vault_label: "notes", vault_path: "knowledge", project: { root: project } }),
    /INVALID_CONFIG|invalid YAML/,
  );
  assert.equal(await readFile(join(home, ".pi", "pi-wiki.yaml"), "utf8"), badRegistry);
  assert.equal(existsSync(join(project, ".pi", "pi-wiki.json")), false);
  assert.equal(existsSync(join(project, "knowledge")), false);

  // Valid registry but invalid project config.
  await writeRegistry(home, {});
  await mkdir(join(project, ".pi"), { recursive: true });
  const badProject = '{"managed-vaults": "notes"}';
  await writeFile(join(project, ".pi", "pi-wiki.json"), badProject, "utf8");
  await assert.rejects(
    core.init({ vault_label: "notes", vault_path: "knowledge", project: { root: project } }),
    /must be an array/,
  );
  assert.equal(await readFile(join(project, ".pi", "pi-wiki.json"), "utf8"), badProject);
  assert.equal(existsSync(join(project, "knowledge")), false);
});

test("init with no project context updates vault and registry but writes no project file", async (t) => {
  const home = await makeHome(t);
  await writeRegistry(home, {});
  const cwd = join(home, "unrelated-cwd");
  await mkdir(cwd, { recursive: true });
  const target = join(home, "standalone-vault");
  const core = createWikiCore({ home });
  t.after(() => core.close());
  const result = await core.init({ vault_label: "standalone", vault_path: target });
  assert.equal(result.project_path, null);
  assert.equal(result.project_status, "no-project-context");
  assert.ok(result.notices.some((line) => /no project context/.test(line)));
  const replay = await core.init({ vault_label: "standalone", vault_path: target });
  assert.deepEqual(result.notices, replay.notices);
  assert.equal(isInitialisedVault(target), true);
  assert.equal(existsSync(join(cwd, ".pi")), false);
  assert.equal(existsSync(join(process.cwd(), ".pi", "pi-wiki.json")) && resolve(process.cwd()) !== resolve(home), false);
  const disk = await readRegistryDisk(join(home, ".pi", "pi-wiki.yaml"), home);
  assert.equal(disk.status, "ok");
  if (disk.status === "ok") assert.equal(disk.snapshot.canonical.standalone, await import("../core/bootstrap/paths.ts").then((m) => m.canonicalizePath(target)));
});

test("relative init paths need a project context; ~/ and absolute paths work", async (t) => {
  const home = await makeHome(t);
  await writeRegistry(home, {});
  const core = createWikiCore({ home });
  t.after(() => core.close());
  await assert.rejects(core.init({ vault_label: "rel", vault_path: "knowledge" }), /must be absolute/);
  const tilde = await core.init({ vault_label: "home-vault", vault_path: "~/home-vault" });
  assert.equal(tilde.vault_root, join(home, "home-vault"));
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const relative = await core.init({ vault_label: "proj-vault", vault_path: "notes", project: { root: project } });
  assert.equal(relative.vault_root, join(project, "notes"));
});

test("in-process failure at each step rolls back all changes and retry succeeds", async (t) => {
  for (const step of ["vault", "registry", "project", "verify"] as const) {
    const home = await makeHome(t);
    const project = join(home, "project");
    await mkdir(project, { recursive: true });
    await writeRegistry(home, { shared: await makeMinimalVault(t, join(home, "kv"), "shared") });
    await writeProjectConfig(project, { managed: [], linked: ["shared"] });
    const registryBefore = await readFile(join(home, ".pi", "pi-wiki.yaml"), "utf8");
    const projectBefore = await readFile(join(project, ".pi", "pi-wiki.json"), "utf8");
    await assert.rejects(
      runInit(
        {
          vault_label: "notes",
          vault_path: "knowledge",
          project: { root: project },
          testHooks: {
            afterStep: (current) => {
              if (current === step) throw new Error(`injected failure at ${step}`);
            },
          },
        },
        { home },
      ),
      (error: Error) => error.message.includes("rolled back") && /safe to retry/.test((error as Error & { details?: string }).details ?? ""),
      `step ${step}`,
    );
    assert.equal(await readFile(join(home, ".pi", "pi-wiki.yaml"), "utf8"), registryBefore, `registry untouched after ${step}`);
    assert.equal(await readFile(join(project, ".pi", "pi-wiki.json"), "utf8"), projectBefore, `project untouched after ${step}`);
    assert.equal(existsSync(join(project, "knowledge")), false, `target removed after ${step}`);

    const retry = await runInit({ vault_label: "notes", vault_path: "knowledge", project: { root: project } }, { home });
    assert.equal(retry.verified, true, `retry succeeds after ${step}`);
    assert.equal(isInitialisedVault(join(project, "knowledge")), true);
  }
});

for (const point of ["template", "registry", "project"] as const) {
  test(`Core recovers a crash immediately after the ${point} rename`, async (t) => {
    const home = await makeHome(t);
    const project = join(home, "project");
    const path = join(project, "knowledge");
    await mkdir(join(path, ".git"), { recursive: true });
    const registry = await writeRegistry(home, {});
    const projectFile = await writeProjectConfig(project, {});
    const exitOnRename = { template: join(path, ".wiki"), registry, project: projectFile }[point];
    const child = spawnSync(process.execPath, [CRASH, JSON.stringify({
      home, project, path, label: "notes", exitOnRename,
    })], { encoding: "utf8" });
    assert.equal(child.status, 99, child.stderr);

    const core = createWikiCore({ home });
    t.after(() => core.close());
    const result = await core.init({ vault_label: "notes", vault_path: path, project: { root: project } });
    assert.equal(result.vault_status, point === "project" ? "already-initialised" : "created");
    assert.equal(result.verified, true);
    assert.ok(existsSync(join(path, ".git")));
    assert.deepEqual(await readdir(join(runtimeStateDir(home), "init")), []);
    assert.deepEqual((await core.listLibraries({ project: { root: project } })).libraries.map(item => item.label), ["notes"]);
  });
}

test("process exit between writes is reconciled by the next init", async (t) => {
  for (const exitAfter of ["vault", "registry", "project", "verify"] as const) {
    const home = await makeHome(t);
    const project = join(home, "project");
    await mkdir(project, { recursive: true });
    await writeRegistry(home, {});
    const child = spawnSync(
      process.execPath,
      [CRASH, JSON.stringify({
        home,
        label: "notes",
        path: "knowledge",
        project,
        exitAfter,
      })],
      { encoding: "utf8" },
    );
    assert.equal(child.status, 99, `child exit after ${exitAfter}: ${child.stderr}`);
    const journalDir = join(home, ".pi", "pi-wiki", "init");
    assert.equal(existsSync(journalDir), true);

    const core = createWikiCore({ home });
    t.after(() => core.close());
    const result = await core.init({ vault_label: "notes", vault_path: "knowledge", project: { root: project } });
    assert.equal(result.verified, true, `recovered after exit at ${exitAfter}`);
    assert.equal(isInitialisedVault(join(project, "knowledge")), true);
    const projectRead = await readProject(project);
    assert.equal(projectRead.status, "ok");
    if (projectRead.status === "ok") assert.deepEqual(projectRead.config.managed, ["notes"]);
    const disk = await readRegistryDisk(join(home, ".pi", "pi-wiki.yaml"), home);
    assert.equal(disk.status, "ok");
    if (disk.status === "ok") assert.equal(disk.snapshot.canonical.notes, await import("../core/bootstrap/paths.ts").then((m) => m.canonicalizePath(join(project, "knowledge"))));
  }
});

test("a project edit before replacement survives both immediate rollback and recovery", async (t) => {
  const home = await makeHome(t);
  const project = join(home, "project");
  const projectFile = await writeProjectConfig(project, {});
  const registry = await writeRegistry(home, {});
  const input = { vault_label: "notes", vault_path: "knowledge", project: { root: project } };
  const edit = '{"managed-vaults": []}\n';
  await assert.rejects(runInit({
    ...input,
    testHooks: {
      async afterStep(step) {
        if (step === "registry") await writeFile(projectFile, edit);
      },
    },
  }, { home }), { code: "CONFLICT" });
  const registryAfter = await readFile(registry, "utf8");
  assert.match(registryAfter, /notes/);
  const core = createWikiCore({ home });
  t.after(() => core.close());
  await assert.rejects(core.init(input), { code: "CONFLICT" });
  assert.equal(await readFile(projectFile, "utf8"), edit);
  assert.equal(await readFile(registry, "utf8"), registryAfter);
  assert.equal(isInitialisedVault(join(project, "knowledge")), true);
  assert.equal((await readdir(join(runtimeStateDir(home), "init"))).length, 1);
});

test("an interrupted init that cannot be safely rolled back reports the journal and retry step", async (t) => {
  const home = await makeHome(t);
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeRegistry(home, {});
  await assert.rejects(
    runInit(
      {
        vault_label: "notes",
        vault_path: "knowledge",
        project: { root: project },
        testHooks: {
          afterStep: async (step) => {
            if (step === "registry") {
              // Simulate an external edit to a file this attempt created.
              await writeFile(join(project, "knowledge", "index.md"), "# externally changed\n", "utf8");
              throw new Error("injected after external edit");
            }
          },
        },
      },
      { home },
    ),
    (error: Error & { details?: string }) =>
      /could not be fully rolled back/.test(error.message) && /journal kept at/.test(error.details ?? ""),
  );
  assert.equal(existsSync(join(home, ".pi", "pi-wiki", "init")), true);
  const journalDir = join(runtimeStateDir(home), "init");
  const journalFiles = await readdir(journalDir);
  assert.equal(journalFiles.length, 1);
  const registry = await readRegistryDisk(join(home, ".pi", "pi-wiki.yaml"), home);
  assert.equal(registry.status, "ok");
  assert.equal(registry.snapshot.canonical.notes, join(project, "knowledge"));
  const core = createWikiCore({ home });
  t.after(() => core.close());
  await assert.rejects(core.init({ vault_label: "notes", vault_path: "knowledge", project: { root: project } }),
    { code: "CONFLICT" });
  assert.deepEqual(await readdir(journalDir), journalFiles);
  assert.equal(await readFile(join(project, "knowledge", "index.md"), "utf8"), "# externally changed\n");
});

test("two CLI processes registering different labels to one project lose no update", async (t) => {
  const home = await makeHome(t);
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeRegistry(home, {});
  const script = join(PACKAGE_ROOT, "scripts", "init-vault.ts");
  const runCli = (label: string, path: string) =>
    new Promise<{ status: number | null; stderr: string }>((resolveRun) => {
      const child = spawn(process.execPath, [script, label, path], {
        cwd: project,
        env: { ...process.env, HOME: home },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on("exit", (status) => resolveRun({ status, stderr }));
    });
  const [one, two] = await Promise.all([runCli("alpha", "alpha-vault"), runCli("beta", "beta-vault")]);
  assert.equal(one.status, 0, one.stderr);
  assert.equal(two.status, 0, two.stderr);
  const disk = await readRegistryDisk(join(home, ".pi", "pi-wiki.yaml"), home);
  assert.equal(disk.status, "ok");
  if (disk.status === "ok") assert.deepEqual(Object.keys(disk.snapshot.config.vaults).sort(), ["alpha", "beta"]);
  const projectRead = await readProject(project);
  assert.equal(projectRead.status, "ok");
  if (projectRead.status === "ok") assert.deepEqual([...projectRead.config.managed].sort(), ["alpha", "beta"]);
  assert.equal(projectRead.status === "ok" ? projectRead.config.managed.length : 0, 2);
});

test("two CLI processes racing the same label with different paths keep one consistent registration", async (t) => {
  const home = await makeHome(t);
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await writeRegistry(home, {});
  const script = join(PACKAGE_ROOT, "scripts", "init-vault.ts");
  const runCli = (path: string) =>
    new Promise<{ status: number | null; stderr: string }>((resolveRun) => {
      const child = spawn(process.execPath, [script, "same", path], {
        cwd: project,
        env: { ...process.env, HOME: home },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on("exit", (status) => resolveRun({ status, stderr }));
    });
  const [one, two] = await Promise.all([runCli("first"), runCli("second")]);
  const statuses = [one.status, two.status].sort();
  assert.deepEqual(statuses, [0, 1], `${one.stderr}\n${two.stderr}`);
  const disk = await readRegistryDisk(join(home, ".pi", "pi-wiki.yaml"), home);
  assert.equal(disk.status, "ok");
  const canonical = disk.snapshot.canonical.same!;
  const winner = canonical.endsWith("first") ? "first" : canonical.endsWith("second") ? "second" : null;
  assert.ok(winner, canonical);
  const loser = winner === "first" ? "second" : "first";
  assert.equal(isInitialisedVault(join(project, winner)), true);
  assert.equal(existsSync(join(project, loser)), false, "the losing attempt wrote no target");
  const projectRead = await readProject(project);
  assert.equal(projectRead.status, "ok");
  if (projectRead.status === "ok") assert.deepEqual(projectRead.config.managed, ["same"]);
});

test("a damaged init journal blocks new writes and is retained", async (t) => {
  const home = await makeHome(t);
  const dir = join(runtimeStateDir(home), "init");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "interrupted.json");
  const target = join(home, "vault");
  for (const data of ["{", "{}"]) {
    await writeFile(file, data);
    await assert.rejects(runInit({ vault_label: "fresh", vault_path: target }, { home }), {
      code: "CONFLICT", message: /interrupted\.json/,
    });
    assert.equal(await readFile(file, "utf8"), data);
    assert.equal(existsSync(target), false);
  }
});
