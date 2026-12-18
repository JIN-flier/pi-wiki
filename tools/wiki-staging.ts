/**
 * Ingest-facing Pi tools over the public Core interface.
 *
 * Every tool names a registered vault_label; every run-scoped tool also names
 * the run_id Core returned from `wiki_ingest_next`. There is no active-run
 * memory and no Vault root parameter.
 */
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WikiCore } from "../core/application/core.ts";
import type { PreparedRun } from "../core/application/ingest-service.ts";
import { renderMarkdown } from "../core/adapters/validation/frontmatter.ts";
import { formatLintReport } from "./wiki-lint.ts";
import { projectContextFrom } from "../commands/context.ts";

const VAULT_LABEL = Type.String({ description: "Registered vault label from ~/.pi/pi-wiki.yaml" });
const RUN_ID = Type.String({ description: "Run id returned by wiki_ingest_next; required for every run-scoped call" });

export function registerStagingTools(pi: ExtensionAPI, core: WikiCore): void {
  pi.registerTool({
    name: "wiki_stage_write",
    label: "Wiki Stage Write",
    description:
      "Stage complete Markdown in an explicit run. Requires vault_label and run_id. The run supplies the source ID. For knowledge, pass the allocated or published ID and the note type. Pass target for a map. The index uses index.md. The first staged write sets the path.",
    promptSnippet: "wiki_stage_write stages one candidate Markdown file in the ingest run",
    promptGuidelines: [
      "Use wiki_stage_write for every candidate file; never edit published vault files during ingest.",
      "Use wiki_stage_write with action update only for notes that already exist in the vault.",
      "Always pass both vault_label and run_id.",
    ],
    parameters: Type.Object({
      vault_label: VAULT_LABEL,
      run_id: RUN_ID,
      kind: Type.String({ description: "source, knowledge, map or index" }),
      action: Type.Optional(Type.String({ description: "create (default) or update" })),
      id: Type.Optional(Type.String({ description: "Allocated or published knowledge ID. A source ID must match the run." })),
      type: Type.Optional(Type.String({ description: "Knowledge type: concept, method, topic, question" })),
      target: Type.Optional(Type.String({ description: "Map name or explicit target for map candidates" })),
      slug: Type.Optional(
        Type.String({
          description:
            "Readable file-name half, English words, e.g. 'motor imagery'. Defaults to the note's title; required when the title has no Latin letters.",
        }),
      ),
      content: Type.String({ description: "Complete Markdown file, including YAML frontmatter" }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const change = await core.stageWrite({
        vault_label: params.vault_label,
        run_id: params.run_id,
        kind: params.kind,
        ...(params.action !== undefined ? { action: params.action } : {}),
        content: params.content,
        ...(params.id ? { id: params.id } : {}),
        ...(params.type !== undefined ? { type: params.type } : {}),
        ...(params.target ? { target: params.target } : {}),
        ...(params.slug ? { slug: params.slug } : {}),
        project: projectContextFrom(ctx),
      });
      const lines = [
        `staged ${change.action} ${change.target}`,
        change.id ? `id: ${change.id}` : undefined,
        `staged_path: ${change.staged_path}`,
      ].filter((line): line is string => line !== undefined);
      return { content: [{ type: "text", text: lines.join("\n") }], details: { change } };
    },
  });

  pi.registerTool({
    name: "wiki_ingest_next",
    label: "Wiki Ingest Next",
    description:
      "Advance the inbox batch in an explicit vault: open a fresh staging run for the next new inbox file, or report that the batch is done. Returns vault_label and run_id.",
    promptSnippet: "wiki_ingest_next offers the next new inbox file once a commit has succeeded",
    promptGuidelines: [
      "Call wiki_ingest_next after wiki_commit succeeds, and repeat until it reports done.",
      "Treat every file wiki_ingest_next returns as a fresh unit: re-read the document and carry no facts, ids or subjects over from the previous file.",
      "Keep the returned vault_label and run_id for every later tool call.",
    ],
    parameters: Type.Object({ vault_label: VAULT_LABEL }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const outcome = await core.prepareNext({
        vault_label: params.vault_label,
        project: projectContextFrom(ctx),
      });
      if (outcome.kind === "empty") {
        const { already_ingested, quarantined, unreadable } = outcome.plan;
        return {
          content: [
            {
              type: "text",
              text: `done: no new inbox files in ${outcome.vault_label} (${already_ingested} already ingested, ${quarantined} quarantined, ${unreadable} unreadable)`,
            },
          ],
          details: { plan: outcome.plan, vault_label: outcome.vault_label },
        };
      }
      return {
        content: [{ type: "text", text: identityBlock(outcome, outcome.vault_label) }],
        details: outcome,
      };
    },
  });

  pi.registerTool({
    name: "wiki_allocate_id",
    label: "Wiki Allocate Id",
    description:
      "Allocate a stable knowledge ID in an explicit run. A slug gives a path preview. Pass the returned id as `id` to wiki_stage_write.",
    promptSnippet: "wiki_allocate_id reserves a knowledge id before the note exists",
    parameters: Type.Object({
      vault_label: VAULT_LABEL,
      run_id: RUN_ID,
      type: Type.String({ description: "Knowledge type: concept, method, topic, question" }),
      slug: Type.Optional(
        Type.String({ description: "English words for the file name, when the title has no Latin letters" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const allocated = await core.allocateId({
        vault_label: params.vault_label,
        run_id: params.run_id,
        type: params.type,
        ...(params.slug !== undefined ? { slug: params.slug } : {}),
        project: projectContextFrom(ctx),
      });
      return {
        content: [
          {
            type: "text",
            text: [
              `id: ${allocated.id}`,
              allocated.target ? `target: ${allocated.target}` : "target: decided when you write the note",
            ].join("\n"),
          },
        ],
        details: allocated,
      };
    },
  });

  pi.registerTool({
    name: "wiki_stage_read",
    label: "Wiki Stage Read",
    description: "Read back a staged candidate by target path or staged path. Requires vault_label and run_id.",
    parameters: Type.Object({
      vault_label: VAULT_LABEL,
      run_id: RUN_ID,
      target: Type.Optional(Type.String({ description: "Vault-relative target path, e.g. wiki/concepts/kn-motor-imagery-<tail>.md" })),
      path: Type.Optional(Type.String({ description: "Staged path inside the run, e.g. changes/wiki/..." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const content = await core.stageRead({
        vault_label: params.vault_label,
        run_id: params.run_id,
        ...(params.path !== undefined ? { path: params.path } : {}),
        ...(params.target !== undefined ? { target: params.target } : {}),
        project: projectContextFrom(ctx),
      });
      return { content: [{ type: "text", text: content }], details: { found: true } };
    },
  });

  pi.registerTool({
    name: "wiki_stage_list",
    label: "Wiki Stage List",
    description: "List the candidates staged for an explicit run, with action and target. Requires vault_label and run_id.",
    parameters: Type.Object({ vault_label: VAULT_LABEL, run_id: RUN_ID }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await core.stageList({
        vault_label: params.vault_label,
        run_id: params.run_id,
        project: projectContextFrom(ctx),
      });
      const lines = [`run ${result.run_id} (${result.status})`];
      for (const change of result.changes) {
        lines.push(`${change.action} ${change.kind} ${change.target}${change.id ? ` id=${change.id}` : ""}`);
      }
      if (result.changes.length === 0) lines.push("no candidates yet");
      return { content: [{ type: "text", text: lines.join("\n") }], details: result };
    },
  });

  pi.registerTool({
    name: "wiki_search",
    label: "Wiki Search",
    description:
      "Hybrid search over one labelled vault's published knowledge and sources (BM25 + wiki relation walk, fused with RRF). Use it to find evidence for answering user questions, or find existing notes before creating a new one.",
    promptSnippet: "wiki_search finds published knowledge and sources for answering user questions and checking existing notes before creating new ones.",
    parameters: Type.Object({
      vault_label: VAULT_LABEL,
      query: Type.String({ description: "Topic or keywords" }),
      top_k: Type.Optional(Type.Number({ description: "How many fused hits to return" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await core.search({
        vault_label: params.vault_label,
        query: params.query,
        ...(params.top_k !== undefined ? { top_k: params.top_k } : {}),
        project: projectContextFrom(ctx),
      });
      const lines = result.hits.map(
        (hit) =>
          `${hit.rank}. [${hit.entityType}] ${hit.id} | ${String(
            hit.metadata?.title ?? "",
          )} | library=${hit.library} | via ${hit.retrievedBy.join(",")}${hit.snippet ? `\n   ${hit.snippet}` : ""}`,
      );
      const failures = result.reports.flatMap((report) => {
        const parts = (report.failures ?? []).map(({ retriever, message }) => `${report.library.label} ${retriever}: ${message}`);
        if (report.status !== "ok" && report.detail) parts.push(`${report.library.label}: ${report.detail}`);
        return parts;
      });
      const status = result.reports.length > 0 && result.reports.every((report) => report.status === "failed")
        ? "failed"
        : result.reports.some((report) => report.status !== "ok")
          ? "degraded"
          : "ok";
      if (failures.length > 0 || result.issues.length > 0) {
        const label = status === "failed" ? "Retrieval unavailable" : "Retrieval degraded";
        const reasons = [
          ...failures,
          ...result.issues.map((issue) => `${issue.code}: ${issue.root} ${issue.message}`),
        ];
        lines.unshift(`${label}. ${reasons.join("; ")}`);
      }
      for (const notice of [...result.notices, ...result.ambiguities]) lines.unshift(notice);
      return {
        content: [{ type: "text", text: lines.length > 0 ? lines.join("\n") : "no matches" }],
        details: { status, hits: result.hits, reports: result.reports, library: params.vault_label },
      };
    },
  });

  pi.registerTool({
    name: "wiki_read",
    label: "Wiki Read",
    description: "Read one published entity from an explicit vault_label by id or vault-relative path, including its frontmatter.",
    parameters: Type.Object({
      vault_label: VAULT_LABEL,
      id: Type.Optional(Type.String()),
      path: Type.Optional(Type.String()),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await core.read({
        vault_label: params.vault_label,
        ...(params.id !== undefined ? { id: params.id } : {}),
        ...(params.path !== undefined ? { path: params.path } : {}),
        project: projectContextFrom(ctx),
      });
      const entity = result.entity;
      return {
        content: [{ type: "text", text: renderMarkdown({ ...entity.frontmatter }, entity.body) }],
        details: { path: entity.path, library: result.library },
      };
    },
  });

  pi.registerTool({
    name: "wiki_commit",
    label: "Wiki Commit",
    description:
      "Validate the staged run and, only when lint passes, publish it: write files, copy the original, update the manifest and sync the index. The inbox file is left untouched. Requires vault_label and run_id. On lint errors it publishes nothing and returns the report.",
    promptSnippet: "wiki_commit publishes a staged ingest run after lint passes",
    promptGuidelines: [
      "Use wiki_commit only after wiki_lint reports PASS on the staged run.",
      "When wiki_commit returns lint errors, fix the staged candidates with wiki_stage_write and try again.",
      "After wiki_commit succeeds, call wiki_ingest_next to move to the next inbox file.",
      "Always pass both vault_label and run_id.",
    ],
    parameters: Type.Object({ vault_label: VAULT_LABEL, run_id: RUN_ID }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await core.commit({
        vault_label: params.vault_label,
        run_id: params.run_id,
        project: projectContextFrom(ctx),
      });
      if (!result.ok) {
        const report = result.report ? `\n\n${formatLintReport(result.report)}` : "";
        throw new Error(`commit refused (${result.status}): ${result.error ?? "lint failed"}${report}`);
      }
      const lines = [
        `committed run ${result.run_id}`,
        `published: ${result.published.join(", ") || "(nothing new)"}`,
        `index_synced: ${result.index_synced ?? false}`,
        `status: ${result.status}`,
      ];
      return { content: [{ type: "text", text: lines.join("\n") }], details: result };
    },
  });

  pi.registerTool({
    name: "wiki_abandon",
    label: "Wiki Abandon Run",
    description:
      "Discard unpublished staging for an explicit run. Requires vault_label and run_id. The inbox input and retained audit records stay in place. Recover pending transactions first.",
    parameters: Type.Object({ vault_label: VAULT_LABEL, run_id: RUN_ID }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await core.abandon({
        vault_label: params.vault_label,
        run_id: params.run_id,
        project: projectContextFrom(ctx),
      });
      return {
        content: [{ type: "text", text: `abandoned run ${result.run_id}` }],
        details: result,
      };
    },
  });

  pi.registerTool({
    name: "wiki_index",
    label: "Wiki Index",
    description: "Maintain the rebuildable search index of an explicit managed vault_label: sync from Markdown or rebuild it from scratch.",
    parameters: Type.Object({
      vault_label: VAULT_LABEL,
      action: Type.Optional(Type.String({ description: "sync (default) or rebuild" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const status = await core.index({
        vault_label: params.vault_label,
        ...(params.action !== undefined ? { action: params.action as "sync" | "rebuild" } : {}),
        project: projectContextFrom(ctx),
      });
      return {
        content: [
          { type: "text", text: `index ${params.action ?? "sync"}: ${status.documents} documents${status.vectorError ? " (vector unavailable: " + status.vectorError + ")" : ""}` },
        ],
        details: { status },
      };
    },
  });
}

function identityBlock(run: PreparedRun, vaultLabel: string): string {
  return [
    `vault_label: ${vaultLabel}`,
    `run_id: ${run.run_id}`,
    `source_id: ${run.source_id}`,
    `input: ${run.input_path}`,
    `original_file: ${run.input_original_name}`,
    `sha256: ${run.input_sha256}`,
    `staging: ingest-${run.run_id}`,
    `remaining: ${run.remaining}`,
    ``,
    `Carry vault_label and run_id in every tool call. A fresh unit: read this document yourself and follow the same skill order as the first file.`,
  ].join("\n");
}
