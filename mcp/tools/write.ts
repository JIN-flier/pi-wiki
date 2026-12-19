/**
 * Write capability tools over the public Core interface.
 *
 * Every tool except init names a registered vault_label. Every run-scoped tool
 * also names vault_label and run_id; there is no active run, no remembered
 * vault and no fallback to the newest run in the shared HTTP process.
 */
import { Type } from "typebox";
import { formatAllocation, formatChange, formatCommit, formatIndex, formatNext, formatStageList, formatLintReport } from "../../tools/format.ts";
import * as contract from "../../tools/contracts.ts";
import type { WikiCore } from "../../core/application/core.ts";
import { renderInitResult } from "../../core/application/vault-init.ts";
import { defineTool, type ToolSpec } from "../contract.ts";

export function writeTools(core: WikiCore): ToolSpec[] {
  return [
    defineTool({
      name: "wiki_write_init",
      description:
        "Initialise a labelled vault and register vault_label -> vault_path in the user-level ~/.pi/pi-wiki.yaml. Refuses a non-empty target or any label/path conflict. MCP has no project identity, so no project file is guessed or updated; run /wiki-init or scripts/init-vault.ts with a project context to update a project config.",
      mutates: true,
      input: Type.Object({
        vault_label: contract.vault.schema.properties.vault_label,
        vault_path: Type.String({
          description: "Absolute path (or ~/...) of the vault directory; relative paths are rejected because MCP has no project base",
        }),
      }),
      async run(args) {
        const result = await core.init({
          vault_label: args.vault_label,
          vault_path: args.vault_path,
        });
        const report = renderInitResult(result);
        return { text: report.lines.join("\n") };
      },
    }),

    defineTool({
      name: "wiki_write_lint",
      description:
        "Run deterministic checks over the staged ingest candidates (`scope: staged`, requires vault_label and run_id) or the whole published vault (`scope: vault`, requires vault_label). Never modifies files.",
      mutates: false,
      input: contract.lint.schema,
      async run(args) {
        const report = await core.lint(contract.lintArgs(args));
        return { text: formatLintReport(report), isError: !report.ok };
      },
    }),

    defineTool({
      name: "wiki_write_ingest_next",
      description:
        "Advance the inbox batch in an explicit vault_label: open a fresh staging run for the next new inbox file, or report that the batch is done. Returns vault_label and run_id; keep both for every later call.",
      mutates: true,
      input: contract.vault.schema,
      async run(args) {
        const outcome = await core.prepareNext(contract.vault.args(args));
        return { text: formatNext(outcome) };
      },
    }),

    defineTool({
      name: "wiki_write_stage_write",
      description:
        "Stage complete Markdown in an explicit run. Requires vault_label and run_id. The run supplies the source ID. For knowledge, pass the allocated or published ID and the note type. Pass target for a map. The index uses index.md. The first staged write sets the path.",
      mutates: true,
      input: contract.stageWrite.schema,
      async run(args) {
        const change = await core.stageWrite(contract.stageWrite.args(args));
        return { text: formatChange(change) };
      },
    }),

    defineTool({
      name: "wiki_write_allocate_id",
      description:
        "Allocate a stable knowledge ID in an explicit run. Requires vault_label and run_id. A slug gives a path preview. Pass the returned id as `id` to wiki_write_stage_write.",
      mutates: true,
      input: contract.allocateId.schema,
      async run(args) {
        const allocated = await core.allocateId(contract.allocateId.args(args));
        return { text: formatAllocation(allocated) };
      },
    }),

    defineTool({
      name: "wiki_write_stage_read",
      description: "Read back a staged candidate by target path or staged path. Requires vault_label and run_id.",
      mutates: false,
      input: contract.stageRead.schema,
      async run(args) {
        const content = await core.stageRead(contract.stageRead.args(args));
        return { text: content };
      },
    }),

    defineTool({
      name: "wiki_write_stage_list",
      description: "List the candidates staged for an explicit run. Requires vault_label and run_id.",
      mutates: false,
      input: contract.run.schema,
      async run(args) {
        const result = await core.stageList(contract.run.args(args));
        return { text: formatStageList(result) };
      },
    }),

    defineTool({
      name: "wiki_write_commit",
      description:
        "Validate the staged run and, only when lint passes, publish it: write files, copy the original, update the manifest and sync the index. Requires vault_label and run_id. The inbox file is left untouched. On lint errors it publishes nothing and returns the report.",
      mutates: true,
      input: contract.run.schema,
      async run(args) {
        const result = await core.commit(contract.run.args(args));
        return { text: formatCommit(result) };
      },
    }),

    defineTool({
      name: "wiki_write_abandon",
      description:
        "Discard unpublished staging for an explicit run. Requires vault_label and run_id. The inbox input and retained audit records stay in place. Pass failure_reason only for an irreparable input to count one failed attempt. Omit it for cancellation.",
      mutates: true,
      input: contract.abandon.schema,
      async run(args) {
        const result = await core.abandon(contract.abandon.args(args));
        return { text: `abandoned run ${result.run_id}` };
      },
    }),

    defineTool({
      name: "wiki_write_index",
      description:
        "Maintain the rebuildable search index of an explicit vault_label: sync from Markdown or rebuild it from scratch.",
      mutates: true,
      input: contract.index.schema,
      async run(args) {
        const status = await core.index(contract.index.args(args));
        return { text: formatIndex(status, args.action) };
      },
    }),
  ];
}
