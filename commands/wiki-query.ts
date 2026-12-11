/**
 * `/wiki-query <question> [--top-k N]` — retrieve, fuse, build context, and let
 * the agent answer with citations. Core never calls the model itself.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { ServiceCache } from "../core/bootstrap/create-services.ts";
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
  const services = await cache.get(ctx);
  const result = await services.queryService.query(parsed.question, { topK: parsed.topK });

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

  const failureNote =
    result.failures.length > 0
      ? `\n\nRetriever failures (degraded result): ${result.failures
          .map((failure) => `${failure.retriever}: ${failure.message}`)
          .join("; ")}`
      : "";

  notify(ctx, `Retrieved ${result.hits.length} entities for the question`, "info");
  await pi.sendUserMessage(
    [
      result.context.text,
      failureNote,
      ``,
      `Answer from the context above.`,
      `Cite the id of every knowledge note and source you rely on, for example [[kn-...]] and [[src-...]].`,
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
