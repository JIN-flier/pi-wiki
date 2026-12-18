#!/usr/bin/env node
/**
 * Local vault init through the same Core init the Pi command and MCP tool use.
 *
 *   node scripts/init-vault.ts <vault_label> <vault_path> [--project <dir>]
 *
 * The local project context defaults to the current directory; relative
 * target paths are resolved against that project directory. The global
 * registry gets the label -> path mapping and the project `.pi/pi-wiki.json`
 * gets the label under managed-vaults.
 */
import { resolve } from "node:path";
import { createWikiCore } from "../core/application/core.ts";
import { describeWikiError } from "../core/domain/errors.ts";
import { renderInitResult } from "../core/application/vault-init.ts";

function parseArgs(argv: string[]): { label: string; path: string; project: string } | { error: string } {
  const positional: string[] = [];
  let project = process.cwd();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--project") {
      const value = argv[index + 1];
      if (!value) return { error: "--project needs a directory" };
      project = resolve(value);
      index += 1;
    } else if (arg === "--label" || arg === "--vault-label") {
      const value = argv[index + 1];
      if (!value) return { error: `${arg} needs a label` };
      positional.push(value);
      index += 1;
    } else if (arg === "--path" || arg === "--vault-path") {
      const value = argv[index + 1];
      if (!value) return { error: `${arg} needs a path` };
      positional.push(value);
      index += 1;
    } else if (arg.startsWith("--")) {
      return { error: `unknown option ${arg}` };
    } else {
      positional.push(arg);
    }
  }
  if (positional.length === 1) {
    return {
      error:
        "usage: node scripts/init-vault.ts <vault_label> <vault_path> [--project <dir>]\n" +
        "The old single-path form is gone: a vault is located by a globally unique vault_label.",
    };
  }
  if (positional.length !== 2) {
    return { error: "usage: node scripts/init-vault.ts <vault_label> <vault_path> [--project <dir>]" };
  }
  return { label: positional[0]!, path: positional[1]!, project };
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename);

if (invokedDirectly) {
  const parsed = parseArgs(process.argv.slice(2));
  if ("error" in parsed) {
    console.error(parsed.error);
    process.exitCode = 1;
  } else {
    const core = createWikiCore();
    try {
      const result = await core.init({
        vault_label: parsed.label,
        vault_path: parsed.path,
        project: { root: parsed.project },
        source: "cli",
      });
      const report = renderInitResult(result);
      for (const line of report.lines) console.log(line);
    } catch (error) {
      console.error(describeWikiError(error));
      process.exitCode = 1;
    } finally {
      core.close();
    }
  }
}
