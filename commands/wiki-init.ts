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
import { parseInitTokens, type InitArgs } from "./init-args.ts";
import { notify } from "./wiki-ingest.ts";
import { projectContextFrom } from "./context.ts";

export function registerInitCommand(pi: ExtensionAPI, core: WikiCore): void {
  pi.registerCommand("wiki-init", {
    description: "Initialise a labelled vault: /wiki-init <vault_label> <vault_path>",
    handler: async (args, ctx) => handle(core, args, ctx),
  });
}

export type { InitArgs } from "./init-args.ts";

export function parseInitArgs(args: string): InitArgs | { error: string } {
  const tokens = args.match(/"[^"]*"|'[^']*'|\S+/g)?.map((token) => token.replace(/^["']|["']$/g, "")) ?? [];
  return parseInitTokens(tokens, "pi");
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
