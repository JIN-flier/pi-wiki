/**
 * Read-only MCP server.
 *
 *   node mcp/serve-read.ts [--project <dir>] [--allow-linked]
 *
 * Speaks MCP over stdio. Answers from this project's vault by default.
 * Pass `--allow-linked` to include libraries in `.pi/pi-wiki.json`.
 */
import { readCapability } from "./capabilities/read.ts";
import { projectFromArgs, serve } from "./cli.ts";

try {
  const args = process.argv.slice(2);
  serve(readCapability(projectFromArgs(args), { allowLinked: args.includes("--allow-linked") }));
} catch (error) {
  // stdout belongs to the protocol, so a startup failure is a stderr line.
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
