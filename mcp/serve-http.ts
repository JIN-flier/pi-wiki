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

const LEGACY_FLAGS = ["--project", "--allow-linked"];

export function legacyStartupProblem(argv: string[], env: NodeJS.ProcessEnv): string | null {
  const legacy = argv.find((arg) => LEGACY_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
  if (legacy) {
    return `${legacy} is no longer supported: MCP has no project binding. Start node mcp/serve-http.ts with no arguments and use vault_label in tool calls; run scripts/migrate-config.ts to convert old project files.`;
  }
  if (env.PI_WIKI_ROOT) {
    return "PI_WIKI_ROOT is no longer supported: register vaults in ~/.pi/pi-wiki.yaml under vault_label and pass vault_label in tool calls.";
  }
  if (argv.length > 0) {
    return `unknown argument: ${argv[0]}. Usage: node mcp/serve-http.ts`;
  }
  return null;
}

async function main(): Promise<void> {
  const legacy = legacyStartupProblem(process.argv.slice(2), process.env);
  if (legacy) {
    console.error(legacy);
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

const invokedDirectly =
  process.argv[1] !== undefined && new URL(import.meta.url).pathname === process.argv[1];

if (invokedDirectly) {
  await main();
}
