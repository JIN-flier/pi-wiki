import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { test } from "node:test";
import { createWikiCore } from "../core/application/core.ts";
import { sha256Text } from "../core/adapters/validation/hash.ts";
import { registerIngestCommand } from "../commands/wiki-ingest.ts";
import { registerStagingTools } from "../tools/wiki-staging.ts";
import { sourceMarkdown } from "./helpers/vault.ts";
import { makeHome, makeMinimalVault, writeRegistry } from "./helpers/core.ts";
import { registerLintTool } from "../tools/wiki-lint.ts";
import { commandContext, fakePi, toolContext, type FakeTool } from "./helpers/pi.ts";

/** The fields Core hands the skill for one file. */
interface Identity {
  vault_label: string;
  run_id: string;
  source_id: string;
  input: string;
  original_file: string;
  sha256: string;
  remaining: string;
}

function identityOf(text: string): Identity {
  const field = (name: string): string => {
    const match = new RegExp(`^${name}: (.+)$`, "m").exec(text);
    if (!match?.[1]) throw new Error(`no ${name} in:\n${text}`);
    return match[1];
  };
  return {
    vault_label: field("vault_label"),
    run_id: field("run_id"),
    source_id: field("source_id"),
    input: field("input"),
    original_file: field("original_file"),
    sha256: field("sha256"),
    remaining: field("remaining"),
  };
}

const DOCUMENT = "# Good document\n\nBody text about the same subject as its copy.\n";
const SECOND = "# Another good document\n\nA different body.\n";
const FAILURE = "Empty input has no title or content to summarize";

