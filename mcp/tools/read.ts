/**
 * Read capability tools: hybrid search over every linked vault, and reading one
 * note back by id or path.
 *
 * Both are thin over `ReadSide`, which is the same `FederatedQueryService` the
 * `/wiki-query` command uses, so an MCP client sees the context an agent in Pi
 * would see and not a second retrieval dialect.
 */
import { Type } from "typebox";
import { renderMarkdown } from "../../core/adapters/validation/frontmatter.ts";
import { NO_LIBRARY_MESSAGE, type FederatedQueryResult } from "../../core/application/federated-query-service.ts";
import type { QueryContainer } from "../../core/bootstrap/create-query-container.ts";
import { defineTool, type ToolSpec } from "../contract.ts";
import type { ReadSide } from "../federation.ts";

/** Where to create a vault, and how, when there is nothing to answer from. */
const NO_LIBRARY_HELP =
  `No vault to answer from. Create one with wiki_write_init (the write server), ` +
  `or list another vault in .pi/pi-wiki.json.`;

export function readTools(project: string, side: ReadSide): ToolSpec[] {
  return [
    defineTool({
      name: "wiki_read_search",
      description:
        "Hybrid search (BM25 + wiki relation walk, fused with RRF) over the published notes and sources of this project's vault and every vault it links. Returns the retrieval context an answer is built from, with citation ids.",
      mutates: false,
      input: Type.Object({
        query: Type.String({ description: "Topic or keywords" }),
        top_k: Type.Optional(Type.Number({ description: "How many fused hits to return", default: 10 })),
      }),
      async run(args) {
        const scope = await side.open(project);
        let result: FederatedQueryResult;
        try {
          result = await scope.query.query(args.query, { topK: args.top_k ?? 10 });
        } catch (error) {
          if (error instanceof Error && error.message === NO_LIBRARY_MESSAGE) {
            throw new Error(NO_LIBRARY_HELP);
          }
          throw error;
        }

        const warnings = warningLines(result);
        if (result.hits.length === 0) {
          return { text: joined(["No retrieval hits. Nothing to answer from.", ...warnings]) };
        }
        return { text: joined([result.context.text, ...warnings]) };
      },
    }),

    defineTool({
      name: "wiki_read_get",
      description:
        "Read one published entity by id or vault-relative path, including its frontmatter. Searches the project vault first, then the vaults it links.",
      mutates: false,
      input: Type.Object({
        id: Type.Optional(Type.String({ description: "Entity id, e.g. kn-... or src-..." })),
        path: Type.Optional(
          Type.String({ description: "Vault-relative path, e.g. wiki/concepts/kn-....md" }),
        ),
        library: Type.Optional(
          Type.String({ description: "Library id or label; defaults to every library, local first" }),
        ),
      }),
      async run(args) {
        if (!args.id && !args.path) throw new Error("pass id or path");
        const scope = await side.open(project);
        const containers = side.ordered(scope);
        if (containers.length === 0) throw new Error(NO_LIBRARY_HELP);

        const candidates = args.library
          ? containers.filter(
              (container) => container.ref.id === args.library || container.ref.label === args.library,
            )
          : containers;
        if (candidates.length === 0) {
          const known = containers.map((container) => container.ref.id).join(", ");
          throw new Error(`no library "${args.library}"; known libraries: ${known}`);
        }

        const path = args.path ?? (await pathForId(candidates, args.id ?? ""));
        if (!path) throw new Error(`no entity with id ${args.id}`);

        for (const container of candidates) {
          const doc = await container.vault.read(path);
          if (doc) return { text: renderMarkdown(doc.frontmatter, doc.body) };
        }
        throw new Error(`${path} does not exist`);
      },
    }),
  ];
}

/** The path an id lives at, in the first library that has it. */
async function pathForId(containers: QueryContainer[], id: string): Promise<string | undefined> {
  for (const container of containers) {
    const snapshot = await container.vault.snapshot();
    const entity = [...snapshot.sources, ...snapshot.knowledge].find((candidate) => candidate.id === id);
    if (entity) return entity.path;
  }
  return undefined;
}

/**
 * What could not be read, in the same words `/wiki-query` warns with: a linked
 * vault that is missing changes the answer, so the caller hears about it in the
 * same reply instead of wondering why a note "disappeared".
 */
function warningLines(result: FederatedQueryResult): string[] {
  const lines = [
    ...result.issues.map((issue) => `${issue.code}: ${issue.root} — ${issue.message}`),
    ...result.reports
      .filter((report) => report.status !== "ok")
      .map(
        (report) =>
          `${report.library.label}: ${report.status}${report.detail ? ` — ${report.detail}` : ""}`,
      ),
  ];
  return lines.length > 0 ? ["Warnings:", ...lines.map((line) => `- ${line}`)] : [];
}

function joined(sections: string[]): string {
  return sections.join("\n\n");
}
