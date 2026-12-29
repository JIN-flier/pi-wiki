import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { writeTools } from "../mcp/tools/write.ts";
import { createWikiCore } from "../core/application/core.ts";
import { registerIngestCommand } from "../commands/wiki-ingest.ts";
import { registerQueryCommand } from "../commands/wiki-query.ts";
import { registerStagingTools } from "../tools/wiki-staging.ts";
import { registerLintTool } from "../tools/wiki-lint.ts";
import { registerInitCommand } from "../commands/wiki-init.ts";
import { knowledgeMarkdown, sourceMarkdown } from "./helpers/vault.ts";
import { commandContext, fakePi, toolContext } from "./helpers/pi.ts";
import { makeHome, writeRegistry } from "./helpers/core.ts";
import type { TestContext } from "node:test";

const LABEL = "test-vault";

async function setup(t: TestContext) {
  const home = await makeHome(t);
  await writeRegistry(home, {});
  const project = join(home, "project");
  await mkdir(project, { recursive: true });
  const core = createWikiCore({ home });
  t.after(() => core.close());
  const init = await core.init({
    vault_label: LABEL,
    vault_path: "knowledge",
    project: { root: project },
  });
  const { pi, tools, commands, sent } = fakePi();
  registerIngestCommand(pi as never, core);
  registerInitCommand(pi as never, core);
  registerQueryCommand(pi as never, core);
  registerLintTool(pi as never, core);
  registerStagingTools(pi as never, core);
  return { home, project, root: init.vault_root, core, pi, tools, commands, sent };
}

function field(text: string, name: string): string {
  const match = new RegExp(`^${name}: (.+)$`, "m").exec(text);
  assert.ok(match, `missing ${name} in:\n${text}`);
  return match[1]!;
}

