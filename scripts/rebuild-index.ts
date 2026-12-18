#!/usr/bin/env node
/**
 * Rebuild the SQLite index of a labelled vault from published Markdown.
 *
 *   npm run rebuild:index -- <vault_label> [--project <dir>]
 */
import { resolve } from "node:path";
import { createWikiCore } from "../core/application/core.ts";
import { describeWikiError } from "../core/domain/errors.ts";

function parseArgs(argv: string[]): { label: string; project: string } | { error: string } {
  const positional: string[] = [];
  let project = process.cwd();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--project") {
      const value = argv[index + 1];
      if (!value) return { error: "--project needs a directory" };
      project = resolve(value);
      index += 1;
    } else if (arg.startsWith("--")) {
      return { error: `unknown option ${arg}` };
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) {
    return {
      error:
        "usage: npm run rebuild:index -- <vault_label> [--project <dir>]\n" +
        "Direct vault root paths are no longer accepted; register the vault and pass its vault_label.",
    };
  }
  return { label: positional[0]!, project };
}

const parsed = parseArgs(process.argv.slice(2));
if ("error" in parsed) {
  console.error(parsed.error);
  process.exitCode = 2;
} else {
  const core = createWikiCore();
  try {
    const status = await core.index({
      vault_label: parsed.label,
      action: "rebuild",
      project: { root: parsed.project },
    });
    console.log(`rebuilt index: ${status.documents} documents at ${status.rebuiltAt}`);
    if (status.vectorError) console.warn("Vector unavailable:", status.vectorError);
  } catch (error) {
    console.error(describeWikiError(error));
    process.exitCode = 1;
  } finally {
    core.close();
  }
}
