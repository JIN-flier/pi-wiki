#!/usr/bin/env node
/**
 * Background Streamable HTTP MCP server.
 *
 *   node mcp/serve-http.ts
 *
 * Listens on 127.0.0.1:<server.port default 43127> at /mcp. The first start
 * requires a valid ~/.pi/pi-wiki.yaml; an empty `vaults: {}` registry is valid.
 */
import { createWikiCore } from "../core/application/core.ts";
import { describeWikiError } from "../core/domain/errors.ts";
import { readRegistryDisk } from "../core/bootstrap/registry.ts";
import { startHttpServer } from "./http.ts";

async function main(): Promise<void> {
  if (process.argv.length > 2) {
    console.error(`unknown argument: ${process.argv[2]}. Usage: node mcp/serve-http.ts`);
    process.exitCode = 1;
    return;
  }
  const disk = await readRegistryDisk();
  if (disk.status === "missing") {
    console.error("~/.pi/pi-wiki.yaml is missing; create a version: 1 registry (vaults may be empty) before starting the HTTP server");
    process.exitCode = 1;
    return;
  }
  if (disk.status === "invalid") {
    console.error(describeWikiError(disk.error));
    process.exitCode = 1;
    return;
  }
  const port = disk.snapshot.config.server.port;
  const core = createWikiCore({ activePort: port });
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
