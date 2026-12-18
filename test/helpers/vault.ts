import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServices, type WikiServices } from "../../core/bootstrap/create-services.ts";
import type { IngestService, StageRequest } from "../../core/application/ingest-service.ts";
import { newKnowledgeId, sourceDocPath, knowledgePath } from "../../core/domain/identity.ts";
import type { KnowledgeType } from "../../core/domain/knowledge.ts";

/** Test-only ingest facade: run_id defaults to the run this test opened. */
export interface TestIngestService {
  prepareNext(): ReturnType<IngestService["prepareNext"]>;
  stage(request: StageRequest, runId?: string): ReturnType<IngestService["stage"]>;
  allocateKnowledgeId(
    type: Parameters<IngestService["allocateKnowledgeId"]>[0],
    runId?: string,
    slug?: string,
  ): ReturnType<IngestService["allocateKnowledgeId"]>;
  lint(runId?: string, target?: string[]): ReturnType<IngestService["lint"]>;
  commit(runId?: string): ReturnType<IngestService["commit"]>;
  abandon(runId?: string): ReturnType<IngestService["abandon"]>;
  listStage(runId?: string): ReturnType<IngestService["listStage"]>;
  readStage(stagedPath: string, runId?: string): ReturnType<IngestService["readStage"]>;
  readCandidateByTarget(target: string, runId?: string): ReturnType<IngestService["readCandidateByTarget"]>;
  status(runId?: string): ReturnType<IngestService["status"]>;
  plan(): ReturnType<IngestService["plan"]>;
  recover(): ReturnType<IngestService["recover"]>;
}

export type TestServices = Omit<WikiServices, "ingestService"> & { ingestService: TestIngestService };

export interface TestVault {
  root: string;
  services: TestServices;
  writeInbox(name: string, content: string): Promise<string>;
  cleanup(): Promise<void>;
}

export async function makeVault(): Promise<TestVault> {
  const root = await mkdtemp(join(tmpdir(), "pi-wiki-test-"));
  // `.wiki/config.yaml` is what makes the directory a vault a reader will open;
  // schema version 1 is the default, so the rest of the config stays implied.
  await mkdir(join(root, ".wiki"), { recursive: true });
  await writeFile(join(root, ".wiki", "config.yaml"), "schema:\n  version: 1\n", "utf8");
  const services = await createServices({ root });
  // Legacy tests call IngestService directly without naming a run id. Core and
  // the adapters require run_id explicitly; this test-only wrapper remembers
  // the run this vault's own test opened so old unit tests keep exercising
  // staging/recovery behavior. New Core tests call run_id explicitly.
  let lastRunId: string | undefined;
  const rawIngest = services.ingestService;
  const runScoped = new Set([
    "stage", "lint", "commit", "abandon", "allocateKnowledgeId",
    "listStage", "readStage", "readCandidateByTarget", "status",
  ]);
  const wrappedIngest = new Proxy(rawIngest, {
    get(target, property) {
      const value = Reflect.get(target, property);
      if (typeof value !== "function") return value;
      if (property === "prepareNext") {
        return async (...args: unknown[]) => {
          const outcome = await (value as (...a: unknown[]) => Promise<{ kind: string; run_id?: string }>).apply(target, args);
          if (outcome.kind === "prepared" && outcome.run_id) lastRunId = outcome.run_id;
          return outcome;
        };
      }
      if (runScoped.has(String(property))) {
        return (...args: unknown[]) => {
          const index =
            property === "stage" || property === "allocateKnowledgeId" ||
            property === "readStage" || property === "readCandidateByTarget"
              ? 1
              : 0;
          if (args[index] === undefined) args[index] = lastRunId;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  });
  const testServices: TestServices = {
    ...services,
    ingestService: wrappedIngest as unknown as TestIngestService,
  };
  return {
    root,
    services: testServices,
    async writeInbox(name, content) {
      await mkdir(join(root, "inbox"), { recursive: true });
      const path = join(root, "inbox", name);
      await writeFile(path, content, "utf8");
      return path;
    },
    async cleanup() {
      services.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * Write Markdown into a vault and rebuild its search index.
 *
 * This is the seed phase every query test needs: notes on disk, an index that
 * matches them. `index: false` leaves a vault that is readable but has never
 * been indexed, which is the state a freshly linked vault is often in.
 */
export async function seedVault(
  root: string,
  documents: Array<{ path: string; content: string }>,
  options: { index?: boolean } = {},
): Promise<void> {
  for (const document of documents) {
    const target = join(root, document.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, document.content, "utf8");
  }
  if (options.index === false) return;
  const services = await createServices({ root });
  try {
    await services.indexService.rebuild();
  } finally {
    services.close();
  }
}

/**
 * Every file under `root`, sorted by relative path, with the sha256 of its
 * bytes. Comparing two snapshots proves a read path wrote nothing.
 */
export async function hashTree(root: string): Promise<Array<{ path: string; sha256: string }>> {
  const files = await listFiles(root);
  const entries: Array<{ path: string; sha256: string }> = [];
  for (const file of files.sort()) {
    const digest = createHash("sha256").update(await readFile(join(root, file))).digest("hex");
    entries.push({ path: file, sha256: digest });
  }
  return entries;
}

async function listFiles(dir: string, prefix = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...(await listFiles(join(dir, entry.name), rel)));
    else found.push(rel);
  }
  return found;
}

export function sourceMarkdown(input: {
  id: string;
  title?: string;
  sha256: string;
  originalFile: string;
  summary?: string;
}): string {
  return `---
id: ${input.id}
type: source
title: ${JSON.stringify(input.title ?? "Fixture Document")}
authors:
  - Test Author
published_at: 2026-01-02
ingested_at: 2026-01-03
original_file: ${input.originalFile}
sha256: ${input.sha256}
tags:
  - test
status: published
---

# Summary

${input.summary ?? "A fixture document used by the test suite."}

# Key Points

- The fixture document has one point.
`;
}

export function knowledgeMarkdown(input: {
  id: string;
  type: KnowledgeType;
  title: string;
  summary?: string;
  sourceRefs: string[];
  related?: string[];
  body?: string;
}): string {
  const related =
    input.related && input.related.length > 0
      ? `related:\n${input.related.map((id) => `  - ${id}`).join("\n")}`
      : "related: []";
  return `---
id: ${input.id}
type: ${input.type}
title: ${JSON.stringify(input.title)}
aliases: []
summary: ${JSON.stringify(input.summary ?? `${input.title} in one line.`)}
source_refs:
${input.sourceRefs.map((id) => `  - ${id}`).join("\n")}
${related}
tags:
  - test
created_at: 2026-01-03
updated_at: 2026-01-03
status: published
---

${input.body ?? `# Definition\n\n${input.title} is a fixture concept.\n`}`;
}

export { newKnowledgeId, knowledgePath, sourceDocPath };
