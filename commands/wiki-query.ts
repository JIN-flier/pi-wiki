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
  queryDiagnostics,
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

  const { warnings, unavailable } = queryDiagnostics(result);
  if (warnings.length > 0) notify(ctx, warnings.join("\n"), unavailable ? "error" : "warning");

  if (result.hits.length === 0) {
    if (warnings.length === 0) notify(ctx, "No retrieval hits. Nothing to answer from.", "warning");
    await pi.sendUserMessage(
      [
        `Question: ${parsed.question}`,
        ...warnings,
        ...(warnings.length > 0
          ? [
              "Initial retrieval was incomplete.",
              "Use wiki_search to look for relevant material, and wiki_read to inspect relevant results.",
              "Answer using any supporting evidence found, and explain retrieval limitations that affect the answer.",
              "Do not answer from general knowledge.",
              "If no supporting evidence can be obtained, explain what information is missing.",
            ]
          : [
              "Initial retrieval returned no knowledge or sources.",
              "Use wiki_search with alternative keywords or narrower subquestions to find relevant material.",
              "Use wiki_read to inspect relevant results before answering.",
              "No hits does not mean no relevant material.",
              "Answer using evidence from these tools. Do not answer from general knowledge.",
            ]),
      ].join("\n"),
    );
    return;
  }

  const answered = result.reports.filter((report) => report.status !== "failed");
  const example = answered[0]?.library.id ?? "local";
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
      ...warnings,
      ``,
      `Answer using the retrieved context and any additional evidence obtained through wiki_search and wiki_read.`,
      `If the retrieved context is insufficient to answer the question, use wiki_search to find additional relevant material and wiki_read to inspect relevant results.`,
      ...citation,
      `Prefer structured knowledge over source prose when both support the claim.`,
      `If the available evidence supports only part of the answer, answer that part and state what remains unsupported.`,
      `Do not fill unsupported gaps with general knowledge.`,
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
