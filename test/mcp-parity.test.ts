import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Value } from "typebox/value";
import { createWikiCore } from "../core/application/core.ts";
import { allocateId, stageWrite } from "../tools/contracts.ts";
import { registerLintTool } from "../tools/wiki-lint.ts";
import { registerStagingTools } from "../tools/wiki-staging.ts";
import { readTools } from "../mcp/tools/read.ts";
import { writeTools } from "../mcp/tools/write.ts";
import { fakePi } from "./helpers/pi.ts";
import { makeHome, writeRegistry } from "./helpers/core.ts";

function extensionTools(core: ReturnType<typeof createWikiCore>) {
  const { pi, tools } = fakePi();
  registerLintTool(pi as never, core);
  registerStagingTools(pi as never, core);
  return tools;
}

async function makeCore(t: TestContext) {
  const home = await makeHome(t);
  await writeRegistry(home, {});
  const core = createWikiCore({ home });
  t.after(() => core.close());
  return core;
}

test("Pi and MCP agree on schemas and forward only business arguments to Core", async (t) => {
  const core = await makeCore(t);
  const extension = extensionTools(core);
  const mcp = new Map([...readTools(core), ...writeTools(core)].map((tool) => [tool.name, tool]));
  const vault = { vault_label: "test" };
  const run = { ...vault, run_id: "run" };
  const cases: [string, string, keyof typeof core, Record<string, unknown>][] = [
    ["wiki_search", "wiki_read_search", "search", { ...vault, query: "topic", top_k: 2 }],
    ["wiki_read", "wiki_read_get", "read", { ...vault, id: "note", path: "wiki/note.md" }],
    ["wiki_lint", "wiki_write_lint", "lint", { ...run, target: ["index.md"] }],
    ["wiki_ingest_next", "wiki_write_ingest_next", "prepareNext", vault],
    ["wiki_allocate_id", "wiki_write_allocate_id", "allocateId", { ...run, type: "method", slug: "test" }],
    ["wiki_stage_write", "wiki_write_stage_write", "stageWrite", {
      ...run, kind: "knowledge", type: "method", content: "# Note", action: "update", id: "note", slug: "test",
    }],
    ["wiki_stage_read", "wiki_write_stage_read", "stageRead", { ...run, path: "changes/index.md" }],
    ["wiki_stage_list", "wiki_write_stage_list", "stageList", run],
    ["wiki_commit", "wiki_write_commit", "commit", run],
    ["wiki_abandon", "wiki_write_abandon", "abandon", { ...run, failure_reason: "empty input" }],
    ["wiki_index", "wiki_write_index", "index", { ...vault, action: "rebuild" }],
  ];
  const ctx = { cwd: "/project", hasUI: false, isProjectTrusted: () => false };
  for (const [piName, mcpName, method, fields] of cases) {
    const piTool = extension.get(piName)!;
    const mcpTool = mcp.get(mcpName)!;
    assert.deepEqual(mcpTool.input, Reflect.get(piTool, "parameters"), piName);
    assert.ok(Value.Check(mcpTool.input, fields), piName);
    const stop = new Error("reached Core");
    const spy = t.mock.method(core, method, async () => { throw stop; });
    const input = { ...fields, project: { root: "/untrusted" }, vault_labels: ["extra"] };
    await assert.rejects(piTool.execute("id", input, undefined, undefined, ctx), stop);
    await assert.rejects(mcpTool.run(input), stop);
    const expected = method === "lint" ? { ...fields, scope: "staged" } : fields;
    assert.deepEqual(spy.mock.calls.map((call) => call.arguments), [
      [{ ...expected, project: { root: ctx.cwd, trusted: false } }],
      [expected],
    ], method);
  }
});

test("MCP adds only wiki_write_init beyond the Pi tool surface", async (t) => {
  const core = await makeCore(t);
  const extension = extensionTools(core);
  const mcpNames = new Set([...readTools(core), ...writeTools(core)].map((tool) => tool.name));
  const expected = new Set([
    "wiki_read_search",
    "wiki_read_get",
    "wiki_write_init",
    ...Array.from(extension.keys()).filter((name) => name !== "wiki_search" && name !== "wiki_read").map((name) => `wiki_write_${name.slice("wiki_".length)}`),
  ]);
  assert.deepEqual([...mcpNames].sort(), [...expected].sort());
});

test("MCP tools advertise the expected read-only flags", async (t) => {
  const core = await makeCore(t);
  for (const tool of readTools(core)) assert.equal(tool.mutates, false, `${tool.name} must be read-only`);
  const readOnlyOnWrite = writeTools(core).filter((tool) => !tool.mutates).map((tool) => tool.name).sort();
  assert.deepEqual(readOnlyOnWrite, ["wiki_write_lint", "wiki_write_stage_list", "wiki_write_stage_read"]);
});

test("every MCP tool requires vault_label and run-scoped tools require run_id", async (t) => {
  const core = await makeCore(t);
  const runScoped = new Set([
    "wiki_write_allocate_id",
    "wiki_write_stage_write",
    "wiki_write_stage_read",
    "wiki_write_stage_list",
    "wiki_write_commit",
    "wiki_write_abandon",
  ]);
  for (const tool of [...readTools(core), ...writeTools(core)]) {
    const { properties, required } = tool.input as { properties: Record<string, unknown>; required: string[] };
    const fields = runScoped.has(tool.name) ? ["vault_label", "run_id"] : ["vault_label"];
    for (const field of fields) {
      assert.ok(field in properties, tool.name + " lacks " + field);
      assert.ok(required.includes(field), tool.name + " must require " + field);
    }
  }
});

test("slug guidance distinguishes the allocation preview from the first staged name", () => {
  const preview = Reflect.get(allocateId.schema.properties.slug, "description");
  const write = Reflect.get(stageWrite.schema.properties.slug, "description");
  assert.match(preview, /preview/i);
  assert.doesNotMatch(preview, /required|title/i);
  assert.match(write, /title/i);
  for (const description of [preview, write]) assert.match(description, /without an extension/i);
});

test("search and lint schemas reject invalid limits and scopes", async (t) => {
  const core = await makeCore(t);
  const search = readTools(core).find((tool) => tool.name === "wiki_read_search")!;
  const lint = writeTools(core).find((tool) => tool.name === "wiki_write_lint")!;
  const args = { vault_label: "test", query: "q" };
  assert.ok(Value.Check(search.input, { ...args, top_k: 1 }));
  for (const top_k of [0, -1, 0.5]) assert.equal(Value.Check(search.input, { ...args, top_k }), false);
  const invalid = { vault_label: "test", scope: "typo" };
  assert.equal(Value.Check(lint.input, invalid), false);
  await assert.rejects(lint.run(invalid), { code: "INVALID_INPUT" });
});
