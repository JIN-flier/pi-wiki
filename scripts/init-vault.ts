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
import { parseInitTokens } from "../commands/init-args.ts";
import { createWikiCore } from "../core/application/core.ts";
import { describeWikiError } from "../core/domain/errors.ts";
import { renderInitResult } from "../core/application/vault-init.ts";

if (import.meta.main) {
  const parsed = parseInitTokens(process.argv.slice(2), "cli");
  if ("error" in parsed) {
    console.error(parsed.error);
    process.exitCode = 1;
  } else {
    const core = createWikiCore();
    try {
      const result = await core.init({
        vault_label: parsed.vault_label,
        vault_path: parsed.vault_path,
        project: { root: resolve(parsed.project ?? process.cwd()) },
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
