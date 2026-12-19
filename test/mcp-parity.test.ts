import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Value } from "typebox/value";
import { createWikiCore } from "../core/application/core.ts";
import { registerLintTool } from "../tools/wiki-lint.ts";
import { registerStagingTools } from "../tools/wiki-staging.ts";
import { readTools } from "../mcp/tools/read.ts";
import { writeTools } from "../mcp/tools/write.ts";
import { fakePi } from "./helpers/pi.ts";
import { makeHome, writeRegistry } from "./helpers/core.ts";

/**
 * Pi tools and MCP tools carry the same business arguments. MCP only adds the
 * transport-facing names (`wiki_read_*`, `wiki_write_*`) and the init tool that
 * has no Pi tool twin (Pi exposes init as a command).
 */
function stripDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripDescriptions);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === "description") continue;
      out[key] = stripDescriptions(entry);
    }
    return out;
  }
  return value;
}

function extensionSchemas(core: ReturnType<typeof createWikiCore>): Map<string, unknown> {
  const { pi, tools } = fakePi();
  registerLintTool(pi as never, core);
  registerStagingTools(pi as never, core);
  const schemas = new Map<string, unknown>();
  for (const [name, definition] of tools) {
    schemas.set(name, (definition as unknown as { parameters: unknown }).parameters);
  }
  return schemas;
}

async function makeCore(t: TestContext) {
  const home = await makeHome(t);
  await writeRegistry(home, {});
  const core = createWikiCore({ home });
  t.after(() => core.close());
  return core;
}

test("every Pi tool matches its MCP twin's arguments", async (t) => {
  const core = await makeCore(t);
  const extension = extensionSchemas(core);
  const write = new Map(writeTools(core).map((tool) => [tool.name, tool.input]));
  const read = new Map(readTools(core).map((tool) => [tool.name, tool.input]));

  const pairs: Array<[string, string]> = [
    ["wiki_search", "wiki_read_search"],
    ["wiki_read", "wiki_read_get"],
    ["wiki_lint", "wiki_write_lint"],
    ["wiki_ingest_next", "wiki_write_ingest_next"],
    ["wiki_allocate_id", "wiki_write_allocate_id"],
    ["wiki_stage_write", "wiki_write_stage_write"],
    ["wiki_stage_read", "wiki_write_stage_read"],
    ["wiki_stage_list", "wiki_write_stage_list"],
    ["wiki_commit", "wiki_write_commit"],
    ["wiki_abandon", "wiki_write_abandon"],
    ["wiki_index", "wiki_write_index"],
  ];
  for (const [piName, mcpName] of pairs) {
    const mcpSchema = read.get(mcpName) ?? write.get(mcpName);
    assert.ok(mcpSchema, `missing MCP tool ${mcpName}`);
    assert.deepEqual(stripDescriptions(mcpSchema), stripDescriptions(extension.get(piName)), `${piName} and ${mcpName} disagree on arguments`);
  }
});

test("MCP adds only wiki_write_init beyond the Pi tool surface", async (t) => {
  const core = await makeCore(t);
  const extension = extensionSchemas(core);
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
