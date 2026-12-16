/**
 * Ingest-facing tools: staging writes, read-only vault access, hybrid search for
 * dedupe decisions, commit, and index maintenance.
 *
 * Staging tools can only reach the run directory; publication is a separate
 * tool that re-runs lint before it writes anything.
 */
import { join } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ServiceCache } from "../core/bootstrap/create-services.ts";
import type { ChangeAction, ChangeKind } from "../core/ports/ingest-workspace.ts";
import type { PreparedRun } from "../core/application/ingest-service.ts";
import type { KnowledgeType } from "../core/domain/knowledge.ts";
import { isKnowledgeType } from "../core/domain/knowledge.ts";
import { publishedVault, readPublished } from "../core/application/read-published.ts";
import { renderMarkdown } from "../core/adapters/validation/frontmatter.ts";
import { formatLintReport } from "./wiki-lint.ts";

const KINDS: ChangeKind[] = ["source", "knowledge", "map", "index"];

export function registerStagingTools(pi: ExtensionAPI, cache: ServiceCache): void {
  pi.registerTool({
    name: "wiki_stage_write",
    label: "Wiki Stage Write",
    description:
      "Stage complete Markdown. The run supplies the source ID. For knowledge, pass the allocated or published ID and the note type. Pass target for a map. The index uses index.md. The first staged write sets the path.",
    promptSnippet: "wiki_stage_write stages one candidate Markdown file in the ingest run",
    promptGuidelines: [
      "Use wiki_stage_write for every candidate file; never edit published vault files during ingest.",
      "Use wiki_stage_write with action update only for notes that already exist in the vault.",
    ],
    parameters: Type.Object({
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
      run_id: Type.Optional(Type.String({ description: "Ingest run id; defaults to the active run" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const services = await cache.get(ctx);
      const kind = params.kind as ChangeKind;
      if (!KINDS.includes(kind)) throw new Error(`kind must be one of ${KINDS.join(", ")}`);
      const action = (params.action ?? "create") as ChangeAction;
      if (action !== "create" && action !== "update") throw new Error("action must be create or update");
      const type = params.type;
      if (type !== undefined && !isKnowledgeType(type)) {
        throw new Error("type must be concept, method, topic or question");
      }
      const change = await services.ingestService.stage(
        {
          kind,
          action,
          content: params.content,
          ...(params.id ? { id: params.id } : {}),
          ...(type !== undefined ? { type: type as KnowledgeType } : {}),
          ...(params.target ? { target: params.target } : {}),
          ...(params.slug ? { slug: params.slug } : {}),
        },
        params.run_id,
      );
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
      "Advance the inbox batch: open a fresh staging run for the next new inbox file, or report that the batch is done. Call it after every successful wiki_commit.",
    promptSnippet: "wiki_ingest_next offers the next new inbox file once a commit has succeeded",
    promptGuidelines: [
      "Call wiki_ingest_next after wiki_commit succeeds, and repeat until it reports done.",
      "Treat every file wiki_ingest_next returns as a fresh unit: re-read the document and carry no facts, ids or subjects over from the previous file.",
    ],
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const services = await cache.get(ctx);
      const outcome = await services.ingestService.prepareNext();
      if (outcome.kind === "empty") {
        const { already_ingested, quarantined, unreadable } = outcome.plan;
        return {
          content: [
            {
              type: "text",
              text: `done: no new inbox files (${already_ingested} already ingested, ${quarantined} quarantined, ${unreadable} unreadable)`,
            },
          ],
          details: { plan: outcome.plan },
        };
      }
      return {
        content: [{ type: "text", text: identityBlock(outcome, services.stagingRoot) }],
        details: outcome,
      };
    },
  });

  pi.registerTool({
    name: "wiki_allocate_id",
    label: "Wiki Allocate Id",
    description:
      "Allocate a stable knowledge ID. A slug gives a path preview. Pass the returned id as `id` to wiki_stage_write.",
    promptSnippet: "wiki_allocate_id reserves a knowledge id before the note exists",
    parameters: Type.Object({
      type: Type.String({ description: "Knowledge type: concept, method, topic, question" }),
      slug: Type.Optional(
        Type.String({ description: "English words for the file name, when the title has no Latin letters" }),
      ),
      run_id: Type.Optional(Type.String()),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const services = await cache.get(ctx);
      const type = params.type;
      if (!isKnowledgeType(type)) throw new Error("type must be concept, method, topic or question");
      const allocated = await services.ingestService.allocateKnowledgeId(
        type,
        params.run_id,
        params.slug,
      );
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
    description: "Read back a staged candidate by target path or staged path.",
    parameters: Type.Object({
      target: Type.Optional(Type.String({ description: "Vault-relative target path, e.g. wiki/concepts/kn-motor-imagery-<tail>.md" })),
      path: Type.Optional(Type.String({ description: "Staged path inside the run, e.g. changes/wiki/..." })),
      run_id: Type.Optional(Type.String()),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const services = await cache.get(ctx);
      const content = params.path
        ? await services.ingestService.readStage(params.path, params.run_id)
        : params.target
          ? await services.ingestService.readCandidateByTarget(params.target, params.run_id)
          : null;
      if (content === null) throw new Error("candidate not found; pass target or path");
      return { content: [{ type: "text", text: content }], details: { found: true } };
    },
  });

  pi.registerTool({
    name: "wiki_stage_list",
    label: "Wiki Stage List",
    description: "List the candidates staged for the active ingest run, with action and target.",
    parameters: Type.Object({ run_id: Type.Optional(Type.String()) }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const services = await cache.get(ctx);
      const result = await services.ingestService.listStage(params.run_id);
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
      "Hybrid search over published knowledge and sources (BM25 + wiki relation walk, fused with RRF). Use it to find evidence for answering user questions, or find existing notes before creating a new one.",
    promptSnippet: "wiki_search finds published knowledge and sources for answering user questions and checking existing notes before creating new ones.",
    parameters: Type.Object({
      query: Type.String({ description: "Topic or keywords" }),
      top_k: Type.Optional(Type.Number({ description: "How many fused hits to return" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const services = await cache.get(ctx);
      const result = await services.queryService.query(params.query, { topK: params.top_k });
      const lines = result.hits.map(
        (hit) =>
          `${hit.rank}. [${hit.entityType}] ${hit.id} | ${String(
            hit.metadata?.title ?? "",
          )} | via ${hit.retrievedBy.join(",")}${hit.snippet ? `\n   ${hit.snippet}` : ""}`,
      );
      if (result.failures.length > 0) {
        const label = result.status === "failed" ? "Retrieval unavailable" : "Retrieval degraded";
        const reasons = result.failures.map(({ retriever, message }) => `${retriever}: ${message}`);
        lines.unshift(`${label}. ${reasons.join("; ")}`);
      }
      return {
        content: [{ type: "text", text: lines.length > 0 ? lines.join("\n") : "no matches" }],
        details: { status: result.status, hits: result.hits, failures: result.failures },
      };
    },
  });

  pi.registerTool({
    name: "wiki_read",
    label: "Wiki Read",
    description: "Read one published entity by id or vault-relative path, including its frontmatter.",
    parameters: Type.Object({
      id: Type.Optional(Type.String()),
      path: Type.Optional(Type.String()),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const services = await cache.get(ctx);
      const doc = await readPublished([publishedVault(services.vault)], params);
      return {
        content: [{ type: "text", text: renderMarkdown({ ...doc.frontmatter }, doc.body) }],
        details: { path: doc.path },
      };
    },
  });

  pi.registerTool({
    name: "wiki_commit",
    label: "Wiki Commit",
    description:
      "Validate the staged run and, only when lint passes, publish it: write files, copy the original, update the manifest and sync the index. The inbox file is left untouched. On lint errors it publishes nothing and returns the report.",
    promptSnippet: "wiki_commit publishes a staged ingest run after lint passes",
    promptGuidelines: [
      "Use wiki_commit only after wiki_lint reports PASS on the staged run.",
      "When wiki_commit returns lint errors, fix the staged candidates with wiki_stage_write and try again.",
      "After wiki_commit succeeds, call wiki_ingest_next to move to the next inbox file.",
    ],
    parameters: Type.Object({ run_id: Type.Optional(Type.String()) }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const services = await cache.get(ctx);
      const result = await services.ingestService.commit(params.run_id);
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
      "Discard unpublished staging. The inbox input and retained audit records stay in place. Recover pending transactions first.",
    parameters: Type.Object({ run_id: Type.Optional(Type.String()) }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const services = await cache.get(ctx);
      const result = await services.ingestService.abandon(params.run_id);
      return {
        content: [{ type: "text", text: `abandoned run ${result.run_id}` }],
        details: result,
      };
    },
  });

  pi.registerTool({
    name: "wiki_index",
    label: "Wiki Index",
    description: "Maintain the rebuildable search index: sync from Markdown or rebuild it from scratch.",
    parameters: Type.Object({
      action: Type.Optional(Type.String({ description: "sync (default) or rebuild" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const services = await cache.get(ctx);
      const status =
        params.action === "rebuild"
          ? await services.indexService.rebuild()
          : await services.indexService.sync();
      return {
        content: [
          { type: "text", text: `index ${params.action ?? "sync"}: ${status.documents} documents${status.vectorError ? " (vector unavailable: " + status.vectorError + ")" : ""}` },
        ],
        details: { status },
      };
    },
  });
}

function identityBlock(run: PreparedRun, stagingRoot: string): string {
  return [
    `run_id: ${run.run_id}`,
    `source_id: ${run.source_id}`,
    `input: ${run.input_path}`,
    `original_file: ${run.input_original_name}`,
    `sha256: ${run.input_sha256}`,
    `staging: ${join(stagingRoot, `ingest-${run.run_id}`)}`,
    `remaining: ${run.remaining}`,
    ``,
    `A fresh unit: read this document yourself and follow the same skill order as the first file.`,
  ].join("\n");
}
