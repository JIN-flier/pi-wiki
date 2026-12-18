import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createWikiCore } from "../core/application/core.ts";
import { sha256Text } from "../core/adapters/validation/hash.ts";
import { registerIngestCommand } from "../commands/wiki-ingest.ts";
import { registerStagingTools } from "../tools/wiki-staging.ts";
import { sourceMarkdown } from "./helpers/vault.ts";
import { makeHome, writeRegistry } from "./helpers/core.ts";
import { mkdir, readdir as readdirFs } from "node:fs/promises";

interface FakeTool {
  name: string;
  execute(
    id: string,
    params: Record<string, unknown>,
    signal: undefined,
    onUpdate: undefined,
    ctx: { cwd: string; hasUI: boolean },
  ): Promise<{ content: Array<{ text: string }>; details: unknown; isError?: boolean }>;
}

function fakePi(): {
  pi: Record<string, unknown>;
  tools: Map<string, FakeTool>;
  commands: Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>;
  sent: string[];
} {
  const tools = new Map<string, FakeTool>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const sent: string[] = [];
  const pi = {
    registerTool: (definition: FakeTool) => tools.set(definition.name, definition),
    registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
      commands.set(name, options),
    on: () => undefined,
    sendUserMessage: async (text: string) => {
      sent.push(text);
    },
  };
  return { pi, tools, commands, sent };
}

const commandContext = (root: string) => ({ cwd: root, hasUI: false, ui: { notify: () => undefined } });
const toolContext = (root: string) => ({ cwd: root, hasUI: false });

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
const POISON = "# Poison document\n\nBody text that never survives lint.\n";

/**
 * Stand-in for the skill: stage the source note, then commit until the run
 * either publishes or Core closes it. `c-poison.md` stages a wrong sha256, so
 * every lint round fails on HASH_MISMATCH.
 */
async function ingestOne(
  tools: Map<string, FakeTool>,
  root: string,
  identity: Identity,
): Promise<{ published: boolean; run_failed: boolean }> {
  const sha256 = identity.original_file === "c-poison.md" ? "0".repeat(64) : identity.sha256;
  await tools.get("wiki_stage_write")?.execute(
    "stage",
    {
      vault_label: identity.vault_label,
      kind: "source",
      action: "create",
      content: sourceMarkdown({
        id: identity.source_id,
        sha256,
        originalFile: identity.original_file,
      }),
      run_id: identity.run_id,
    },
    undefined,
    undefined,
    toolContext(root),
  );

  for (let round = 1; round <= 3; round += 1) {
    try {
      const commit = await tools
        .get("wiki_commit")
        ?.execute("commit", { vault_label: identity.vault_label, run_id: identity.run_id }, undefined, undefined, toolContext(root));
      assert.match(commit?.content[0]?.text ?? "", /committed run/);
      return { published: true, run_failed: false };
    } catch (error) {
      // The skill fixes and retries; this fixture has nothing to fix.
      if (/retry limit reached/.test(String(error))) return { published: false, run_failed: true };
    }
  }
  throw new Error(`run ${identity.run_id} neither committed nor closed`);
}

test("one /wiki-ingest drains the whole inbox without touching it", async (t) => {
  const home = await makeHome(t);
  await writeRegistry(home, {});
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  const init = await core.init({ vault_label: "batch", vault_path: "knowledge", project: { root: project }, source: "pi" });
  const root = init.vault_root;
  const label = "batch";

  const { pi, tools, commands, sent } = fakePi();
  registerIngestCommand(pi as never, core);
  registerStagingTools(pi as never, core);
  const ingestCommand = commands.get("wiki-ingest");
  const nextTool = tools.get("wiki_ingest_next");
  assert.ok(ingestCommand && nextTool);

  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(root, "inbox", "a-good.md"), DOCUMENT);
  await writeFile(join(root, "inbox", "b-copy.md"), DOCUMENT);
  await writeFile(join(root, "inbox", "c-poison.md"), POISON);
  await writeFile(join(root, "inbox", "d-good.md"), "# Another good document\n\nA different body.\n");
  const inboxBefore = await readInbox(root);

  await ingestCommand.handler("", commandContext(project));
  assert.equal(sent.length, 1);
  const first = identityOf(sent[0] ?? "");
  assert.equal(first.vault_label, label);
  assert.equal(first.original_file, "a-good.md");
  assert.equal(first.remaining, "3");
  const firstRun = await ingestOne(tools, project, first);
  assert.deepEqual(firstRun, { published: true, run_failed: false });

  const offered: string[] = [];
  let lastReport = "";
  for (let step = 0; step < 10; step += 1) {
    const response = await nextTool.execute("next", { vault_label: label }, undefined, undefined, toolContext(project));
    const text = response.content[0]?.text ?? "";
    if (text.startsWith("done")) {
      lastReport = text;
      break;
    }
    const identity = identityOf(text);
    offered.push(identity.original_file);
    await ingestOne(tools, project, identity);
  }
  assert.match(lastReport, /^done: no new inbox files/);
  assert.deepEqual(offered, ["c-poison.md", "c-poison.md", "d-good.md"]);
  assert.equal(sent.length, 1);

  const manifest = JSON.parse(await readFile(join(root, ".wiki", "manifest.json"), "utf8"));
  assert.equal(manifest.sources.length, 2);
  assert.deepEqual(
    manifest.sources.map((entry: { sha256: string }) => entry.sha256).sort(),
    [sha256Text(DOCUMENT), sha256Text("# Another good document\n\nA different body.\n")].sort(),
  );

  const ledger = JSON.parse(await readFile(join(root, ".wiki", "ingest-ledger.json"), "utf8"));
  const poisonEntry = ledger.entries[sha256Text(POISON)];
  assert.equal(poisonEntry?.attempts, 2);
  assert.equal(poisonEntry?.status, "quarantined");
  assert.match(poisonEntry?.last_error ?? "", /lint failed 3 times/);
  assert.deepEqual(await readdirFs(join(root, ".wiki", "staging")).catch(() => []), []);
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

async function stateOf(root: string): Promise<{ runs: string[]; manifest: unknown }> {
  const runs = await readdirFs(join(root, ".wiki", "staging")).catch(() => []);
  const manifest = JSON.parse(await readFile(join(root, ".wiki", "manifest.json"), "utf8").catch(() => "{}"));
  return { runs: runs.sort(), manifest };
}
