#!/usr/bin/env node
/**
 * Background Streamable HTTP MCP server.
 *
 *   node mcp/serve-http.ts
 *
 * Listens on 127.0.0.1:<server.port default 43127> at /mcp. The first start
 * requires a valid ~/.pi/pi-wiki.yaml; an empty `vaults: {}` registry is valid.
 */
import { startServerCore } from "../core/application/core.ts";
import { describeWikiError } from "../core/domain/errors.ts";
import { startHttpServer } from "./http.ts";

async function main(): Promise<void> {
  if (process.argv.length > 2) {
    console.error(`unknown argument: ${process.argv[2]}. Usage: node mcp/serve-http.ts`);
    process.exitCode = 1;
    return;
  }
  let server;
  try {
    server = await startServerCore();
  } catch (error) {
    console.error(describeWikiError(error));
    process.exitCode = 1;
    return;
  }
  const { core, port } = server;
  let running;
  try {
    running = await startHttpServer({ core, port });
  } catch (error) {
    core.close();
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  console.error(`pi-wiki MCP listening on ${running.url}`);

  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    void running.close().then(() => {
      process.exitCode = 0;
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (import.meta.main) {
  await main();
}
