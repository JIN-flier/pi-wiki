import assert from "node:assert/strict";
import { test } from "node:test";
import { ServiceCache } from "../core/bootstrap/create-services.ts";
import { registerIngestCommand } from "../commands/wiki-ingest.ts";
import { registerQueryCommand } from "../commands/wiki-query.ts";
import { registerStagingTools } from "../tools/wiki-staging.ts";
import { registerLintTool } from "../tools/wiki-lint.ts";
import { knowledgeMarkdown, makeVault, sourceMarkdown } from "./helpers/vault.ts";
import { commandContext, fakePi, toolContext } from "./helpers/pi.ts";
import { registerInitCommand } from "../commands/wiki-init.ts";

test("commands and tools register, and the ingest path works through the tool layer", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const cache = new ServiceCache();
  t.after(() => cache.closeAll());

  const { pi, tools, commands, sent } = fakePi();
  registerIngestCommand(pi as never, cache);
  registerInitCommand(pi as never);
  registerQueryCommand(pi as never, cache);
  registerLintTool(pi as never, cache);
  registerStagingTools(pi as never, cache);

  assert.deepEqual([...commands.keys()].sort(), ["wiki-ingest", "wiki-init", "wiki-query"]);
  assert.deepEqual(
    [...tools.keys()].sort(),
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

  await vault.writeInbox("tool.md", "# Tool document\n\nBody text about retrieval.\n");
  const ingest = commands.get("wiki-ingest");
  assert.ok(ingest);
  await ingest.handler("", commandContext(vault.root));

  const kickoff = sent[0] ?? "";
  assert.match(kickoff, /run_id: /);
  assert.match(kickoff, /sha256: /);
  assert.match(kickoff, /skills\/wiki-ingest\/SKILL\.md/);

  const state = await vault.services.ingestService.status();
  const sourceId = state.source_id;

  const write = tools.get("wiki_stage_write");
  assert.ok(write);
  const source = await write.execute(
    "1",
    {
      kind: "source",
      action: "create",
      content: sourceMarkdown({
        id: sourceId,
        sha256: state.input_sha256,
        originalFile: state.input_original_name,
      }),
    },
    undefined,
    undefined,
    toolContext(vault.root),
  );

  assert.ok(source.content[0]?.text.includes(`id: ${sourceId}`));

  const allocated = await tools
    .get("wiki_allocate_id")
    ?.execute("2", { type: "concept" }, undefined, undefined, toolContext(vault.root));
  const noteId = /id: (kn-[0-9a-f-]{36})/.exec(allocated?.content[0]?.text ?? "")?.[1];
  assert.ok(noteId, allocated?.content[0]?.text);

  assert.match(allocated?.content[0]?.text ?? "", /target: decided when you write/);
  const note = await write.execute(
    "3",
    {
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
    toolContext(vault.root),
  );

  assert.ok(note.content[0]?.text.includes(`id: ${noteId}`));
  for (const [params, path] of [
    [{ kind: "map", target: "AI", content: "# AI" }, "maps/AI.md"],
    [{ kind: "index", content: "# Topics" }, "index.md"],
  ] as const) {
    assert.equal(
      (await write.execute("nav", params, undefined, undefined, toolContext(vault.root))).content[0]?.text,
      `staged create ${path}\nstaged_path: changes/${path}`,
    );
  }

  const list = await tools
    .get("wiki_stage_list")
    ?.execute("4", {}, undefined, undefined, toolContext(vault.root));
  assert.match(list?.content[0]?.text ?? "", /create source/);

  const lint = await tools.get("wiki_lint")?.execute(
    "5",
    { scope: "staged" },
    undefined,
    undefined,
    toolContext(vault.root),
  );
  assert.match(lint?.content[0]?.text ?? "", /^PASS staged/);

  const commit = await tools
    .get("wiki_commit")
    ?.execute("6", {}, undefined, undefined, toolContext(vault.root));
  assert.match(commit?.content[0]?.text ?? "", /committed run/);

  const snapshot = await vault.services.vault.snapshot();
  assert.equal(snapshot.sources.length, 1);
  assert.equal(snapshot.knowledge.length, 1);

  const query = commands.get("wiki-query");
  assert.ok(query);
  await query.handler("Tool Retrieval --top-k 5", commandContext(vault.root));
  const answerPrompt = sent[1] ?? "";
  assert.match(answerPrompt, /Retrieved Knowledge:/);
  assert.ok(answerPrompt.includes(noteId), answerPrompt.slice(0, 400));
});

test("a /wiki-ingest run with nothing new sends no message", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const cache = new ServiceCache();
  t.after(() => cache.closeAll());

  const { pi, commands, sent } = fakePi();
  registerIngestCommand(pi as never, cache);

  await commands.get("wiki-ingest")?.handler("", commandContext(vault.root));
  assert.equal(sent.length, 0);
  assert.deepEqual(await vault.services.listRuns(), []);
});

test("wiki_commit refuses through the tool when lint fails", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const cache = new ServiceCache();
  t.after(() => cache.closeAll());

  const { pi, tools, commands } = fakePi();
  registerIngestCommand(pi as never, cache);
  registerStagingTools(pi as never, cache);

  await vault.writeInbox("bad.md", "# Bad\n");
  await commands.get("wiki-ingest")?.handler("", commandContext(vault.root));
  const state = await vault.services.ingestService.status();

  await tools.get("wiki_stage_write")?.execute(
    "1",
    {
      kind: "source",
      action: "create",
      content: sourceMarkdown({
        id: state.source_id,
        sha256: "1".repeat(64),
        originalFile: state.input_original_name,
      }),
    },
    undefined,
    undefined,
    toolContext(vault.root),
  );

  await assert.rejects(
    async () =>
      tools.get("wiki_commit")?.execute("2", {}, undefined, undefined, toolContext(vault.root)),
    /commit refused/,
  );
  assert.equal((await vault.services.vault.snapshot()).sources.length, 0);

  const abandoned = await tools
    .get("wiki_abandon")
    ?.execute("3", {}, undefined, undefined, toolContext(vault.root));
  assert.match(abandoned?.content[0]?.text ?? "", /abandoned run/);
  assert.deepEqual(await vault.services.listRuns(), []);
  assert.equal((await vault.services.vault.listInbox()).length, 1);
});
