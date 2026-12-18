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
    `vault_label: ${label}`,
    `run_id: ${run.run_id}`,
    `source_id: ${run.source_id}`,
    `input: ${run.input_path}`,
    `original_file: ${run.input_original_name}`,
    `sha256: ${run.input_sha256}`,
    `staging: ingest-${run.run_id}`,
    `remaining: ${run.remaining}`,
    ``,
    `Carry both vault_label and run_id in every tool call.`,
    `Work only through these tools: wiki_search, wiki_read, wiki_stage_write, wiki_stage_read, wiki_stage_list, wiki_lint, wiki_commit, wiki_ingest_next.`,
    `Do not edit published files, .wiki/manifest.json or .wiki/index.db directly. Do not invent ids.`,
    ``,
    `Order of work:`,
    `1. Read the input document and write the source note with wiki_stage_write (kind source).`,
    `2. Search existing knowledge with wiki_search before extracting notes.`,
    `3. Stage each knowledge note: kind knowledge, type concept|method|topic|question. For a subject already covered, stage action update with its published id and type. Reuse the id the tool returns when you rewrite a candidate.`,
    `4. Update or create the map and index.md only when the new knowledge needs navigation.`,
    `5. Call wiki_lint with scope staged, fix every reported error in staging, and repeat until it passes.`,
    `6. Call wiki_commit. It re-runs lint and publishes only on a pass.`,
    `7. After wiki_commit succeeds, call wiki_ingest_next and repeat this order for the file it returns until it reports done.`,
    `8. Report: source id, knowledge created or updated (id + title), and anything you deliberately left out.`,
  ].join("\n");
}

export function notify(
  ctx: ExtensionCommandContext,
  message: string,
  level: "info" | "warning" | "error",
): void {
  if (ctx.hasUI) ctx.ui.notify(message, level);
}
