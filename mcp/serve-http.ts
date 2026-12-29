#!/usr/bin/env node
import pkg from "../package.json" with { type: "json" };
import { describeWikiError } from "../core/domain/errors.ts";
import { manage, type Command } from "./daemon.ts";

const usage = `Usage: pi-wiki-mcp [start [--port PORT] [--foreground]]
       pi-wiki-mcp restart [--port PORT]
       pi-wiki-mcp stop | status
       pi-wiki-mcp --help | --version

Start runs in the background by default. Use --foreground for Ctrl+C.
The port defaults to server.port in ~/.pi/pi-wiki.yaml or 43127.`;

function parse(args: string[]): Command {
  const action = args.shift() ?? "start";
  if (action !== "start" && action !== "stop" && action !== "status" && action !== "restart") {
    throw new Error(`unknown argument: ${action}`);
  }
  let port: number | undefined;
  let foreground = false;
  while (args.length) {
    const arg = args.shift()!;
    if (arg === "--foreground" && action === "start" && !foreground) {
      foreground = true;
    } else if (arg === "--port" && (action === "start" || action === "restart") && port === undefined) {
      const value = args.shift() ?? "";
      port = Number(value);
      if (!/^\d+$/.test(value) || port < 1 || port > 65535) {
        throw new Error("--port must be an integer between 1 and 65535");
      }
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return action === "stop" || action === "status" ? { action } : { action, port, foreground };
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") return console.log(usage);
  if (args.length === 1 && args[0] === "--version") return console.log(pkg.version);
  let command: Command;
  try {
    command = parse(args);
  } catch (error) {
    console.error(describeWikiError(error) + "\n" + usage);
    process.exitCode = 2;
    return;
  }
  try {
    const result = await manage(command, import.meta.filename);
    if (process.send && process.env.PI_WIKI_MCP_CHILD) process.send(result);
    else console.log(result.message);
    process.exitCode = result.code;
  } catch (error) {
    const message = describeWikiError(error);
    if (process.send && process.env.PI_WIKI_MCP_CHILD) process.send({ message, code: 1 });
    console.error(message);
    process.exitCode = 1;
  }
}

if (import.meta.main) await main(process.argv.slice(2));
