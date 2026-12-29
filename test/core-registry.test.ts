import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { watch } from "node:fs";
import { mkdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { createWikiCore, startServerCore } from "../core/application/core.ts";
import { parseGlobalConfig, readRegistryDisk } from "../core/bootstrap/registry.ts";
import { canonicalizePath } from "../core/bootstrap/paths.ts";
import { knowledgePath, newKnowledgeId } from "../core/domain/identity.ts";
import { hashTree, knowledgeMarkdown, seedVault } from "./helpers/vault.ts";
import { makeHome, makeMinimalVault, tempDir, writeRegistry } from "./helpers/core.ts";

const HOLDER = resolve(import.meta.dirname, "helpers", "lock-holder.mjs");

async function holdLock(t: TestContext, stateDir: string, key: string): Promise<ReturnType<typeof spawn>> {
  const child = spawn(process.execPath, [HOLDER, stateDir, key], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill("SIGKILL"));
  await new Promise<void>((resolveReady, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("holder did not start")), 10_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes("LOCKED")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`holder exited ${code}`));
    });
  });
  return child;
}

test("global config validates version, server port, labels, unknown fields, duplicates and roots", async (t) => {
  const home = await makeHome(t);
  const file = join(home, ".pi", "pi-wiki.yaml");
  const good = parseGlobalConfig(
    [
      "version: 1",
      "server:",
      "  port: 50000",
      "vaults:",
      "  review-notes:",
      "    path: ~/knowledge/review",
      "  shared:",
      "    path: ./shared",
    ].join("\n"),
    file,
    home,
  );
  assert.equal(good.server.port, 50000);
  assert.equal(good.vaults["review-notes"]?.path, join(home, "knowledge", "review"));
  assert.equal(good.vaults.shared?.path, join(home, ".pi", "shared"));

  const minimal = parseGlobalConfig("version: 1\nvaults: {}\n", file, home);
  assert.equal(minimal.server.port, 43127);
  assert.deepEqual(minimal.vaults, {});

  const envPath = parseGlobalConfig("version: 1\nvaults:\n  env:\n    path: $HOME/should-not-expand\n", file, home);
  assert.ok(envPath.vaults.env?.path.includes("$HOME/should-not-expand"), "no arbitrary env expansion");

  const bad: Array<[string, RegExp]> = [
    ["vaults: {}\n", /version is required/],
    ["version: 2\nvaults: {}\n", /version must be the integer 1/],
    ["version: 1\nvaults: {}\nextra: 1\n", /unknown field "extra"/],
    ["version: 1\nserver: { host: localhost }\nvaults: {}\n", /unknown field "server.host"/],
    ["version: 1\nserver: { port: 0 }\nvaults: {}\n", /server\.port/],
    ["version: 1\nserver: { port: 65536 }\nvaults: {}\n", /server\.port/],
    ["version: 1\nserver: { port: 1.5 }\nvaults: {}\n", /server\.port/],
    ["version: 1\nserver: { port: '43127' }\nvaults: {}\n", /server\.port/],
    ["version: 1\nvaults:\n", /vaults must be a mapping/],
    ["version: 1\nvaults: []\n", /vaults must be a mapping/],
    ["version: 1\nvaults:\n  Bad_Label:\n    path: ./x\n", /label .* is invalid/],
    ["version: 1\nvaults:\n  ok:\n    path: ./x\n    extra: 1\n", /unknown field "vaults\.ok\.extra"/],
    ["version: 1\nvaults:\n  ok:\n    path: 3\n", /path must be a non-empty string/],
    ["version: 1\nversion: 1\nvaults: {}\n", /unique|duplicate|YAML/i],
    ["version: 1\nvaults:\n  ok:\n    path: ./x\n  ok:\n    path: ./y\n", /unique|duplicate|YAML/i],
  ];
  for (const [text, pattern] of bad) {
    assert.throws(() => parseGlobalConfig(text, file, home), pattern, text);
  }
});

test("registry rejects duplicate and nested real vault roots", async (t) => {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-registry-roots-");
  const a = await makeMinimalVault(t, base, "a");
  const nested = join(a, "inner");
  await mkdir(nested, { recursive: true });
  const alias = join(base, "alias");
  await symlink(a, alias);
  await writeRegistry(home, { a, nested });
  const nestedRead = await readRegistryDisk(join(home, ".pi", "pi-wiki.yaml"), home);
  assert.equal(nestedRead.status, "invalid");
  if (nestedRead.status === "invalid") assert.match(nestedRead.error.message, /nested/);

  await writeRegistry(home, { a, alias });
  const duplicateRead = await readRegistryDisk(join(home, ".pi", "pi-wiki.yaml"), home);
  assert.equal(duplicateRead.status, "invalid");
  if (duplicateRead.status === "invalid") assert.match(duplicateRead.error.message, /same real path/);
});

