import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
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

test("read-only flags are accurate on both surfaces", async (t) => {
  const core = await makeCore(t);
  for (const tool of readTools(core)) assert.equal(tool.mutates, false, `${tool.name} must be read-only`);
  const readOnlyOnWrite = writeTools(core).filter((tool) => !tool.mutates).map((tool) => tool.name).sort();
  assert.deepEqual(readOnlyOnWrite, ["wiki_write_lint", "wiki_write_stage_list", "wiki_write_stage_read"]);
});

test("every MCP tool except init requires vault_label; run-scoped tools require run_id", async (t) => {
  const core = await makeCore(t);
  for (const tool of [...readTools(core), ...writeTools(core)]) {
    const props = (tool.input as { properties?: Record<string, unknown>; required?: string[] }).properties ?? {};
    if (tool.name !== "wiki_write_init") {
      assert.ok("vault_label" in props, `${tool.name} lacks vault_label`);
    }
    if (
      [
        "wiki_write_allocate_id",
        "wiki_write_stage_write",
        "wiki_write_stage_read",
        "wiki_write_stage_list",
        "wiki_write_commit",
        "wiki_write_abandon",
      ].includes(tool.name)
    ) {
      assert.ok("run_id" in props, `${tool.name} lacks run_id`);
    }
  }
});
