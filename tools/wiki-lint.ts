/**
 * `wiki_lint` tool: the deterministic gate the ingest skill calls.
 * Reports issues, never fixes them and never touches the vault.
 */
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WikiCore } from "../core/application/core.ts";
import type { LintReport } from "../core/application/lint-service.ts";
import { projectContextFrom } from "../commands/context.ts";

export function formatLintReport(report: LintReport): string {
  const lines: string[] = [
    `${report.ok ? "PASS" : "FAIL"} ${report.scope}${report.run_id ? ` run=${report.run_id}` : ""} (${report.checked} checked)`,
  ];
  for (const error of report.errors) {
    lines.push(
      `ERROR ${error.code} ${error.file}${error.field ? `#${error.field}` : ""}: ${error.message}${
        error.suggestion ? ` | fix: ${error.suggestion}` : ""
      }`,
    );
  }
  for (const warning of report.warnings) {
    lines.push(`WARN ${warning.code} ${warning.file}${warning.field ? `#${warning.field}` : ""}: ${warning.message}`);
  }
  if (report.errors.length === 0 && report.warnings.length === 0) lines.push("no issues");
  return lines.join("\n");
}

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
    parameters: Type.Object({
      vault_label: Type.String({ description: "Registered vault label, e.g. review-notes" }),
      scope: Type.Optional(Type.String({ description: "staged or vault", default: "staged" })),
      run_id: Type.Optional(Type.String({ description: "Ingest run id; required when scope is staged" })),
      target: Type.Optional(
        Type.Array(Type.String(), { description: "Limit checks to these target paths" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const scope = params.scope === "vault" ? "vault" : "staged";
      const report = await core.lint({
        vault_label: params.vault_label,
        scope,
        ...(params.run_id !== undefined ? { run_id: params.run_id } : {}),
        ...(params.target !== undefined ? { target: params.target } : {}),
        project: projectContextFrom(ctx),
      });
      return {
        content: [{ type: "text", text: formatLintReport(report) }],
        details: { report },
        isError: !report.ok,
      };
    },
  });
}
