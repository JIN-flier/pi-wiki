/**
 * `/wiki-ingest [vault_label]` — hand the semantic work to the ingest skill,
 * one new inbox file at a time.
 *
 * A project with one managed vault can omit the label; with several, the label
 * is required. The run identity (vault_label and run_id) is returned by Core
 * and must be carried by every later tool call.
 */
import { dirname, join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { WikiCore } from "../core/application/core.ts";
import type { PreparedRun } from "../core/application/ingest-service.ts";
import { describeWikiError } from "../core/domain/errors.ts";
import { runIdentity } from "../tools/format.ts";
import { projectContextFrom } from "./context.ts";

const SKILL_PATH = join(
  dirname(import.meta.dirname),
  "skills",
  "wiki-ingest",
  "SKILL.md",
);

export function registerIngestCommand(pi: ExtensionAPI, core: WikiCore): void {
  pi.registerCommand("wiki-ingest", {
    description:
      "Ingest every new inbox document into one managed vault (staging, lint, recoverable commit)",
    handler: async (args, ctx) => handle(pi, core, args, ctx),
  });
}

async function handle(
  pi: ExtensionAPI,
  core: WikiCore,
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const project = projectContextFrom(ctx);
  const requested = args.trim();
  if (requested.split(/\s+/).length > 1) {
    notify(ctx, "usage: /wiki-ingest [vault_label]", "warning");
    return;
  }
  try {
    const listing = await core.listLibraries({ project });
    const managed = listing.libraries.filter((library) => library.access === "managed");
    let label = requested;
    if (!label) {
      if (managed.length === 0) {
        notify(
          ctx,
          "No managed vault in this project. Run /wiki-init <vault_label> <vault_path> first.",
          "warning",
        );
        return;
      }
      if (managed.length > 1) {
        notify(
          ctx,
          `Several managed vaults: ${managed.map((library) => library.label).join(", ")}. Use /wiki-ingest <vault_label>.`,
          "warning",
        );
        return;
      }
      label = managed[0]!.label;
    } else if (!managed.some((library) => library.label === label)) {
      notify(
        ctx,
        `"${label}" is not a managed vault of this project${
          managed.length > 0 ? `; managed: ${managed.map((library) => library.label).join(", ")}` : ""
        }`,
        "warning",
      );
      return;
    }

    const outcome = await core.prepareNext({ vault_label: label, project });
    if (outcome.kind === "empty") {
      const { already_ingested, quarantined, unreadable } = outcome.plan;
      notify(
        ctx,
        `Nothing new in ${label} inbox/ (${already_ingested} already ingested, ${quarantined} quarantined, ${unreadable} unreadable)`,
        unreadable > 0 ? "warning" : "info",
      );
      return;
    }

    notify(
      ctx,
      `Prepared ingest ${outcome.run_id} in ${label} for ${outcome.input_original_name}`,
      "info",
    );
    await pi.sendUserMessage(kickoff(outcome, label, SKILL_PATH));
  } catch (error) {
    notify(ctx, describeWikiError(error), "warning");
  }
}

function kickoff(run: PreparedRun, label: string, skillPath: string): string {
  return [
    `Ingest prepared by Core. Follow the wiki-ingest skill now.`,
    ``,
    `Read ${skillPath} before anything else, then read the input document yourself.`,
    ``,
    runIdentity(run, label),
    ``,
    `Pass vault_label on every wiki call. Add run_id for run-scoped calls only.`,
    `Do not edit published files, the manifest or the search index directly. Do not invent ids.`,
    ``,
    `Order of work:`,
    `1. Read the input document and write the source note with wiki_stage_write (kind source).`,
    `2. Search existing knowledge with wiki_search before extracting notes.`,
    `3. Classify each new note before calling wiki_allocate_id. Stage it with the same type and returned id. When staging a knowledge note, pass the allocated/published id and matching type as top-level wiki_stage_write arguments. For updates, keep the published id and type.`,
    `4. Update or create the map and index.md only when the new knowledge needs navigation.`,
    `5. Call wiki_lint with scope staged. Fix candidates and lint again. If the input cannot be processed, call wiki_abandon with failure_reason and skip to step 7.`,
    `6. Call wiki_commit only after lint passes. If it reports new errors, follow the skill's recovery steps.`,
    `7. After a successful commit or a recorded failure, call wiki_ingest_next. Repeat with the new run until it reports done.`,
    `8. Report the source id, each created or updated note's id, type and title, and any omissions.`,
  ].join("\n");
}

export function notify(
  ctx: ExtensionCommandContext,
  message: string,
  level: "info" | "warning" | "error",
): void {
  if (ctx.hasUI) ctx.ui.notify(message, level);
}
