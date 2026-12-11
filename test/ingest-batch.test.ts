import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { ServiceCache } from "../core/bootstrap/create-services.ts";
import { sha256Text } from "../core/adapters/validation/hash.ts";
import { registerIngestCommand } from "../commands/wiki-ingest.ts";
import { registerStagingTools } from "../tools/wiki-staging.ts";
import { makeVault, sourceMarkdown } from "./helpers/vault.ts";
import type { TestVault } from "./helpers/vault.ts";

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
        ?.execute("commit", { run_id: identity.run_id }, undefined, undefined, toolContext(root));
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
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const root = vault.root;
  const cache = new ServiceCache();
  t.after(() => cache.closeAll());

  const { pi, tools, commands, sent } = fakePi();
  registerIngestCommand(pi as never, cache);
  registerStagingTools(pi as never, cache);
  const ingestCommand = commands.get("wiki-ingest");
  const nextTool = tools.get("wiki_ingest_next");
  assert.ok(ingestCommand && nextTool);

  // a-good and b-copy are byte-identical, so they are one document.
  await vault.writeInbox("a-good.md", DOCUMENT);
  await vault.writeInbox("b-copy.md", DOCUMENT);
  await vault.writeInbox("c-poison.md", POISON);
  await vault.writeInbox("d-good.md", "# Another good document\n\nA different body.\n");
  const inboxBefore = await readInbox(root);

  // First invocation: one kickoff, not one per file.
  await ingestCommand.handler("", commandContext(root));
  assert.equal(sent.length, 1);
  const first = identityOf(sent[0] ?? "");
  assert.equal(first.original_file, "a-good.md");
  assert.equal(first.remaining, "3");
  const firstRun = await ingestOne(tools, root, first);
  assert.deepEqual(firstRun, { published: true, run_failed: false });

  // The skill then asks Core for the next file until Core says done.
  const offered: string[] = [];
  let lastReport = "";
  for (let step = 0; step < 10; step += 1) {
    const response = await nextTool.execute("next", {}, undefined, undefined, toolContext(root));
    const text = response.content[0]?.text ?? "";
    if (text.startsWith("done")) {
      lastReport = text;
      break;
    }
    const identity = identityOf(text);
    offered.push(identity.original_file);
    await ingestOne(tools, root, identity);
  }
  assert.match(lastReport, /^done: no new inbox files/);

  // b-copy shares a-good's sha256, so it is already ingested; c-poison is
  // offered twice and quarantined; d-good publishes.
  assert.deepEqual(offered, ["c-poison.md", "c-poison.md", "d-good.md"]);
  assert.equal(sent.length, 1);

  const manifest = await vault.services.manifest.load();
  assert.equal(manifest.sources.length, 2);
  assert.deepEqual(
    manifest.sources.map((entry) => entry.sha256).sort(),
    [sha256Text(DOCUMENT), sha256Text("# Another good document\n\nA different body.\n")].sort(),
  );

  const ledger = await vault.services.ledger.load();
  const poisonEntry = ledger.entries[sha256Text(POISON)];
  assert.equal(poisonEntry?.attempts, 2);
  assert.equal(poisonEntry?.status, "quarantined");
  assert.match(poisonEntry?.last_error ?? "", /lint failed 3 times/);

  // Converged: no staging left behind, every inbox file untouched.
  assert.deepEqual(await vault.services.listRuns(), []);
  assert.deepEqual(await readInbox(root), inboxBefore);
  t.diagnostic(
    [
      `manifest.sources: ${manifest.sources.length}`,
      `ledger: ${JSON.stringify(ledger.entries)}`,
      `readdir(inbox): ${JSON.stringify((await readdir(join(root, "inbox"))).sort())}`,
      `listRuns(): ${JSON.stringify(await vault.services.listRuns())}`,
    ].join("\n"),
  );

  // Second invocation: nothing new means zero LLM turns, no run, no write.
  const before = await stateOf(vault);
  await ingestCommand.handler("", commandContext(root));
  assert.equal(sent.length, 1);
  assert.deepEqual(await stateOf(vault), before);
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

async function stateOf(vault: TestVault): Promise<{ runs: string[]; manifest: unknown; plan: unknown }> {
  return {
    runs: await vault.services.listRuns(),
    manifest: await vault.services.manifest.load(),
    plan: await vault.services.ingestService.plan(),
  };
}
