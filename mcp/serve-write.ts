/**
 * Read-write MCP server.
 *
 *   node mcp/serve-write.ts [--project <dir>]
 *
 * Speaks MCP over stdio. Owns the vault this project writes to: init, the
 * multi-turn ingest session, staging, lint, commit, abandon and index.
 */
import { writeCapability } from "./capabilities/write.ts";
import { projectFromArgs, serve } from "./cli.ts";

try {
  serve(writeCapability(projectFromArgs(process.argv.slice(2))));
} catch (error) {
  // stdout belongs to the protocol, so a startup failure is a stderr line.
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
