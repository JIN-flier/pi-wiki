/**
 * `/wiki-init` contract: initialise in place, write nothing when the directory
 * is not empty, never call a model, and share one writer with `scripts/init-vault.ts`.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { createServices } from "../core/bootstrap/create-services.ts";
import { TEMPLATE_ROOT } from "../core/bootstrap/config.ts";
import { isInitialisedVault } from "../core/domain/vault-layout.ts";
import { DERIVED_VAULT_PATHS, describeInit, initialiseVault } from "../core/application/init-service.ts";
import { registerInitCommand } from "../commands/wiki-init.ts";
import { commandContext, fakePi } from "./helpers/pi.ts";
import { knowledgeMarkdown, sourceMarkdown } from "./helpers/vault.ts";

const PACKAGE_ROOT = resolve(import.meta.dirname, "..");

async function scratch(t: { after(fn: () => Promise<void>): void }, prefix = "pi-wiki-init-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Files under `dir`, relative, sorted. Directories are implicit. */
async function files(dir: string, out: string[] = [], root = dir): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await files(path, out, root);
    else out.push(relative(root, path));
  }
  return out.sort();
}

async function run(cwd: string): Promise<{ notices: string[]; sent: string[] }> {
  const { pi, commands, sent, notices } = fakePi();
  registerInitCommand(pi as never);
  const registered = commands.get("wiki-init");
  assert.ok(registered, "wiki-init is registered");
  await registered.handler("", commandContext(cwd, notices));
  return { notices, sent };
}

test("wiki-init initialises the current directory in place, without a model call", async (t) => {
  const dir = await scratch(t);
  const { notices, sent } = await run(dir);

  assert.deepEqual(sent, [], "no user message, so no model turn");
  assert.match(notices[0] ?? "", /Initialised a wiki vault at /);
  assert.deepEqual((await readdir(dir)).sort(), [
    ".gitignore",
    ".obsidian",
    ".wiki",
    "inbox",
    "index.md",
    "maps",
    "sources",
    "wiki",
  ]);
  // No service container was constructed: constructing one creates index.db.
  assert.equal(existsSync(join(dir, ".wiki", "index.db")), false);
  assert.equal(isInitialisedVault(dir), true);
});

