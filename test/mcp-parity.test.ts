import assert from "node:assert/strict";
import { test } from "node:test";
import { ServiceCache } from "../core/bootstrap/create-services.ts";
import { registerLintTool } from "../tools/wiki-lint.ts";
import { registerStagingTools } from "../tools/wiki-staging.ts";
import { readTools } from "../mcp/tools/read.ts";
import { writeTools } from "../mcp/tools/write.ts";
import type { ToolSpec } from "../mcp/contract.ts";
import { fakePi } from "./helpers/pi.ts";

/**
 * Two surfaces, one schema each.
 *
 * The extension registers `wiki_lint`; the MCP write server registers
 * `wiki_write_lint`. Both are hand-written, so nothing but this test stops one
 * from gaining a parameter the other lacks. It compares the arguments a caller
 * must satisfy, which is the part that silently breaks, and ignores the prose.
 *
 * The write surface is a 1:1 rename. The read surface is not: the extension's
 * `wiki_search` answers from the project vault only, while `wiki_read_search`
 * answers from every vault the project links, and takes no library argument
 * because fusion decides. `wiki_read_get` gains a `library` selector for the
 * same reason. Those two differences are asserted, not waved through.
 */
const unusedServices = (): Promise<never> => {
  throw new Error("handlers must not run during a parity check");
};

function extensionSchemas(): Map<string, unknown> {
  const { pi, tools } = fakePi();
  const cache = new ServiceCache();
  registerLintTool(pi as never, cache);
  registerStagingTools(pi as never, cache);
  const schemas = new Map<string, unknown>();
  for (const [name, definition] of tools) {
    schemas.set(name, (definition as unknown as { parameters: unknown }).parameters);
  }
  cache.closeAll();
  return schemas;
}

/** MCP names keyed the way the extension names the same task. */
function mcpWriteSchemas(): Map<string, unknown> {
  const schemas = new Map<string, unknown>();
  for (const tool of writeTools("/nonexistent", unusedServices)) {
    assert.ok(tool.name.startsWith("wiki_write_"), `${tool.name} is on the write server without its prefix`);
    schemas.set(`wiki_${tool.name.slice("wiki_write_".length)}`, tool.input);
  }
  return schemas;
}

function mcpRead(finder: (tools: ToolSpec[]) => ToolSpec | undefined): ToolSpec {
  const tool = finder(readTools("/nonexistent", { open: unusedServices, ordered: unusedServices, closeAll: () => undefined } as never));
  assert.ok(tool, "read tool is missing");
  return tool;
}

test("every extension tool has a write-server twin with the same arguments", () => {
  const extension = extensionSchemas();
  const writeOnly = new Set(["wiki_search", "wiki_read"]); // answered by the read server
  const mcp = mcpWriteSchemas();

  const missing = [...extension.keys()].filter((name) => !writeOnly.has(name) && !mcp.has(name));
  assert.deepEqual(missing, [], `MCP write server is missing: ${missing.join(", ")}`);

  for (const [name, schema] of extension) {
    if (writeOnly.has(name)) continue;
    assert.deepEqual(mcp.get(name), schema, `${name} and its write-server twin disagree on their arguments`);
  }
});

test("the write server adds no tool the extension does not have", () => {
  const extension = extensionSchemas();
  // `/wiki-init` is a command in Pi, and MCP has no command channel the model
  // can call, so it becomes a tool there. That is the only legitimate addition.
  const fromCommands = new Set(["wiki_init"]);
  const extra = [...mcpWriteSchemas().keys()].filter(
    (name) => !extension.has(name) && !fromCommands.has(name),
  );
  assert.deepEqual(extra, [], `MCP write server invents: ${extra.join(", ")}`);
});

test("the read server answers the two extension reads, with the differences named", () => {
  const extension = extensionSchemas();
  const search = mcpRead((tools) => tools.find((tool) => tool.name === "wiki_read_search"));
  const get = mcpRead((tools) => tools.find((tool) => tool.name === "wiki_read_get"));

  assert.deepEqual(search.input, extension.get("wiki_search"), "wiki_read_search drifted from wiki_search");

  // A linked vault is addressed by label, which the local-only extension read never needed.
  const getProps = Object.keys((get.input as { properties: Record<string, unknown> }).properties).sort();
  const extensionProps = Object.keys(
    (extension.get("wiki_read") as { properties: Record<string, unknown> }).properties,
  ).sort();
  assert.deepEqual(getProps, [...extensionProps, "library"].sort());
});

test("only the read server's tools claim to be read-only; the read server claims it for both", () => {
  for (const tool of readTools("/nonexistent", {
    open: unusedServices,
    ordered: unusedServices,
    closeAll: () => undefined,
  } as never)) {
    assert.equal(tool.mutates, false, `${tool.name} claims to mutate`);
  }
  const readOnlyOnWrite = writeTools("/nonexistent", unusedServices)
    .filter((tool) => !tool.mutates)
    .map((tool) => tool.name)
    .sort();
  assert.deepEqual(readOnlyOnWrite, ["wiki_write_lint", "wiki_write_stage_list", "wiki_write_stage_read"]);
});
