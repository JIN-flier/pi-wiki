import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

function repo(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "wiki-docs-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  const commit = (files: Record<string, string | null>) => {
    for (const [file, data] of Object.entries(files)) {
      const path = join(cwd, file);
      mkdirSync(dirname(path), { recursive: true });
      if (data === null) rmSync(path);
      else writeFileSync(path, data);
    }
    git("add", ".");
    git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  function check(base: string, expected: number, body = "", warn = false) {
    const cli = fileURLToPath(new URL("../scripts/ci/check-docs.ts", import.meta.url));
    const actual = spawnSync(process.execPath, [cli, base, git("rev-parse", "HEAD"), ...(warn ? ["--warn-only"] : [])], {
      cwd, encoding: "utf8", env: { ...process.env, PR_BODY: body, GITHUB_STEP_SUMMARY: join(cwd, ".git", "summary") },
    });
    assert.equal(actual.status, expected, actual.stdout + actual.stderr);
    return actual.stdout;
  }
  return { commit, check };
}

test("all code groups need matching text somewhere in the PR", t => {
  const { commit, check } = repo(t);
  const base = commit({ "mcp/README.md": "original", "README.md": "intro" });
  const docs = commit({ "README.md": "changed" });
  check(base, 0);
  commit({ "mcp/api.ts": "code", "core/adapters/qmd/index.ts": "index", "mcp/README.md": " original\n" });
  assert.match(check(base, 1), /Missing: mcp\/README.md/);
  assert.match(check(docs, 0, "", true), /::warning::/);
  commit({ "mcp/README.md": "new" });
  assert.match(check(base, 1), /Missing: RETRIEVAL.md/);
  commit({ "RETRIEVAL.md": "search" });
  check(base, 0);
  check("deadbeef", 1, "Docs-Not-Needed: internal", true);
});

test("renames include both modules and a moved or deleted doc does not count", t => {
  const { commit, check } = repo(t);
  const base = commit({ "mcp/a.ts": "code", "old.md": "text", "mcp/README.md": "original" });
  commit({ "mcp/a.ts": null, "commands/a.ts": "code", "old.md": null, "README.md": "text", "mcp/README.md": null });
  const report = check(base, 1, "Docs-Not-Needed: <具体理由>");
  assert.match(report, /Missing: README.md/);
  assert.match(report, /Missing: mcp\/README.md/);
  check(base, 1, "<!-- Docs-Not-Needed: example -->\nDocs-Not-Needed:   \nOther text");
  check(base, 1, "<!--\nDocs-Not-Needed: example\n-->");
  check(base, 1, "Docs-Not-Needed: TBD");
  check(base, 0, "Docs-Not-Needed: Internal refactor with unchanged behavior");
});

test("ingest, schemas and plugins use their own documentation", t => {
  const { commit, check } = repo(t);
  const plugin = "template/.obsidian/plugins";
  const base = commit({ "commands/wiki-ingest.ts": "old" });
  commit({ "commands/wiki-ingest.ts": null, "skills/wiki/SKILL.md": "wrong skill",
    "resources/schemas/source.schema.yaml": "schema", [`${plugin}/a/main.js`]: "code", [`${plugin}/b/README.md`]: "other" });
  const report = check(base, 1);
  assert.match(report, /wiki-ingest\/\*\*/);
  assert.match(report, /source-frontmatter.md/);
  assert.match(report, /a\/README.md/);
  commit({ "skills/wiki-ingest/references/source-frontmatter.md": "fields", [`${plugin}/a/README.md`]: "plugin" });
  check(base, 0);
});
