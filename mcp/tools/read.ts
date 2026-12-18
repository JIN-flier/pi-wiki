/**
 * Read capability tools over an explicit vault_label.
 *
 * MCP carries no project identity and no project-level authorization: any
 * client that can reach the endpoint may name any registered label. The Wiki
 * Skill on the client side decides which labels it declares as managed or
 * linked.
 */
import { Type } from "typebox";
import { renderMarkdown } from "../../core/adapters/validation/frontmatter.ts";
import type { WikiCore } from "../../core/application/core.ts";
import { queryDiagnostics } from "../../core/application/federated-query-service.ts";
import { describeWikiError } from "../../core/domain/errors.ts";
import { defineTool, type ToolSpec } from "../contract.ts";

const VAULT_LABEL = Type.String({ description: "Registered vault label, e.g. review-notes or shared" });

export function readTools(core: WikiCore): ToolSpec[] {
  return [
    defineTool({
      name: "wiki_read_search",
      description:
        "Hybrid search (BM25 + wiki relation walk, fused with RRF) over the published notes and sources of one registered vault (explicit vault_label). Returns retrieval context with citation ids and the library label.",
      mutates: false,
      input: Type.Object({
        vault_label: VAULT_LABEL,
        query: Type.String({ description: "Topic or keywords" }),
        top_k: Type.Optional(Type.Number({ description: "How many fused hits to return" })),
      }),
      async run(args) {
        const result = await core.search({
          vault_label: args.vault_label,
          query: args.query,
          ...(args.top_k !== undefined ? { top_k: args.top_k } : {}),
        });
        const { warnings, unavailable } = queryDiagnostics(result);
        const lines = [...result.notices, ...warnings, ...result.ambiguities];
        if (unavailable) return { text: lines.join("\n"), isError: true };
        if (result.hits.length > 0) {
          return { text: [...lines, result.context.text].join("\n\n") };
        }
        if (lines.length > 0) return { text: [...lines, "Search incomplete."].join("\n") };
        return { text: "No retrieval hits. Nothing to answer from." };
      },
    }),

    defineTool({
      name: "wiki_read_get",
      description:
        "Read one published source or knowledge note by id or vault-relative path from an explicit vault_label, including its frontmatter.",
      mutates: false,
      input: Type.Object({
        vault_label: VAULT_LABEL,
        id: Type.Optional(Type.String({ description: "Entity id, e.g. kn-... or src-..." })),
        path: Type.Optional(
          Type.String({ description: "Vault-relative path, e.g. wiki/concepts/kn-....md" }),
        ),
      }),
      async run(args) {
        try {
          const result = await core.read({
            vault_label: args.vault_label,
            ...(args.id !== undefined ? { id: args.id } : {}),
            ...(args.path !== undefined ? { path: args.path } : {}),
          });
          return { text: renderMarkdown({ ...result.entity.frontmatter }, result.entity.body) };
        } catch (error) {
          throw new Error(describeWikiError(error));
        }
      },
    }),
  ];
}
