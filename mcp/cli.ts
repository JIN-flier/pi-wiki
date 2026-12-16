/**
 * Shared entry plumbing for both servers: the `--project` flag, the stdio
 * connection, and closing the vault handles the process opened.
 *
 * The schema adapter lives here too, because this is the only place that talks
 * to the MCP SDK. TypeBox emits plain JSON Schema with no `~standard` key, and
 * `registerTool` refuses such an object (every request answers -32603), so each
 * schema is wrapped once with `fromJsonSchema`.
 */
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { Capability } from "./contract.ts";

/** Reported in `initialize`, and nothing else depends on it. */
const SERVER_VERSION = "0.2.0";

/** `--project <dir>`, defaulting to the directory the client started us in. */
export function projectFromArgs(argv: string[]): string {
  const flag = argv.indexOf("--project");
  const value = flag === -1 ? process.cwd() : argv[flag + 1];
  if (!value) throw new Error("--project needs a directory");
  const project = resolve(value);
  if (!statSync(project, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`--project ${project} is not a directory`);
  }
  return project;
}

/** Serve one capability over stdio until the client closes the pipe. */
export function serve(capability: Capability): void {
  const handle = serveStdio(() => {
    const server = new McpServer(
      { name: capability.name, version: SERVER_VERSION },
      {
        capabilities: {
          tools: {},
          ...(capability.resources.length > 0 ? { resources: {} } : {}),
        },
      },
    );

    for (const tool of capability.tools) {
      server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: fromJsonSchema(tool.input),
          annotations: { readOnlyHint: !tool.mutates },
        },
        async (args) => {
          const outcome = await tool.run(args);
          return {
            content: [{ type: "text", text: outcome.text }],
            ...(outcome.isError ? { isError: true } : {}),
          };
        },
      );
    }

    for (const resource of capability.resources) {
      server.registerResource(
        resource.name,
        resource.uri,
        { title: resource.title, mimeType: resource.mimeType },
        async (uri) => ({
          contents: [{ uri: uri.href, text: await resource.read(), mimeType: resource.mimeType }],
        }),
      );
    }

    return server;
  });

  const shutdown = (): void => {
    capability.close();
    void handle.close();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  // Synchronous by contract: a SQLite handle has to be closed before the exit.
  process.once("exit", () => capability.close());
}
