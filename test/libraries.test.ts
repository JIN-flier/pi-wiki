/**
 * Which libraries a project answers from.
 *
 * `<config-dir>/pi-wiki.json` is the whole contract, and it is external input:
 * it can be missing, unparsable, wrong-shaped, point at a path that moved, at a
 * directory that is not a vault, or at a vault this build cannot read. Every one
 * of those has to name itself in an issue and leave the question answerable.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { initialiseVault } from "../core/application/init-service.ts";
import { TEMPLATE_ROOT } from "../core/bootstrap/config.ts";
import { ServiceCache } from "../core/bootstrap/create-services.ts";
import { LIBRARIES_FILE, resolveLibraries } from "../core/bootstrap/libraries.ts";
import { knowledgePath, newKnowledgeId } from "../core/domain/identity.ts";
import { knowledgeMarkdown, seedVault } from "./helpers/vault.ts";

async function scratch(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pi-wiki-libs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** An initialised vault at `path`, so it carries `.wiki/config.yaml`. */
async function vaultAt(path: string): Promise<string> {
  const outcome = await initialiseVault(path, { templateRoot: TEMPLATE_ROOT });
  assert.ok(outcome.kind === "initialised" || outcome.kind === "already-initialised");
  return path;
}

async function writeConfig(root: string, payload: unknown): Promise<string> {
  const dir = join(root, ".pi");
  await mkdir(dir, { recursive: true });
  const path = join(dir, LIBRARIES_FILE);
  await writeFile(path, typeof payload === "string" ? payload : JSON.stringify(payload), "utf8");
  return path;
}

const resolve = (cwd: string, trusted = true) =>
  resolveLibraries(cwd, { configDirName: ".pi", trusted });

test("a project with no config file answers from its own vault only", async (t) => {
  const root = await scratch(t);
  await vaultAt(root);

  const set = await resolve(root);

  assert.deepEqual(set.local, {
    id: "local",
    label: basename(root),
    root,
    origin: "local",
  });
  assert.deepEqual(set.linked, []);
  assert.deepEqual(set.issues, []);
});

test("a relative path resolves against the config directory, and the label defaults to the folder name", async (t) => {
  const root = await scratch(t);
  await vaultAt(root);
  const relativeVault = await vaultAt(join(root, ".pi", "libs", "alpha"));
  const elsewhere = await scratch(t);
  const absoluteVault = await vaultAt(join(elsewhere, "beta"));
  await writeConfig(root, {
    libraries: [
      { path: "libs/alpha" },
      { path: absoluteVault },
      { path: "libs/alpha", label: "  twin  ", unknown_key: "ignored" },
    ],
  });

  const set = await resolve(root);

  assert.deepEqual(
    set.linked.map((library) => [library.id, library.label, library.root, library.origin]),
    [
      ["alpha", "alpha", relativeVault, "linked"],
      ["beta", "beta", absoluteVault, "linked"],
      ["twin", "twin", relativeVault, "linked"],
    ],
  );
  assert.deepEqual(set.issues, []);
});

test("a path that is not a directory is reported and skipped", async (t) => {
  const root = await scratch(t);
  await vaultAt(root);
  const configPath = await writeConfig(root, { libraries: [{ path: "gone" }] });

  const set = await resolve(root);

  assert.deepEqual(set.linked, []);
  assert.deepEqual(
    set.issues.map((issue) => issue.code),
    ["PATH_MISSING"],
  );
  assert.equal(set.issues[0]?.root, join(root, ".pi", "gone"));
  assert.ok(set.issues[0]?.root !== configPath);
  assert.ok(set.local, "the local vault still resolves");
});

test("a directory without a vault in it is reported and skipped", async (t) => {
  const root = await scratch(t);
  await vaultAt(root);
  await mkdir(join(root, ".pi", "notes"), { recursive: true });
  await writeConfig(root, { libraries: [{ path: "notes" }] });

  const set = await resolve(root);

  assert.deepEqual(set.linked, []);
  assert.deepEqual(
    set.issues.map((issue) => issue.code),
    ["NOT_A_VAULT"],
  );
  assert.ok(set.local);
});

