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
import {
  NO_LIBRARY_MESSAGE,
  queryDiagnostics,
  type FederatedQueryResult,
} from "../../core/application/federated-query-service.ts";
import { readPublished } from "../../core/application/read-published.ts";
import { defineTool, type ToolSpec } from "../contract.ts";
import type { ReadSide } from "../federation.ts";

/** Where to create a vault, and how, when there is nothing to answer from. */
const NO_LIBRARY_HELP =
  `No vault to answer from. Create one with wiki_write_init (the write server), ` +
  `or authorise a linked vault with --allow-linked.`;

export function readTools(project: string, side: ReadSide): ToolSpec[] {
  return [
    defineTool({
      name: "wiki_read_search",
      description:
        "Hybrid search (BM25 + wiki relation walk, fused with RRF) over the published notes and sources of this project's vault and authorised linked vaults. Returns the retrieval context an answer is built from, with citation ids.",
      mutates: false,
      input: Type.Object({
        query: Type.String({ description: "Topic or keywords" }),
        top_k: Type.Optional(Type.Number({ description: "How many fused hits to return" })),
      }),
      async run(args) {
        const scope = await side.open(project);
        let result: FederatedQueryResult;
        try {
          result = await scope.query.query(args.query, { topK: args.top_k });
        } catch (error) {
          if (error instanceof Error && error.message === NO_LIBRARY_MESSAGE) {
            throw new Error(NO_LIBRARY_HELP);
          }
          throw error;
        }

        const { warnings, unavailable } = queryDiagnostics(result);
        if (unavailable) return { text: warnings.join("\n"), isError: true };
        if (result.hits.length > 0) return { text: [...warnings, result.context.text].join("\n\n") };
        if (warnings.length > 0) return { text: [...warnings, "Search incomplete."].join("\n") };
        return { text: "No retrieval hits. Nothing to answer from." };
      },
    }),

    defineTool({
      name: "wiki_read_get",
      description:
        "Read one published entity by id or vault-relative path, including its frontmatter. Searches the project vault first, then authorised linked vaults.",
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
        const { containers } = await side.open(project);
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

        const doc = await readPublished(candidates.map((container) => container.vault), args);
        return { text: renderMarkdown({ ...doc.frontmatter }, doc.body) };
      },
    }),
  ];
}
