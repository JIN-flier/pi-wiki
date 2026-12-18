/**
 * Write capability tools over the public Core interface.
 *
 * Every tool except init names a registered vault_label. Every run-scoped tool
 * also names vault_label and run_id; there is no active run, no remembered
 * vault and no fallback to the newest run in the shared HTTP process.
 */
import { Type } from "typebox";
import type { WikiCore } from "../../core/application/core.ts";
import type { PreparedRun } from "../../core/application/ingest-service.ts";
import { describeWikiError } from "../../core/domain/errors.ts";
import { renderInitResult } from "../../core/application/vault-init.ts";
import { formatLintReport } from "../../tools/wiki-lint.ts";
import { defineTool, type ToolSpec } from "../contract.ts";

const VAULT_LABEL = Type.String({ description: "Registered vault label from ~/.pi/pi-wiki.yaml" });
const RUN_ID = Type.String({ description: "Run id returned by wiki_write_ingest_next" });

export function writeTools(core: WikiCore): ToolSpec[] {
  return [
    defineTool({
      name: "wiki_write_init",
      description:
        "Initialise a labelled vault and register vault_label -> vault_path in the user-level ~/.pi/pi-wiki.yaml. Refuses a non-empty target or any label/path conflict. MCP has no project identity, so no project file is guessed or updated; run /wiki-init or scripts/init-vault.ts with a project context to update a project config.",
      mutates: true,
      input: Type.Object({
        vault_label: VAULT_LABEL,
        vault_path: Type.String({
          description: "Absolute path (or ~/...) of the vault directory; relative paths are rejected because MCP has no project base",
        }),
      }),
      async run(args) {
        try {
          const result = await core.init({
            vault_label: args.vault_label,
            vault_path: args.vault_path,
            source: "mcp",
          });
          const report = renderInitResult(result);
          return { text: report.lines.join("\n"), isError: report.level === "warning" };
        } catch (error) {
          throw new Error(describeWikiError(error));
        }
      },
    }),

    defineTool({
      name: "wiki_write_lint",
      description:
        "Run deterministic checks over the staged ingest candidates (`scope: staged`, requires vault_label and run_id) or the whole published vault (`scope: vault`, requires vault_label). Never modifies files.",
      mutates: false,
      input: Type.Object({
        vault_label: VAULT_LABEL,
        scope: Type.Optional(Type.String({ description: "staged or vault", default: "staged" })),
        run_id: Type.Optional(Type.String({ description: "Required when scope is staged" })),
        target: Type.Optional(
          Type.Array(Type.String(), { description: "Limit checks to these target paths" }),
        ),
      }),
      async run(args) {
        const report = await core.lint({
          vault_label: args.vault_label,
          scope: args.scope === "vault" ? "vault" : "staged",
          ...(args.run_id !== undefined ? { run_id: args.run_id } : {}),
          ...(args.target !== undefined ? { target: args.target } : {}),
        });
        return { text: formatLintReport(report), isError: !report.ok };
      },
    }),

    defineTool({
      name: "wiki_write_ingest_next",
      description:
        "Advance the inbox batch in an explicit vault_label: open a fresh staging run for the next new inbox file, or report that the batch is done. Returns vault_label and run_id; keep both for every later call.",
      mutates: true,
      input: Type.Object({ vault_label: VAULT_LABEL }),
      async run(args) {
        const outcome = await core.prepareNext({ vault_label: args.vault_label });
        if (outcome.kind === "empty") {
          const { already_ingested, quarantined, unreadable } = outcome.plan;
          return {
            text: `done: no new inbox files in ${outcome.vault_label} (${already_ingested} already ingested, ${quarantined} quarantined, ${unreadable} unreadable)`,
          };
        }
        return { text: identityBlock(outcome, outcome.vault_label) };
      },
    }),

    defineTool({
      name: "wiki_write_stage_write",
      description:
        "Stage complete Markdown in an explicit run. Requires vault_label and run_id. The run supplies the source ID. For knowledge, pass the allocated or published ID and the note type. Pass target for a map. The index uses index.md. The first staged write sets the path.",
      mutates: true,
      input: Type.Object({
        vault_label: VAULT_LABEL,
        run_id: RUN_ID,
        kind: Type.String({ description: "source, knowledge, map or index" }),
        action: Type.Optional(Type.String({ description: "create (default) or update" })),
        id: Type.Optional(
          Type.String({ description: "Allocated or published knowledge ID. A source ID must match the run." }),
        ),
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
      async run(args) {
        try {
          const change = await core.stageWrite({
            vault_label: args.vault_label,
            run_id: args.run_id,
            kind: args.kind,
            ...(args.action !== undefined ? { action: args.action } : {}),
            content: args.content,
            ...(args.id ? { id: args.id } : {}),
            ...(args.type !== undefined ? { type: args.type } : {}),
            ...(args.target ? { target: args.target } : {}),
            ...(args.slug ? { slug: args.slug } : {}),
          });
          const lines = [
            `staged ${change.action} ${change.target}`,
            change.id ? `id: ${change.id}` : undefined,
            `staged_path: ${change.staged_path}`,
          ].filter((line): line is string => line !== undefined);
          return { text: lines.join("\n") };
        } catch (error) {
          throw new Error(describeWikiError(error));
        }
      },
    }),

    defineTool({
      name: "wiki_write_allocate_id",
      description:
        "Allocate a stable knowledge ID in an explicit run. Requires vault_label and run_id. A slug gives a path preview. Pass the returned id as `id` to wiki_write_stage_write.",
      mutates: true,
      input: Type.Object({
        vault_label: VAULT_LABEL,
        run_id: RUN_ID,
        type: Type.String({ description: "Knowledge type: concept, method, topic, question" }),
        slug: Type.Optional(
          Type.String({ description: "English words for the file name, when the title has no Latin letters" }),
        ),
      }),
      async run(args) {
        const allocated = await core.allocateId({
          vault_label: args.vault_label,
          run_id: args.run_id,
          type: args.type,
          ...(args.slug !== undefined ? { slug: args.slug } : {}),
        });
        return {
          text: [
            `id: ${allocated.id}`,
            allocated.target ? `target: ${allocated.target}` : "target: decided when you write the note",
          ].join("\n"),
        };
      },
    }),

    defineTool({
      name: "wiki_write_stage_read",
      description: "Read back a staged candidate by target path or staged path. Requires vault_label and run_id.",
      mutates: false,
      input: Type.Object({
        vault_label: VAULT_LABEL,
        run_id: RUN_ID,
        target: Type.Optional(
          Type.String({ description: "Vault-relative target path, e.g. wiki/concepts/kn-motor-imagery-<tail>.md" }),
        ),
        path: Type.Optional(Type.String({ description: "Staged path inside the run, e.g. changes/wiki/..." })),
      }),
      async run(args) {
        const content = await core.stageRead({
          vault_label: args.vault_label,
          run_id: args.run_id,
          ...(args.path !== undefined ? { path: args.path } : {}),
          ...(args.target !== undefined ? { target: args.target } : {}),
        });
        return { text: content };
      },
    }),

    defineTool({
      name: "wiki_write_stage_list",
      description: "List the candidates staged for an explicit run. Requires vault_label and run_id.",
      mutates: false,
      input: Type.Object({ vault_label: VAULT_LABEL, run_id: RUN_ID }),
      async run(args) {
        const result = await core.stageList({ vault_label: args.vault_label, run_id: args.run_id });
        const lines = [`run ${result.run_id} (${result.status})`];
        for (const change of result.changes) {
          lines.push(
            `${change.action} ${change.kind} ${change.target}${change.id ? ` id=${change.id}` : ""}`,
          );
        }
        if (result.changes.length === 0) lines.push("no candidates yet");
        return { text: lines.join("\n") };
      },
    }),

    defineTool({
      name: "wiki_write_commit",
      description:
        "Validate the staged run and, only when lint passes, publish it: write files, copy the original, update the manifest and sync the index. Requires vault_label and run_id. The inbox file is left untouched. On lint errors it publishes nothing and returns the report.",
      mutates: true,
      input: Type.Object({ vault_label: VAULT_LABEL, run_id: RUN_ID }),
      async run(args) {
        const result = await core.commit({ vault_label: args.vault_label, run_id: args.run_id });
        if (!result.ok) {
          const report = result.report ? `\n\n${formatLintReport(result.report)}` : "";
          throw new Error(
            `commit refused (${result.status}): ${result.error ?? "lint failed"}${report}`,
          );
        }
        return {
          text: [
            `committed run ${result.run_id}`,
            `published: ${result.published.join(", ") || "(nothing new)"}`,
            `index_synced: ${result.index_synced ?? false}`,
            `status: ${result.status}`,
          ].join("\n"),
        };
      },
    }),

    defineTool({
      name: "wiki_write_abandon",
      description:
        "Discard unpublished staging for an explicit run. Requires vault_label and run_id. The inbox input and retained audit records stay in place. Recover pending transactions first.",
      mutates: true,
      input: Type.Object({ vault_label: VAULT_LABEL, run_id: RUN_ID }),
      async run(args) {
        const result = await core.abandon({ vault_label: args.vault_label, run_id: args.run_id });
        return { text: `abandoned run ${result.run_id}` };
      },
    }),

    defineTool({
      name: "wiki_write_index",
      description:
        "Maintain the rebuildable search index of an explicit vault_label: sync from Markdown or rebuild it from scratch.",
      mutates: true,
      input: Type.Object({
        vault_label: VAULT_LABEL,
        action: Type.Optional(Type.String({ description: "sync (default) or rebuild" })),
      }),
      async run(args) {
        const status = await core.index({
          vault_label: args.vault_label,
          ...(args.action !== undefined ? { action: args.action as "sync" | "rebuild" } : {}),
        });
        return {
          text: `index ${args.action ?? "sync"}: ${status.documents} documents${status.vectorError ? " (vector unavailable: " + status.vectorError + ")" : ""}`,
        };
      },
    }),
  ];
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
    `Keep both vault_label and run_id: the shared server remembers no current vault or run. A fresh unit: read this document yourself and follow the same skill order as the first file.`,
  ].join("\n");
}