test("a same-mtime, same-length fast config replacement is still detected", async (t) => {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-registry-mtime-");
  const vaultA = await makeMinimalVault(t, base, "a1");
  const vaultB = await makeMinimalVault(t, base, "b1");
  const file = join(home, ".pi", "pi-wiki.yaml");
  const first = `version: 1\nvaults:\n  aaa:\n    path: ${JSON.stringify(vaultA)}\n`;
  const second = `version: 1\nvaults:\n  bbb:\n    path: ${JSON.stringify(vaultB)}\n`;
  assert.equal(Buffer.byteLength(first), Buffer.byteLength(second));
  await mkdir(join(home, ".pi"), { recursive: true });
  await writeFile(file, first, "utf8");
  const fixed = new Date(1_700_000_000_000);
  await utimes(file, fixed, fixed);
  const core = createWikiCore({ home });
  t.after(() => core.close());
  const before = await core.listLibraries();
  assert.deepEqual(before.libraries.map((item) => item.label), ["aaa"]);

  await writeFile(file, second, "utf8");
  await utimes(file, fixed, fixed);
  const after = await core.listLibraries();
  assert.deepEqual(after.libraries.map((item) => item.label), ["bbb"], "mtime and length are not trusted");
  assert.ok(after.notices.every((line) => !line.includes("INVALID_CONFIG")));
});

test("an invalid reload keeps the last valid snapshot and reports it; init refuses to overwrite the bad file", async (t) => {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-registry-invalid-");
  const vault = await makeMinimalVault(t, base, "vault");
  const registry = await writeRegistry(home, { good: vault });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  assert.deepEqual((await core.listLibraries()).libraries.map((item) => item.label), ["good"]);

  const broken = "version: 1\nvaults: [\n";
  await writeFile(registry, broken, "utf8");
  const listing = await core.listLibraries();
  assert.deepEqual(listing.libraries.map((item) => item.label), ["good"], "last valid snapshot survives");
  assert.ok(listing.notices.some((line) => /INVALID_CONFIG/.test(line) && /keeping the last valid snapshot/.test(line)));

  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  await assert.rejects(
    core.init({ vault_label: "fresh", vault_path: "knowledge", project: { root: project } }),
    /INVALID_CONFIG|invalid YAML/,
  );
  assert.equal(await readFile(registry, "utf8"), broken, "invalid disk file must not be replaced from the old snapshot");
});

test("non-server reads require a global config until init creates one", async (t) => {
  const home = await makeHome(t);
  const core = createWikiCore({ home });
  t.after(() => core.close());
  await assert.rejects(core.listLibraries(), /INVALID_CONFIG|missing/);
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const result = await core.init({ vault_label: "first", vault_path: "knowledge", project: { root: project } });
  assert.equal(result.registry_status, "created");
  assert.deepEqual((await core.listLibraries()).libraries.map((item) => item.label), ["first"]);
});

test("concurrent server starts create one empty registry and preserve subsequent edits", async t => {
  const home = await makeHome(t);
  const file = join(home, ".pi", "pi-wiki.yaml");
  const servers = await Promise.all([startServerCore(home), startServerCore(home)]);
  for (const { core, port } of servers) {
    t.after(() => core.close());
    assert.equal(port, 43127);
    assert.deepEqual((await core.listLibraries()).libraries, []);
  }
  assert.equal(await readFile(file, "utf8"), "version: 1\nvaults: {}\n");

  const custom = "# keep me\nversion: 1\nserver: { port: 42000 }\nvaults: {}\n";
  await writeFile(file, custom);
  const restarted = await startServerCore(home);
  t.after(() => restarted.core.close());
  assert.equal(restarted.port, 42000);
  assert.equal(await readFile(file, "utf8"), custom);
});

test("server startup refuses to create the registry through a linked .pi directory", async t => {
  const home = await makeHome(t);
  const outside = await makeHome(t);
  await symlink(outside, join(home, ".pi"));
  await assert.rejects(startServerCore(home), /symbolic link/);
  await assert.rejects(readFile(join(outside, "pi-wiki.yaml")), { code: "ENOENT" });
});

test("the first request can fall back to the registry validated at server startup", async t => {
  const home = await makeHome(t);
  const root = await makeMinimalVault(t, home, "vault");
  const file = await writeRegistry(home, { v: root }, 43210);
  const { core, port } = await startServerCore(home);
  t.after(() => core.close());
  assert.equal(port, 43210);
  await writeFile(file, "vaults: [");
  const result = await core.listLibraries();
  assert.deepEqual(result.libraries.map(v => v.label), ["v"]);
  assert.match(result.notices.join(" "), /INVALID_CONFIG/);
});

test("a temporary port leaves YAML intact and only reports later configuration changes", async t => {
  const home = await makeHome(t);
  const file = await writeRegistry(home, {}, 43127);
  const original = await readFile(file, "utf8");
  const { core, port } = await startServerCore(home, 43210);
  t.after(() => core.close());
  assert.equal(port, 43210);
  assert.equal(await readFile(file, "utf8"), original);
  assert.deepEqual((await core.listLibraries()).notices, []);
  await writeRegistry(home, {}, 43128);
  assert.match((await core.listLibraries()).notices.join(" "), /changed to 43128.*listening on 43210/);
  await writeRegistry(home, {}, 43210);
  assert.deepEqual((await core.listLibraries()).notices, []);
});

