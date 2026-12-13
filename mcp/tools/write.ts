/**
 * Write capability tools: init, ingest session, staging, lint, commit, index.
 *
 * Every handler here is the body of the extension tool of the same name, with
 * the same argument names, the same validation and the same text lines, so an
 * MCP client drives an ingest run exactly the way a Pi session does. The one
 * shared formatter, `formatLintReport`, is imported rather than copied.
 */
import { join } from "node:path";
import { Type } from "typebox";
import { TEMPLATE_ROOT } from "../../core/bootstrap/config.ts";
import type { WikiServices } from "../../core/bootstrap/create-services.ts";
import type { PreparedRun } from "../../core/application/ingest-service.ts";
import { describeInit, initialiseVault } from "../../core/application/init-service.ts";
import { isKnowledgeType, type KnowledgeType } from "../../core/domain/knowledge.ts";
import type { ChangeAction, ChangeKind } from "../../core/ports/ingest-workspace.ts";
import { formatLintReport } from "../../tools/wiki-lint.ts";
import { defineTool, type ToolSpec } from "../contract.ts";

const KINDS: ChangeKind[] = ["source", "knowledge", "map", "index"];

export function writeTools(project: string, getServices: () => Promise<WikiServices>): ToolSpec[] {
  return [
    defineTool({
      name: "wiki_write_init",
      description:
        "Initialise a wiki vault in the project directory, in place: copies the template, no model call. Refuses a directory that already holds files.",
      mutates: true,
      input: Type.Object({}),
      async run() {
        const outcome = await initialiseVault(project, { templateRoot: TEMPLATE_ROOT });
        return { text: describeInit(outcome).lines.join("\n"), isError: outcome.kind === "refused" };
      },
    }),

    defineTool({
      name: "wiki_write_lint",
      description:
        "Run deterministic checks over the staged ingest candidates (`scope: staged`) or the whole published vault (`scope: vault`). Returns structured errors with file, field and suggestion. Never modifies files.",
      mutates: false,
      input: Type.Object({
        scope: Type.Optional(Type.String({ description: "staged or vault", default: "staged" })),
        run_id: Type.Optional(Type.String({ description: "Ingest run id; defaults to the active run" })),
        target: Type.Optional(
          Type.Array(Type.String(), { description: "Limit checks to these target paths" }),
        ),
      }),
      async run(args) {
        const services = await getServices();
        const report =
          args.scope === "vault"
            ? await services.lintService.lint({ scope: "vault" })
            : await services.ingestService.lint(args.run_id, args.target);
        return { text: formatLintReport(report), isError: !report.ok };
      },
    }),

    defineTool({
      name: "wiki_write_ingest_next",
      description:
        "Advance the inbox batch: open a fresh staging run for the next new inbox file, or report that the batch is done. Call it after every successful wiki_write_commit.",
      mutates: true,
      input: Type.Object({}),
      async run() {
        const services = await getServices();
        const outcome = await services.ingestService.prepareNext();
        if (outcome.kind === "empty") {
          const { already_ingested, quarantined, unreadable } = outcome.plan;
          return {
            text: `done: no new inbox files (${already_ingested} already ingested, ${quarantined} quarantined, ${unreadable} unreadable)`,
          };
        }
        return { text: identityBlock(outcome, services.stagingRoot) };
      },
    }),

    defineTool({
      name: "wiki_write_stage_write",
      description:
        "Write one candidate Markdown file into the active ingest staging area. Core resolves the target path and allocates stable ids. Use kind source for the source note, knowledge for each extracted note (type concept|method|topic|question), map for a MOC, index for index.md. Rewriting an existing candidate: pass the id returned earlier.",
      mutates: true,
      input: Type.Object({
        kind: Type.String({ description: "source, knowledge, map or index" }),
        action: Type.Optional(Type.String({ description: "create (default) or update" })),
        id: Type.Optional(
          Type.String({ description: "Published id for updates, or the id an earlier write returned" }),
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
        run_id: Type.Optional(Type.String({ description: "Ingest run id; defaults to the active run" })),
      }),
      async run(args) {
        const services = await getServices();
        const kind = args.kind as ChangeKind;
        if (!KINDS.includes(kind)) throw new Error(`kind must be one of ${KINDS.join(", ")}`);
        const action = (args.action ?? "create") as ChangeAction;
        if (action !== "create" && action !== "update") {
          throw new Error("action must be create or update");
        }
        const type = args.type;
        if (type !== undefined && !isKnowledgeType(type)) {
          throw new Error("type must be concept, method, topic or question");
        }
        const change = await services.ingestService.stage(
          {
            kind,
            action,
            content: args.content,
            ...(args.id ? { id: args.id } : {}),
            ...(type !== undefined ? { type: type as KnowledgeType } : {}),
            ...(args.target ? { target: args.target } : {}),
            ...(args.slug ? { slug: args.slug } : {}),
          },
          args.run_id,
        );
        const lines = [
          `staged ${change.action} ${change.target}`,
          change.id ? `id: ${change.id}` : undefined,
          `staged_path: ${change.staged_path}`,
        ].filter((line): line is string => line !== undefined);
        return { text: lines.join("\n") };
      },
    }),

    defineTool({
      name: "wiki_write_allocate_id",
      description:
        "Allocate a stable knowledge id and target path before writing the note, so other notes can link to it. Pass the returned id as `id` to wiki_write_stage_write.",
      mutates: true,
      input: Type.Object({
        type: Type.String({ description: "Knowledge type: concept, method, topic, question" }),
        slug: Type.Optional(
          Type.String({ description: "English words for the file name, when the title has no Latin letters" }),
        ),
        run_id: Type.Optional(Type.String()),
      }),
      async run(args) {
        const services = await getServices();
        const type = args.type;
        if (!isKnowledgeType(type)) throw new Error("type must be concept, method, topic or question");
        const allocated = await services.ingestService.allocateKnowledgeId(type, args.run_id, args.slug);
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
      description: "Read back a staged candidate by target path or staged path.",
      mutates: false,
      input: Type.Object({
        target: Type.Optional(
          Type.String({ description: "Vault-relative target path, e.g. wiki/concepts/kn-motor-imagery-<tail>.md" }),
        ),
        path: Type.Optional(Type.String({ description: "Staged path inside the run, e.g. changes/wiki/..." })),
        run_id: Type.Optional(Type.String()),
      }),
      async run(args) {
        const services = await getServices();
        const content = args.path
          ? await services.ingestService.readStage(args.path, args.run_id)
          : args.target
            ? await services.ingestService.readCandidateByTarget(args.target, args.run_id)
            : null;
        if (content === null) throw new Error("candidate not found; pass target or path");
        return { text: content };
      },
    }),

    defineTool({
      name: "wiki_write_stage_list",
      description: "List the candidates staged for the active ingest run, with action and target.",
      mutates: false,
      input: Type.Object({ run_id: Type.Optional(Type.String()) }),
      async run(args) {
        const services = await getServices();
        const result = await services.ingestService.listStage(args.run_id);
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
        "Validate the staged run and, only when lint passes, publish it: write files, copy the original, update the manifest and sync the index. The inbox file is left untouched. On lint errors it publishes nothing and returns the report.",
      mutates: true,
      input: Type.Object({ run_id: Type.Optional(Type.String()) }),
      async run(args) {
        const services = await getServices();
        const result = await services.ingestService.commit(args.run_id);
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
        "Discard an ingest run that will not be committed: removes its staging directory and journal. The inbox input stays where it is.",
      mutates: true,
      input: Type.Object({ run_id: Type.Optional(Type.String()) }),
      async run(args) {
        const services = await getServices();
        const result = await services.ingestService.abandon(args.run_id);
        return { text: `abandoned run ${result.run_id}` };
      },
    }),

    defineTool({
      name: "wiki_write_index",
      description:
        "Maintain the rebuildable search index: sync from Markdown or rebuild it from scratch.",
      mutates: true,
      input: Type.Object({
        action: Type.Optional(Type.String({ description: "sync (default) or rebuild" })),
      }),
      async run(args) {
        const services = await getServices();
        const status =
          args.action === "rebuild"
            ? await services.indexService.rebuild()
            : await services.indexService.sync();
        return { text: `index ${args.action ?? "sync"}: ${status.documents} documents` };
      },
    }),
  ];
}

/** Same identity lines the extension tool and `/wiki-ingest` kickoff print. */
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
