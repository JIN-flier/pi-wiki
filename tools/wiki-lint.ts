/**
 * `wiki_lint` tool: the deterministic gate the ingest skill calls.
 * Reports issues, never fixes them and never touches the vault.
 */
import { formatLintReport } from "./format.ts";
import * as contract from "./contracts.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WikiCore } from "../core/application/core.ts";
import { projectContextFrom } from "../commands/context.ts";

export function registerLintTool(pi: ExtensionAPI, core: WikiCore): void {
  pi.registerTool({
    name: "wiki_lint",
    label: "Wiki Lint",
    description:
      "Run deterministic checks over the staged ingest candidates (`scope: staged`, requires vault_label and run_id) or the whole published vault (`scope: vault`, requires vault_label). Returns structured errors with file, field and suggestion. Never modifies files.",
    promptSnippet: "wiki_lint checks staged ingest candidates or the published vault",
    promptGuidelines: [
      "Use wiki_lint with scope staged after writing candidates and before wiki_commit; carry vault_label and run_id.",
      "Use wiki_lint with scope vault after a commit only to confirm the published vault is consistent.",
    ],
    parameters: contract.lint.schema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const report = await core.lint({ ...contract.lintArgs(params), project: projectContextFrom(ctx) });
      return {
        content: [{ type: "text", text: formatLintReport(report) }],
        details: { report },
        isError: !report.ok,
      };
    },
  });
}
