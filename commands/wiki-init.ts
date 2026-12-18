/**
 * `/wiki-init <vault_label> <vault_path>` — initialise a labelled vault and
 * register it in the user-level registry and the current project config.
 *
 * The command passes the host's project context to Core; Core owns all config
 * writes, conflict checks and verification.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { WikiCore } from "../core/application/core.ts";
import { describeWikiError } from "../core/domain/errors.ts";
import { renderInitResult } from "../core/application/vault-init.ts";
import { notify } from "./wiki-ingest.ts";
import { projectContextFrom } from "./context.ts";

export function registerInitCommand(pi: ExtensionAPI, core: WikiCore): void {
  pi.registerCommand("wiki-init", {
    description: "Initialise a labelled vault: /wiki-init <vault_label> <vault_path>",
    handler: async (args, ctx) => handle(core, args, ctx),
  });
}

export interface InitArgs {
  vault_label: string;
  vault_path: string;
}

export function parseInitArgs(args: string): InitArgs | { error: string } {
  const tokens = args.match(/"[^"]*"|'[^']*'|\S+/g)?.map((token) => token.replace(/^["']|["']$/g, "")) ?? [];
  let label: string | undefined;
  let path: string | undefined;
  const positional: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--label" || token === "--vault-label") {
      label = tokens[index + 1];
      index += 1;
    } else if (token === "--path" || token === "--vault-path") {
      path = tokens[index + 1];
      index += 1;
    } else if (token.startsWith("--")) {
      return { error: `unknown option ${token}; usage: /wiki-init <vault_label> <vault_path>` };
    } else {
      positional.push(token);
    }
  }
  if (!label) label = positional.shift();
  if (!path) path = positional.shift();
  if (!label || !path || positional.length > 0) {
    return { error: "usage: /wiki-init <vault_label> <vault_path> (relative paths are resolved against this project)" };
  }
  return { vault_label: label, vault_path: path };
}

async function handle(core: WikiCore, args: string, ctx: ExtensionCommandContext): Promise<void> {
  const parsed = parseInitArgs(args);
  if ("error" in parsed) {
    notify(ctx, parsed.error, "warning");
    return;
  }
  try {
    const result = await core.init({
      vault_label: parsed.vault_label,
      vault_path: parsed.vault_path,
      project: { root: projectContextFrom(ctx).root },
      source: "pi",
    });
    const report = renderInitResult(result);
    notify(ctx, report.lines.join("\n"), report.level);
  } catch (error) {
    notify(ctx, describeWikiError(error), "warning");
  }
}
