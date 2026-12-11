/**
 * `/wiki-ingest [file_path]` — open a staging run and hand the semantic work to
 * the ingest skill. Core owns identity, staging, validation and publication.
 */
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { ServiceCache } from "../core/bootstrap/create-services.ts";
import type { PreparedRun } from "../core/application/ingest-service.ts";

const SKILL_PATH = join(dirname(import.meta.dirname), "..", "skills", "wiki-ingest", "SKILL.md");

export function registerIngestCommand(pi: ExtensionAPI, cache: ServiceCache): void {
  pi.registerCommand("wiki-ingest", {
    description: "Ingest one document into the wiki (staging, lint, recoverable commit)",
    handler: async (args, ctx) => handle(pi, cache, args, ctx),
  });
}

async function handle(
  pi: ExtensionAPI,
  cache: ServiceCache,
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const services = await cache.get(ctx);
  const input = args.trim().replace(/^["']|["']$/g, "");
  const outcome = await services.ingestService.prepare(input || undefined);

  if (outcome.kind === "duplicate") {
    notify(
      ctx,
      `Already ingested: ${outcome.existing.id} (${outcome.existing.path}). Nothing staged.`,
      "warning",
    );
    return;
  }

  notify(ctx, `Prepared ingest ${outcome.run_id} for ${outcome.input_original_name}`, "info");
  await pi.sendUserMessage(kickoff(outcome, services.stagingRoot, services.config.schema.version));
}

function kickoff(run: PreparedRun, stagingRoot: string, schemaVersion: number): string {
  return [
    `Ingest prepared by Core. Follow the wiki-ingest skill now.`,
    ``,
    `Read ${SKILL_PATH} before anything else, then read the input document yourself.`,
    ``,
    `run_id: ${run.run_id}`,
    `source_id: ${run.source_id}`,
    `input: ${run.input_path}`,
    `original_file: ${run.input_original_name}`,
    `sha256: ${run.input_sha256}`,
    `staging: ${join(stagingRoot, `ingest-${run.run_id}`)}`,
    `schema_version: ${schemaVersion}`,
    ``,
    `Work only through these tools: wiki_search, wiki_read, wiki_stage_write, wiki_stage_read, wiki_stage_list, wiki_lint, wiki_commit.`,
    `Do not edit published files, .wiki/manifest.json or .wiki/index.db directly. Do not invent ids.`,
    ``,
    `Order of work:`,
    `1. Read the input document and write the source note with wiki_stage_write (kind source).`,
    `2. Search existing knowledge with wiki_search before extracting notes.`,
    `3. Stage each knowledge note: kind knowledge, type concept|method|topic|question. For a subject already covered, stage action update with its published id and type. Reuse the id the tool returns when you rewrite a candidate.`,
    `4. Update or create the map and index.md only when the new knowledge needs navigation.`,
    `5. Call wiki_lint with scope staged, fix every reported error in staging, and repeat until it passes.`,
    `6. Call wiki_commit. It re-runs lint and publishes only on a pass.`,
    `7. Report: source id, knowledge created or updated (id + title), and anything you deliberately left out.`,
  ].join("\n");
}

export function notify(ctx: ExtensionCommandContext, message: string, level: "info" | "warning" | "error"): void {
  if (ctx.hasUI) ctx.ui.notify(message, level);
}