test("a vault from another schema is reported and skipped", async (t) => {
  const root = await scratch(t);
  await vaultAt(root);
  const future = await vaultAt(join(root, ".pi", "future"));
  await writeFile(join(future, ".wiki", "config.yaml"), "schema:\n  version: 99\n", "utf8");
  await writeConfig(root, { libraries: [{ path: "future" }] });

  const set = await resolve(root);

  assert.deepEqual(set.linked, []);
  assert.deepEqual(
    set.issues.map((issue) => issue.code),
    ["SCHEMA_INCOMPATIBLE"],
  );
  assert.match(set.issues[0]?.message ?? "", /99/);
});

test("two libraries cannot share one citation name", async (t) => {
  const root = await scratch(t);
  await vaultAt(root);
  await vaultAt(join(root, ".pi", "one"));
  await vaultAt(join(root, ".pi", "two"));
  await vaultAt(join(root, ".pi", "three"));
  await writeConfig(root, {
    libraries: [
      { path: "one", label: "same" },
      { path: "two", label: "same" },
      { path: "three", label: "local" },
    ],
  });

  const set = await resolve(root);

  assert.deepEqual(
    set.linked.map((library) => library.id),
    ["same"],
  );
  assert.deepEqual(
    set.issues.map((issue) => issue.code),
    ["DUPLICATE", "DUPLICATE"],
  );
});

test("a malformed entry is reported by index and the others still load", async (t) => {
  const root = await scratch(t);
  await vaultAt(root);
  const alpha = await vaultAt(join(root, ".pi", "alpha"));
  await writeConfig(root, { libraries: [{ path: 7 }, "alpha", { path: "alpha", label: 3 }, { path: "alpha" }] });

  const set = await resolve(root);

  assert.deepEqual(
    set.linked.map((library) => library.root),
    [alpha],
  );
  assert.deepEqual(
    set.issues.map((issue) => issue.code),
    ["CONFIG_INVALID", "CONFIG_INVALID", "CONFIG_INVALID"],
  );
  assert.match(set.issues[0]?.message ?? "", /libraries\[0\]/);
});

test("invalid JSON still serves the local vault", async (t) => {
  const root = await scratch(t);
  await vaultAt(root);
  const noteId = newKnowledgeId();
  await seedVault(root, [
    {
      path: knowledgePath("concept", noteId),
      content: knowledgeMarkdown({
        id: noteId,
        type: "concept",
        title: "Local Only Note",
        summary: "Answers from the project's own vault.",
        sourceRefs: [],
      }),
    },
  ]);
  await writeConfig(root, "{ this is not json");

  const set = await resolve(root);
  assert.deepEqual(
    set.issues.map((issue) => issue.code),
    ["CONFIG_INVALID"],
  );
  assert.ok(set.local);

  const cache = new ServiceCache();
  t.after(() => cache.closeAll());
  const service = await cache.federation({ cwd: root, isProjectTrusted: () => true });
  const result = await service.query("local only note", { topK: 5 });
  assert.ok(
    result.hits.some((hit) => hit.id === noteId),
    JSON.stringify(result.hits),
  );
});

test("an untrusted project does not follow its links", async (t) => {
  const root = await scratch(t);
  await vaultAt(root);
  await vaultAt(join(root, ".pi", "alpha"));
  const configPath = await writeConfig(root, { libraries: [{ path: "alpha" }] });

  const set = await resolve(root, false);

  assert.deepEqual(set.linked, []);
  assert.deepEqual(
    set.issues.map((issue) => [issue.code, issue.root]),
    [["UNTRUSTED_PROJECT", configPath]],
  );
  assert.ok(set.local, "trust gates the links, not the project's own vault");
});

test("a project with no vault of its own still resolves its links", async (t) => {
  const root = await scratch(t);
  const alpha = await vaultAt(join(root, ".pi", "alpha"));
  await writeConfig(root, { libraries: [{ path: "alpha" }] });

  const set = await resolve(root);

  assert.equal(set.local, null);
  assert.deepEqual(
    set.linked.map((library) => library.root),
    [alpha],
  );
  assert.deepEqual(set.issues, []);
});
