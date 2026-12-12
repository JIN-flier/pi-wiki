/**
 * `/wiki-query <question> [--top-k N]` — retrieve from every library the
 * project can read, fuse, build context, and let the agent answer with
 * citations. Core never calls the model itself.
 *
 * The command reports what it could not read. A linked vault that is missing,
 * unreadable or from another schema changes the answer, so the user hears about
 * it in the same turn instead of wondering why a note "disappeared".
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { ServiceCache } from "../core/bootstrap/create-services.ts";
import {
  NO_LIBRARY_MESSAGE,
  type FederatedQueryResult,
} from "../core/application/federated-query-service.ts";
import { LIBRARIES_FILE } from "../core/bootstrap/libraries.ts";
import { notify } from "./wiki-ingest.ts";

export function registerQueryCommand(pi: ExtensionAPI, cache: ServiceCache): void {
  pi.registerCommand("wiki-query", {
    description: "Ask the wiki a question (hybrid retrieval + cited answer)",
    handler: async (args, ctx) => handle(pi, cache, args, ctx),
  });
}

async function handle(
  pi: ExtensionAPI,
  cache: ServiceCache,
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const parsed = parseArgs(args);
  if (!parsed.question) {
    notify(ctx, "usage: /wiki-query \"<question>\" [--top-k N]", "warning");
    return;
  }

  const service = await cache.federation(ctx);
  let result: FederatedQueryResult;
  try {
    result = await service.query(parsed.question, { topK: parsed.topK });
  } catch (error) {
    if (error instanceof Error && error.message === NO_LIBRARY_MESSAGE) {
      notify(
        ctx,
        `No vault to answer from. Run /wiki-init in this project, or list another vault in ${LIBRARIES_FILE}.`,
        "warning",
      );
      return;
    }
    throw error;
  }

  const warnings = [
    ...result.issues.map((issue) => `${issue.code}: ${issue.root} — ${issue.message}`),
    ...result.reports
      .filter((report) => report.status !== "ok")
      .map(
        (report) =>
          `${report.library.label}: ${report.status}${report.detail ? ` — ${report.detail}` : ""}`,
      ),
  ];
  if (warnings.length > 0) notify(ctx, warnings.join("\n"), "warning");

  if (result.hits.length === 0) {
    notify(ctx, "No retrieval hits. Nothing to answer from.", "warning");
    await pi.sendUserMessage(
      [
        `Question: ${parsed.question}`,
        ``,
        `Retrieval returned no knowledge or source. Tell the user the wiki has no basis for this question, and name what would need to be ingested. Do not answer from general knowledge.`,
      ].join("\n"),
    );
    return;
  }

  const failures = result.reports.flatMap((report) => report.failures ?? []);
  const failureNote =
    failures.length > 0
      ? `\n\nRetriever failures (degraded result): ${failures
          .map((failure) => `${failure.retriever}: ${failure.message}`)
          .join("; ")}`
      : "";

  const answered = result.reports.filter((report) => report.status !== "failed");
  const example = answered[0]?.library.label ?? "local";
  const citation =
    answered.length >= 2
      ? [
          `Every id above names a library. Cite as [[<library>:<id>]], for example [[${example}:kn-...]] and [[${example}:src-...]].`,
          `Say which library answered, and name the libraries a claim came from.`,
        ]
      : [`Cite the id of every knowledge note and source you rely on, for example [[kn-...]] and [[src-...]].`];

  notify(ctx, `Retrieved ${result.hits.length} entities for the question`, "info");
  await pi.sendUserMessage(
    [
      result.context.text,
      failureNote,
      ``,
      `Answer from the context above.`,
      ...citation,
      `Prefer structured knowledge over source prose and say which knowledge note answers the question.`,
      `If the context does not support an answer, say exactly what is missing instead of filling the gap.`,
    ].join("\n"),
  );
}

export function parseArgs(args: string): { question: string; topK?: number } {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  const words: string[] = [];
  let topK: number | undefined;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (token === "--top-k" || token === "-k") {
      const value = Number(tokens[index + 1]);
      if (Number.isFinite(value) && value > 0) topK = Math.floor(value);
      index += 1;
      continue;
    }
    const inline = /^--top-k=(\d+)$/.exec(token);
    if (inline) {
      topK = Number(inline[1]);
      continue;
    }
    words.push(token);
  }
  const question = words.join(" ").replace(/^["']|["']$/g, "");
  return topK === undefined ? { question } : { question, topK };
}
