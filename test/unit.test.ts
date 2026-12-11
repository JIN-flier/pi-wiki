import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isKnowledgeId,
  isSafeRelativePath,
  isSourceId,
  isUuidV7,
  knowledgePath,
  newKnowledgeId,
  newSourceId,
  sourceDocPath,
  uuidv7,
  entityTail,
} from "../core/domain/identity.ts";
import { parseMarkdown, renderMarkdown } from "../core/adapters/validation/frontmatter.ts";
import { sha256Document, sha256Text } from "../core/adapters/validation/hash.ts";
import { parseArgs } from "../commands/wiki-query.ts";

test("uuidv7 is a valid, time-ordered v7 id", () => {
  const now = 1_800_000_000_000;
  const first = uuidv7(now);
  const second = uuidv7(now);
  const later = uuidv7(now + 1);
  assert.ok(isUuidV7(first), first);
  assert.ok(isUuidV7(second), second);
  assert.ok(first < second, `${first} < ${second}`);
  assert.ok(second < later, `${second} < ${later}`);
});

test("entity ids carry their prefix and resolve to id paths", () => {
  const source = newSourceId();
  const note = newKnowledgeId();
  assert.ok(isSourceId(source));
  assert.ok(isKnowledgeId(note));
  assert.equal(isSourceId(note), false);
  assert.equal(sourceDocPath(source, "seed"), `sources/src-seed-${entityTail(source)}/src-seed-${entityTail(source)}.md`);
  assert.equal(knowledgePath("question", note, "how far"), `wiki/questions/kn-how-far-${entityTail(note)}.md`);
  assert.equal(isSafeRelativePath("wiki/concepts/x.md"), true);
  assert.equal(isSafeRelativePath("../etc/passwd"), false);
  assert.equal(isSafeRelativePath("/etc/passwd"), false);
  assert.equal(isSafeRelativePath("wiki//x.md"), false);
});

test("frontmatter round-trips and reports broken YAML", () => {
  const text = `---\nid: src-1\ntags:\n  - a\n  - b\ncount: 2\n---\n\n# Summary\n\nBody.\n`;
  const parsed = parseMarkdown(text);
  assert.equal(parsed.parseError, undefined);
  assert.deepEqual(parsed.frontmatter.tags, ["a", "b"]);
  assert.equal(parsed.frontmatter.count, 2);
  assert.match(parsed.body, /# Summary/);

  const rendered = renderMarkdown(parsed.frontmatter, parsed.body);
  const again = parseMarkdown(rendered);
  assert.deepEqual(again.frontmatter, parsed.frontmatter);
  assert.equal(again.body.trim(), parsed.body.trim());

  const broken = parseMarkdown("---\nid: [unclosed\n---\n\nbody\n");
  assert.ok(broken.parseError);

  const missing = parseMarkdown("# just markdown\n");
  assert.equal(missing.hasFrontmatter, false);
});

test("document hash ignores YAML key order but sees content", () => {
  const a = sha256Document({ frontmatter: { id: "x", title: "t" }, body: "body" });
  const b = sha256Document({ frontmatter: { title: "t", id: "x" }, body: "body" });
  const c = sha256Document({ frontmatter: { id: "x", title: "t" }, body: "other" });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, sha256Text("body"));
});

test("query arguments parse the question and top-k", () => {
  assert.deepEqual(parseArgs("How does NRI work?"), { question: "How does NRI work?" });
  assert.deepEqual(parseArgs('"Neural relational inference" --top-k 5'), {
    question: "Neural relational inference",
    topK: 5,
  });
  assert.deepEqual(parseArgs("graph nets -k 3"), { question: "graph nets", topK: 3 });
  assert.deepEqual(parseArgs("--top-k=7 models"), { question: "models", topK: 7 });
  assert.deepEqual(parseArgs("   "), { question: "" });
});
