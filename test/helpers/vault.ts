import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServices, type WikiServices } from "../../core/bootstrap/create-services.ts";
import { newKnowledgeId, sourceDocPath, knowledgePath } from "../../core/domain/identity.ts";
import type { KnowledgeType } from "../../core/domain/knowledge.ts";

export interface TestVault {
  root: string;
  services: WikiServices;
  writeInbox(name: string, content: string): Promise<string>;
  cleanup(): Promise<void>;
}

export async function makeVault(): Promise<TestVault> {
  const root = await mkdtemp(join(tmpdir(), "pi-wiki-test-"));
  const services = await createServices({ root, cwd: root });
  return {
    root,
    services,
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
