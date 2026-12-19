/**
 * Ingest-facing Pi tools over the public Core interface.
 *
 * Every tool names a registered vault_label; every run-scoped tool also names
 * the run_id Core returned from `wiki_ingest_next`. There is no active-run
 * memory and no Vault root parameter.
 */
import { formatAllocation, formatChange, formatCommit, formatIndex, formatNext, formatStageList } from "./format.ts";
import * as contract from "./contracts.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WikiCore } from "../core/application/core.ts";
import { queryDiagnostics } from "../core/application/federated-query-service.ts";
import { renderReadEntity } from "../core/application/read-published.ts";
import { projectContextFrom } from "../commands/context.ts";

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
    parameters: contract.stageWrite.schema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const change = await core.stageWrite({ ...contract.stageWrite.args(params), project: projectContextFrom(ctx) });
      return { content: [{ type: "text", text: formatChange(change) }], details: { change } };
    },
  });

  pi.registerTool({
    name: "wiki_ingest_next",
    label: "Wiki Ingest Next",
    description:
      "Advance the inbox batch in an explicit vault: open a fresh staging run for the next new inbox file, or report that the batch is done. Returns vault_label and run_id.",
    promptSnippet: "wiki_ingest_next offers the next unclaimed inbox file",
    promptGuidelines: [
      "Call wiki_ingest_next after a successful commit or a recorded failure. Repeat until it reports done.",
      "Treat every file wiki_ingest_next returns as a fresh unit: re-read the document and carry no facts, ids or subjects over from the previous file.",
      "Keep the returned vault_label and run_id for every later tool call.",
    ],
    parameters: contract.vault.schema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const outcome = await core.prepareNext({ ...contract.vault.args(params), project: projectContextFrom(ctx) });
      const details = outcome.kind === "empty" ? { plan: outcome.plan, vault_label: outcome.vault_label } : outcome;
      return { content: [{ type: "text", text: formatNext(outcome) }], details };
    },
  });

  pi.registerTool({
    name: "wiki_allocate_id",
    label: "Wiki Allocate Id",
    description:
      "Allocate a stable knowledge ID in an explicit run. A slug gives a path preview. Pass the returned id as `id` to wiki_stage_write.",
    promptSnippet: "wiki_allocate_id reserves a knowledge id before the note exists",
    parameters: contract.allocateId.schema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const allocated = await core.allocateId({ ...contract.allocateId.args(params), project: projectContextFrom(ctx) });
      return { content: [{ type: "text", text: formatAllocation(allocated) }], details: allocated };
    },
  });

  pi.registerTool({
    name: "wiki_stage_read",
    label: "Wiki Stage Read",
    description: "Read back a staged candidate by target path or staged path. Requires vault_label and run_id.",
    parameters: contract.stageRead.schema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const content = await core.stageRead({ ...contract.stageRead.args(params), project: projectContextFrom(ctx) });
      return { content: [{ type: "text", text: content }], details: { found: true } };
    },
  });

  pi.registerTool({
    name: "wiki_stage_list",
    label: "Wiki Stage List",
    description: "List the candidates staged for an explicit run, with action and target. Requires vault_label and run_id.",
    parameters: contract.run.schema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await core.stageList({ ...contract.run.args(params), project: projectContextFrom(ctx) });
      return { content: [{ type: "text", text: formatStageList(result) }], details: result };
    },
  });

  pi.registerTool({
    name: "wiki_search",
    label: "Wiki Search",
    description:
      "Hybrid search over one labelled vault's published knowledge and sources (BM25 + wiki relation walk, fused with RRF). Use it to find evidence for answering user questions, or find existing notes before creating a new one.",
    promptSnippet: "wiki_search finds published knowledge and sources for answering user questions and checking existing notes before creating new ones.",
    parameters: contract.search.schema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await core.search({ ...contract.search.args(params), project: projectContextFrom(ctx) });
      const lines = result.hits.map(
        (hit) =>
          `${hit.rank}. [${hit.entityType}] ${hit.id} | ${String(
            hit.metadata?.title ?? "",
          )} | library=${hit.library} | via ${hit.retrievedBy.join(",")}${hit.snippet ? `\n   ${hit.snippet}` : ""}`,
      );
      const { warnings, status } = queryDiagnostics(result);
      if (status === "ok" && !lines.length) lines.push("no matches");
      if (status === "degraded") warnings.unshift("Retrieval degraded.");
      lines.unshift(...result.notices, ...warnings, ...result.ambiguities);
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { status, hits: result.hits, reports: result.reports, library: params.vault_label },
      };
    },
  });

  pi.registerTool({
    name: "wiki_read",
    label: "Wiki Read",
    description: "Read a published source or knowledge note by id or path. Use path alone for index.md or maps/<name>.md, or maps/ to list maps.",
    parameters: contract.read.schema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await core.read({ ...contract.read.args(params), project: projectContextFrom(ctx) });
      const entity = result.entity;
      return {
        content: [{ type: "text", text: renderReadEntity(entity) }],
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
      "Fix lint errors with wiki_stage_write only while the run is open. If status is failed, move on with wiki_ingest_next.",
      "After wiki_commit succeeds, call wiki_ingest_next to move to the next inbox file.",
      "Always pass both vault_label and run_id.",
    ],
    parameters: contract.run.schema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await core.commit({ ...contract.run.args(params), project: projectContextFrom(ctx) });
      return { content: [{ type: "text", text: formatCommit(result) }], details: result };
    },
  });

  pi.registerTool({
    name: "wiki_abandon",
    label: "Wiki Abandon Run",
    description:
      "Discard unpublished staging for an explicit run. Requires vault_label and run_id. The inbox input and retained audit records stay in place. Pass failure_reason only for an irreparable input to count one failed attempt. Omit it for cancellation.",
    parameters: contract.abandon.schema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await core.abandon({ ...contract.abandon.args(params), project: projectContextFrom(ctx) });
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
    parameters: contract.index.schema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const status = await core.index({ ...contract.index.args(params), project: projectContextFrom(ctx) });
      return { content: [{ type: "text", text: formatIndex(status, params.action) }], details: { status } };
    },
  });
}