test("a port change produces a restart notice instead of rebinding", async (t) => {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-port-");
  const vault = await makeMinimalVault(t, base, "vault");
  await writeRegistry(home, { v: vault }, 43127);
  const core = createWikiCore({ home, activePort: 43127 });
  t.after(() => core.close());
  assert.ok((await core.listLibraries()).notices.every((line) => !line.includes("restart")));
  await writeRegistry(home, { v: vault }, 43128);
  const notices = (await core.listLibraries()).notices;
  assert.ok(notices.some((line) => /server\.port changed to 43128/.test(line) && /Restart/.test(line)));
});

test("vault config content changes invalidate cached read containers", async (t) => {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-cache-");
  const vault = await makeMinimalVault(t, base, "vault");
  const first = newKnowledgeId();
  const second = newKnowledgeId();
  await seedVault(vault, [
    { path: knowledgePath("concept", first, "narwhal one"), content: knowledgeMarkdown({ id: first, title: "Narwhal One", type: "concept", sourceRefs: [], body: "Narwhal one." }) },
    { path: knowledgePath("concept", second, "narwhal two"), content: knowledgeMarkdown({ id: second, title: "Narwhal Two", type: "concept", sourceRefs: [], body: "Narwhal two." }) },
  ]);
  await writeRegistry(home, { v: vault });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  const firstResult = await core.search({ vault_label: "v", query: "Narwhal" });
  assert.equal(firstResult.hits.length, 2);
  const configFile = join(vault, ".wiki", "config.yaml");
  await writeFile(configFile, "schema:\n  version: 1\nretrieval:\n  fused_top_k: 1\n", "utf8");
  const narrowed = await core.search({ vault_label: "v", query: "Narwhal" });
  assert.equal(narrowed.hits.length, 1);
  await writeFile(configFile, "schema:\n  version: 1\nretrieval:\n  fused_top_k: 5\n", "utf8");
  const widened = await core.search({ vault_label: "v", query: "Narwhal" });
  assert.equal(widened.hits.length, 2);
});

test("remapping a label makes the old cache unusable and does not write the old path", async (t) => {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-remap-");
  const rootA = await makeMinimalVault(t, base, "a");
  const rootB = await makeMinimalVault(t, base, "b");
  const id = newKnowledgeId();
  await seedVault(rootA, [
    { path: knowledgePath("concept", id, "narwhal"), content: knowledgeMarkdown({ id, title: "Narwhal A", type: "concept", sourceRefs: [], body: "Old path." }) },
  ]);
  await seedVault(rootB, [
    { path: knowledgePath("concept", id, "narwhal"), content: knowledgeMarkdown({ id, title: "Narwhal B", type: "concept", sourceRefs: [], body: "New path." }) },
  ]);
  await writeRegistry(home, { v: rootA });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  assert.match((await core.read({ vault_label: "v", id })).entity.body, /Old path/);
  const beforeA = await hashTree(rootA);

  await writeRegistry(home, { v: rootB });
  assert.match((await core.read({ vault_label: "v", id })).entity.body, /New path/);
  const beforeB = await hashTree(rootB);
  await core.index({ vault_label: "v", action: "sync" });
  assert.deepEqual(await hashTree(rootA), beforeA, "old mapping path is byte-identical");
  assert.notDeepEqual(await hashTree(rootB), beforeB, "write went to the new mapping");
});

test("a label remapped while waiting for the lock is refused after re-reading config", async (t) => {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-remap-lock-");
  const rootA = await makeMinimalVault(t, base, "a");
  const rootB = await makeMinimalVault(t, base, "b");
  await writeRegistry(home, { v: rootA });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  const canonicalA = await canonicalizePath(rootA);
  const stateDir = join(home, ".pi", "pi-wiki");
  const holder = await holdLock(t, stateDir, canonicalA);
  const beforeA = await hashTree(rootA);

  const locks = watch(join(stateDir, "locks"));
  t.after(() => locks.close());
  const attempt = once(locks, "change", { signal: AbortSignal.timeout(5000) });
  const pending = assert.rejects(core.index({ vault_label: "v", action: "sync" }), {
    code: "CONFLICT",
    message: /remapped while waiting/,
  });
  await attempt;
  await writeRegistry(home, { v: rootB });
  holder.kill("SIGKILL");
  await new Promise<void>((resolveExit) => holder.once("exit", () => resolveExit()));
  await pending;
  assert.deepEqual(await hashTree(rootA), beforeA);
  const disk = await readRegistryDisk(join(home, ".pi", "pi-wiki.yaml"), home);
  assert.equal(disk.status, "ok");
  assert.equal(disk.snapshot.canonical.v, await canonicalizePath(rootB));
});
