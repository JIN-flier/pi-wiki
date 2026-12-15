/**
 * `/wiki-ingest` — hand the semantic work to the ingest skill, one new inbox
 * file at a time. Core owns the queue, identity, staging, validation and
 * publication; the skill calls `wiki_ingest_next` to advance the batch.
 */
import { dirname, join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { ServiceCache } from "../core/bootstrap/create-services.ts";
import type { PreparedRun } from "../core/application/ingest-service.ts";

const SKILL_PATH = join(
  dirname(import.meta.dirname),
  "skills",
  "wiki-ingest",
  "SKILL.md",
);

export function registerIngestCommand(
  pi: ExtensionAPI,
  cache: ServiceCache,
): void {
  pi.registerCommand("wiki-ingest", {
    description:
      "Ingest every new inbox document into the wiki (staging, lint, recoverable commit)",
    handler: async (args, ctx) => handle(pi, cache, args, ctx),
  });
}

async function handle(
  pi: ExtensionAPI,
  cache: ServiceCache,
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  // The path argument is gone. Say so instead of silently ingesting something else.
  if (args.trim()) {
    notify(
      ctx,
      "/wiki-ingest takes no arguments; it works through every new inbox file in order",
      "warning",
    );
    return;
  }
  const services = await cache.get(ctx);
  const outcome = await services.ingestService.prepareNext();

  if (outcome.kind === "empty") {
    const { already_ingested, quarantined, unreadable } = outcome.plan;
    notify(
      ctx,
      `Nothing new in inbox/ (${already_ingested} already ingested, ${quarantined} quarantined, ${unreadable} unreadable)`,
      unreadable > 0 ? "warning" : "info",
    );
    return;
  }

  notify(
    ctx,
    `Prepared ingest ${outcome.run_id} for ${outcome.input_original_name}`,
    "info",
  );
  await pi.sendUserMessage(
    kickoff(outcome, services.stagingRoot, services.config.schema.version),
  );
}

function kickoff(
  run: PreparedRun,
  stagingRoot: string,
  schemaVersion: number,
): string {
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
    `remaining: ${run.remaining}`,
    ``,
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
