/**
 * Read-only MCP server.
 *
 *   node mcp/serve-read.ts [--project <dir>]
 *
 * Speaks MCP over stdio. Answers from this project's vault and every vault the
 * project links in `.pi/pi-wiki.json`; it holds no code that can change any of
 * them.
 */
import { readCapability } from "./capabilities/read.ts";
import { projectFromArgs, serve } from "./cli.ts";

try {
  serve(readCapability(projectFromArgs(process.argv.slice(2))));
} catch (error) {
  // stdout belongs to the protocol, so a startup failure is a stderr line.
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
