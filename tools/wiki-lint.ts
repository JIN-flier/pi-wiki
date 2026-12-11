/**
 * `wiki_lint` tool: the deterministic gate the ingest skill calls.
 * Reports issues, never fixes them and never touches the vault.
 */
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ServiceCache } from "../core/bootstrap/create-services.ts";
import type { LintReport } from "../core/application/lint-service.ts";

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

export function registerLintTool(pi: ExtensionAPI, cache: ServiceCache): void {
  pi.registerTool({
    name: "wiki_lint",
    label: "Wiki Lint",
    description:
      "Run deterministic checks over the staged ingest candidates (`scope: staged`) or the whole published vault (`scope: vault`). Returns structured errors with file, field and suggestion. Never modifies files.",
    promptSnippet: "wiki_lint checks staged ingest candidates or the published vault",
    promptGuidelines: [
      "Use wiki_lint with scope staged after writing candidates and before wiki_commit.",
      "Use wiki_lint with scope vault after a commit only to confirm the published vault is consistent.",
    ],
    parameters: Type.Object({
      scope: Type.Optional(Type.String({ description: "staged or vault", default: "staged" })),
      run_id: Type.Optional(Type.String({ description: "Ingest run id; defaults to the active run" })),
      target: Type.Optional(
        Type.Array(Type.String(), { description: "Limit checks to these target paths" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const services = await cache.get(ctx);
      const report =
        params.scope === "vault"
          ? await services.lintService.lint({ scope: "vault" })
          : await services.ingestService.lint(params.run_id, params.target);
      return {
        content: [{ type: "text", text: formatLintReport(report) }],
        details: { report },
        isError: !report.ok,
      };
    },
  });
}