test("commands and tools register, and the ingest path works through the tool layer", async (t) => {
  const world = await setup(t);
  assert.deepEqual([...world.commands.keys()].sort(), ["wiki-ingest", "wiki-init", "wiki-query"]);
  assert.deepEqual(
    [...world.tools.keys()].sort(),
    [
      "wiki_abandon",
      "wiki_allocate_id",
      "wiki_commit",
      "wiki_index",
      "wiki_ingest_next",
      "wiki_lint",
      "wiki_read",
      "wiki_search",
      "wiki_stage_list",
      "wiki_stage_read",
      "wiki_stage_write",
    ],
  );

  await mkdir(join(world.root, "inbox"), { recursive: true });
  await writeFile(join(world.root, "inbox", "tool.md"), "# Tool document\n\nBody text about retrieval.\n");
  const ingest = world.commands.get("wiki-ingest");
  assert.ok(ingest);
  await ingest.handler("", commandContext(world.project));

  const kickoff = world.sent[0] ?? "";
  assert.match(kickoff, new RegExp(`vault_label: ${LABEL}`));
  assert.match(kickoff, /run_id: /);
  assert.match(kickoff, /sha256: /);
  assert.match(kickoff, /skills\/wiki-ingest\/SKILL\.md/);
  assert.match(kickoff, /wiki_allocate_id/);
  const runId = field(kickoff, "run_id");
  const sourceId = field(kickoff, "source_id");
  const sha256 = field(kickoff, "sha256");
  const originalFile = field(kickoff, "original_file");

  const write = world.tools.get("wiki_stage_write");
  assert.ok(write);
  const ctx = toolContext(world.project);
  const source = await write.execute(
    "1",
    {
      vault_label: LABEL,
      run_id: runId,
      kind: "source",
      action: "create",
      content: sourceMarkdown({ id: sourceId, sha256, originalFile }),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.ok(source.content[0]?.text.includes(`id: ${sourceId}`));

  const allocated = await world.tools
    .get("wiki_allocate_id")
    ?.execute("2", { vault_label: LABEL, run_id: runId, type: "concept" }, undefined, undefined, ctx);
  const noteId = /id: (kn-[0-9a-f-]{36})/.exec(allocated?.content[0]?.text ?? "")?.[1];
  assert.ok(noteId, allocated?.content[0]?.text);
  assert.match(allocated?.content[0]?.text ?? "", /target: decided when you write/);

  const note = await write.execute(
    "3",
    {
      vault_label: LABEL,
      run_id: runId,
      kind: "knowledge",
      action: "create",
      type: "concept",
      id: noteId,
      content: knowledgeMarkdown({
        id: noteId,
        type: "concept",
        title: "Tool Retrieval",
        sourceRefs: [sourceId],
      }),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.ok(note.content[0]?.text.includes(`id: ${noteId}`));

  for (const [params, path, action] of [
    [{ kind: "map", target: "AI", content: "# AI" }, "maps/AI.md", "create"],
    [{ kind: "index", content: "# Topics" }, "index.md", "update"],
  ] as const) {
    const staged: { content: Array<{ text?: string }> } = await write.execute(
      "nav",
      { vault_label: LABEL, run_id: runId, action, ...params },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(staged.content[0]?.text, `staged ${action} ${path}\nstaged_path: changes/${path}`);
  }

  const list = await world.tools
    .get("wiki_stage_list")
    ?.execute("4", { vault_label: LABEL, run_id: runId }, undefined, undefined, ctx);
  assert.match(list?.content[0]?.text ?? "", /create source/);

  const lint = await world.tools.get("wiki_lint")?.execute(
    "5",
    { vault_label: LABEL, run_id: runId, scope: "staged" },
    undefined,
    undefined,
    ctx,
  );
  assert.match(lint?.content[0]?.text ?? "", /^PASS staged/);

  const commit = await world.tools
    .get("wiki_commit")
    ?.execute("6", { vault_label: LABEL, run_id: runId }, undefined, undefined, ctx);
  assert.match(commit?.content[0]?.text ?? "", /committed run/);

  const snapshot = await world.core.search({ vault_label: LABEL, query: "Tool Retrieval", project: { root: world.project } });
  assert.equal(snapshot.hits.length > 0, true);
  assert.equal(snapshot.hits[0]?.library, LABEL);

  const query = world.commands.get("wiki-query");
  assert.ok(query);
  await query.handler("Tool Retrieval --top-k 5", commandContext(world.project));
  const answerPrompt = world.sent[1] ?? "";
  assert.match(answerPrompt, /Retrieved Knowledge:/);
  assert.ok(answerPrompt.includes(noteId), answerPrompt.slice(0, 400));
  assert.ok(answerPrompt.includes(LABEL), answerPrompt.slice(0, 400));
});

test("a /wiki-ingest run with nothing new sends no message", async (t) => {
  const world = await setup(t);
  await world.commands.get("wiki-ingest")?.handler("", commandContext(world.project));
  assert.equal(world.sent.length, 0);
  assert.deepEqual((await readdir(join(world.root, "inbox"))).filter((name) => !name.startsWith(".")), []);
});

test("wiki_commit refuses through the tool when lint fails", async (t) => {
  const world = await setup(t);
  await mkdir(join(world.root, "inbox"), { recursive: true });
  await writeFile(join(world.root, "inbox", "bad.md"), "# Bad\n");
  await world.commands.get("wiki-ingest")?.handler("", commandContext(world.project));
  const kickoff = world.sent[0] ?? "";
  const runId = field(kickoff, "run_id");
  const sourceId = field(kickoff, "source_id");
  const originalFile = field(kickoff, "original_file");
  const ctx = toolContext(world.project);

  await world.tools.get("wiki_stage_write")?.execute(
    "1",
    {
      vault_label: LABEL,
      run_id: runId,
      kind: "source",
      action: "create",
      content: sourceMarkdown({
        id: sourceId,
        sha256: "1".repeat(64),
        originalFile,
      }),
    },
    undefined,
    undefined,
    ctx,
  );

  await assert.rejects(
    async () =>
      world.tools
        .get("wiki_commit")
        ?.execute("2", { vault_label: LABEL, run_id: runId }, undefined, undefined, ctx),
    /commit refused/,
  );
  assert.deepEqual((await readdir(join(world.root, "sources"))).filter((name) => !name.startsWith(".")), []);

  const abandoned = await world.tools
    .get("wiki_abandon")
    ?.execute("3", { vault_label: LABEL, run_id: runId }, undefined, undefined, ctx);
  assert.match(abandoned?.content[0]?.text ?? "", /abandoned run/);
  await assert.rejects(
    world.core.stageList({ vault_label: LABEL, run_id: runId, project: { root: world.project } }),
    /unknown ingest run/,
  );
  assert.deepEqual((await readdir(join(world.root, "inbox"))).filter((name) => !name.startsWith(".")), ["bad.md"]);
});

test("run-scoped tools reject a missing run_id instead of guessing the newest run", async (t) => {
  const world = await setup(t);
  await mkdir(join(world.root, "inbox"), { recursive: true });
  await writeFile(join(world.root, "inbox", "one.md"), "# One\n");
  await world.commands.get("wiki-ingest")?.handler("", commandContext(world.project));
  assert.ok(world.sent[0]);
  await assert.rejects(
    async () =>
      world.tools
        .get("wiki_commit")
        ?.execute("1", { vault_label: LABEL }, undefined, undefined, toolContext(world.project)),
    /run_id/i,
  );
});

test("Pi and MCP reject numeric slugs before allocating a knowledge ID", async t => {
  const { core, project, root, tools } = await setup(t);
  await writeFile(join(root, "inbox", "paper.txt"), "paper");
  const run = await core.prepareNext({ vault_label: LABEL });
  assert.equal(run.kind, "prepared");
  const input = { vault_label: LABEL, run_id: run.run_id, type: "concept", slug: "2026" };
  const pi = tools.get("wiki_allocate_id")!;
  const mcp = writeTools(core).find(tool => tool.name === "wiki_write_allocate_id")!;
  await assert.rejects(pi.execute("id", input, undefined, undefined, toolContext(project)), { code: "INVALID_INPUT" });
  await assert.rejects(mcp.run(input), { code: "INVALID_INPUT" });
});
