import type { WikiCore } from "../core/application/core.ts";
import type { LintReport } from "../core/application/lint-service.ts";
import type { CommitResult, PreparedRun } from "../core/application/ingest-service.ts";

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

export function runIdentity(run: PreparedRun, vaultLabel: string): string {
  return [
    `vault_label: ${vaultLabel}`,
    `run_id: ${run.run_id}`,
    `source_id: ${run.source_id}`,
    `input: ${run.input_path}`,
    `original_file: ${run.input_original_name}`,
    `sha256: ${run.input_sha256}`,
    `staging: ingest-${run.run_id}`,
    `remaining: ${run.remaining}`,
  ].join("\n");
}

export function formatNext(outcome: Awaited<ReturnType<WikiCore["prepareNext"]>>): string {
  if (outcome.kind === "empty") {
    const { already_ingested, quarantined, unreadable } = outcome.plan;
    return `done: no new inbox files in ${outcome.vault_label} (${already_ingested} already ingested, ${quarantined} quarantined, ${unreadable} unreadable)`;
  }
  return `${runIdentity(outcome, outcome.vault_label)}\n\nFollow the wiki-ingest skill for this file. Pass vault_label and run_id on run-scoped calls.`;
}

export function formatChange(change: Awaited<ReturnType<WikiCore["stageWrite"]>>): string {
  const lines = [`staged ${change.action} ${change.target}`];
  if (change.id) lines.push(`id: ${change.id}`);
  lines.push(`staged_path: ${change.staged_path}`);
  return lines.join("\n");
}

export function formatAllocation(allocated: Awaited<ReturnType<WikiCore["allocateId"]>>): string {
  const target = allocated.target ?? "decided when you write the note";
  return `id: ${allocated.id}\ntarget: ${target}`;
}

export function formatStageList(result: Awaited<ReturnType<WikiCore["stageList"]>>): string {
  const lines = [`run ${result.run_id} (${result.status})`];
  for (const change of result.changes) {
    lines.push(`${change.action} ${change.kind} ${change.target}${change.id ? ` id=${change.id}` : ""}`);
  }
  if (result.changes.length === 0) lines.push("no candidates yet");
  return lines.join("\n");
}

export function formatCommit(result: CommitResult): string {
  if (!result.ok) {
    const report = result.report ? `\n\n${formatLintReport(result.report)}` : "";
    throw new Error(`commit refused (${result.status}): ${result.error ?? "lint failed"}${report}`);
  }
  return [
    `committed run ${result.run_id}`,
    `published: ${result.published.join(", ") || "(nothing new)"}`,
    `index_synced: ${result.index_synced ?? false}`,
    `status: ${result.status}`,
  ].join("\n");
}

export function formatIndex(status: Awaited<ReturnType<WikiCore["index"]>>, action = "sync"): string {
  const warning = status.vectorError ? ` (vector unavailable: ${status.vectorError})` : "";
  return `index ${action}: ${status.documents} documents${warning}`;
}