test("the initialised directory equals the shipped template and holds no runtime state", async (t) => {
  const dir = await scratch(t);
  await run(dir);

  const shipped = await files(TEMPLATE_ROOT);
  const landed = await files(dir);
  const expected = shipped.filter((path) => !DERIVED_VAULT_PATHS.some((derived) => path === derived || path.startsWith(`${derived}/`)));
  assert.deepEqual(landed, expected);
  for (const derived of DERIVED_VAULT_PATHS) {
    assert.equal(existsSync(join(dir, derived)), false, `${derived} must not be copied`);
  }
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

test("a non-empty directory is refused, named, and left untouched", async (t) => {
  for (const [label, setup, expected] of [
    ["editor noise only", async (dir: string) => writeFile(join(dir, ".DS_Store"), "x"), [".DS_Store"]],
    ["a README", async (dir: string) => writeFile(join(dir, "README.md"), "# hi\n"), ["README.md"]],
  ] as Array<[string, (dir: string) => Promise<unknown>, string[]]>) {
    const dir = await scratch(t);
    await setup(dir);
    const before = (await readdir(dir)).sort();

    const { notices, sent } = await run(dir);

    assert.deepEqual(sent, [], `${label}: no model turn`);
    assert.match(notices[0] ?? "", /Not initialised: .* is not empty/);
    for (const entry of expected) assert.match(notices[0] ?? "", new RegExp(entry.replace(".", "\\.")));
    assert.deepEqual((await readdir(dir)).sort(), before, `${label}: nothing written`);
    assert.equal(existsSync(join(dir, ".wiki")), false, `${label}: no .wiki/ residue`);
    assert.equal(existsSync(join(dir, "index.md")), false, `${label}: no partial copy`);
  }
});

test("tooling directories alone do not block init", async (t) => {
  for (const [label, setup] of [
    ["git init", async (dir: string) => execFileSync("git", ["init", "-q", dir])],
    [
      "project MCP config",
      async (dir: string) => {
        await mkdir(join(dir, ".pi"), { recursive: true });
        await writeFile(join(dir, ".pi", "mcp.json"), "{}", "utf8");
      },
    ],
    [
      "agent config",
      async (dir: string) => {
        await mkdir(join(dir, ".agent"), { recursive: true });
        await writeFile(join(dir, ".agent", "settings.json"), "{}", "utf8");
      },
    ],
  ] as Array<[string, (dir: string) => Promise<unknown>]>) {
    const dir = await scratch(t);
    await setup(dir);

    const { notices } = await run(dir);

    assert.match(notices[0] ?? "", /Initialised a wiki vault/, `${label}: init proceeds`);
    assert.equal(existsSync(join(dir, "index.md")), true, `${label}: the vault is there`);
    assert.equal(existsSync(join(dir, ".wiki", "config.yaml")), true, `${label}: config is there`);
  }
});

test("a stray file still blocks init beside a tooling directory", async (t) => {
  const dir = await scratch(t);
  await mkdir(join(dir, ".pi"), { recursive: true });
  await writeFile(join(dir, ".pi", "mcp.json"), "{}", "utf8");
  await writeFile(join(dir, "README.md"), "# hi\n", "utf8");

  const { notices } = await run(dir);

  assert.match(notices[0] ?? "", /Not initialised/);
  assert.match(notices[0] ?? "", /Blocking entries: README\.md/);
  assert.doesNotMatch(notices[0] ?? "", /Blocking entries: .*\.pi/);
  assert.equal(existsSync(join(dir, "index.md")), false);
});

test("an initialised vault is reported as such and not rewritten", async (t) => {
  const dir = await scratch(t);
  await run(dir);
  const stamp = async () =>
    Object.fromEntries(
      await Promise.all((await files(dir)).map(async (path) => [path, (await stat(join(dir, path))).mtimeMs])),
    );
  const before = await stamp();

  const { notices } = await run(dir);
  assert.match(notices[0] ?? "", /is already a wiki vault; nothing to do/);
  assert.deepEqual(await stamp(), before, "a second run must not rewrite anything");
});

test("a half-initialised directory is refused, not mistaken for a vault", async (t) => {
  const dir = await scratch(t);
  await mkdir(join(dir, ".wiki"), { recursive: true });
  await writeFile(join(dir, ".wiki", "config.yaml"), "schema:\n  version: 1\n", "utf8");

  const { notices } = await run(dir);
  assert.match(notices[0] ?? "", /Not initialised: .* is not empty/);
  assert.match(notices[0] ?? "", /Blocking entries: \.wiki/);
  assert.equal(existsSync(join(dir, "index.md")), false);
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
  assert.deepEqual(await readdir(target), [], "no partial copy, no leftover scratch directory");

  await chmod(join(template, "wiki", "concepts", "unreadable.md"), 0o644);
  const retried = await initialiseVault(target, { templateRoot: template });
  assert.equal(retried.kind, "initialised");
});

test("the command and the CLI script are the same writer", async (t) => {
  const viaCommand = await scratch(t);
  const viaScript = await scratch(t);

  await run(viaCommand);
  execFileSync(process.execPath, [join(PACKAGE_ROOT, "scripts", "init-vault.ts"), viaScript], { cwd: PACKAGE_ROOT });

  assert.deepEqual(await files(viaCommand), await files(viaScript));

  // Same non-empty verdict, same blocking list.
  const occupied = await scratch(t);
  await writeFile(join(occupied, "notes.md"), "x", "utf8");
  await writeFile(join(occupied, ".hidden"), "x", "utf8");
  const direct = await initialiseVault(occupied, { templateRoot: TEMPLATE_ROOT });
  assert.equal(direct.kind, "refused");
  let scriptResult: { code: number; stdout: string };
  try {
    scriptResult = {
      code: 0,
      stdout: execFileSync(process.execPath, [join(PACKAGE_ROOT, "scripts", "init-vault.ts"), occupied], {
        cwd: PACKAGE_ROOT,
        encoding: "utf8",
      }),
    };
  } catch (error) {
    const failure = error as { status: number; stdout: string };
    scriptResult = { code: failure.status, stdout: failure.stdout };
  }
  assert.equal(scriptResult.code, 1);
  assert.match(scriptResult.stdout, /Blocking entries: \.hidden, notes\.md/);
  assert.deepEqual(describeInit(direct).lines, scriptResult.stdout.trimEnd().split("\n"));
});

test("the copy is ingestible in a fresh process and passes vault lint", async (t) => {
  const dir = await scratch(t);
  await run(dir);

  const lint = execFileSync(process.execPath, [join(PACKAGE_ROOT, "scripts", "lint-vault.ts"), dir], {
    cwd: PACKAGE_ROOT,
    encoding: "utf8",
  });
  assert.match(lint, /^PASS vault lint/m, lint);

  const services = await createServices({ cwd: dir });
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
  });
  const note = await services.ingestService.allocateKnowledgeId("concept", undefined, "fresh vault");
  await services.ingestService.stage({
    kind: "knowledge",
    action: "create",
    type: "concept",
    id: note.id,
    content: knowledgeMarkdown({
      id: note.id,
      type: "concept",
      title: "Fresh Vault",
      sourceRefs: [prepared.source_id],
    }),
  });
  const committed = await services.ingestService.commit(prepared.run_id);
  assert.equal(committed.ok, true, committed.ok ? "" : committed.error);
  assert.equal((await services.vault.snapshot()).knowledge.length, 1);

  // Markdown round-trips: the note is readable as a file, not only through services.
  const published = await readFile(join(dir, note.target!), "utf8");
  assert.match(published, /^---\n/);
  assert.match(published, new RegExp(note.id));
});
