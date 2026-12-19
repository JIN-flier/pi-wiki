/**
 * One MCP server surface over Core. A fresh McpServer is built for each unit
 * of serving (each HTTP request, or each legacy stateless exchange); it holds
 * no run, project or vault state. Everything explicit lives in the tool call:
 * vault_label and run_id.
 */
import pkg from "../package.json" with { type: "json" };
import { fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import type { WikiCore } from "../core/application/core.ts";
import { describeWikiError } from "../core/domain/errors.ts";
import { readTools } from "./tools/read.ts";
import { writeTools } from "./tools/write.ts";

export const SERVER_NAME = "pi-wiki";
export const SERVER_VERSION = pkg.version;
export const LIBRARIES_URI = "wiki://libraries";

export function allTools(core: WikiCore) {
  return [...readTools(core), ...writeTools(core)];
}

export async function librariesJson(core: WikiCore): Promise<string> {
  const listing = await core.listLibraries();
  return JSON.stringify(
    {
      scope: listing.scope,
      libraries: listing.libraries,
      issues: listing.issues,
      notices: listing.notices,
      trust_note:
        "MCP does not identify a project and enforces no project-level authorization; any client that can reach this endpoint can call any registered vault label. managed/linked selection is a client Wiki Skill convention.",
    },
    null,
    2,
  );
}

export function createMcpServer(core: WikiCore): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {}, resources: {} } },
  );
  for (const tool of allTools(core)) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: fromJsonSchema(tool.input),
        annotations: { readOnlyHint: !tool.mutates },
      },
      async (args) => {
        try {
          const outcome = await tool.run(args);
          return {
            content: [{ type: "text", text: outcome.text }],
            ...(outcome.isError ? { isError: true } : {}),
          };
        } catch (error) {
          return {
            content: [{ type: "text", text: describeWikiError(error) }],
            isError: true,
          };
        }
      },
    );
  }
  server.registerResource(
    "libraries",
    LIBRARIES_URI,
    { title: "Wiki libraries", mimeType: "application/json" },
    async (uri) => ({
      contents: [{ uri: uri.href, text: await librariesJson(core), mimeType: "application/json" }],
    }),
  );
  return server;
}