async function ingestOne(tools: Map<string, FakeTool>, project: string, identity: Identity) {
  const { vault_label, run_id, original_file, sha256, source_id } = identity;
  const call = (name: string, fields = {}) =>
    tools.get(name)!.execute(name, { vault_label, run_id, ...fields }, undefined, undefined, toolContext(project));

  const input = await readFile(identity.input, "utf8");
  const title = input.split("\n")[0]!.replace(/^# /, "");
  await call("wiki_stage_write", {
    kind: "source",
    slug: basename(original_file, ".md"),
    content: sourceMarkdown({ id: source_id, sha256, originalFile: original_file, title }),
  });
  const lint = await call("wiki_lint", { scope: "staged" });
  if (!input.trim()) {
    assert.equal(lint.isError, true);
    assert.match(lint.content[0]!.text, /ERROR FIELD_TYPE .*#title/);
    const failed = await call("wiki_abandon", { failure_reason: FAILURE });
    assert.match(failed.content[0]!.text, /abandoned run/);
    return;
  }
  assert.match(lint.content[0]!.text, /^PASS staged/);
  const commit = await call("wiki_commit");
  assert.match(commit.content[0]!.text, /committed run/);
}

test("a conflict after passing lint counts toward the configured commit retry limit", async (t) => {
  const home = await makeHome(t);
  const root = await makeMinimalVault(t, home, "batch");
  await writeRegistry(home, { batch: root });
  await writeFile(join(root, ".wiki", "config.yaml"), "ingest:\n  max_lint_retries: 1\n  max_attempts: 1\n");
  await writeFile(join(root, "inbox", "paper.md"), DOCUMENT);
  const core = createWikiCore({ home });
  t.after(() => core.close());
  const vault = { vault_label: "batch" };
  const next = await core.prepareNext(vault);
  assert.equal(next.kind, "prepared");
  const run = { ...vault, run_id: next.run_id };
  await core.stageWrite({
    ...run, kind: "source",
    content: sourceMarkdown({ id: next.source_id, sha256: next.input_sha256, originalFile: next.input_original_name }),
  });
  await core.stageWrite({ ...run, kind: "index", action: "update", content: "# Staged" });
  assert.equal((await core.lint({ ...run, scope: "staged" })).ok, true);
  await writeFile(join(root, "index.md"), "# Concurrent edit");

  const refused = await core.commit(run);
  assert.equal(refused.status, "failed");
  assert.deepEqual(refused.report?.errors.map((issue) => issue.code), ["STALE_BASE"]);
  assert.equal(await readFile(join(root, "index.md"), "utf8"), "# Concurrent edit");
  const done = await core.prepareNext(vault);
  assert.equal(done.kind, "empty");
  assert.equal(done.plan.quarantined, 1);
});

test("one /wiki-ingest drains the whole inbox without touching it", async (t) => {
  const home = await makeHome(t);
  await writeRegistry(home, {});
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  const init = await core.init({ vault_label: "batch", vault_path: "knowledge", project: { root: project } });
  const root = init.vault_root;
  const label = "batch";

  const { pi, tools, commands, sent } = fakePi();
  registerIngestCommand(pi as never, core);
  registerStagingTools(pi as never, core);
  registerLintTool(pi as never, core);
  const ingestCommand = commands.get("wiki-ingest");
  const nextTool = tools.get("wiki_ingest_next");
  assert.ok(ingestCommand && nextTool);

  await writeFile(join(root, "inbox", "a-good.md"), DOCUMENT);
  await writeFile(join(root, "inbox", "b-copy.md"), DOCUMENT);
  await writeFile(join(root, "inbox", "c-empty.md"), "");
  await writeFile(join(root, "inbox", "d-good.md"), SECOND);
  const inboxBefore = await readInbox(root);

  await ingestCommand.handler("", commandContext(project));
  assert.equal(sent.length, 1);
  const first = identityOf(sent[0] ?? "");
  assert.equal(first.vault_label, label);
  assert.equal(first.original_file, "a-good.md");
  assert.equal(first.remaining, "3");
  await ingestOne(tools, project, first);

  const next = () => nextTool.execute("next", { vault_label: label }, undefined, undefined, toolContext(project));
  for (const expected of ["c-empty.md", "c-empty.md", "d-good.md"]) {
    const identity = identityOf((await next()).content[0]!.text);
    assert.equal(identity.original_file, expected);
    await ingestOne(tools, project, identity);
  }
  assert.match((await next()).content[0]!.text, /^done: no new inbox files .*1 quarantined/);
  assert.equal(sent.length, 1);

  const manifest = JSON.parse(await readFile(join(root, ".wiki", "manifest.json"), "utf8"));
  assert.equal(manifest.sources.length, 2);
  assert.deepEqual(
    manifest.sources.map((entry: { sha256: string }) => entry.sha256).sort(),
    [sha256Text(DOCUMENT), sha256Text(SECOND)].sort(),
  );

  const ledger = JSON.parse(await readFile(join(root, ".wiki", "ingest-ledger.json"), "utf8"));
  const emptyEntry = ledger.entries[sha256Text("")];
  assert.equal(emptyEntry?.attempts, 2);
  assert.equal(emptyEntry?.status, "quarantined");
  assert.equal(emptyEntry?.last_error, FAILURE);
  assert.deepEqual(await stagingRuns(root), []);
  assert.deepEqual(await readInbox(root), inboxBefore);

  const before = await stateOf(root);
  await ingestCommand.handler("", commandContext(project));
  assert.equal(sent.length, 1);
  assert.deepEqual(await stateOf(root), before);
  assert.deepEqual(await readInbox(root), inboxBefore);
});

/** Sorted name -> bytes, so "unchanged" is checkable file by file. */
async function readInbox(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const name of (await readdir(join(root, "inbox"))).sort()) {
    files.set(name, await readFile(join(root, "inbox", name), "utf8"));
  }
  return files;
}

async function stagingRuns(root: string): Promise<string[]> {
  try {
    return await readdir(join(root, ".wiki", "staging"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function stateOf(root: string): Promise<{ runs: string[]; manifest: unknown }> {
  const runs = await stagingRuns(root);
  const manifest = JSON.parse(await readFile(join(root, ".wiki", "manifest.json"), "utf8"));
  return { runs: runs.sort(), manifest };
}
