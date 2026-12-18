import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { makeHome, makeMinimalVault, tempDir, writeRegistry } from "./helpers/core.ts";

const PACKAGE_ROOT = resolve(import.meta.dirname, "..");
const SCRIPT = join(PACKAGE_ROOT, "scripts", "migrate-config.ts");

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function run(args: string[], home: string, cwd: string) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    env: { ...process.env, HOME: home },
    encoding: "utf8",
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

test("migration report resolves old relative paths and never modifies source files", async (t) => {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-migrate-");
  const project = join(base, "project");
  await mkdir(join(project, ".pi"), { recursive: true });
  const relVault = await makeMinimalVault(t, join(project, ".pi"), "notes");
  const existing = await makeMinimalVault(t, base, "shared");
  const other = await makeMinimalVault(t, base, "other");
  await writeRegistry(home, { shared: existing, taken: other });
  const oldText = JSON.stringify({
    libraries: [
      { path: "notes", label: "notes" },
      { path: other, label: "shared" },
      { path: existing, label: "taken" },
      { path: "notes", label: "Bad Label" },
    ],
  }, null, 2);
  const oldFile = join(project, ".pi", "pi-wiki.json");
  await writeFile(oldFile, oldText, "utf8");
  const registryFile = join(home, ".pi", "pi-wiki.yaml");
  const registryBefore = await readFile(registryFile, "utf8");

  const result = run([project], home, project);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Migration report/);
  assert.match(result.stdout, /source format: legacy "libraries" \(4 entries\)/);
  assert.match(result.stdout, new RegExp(relVault.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(result.stdout, /candidate for linked-vaults only/);
  assert.match(result.stdout, /incompatible label "Bad Label"/);
  assert.match(result.stdout, /already maps to/);
  assert.match(result.stdout, /already registered as "taken"/);
  assert.match(result.stdout, /No file was modified/);
  assert.equal(await readFile(oldFile, "utf8"), oldText);
  assert.equal(await readFile(registryFile, "utf8"), registryBefore);

  const draftDir = join(base, "drafts");
  const drafted = run([project, "--draft", draftDir], home, project);
  assert.equal(drafted.status, 0, drafted.stderr);
  assert.equal(existsSync(join(draftDir, "pi-wiki.draft.json")), true);
  assert.equal(existsSync(join(draftDir, "pi-wiki.registry-draft.yaml")), true);
  assert.equal(await readFile(oldFile, "utf8"), oldText);
  assert.equal(await readFile(registryFile, "utf8"), registryBefore);
  const draft = JSON.parse(await readFile(join(draftDir, "pi-wiki.draft.json"), "utf8"));
  assert.deepEqual(draft, { "managed-vaults": [], "linked-vaults": ["notes"] });
});

test("migration report leaves an already-new project config alone", async (t) => {
  const home = await makeHome(t);
  const project = await tempDir(t, "pi-wiki-migrate-new-");
  await mkdir(join(project, ".pi"), { recursive: true });
  const text = '{"managed-vaults": [], "linked-vaults": []}\n';
  await writeFile(join(project, ".pi", "pi-wiki.json"), text, "utf8");
  const result = run([project], home, project);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /already uses managed-vaults\/linked-vaults/);
  assert.equal(await readFile(join(project, ".pi", "pi-wiki.json"), "utf8"), text);
  assert.equal(sha256(result.stdout).length, 64);
});
