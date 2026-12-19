/**
 * Read capability tools over an explicit vault_label.
 *
 * MCP carries no project identity and no project-level authorization: any
 * client that can reach the endpoint may name any registered label. The Wiki
 * Skill on the client side decides which labels it declares as managed or
 * linked.
 */
import * as contract from "../../tools/contracts.ts";
import { renderReadEntity } from "../../core/application/read-published.ts";
import type { WikiCore } from "../../core/application/core.ts";
import { queryDiagnostics } from "../../core/application/federated-query-service.ts";
import { defineTool, type ToolSpec } from "../contract.ts";

export function readTools(core: WikiCore): ToolSpec[] {
  return [
    defineTool({
      name: "wiki_read_search",
      description:
        "Hybrid search (BM25 + wiki relation walk, fused with RRF) over the published notes and sources of one registered vault (explicit vault_label). Returns retrieval context with citation ids and the library label.",
      mutates: false,
      input: contract.search.schema,
      async run(args) {
        const result = await core.search(contract.search.args(args));
        const { warnings, status } = queryDiagnostics(result);
        const lines = [...result.notices, ...warnings, ...result.ambiguities];
        if (status === "failed") return { text: lines.join("\n"), isError: true };
        if (result.hits.length > 0) {
          return { text: [...lines, result.context.text].join("\n\n") };
        }
        const summary = status === "degraded" ? "Search incomplete." : "No retrieval hits. Nothing to answer from.";
        return { text: [...lines, summary].join("\n") };
      },
    }),

    defineTool({
      name: "wiki_read_get",
      description:
        "Read a published source or knowledge note by id or path. Use path alone for index.md or maps/<name>.md, or maps/ to list maps.",
      mutates: false,
      input: contract.read.schema,
      async run(args) {
        const result = await core.read(contract.read.args(args));
        return { text: renderReadEntity(result.entity) };
      },
    }),
  ];
}
