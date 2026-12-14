/**
 * `/wiki-init` — initialise a wiki vault in the project directory, in place.
 *
 * Copies the template directly, without opening a session or calling a model.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { TEMPLATE_ROOT } from "../core/bootstrap/config.ts";
import { describeInit, initialiseVault } from "../core/application/init-service.ts";
import { notify } from "./wiki-ingest.ts";

export function registerInitCommand(pi: ExtensionAPI): void {
  pi.registerCommand("wiki-init", {
    description: "Initialise a wiki vault in this directory (copies the template, no model call)",
    handler: async (args, ctx) => handle(args, ctx),
  });
}

async function handle(args: string, ctx: ExtensionCommandContext): Promise<void> {
  // One directory only: the project the session runs in.
  if (args.trim()) {
    notify(ctx, "/wiki-init takes no arguments; it initialises the current directory", "warning");
    return;
  }
  const outcome = await initialiseVault(ctx.cwd, { templateRoot: TEMPLATE_ROOT });
  const report = describeInit(outcome);
  notify(ctx, report.lines.join("\n"), report.level);
}
