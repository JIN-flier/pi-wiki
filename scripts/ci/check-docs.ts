import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { matchesGlob } from "node:path";

const refs = "skills/wiki-ingest/references";
const plugins = "template/.obsidian/plugins";
const rules: [string, string[]][] = [
  ["mcp/**/*.ts", ["mcp/README.md"]],
  ["{commands,tools}/**/*ingest*.ts", ["README.md", "skills/wiki-ingest/**/*.md"]],
  ["{index.ts,scripts/*.ts,commands/**/*.ts,tools/**/*.ts}", ["README.md", "skills/wiki/SKILL.md"]],
  ["core/adapters/{qmd,retrieval}/**", ["RETRIEVAL.md"]],
  ["core/application/{*query*,retrieval-service}.ts", ["RETRIEVAL.md"]],
  ["core/**/*.ts", ["ARCHITECTURE.md", "README.md", "RETRIEVAL.md"]],
  ["resources/schemas/knowledge.*", [`${refs}/knowledge-schema.md`]],
  ["resources/schemas/source.*", [`${refs}/source-frontmatter.md`]],
  ["resources/schemas/**", [`${refs}/knowledge-schema.md`, `${refs}/source-frontmatter.md`]],
];

function docsFor(file: string) {
  if (matchesGlob(file, `${plugins}/*/**/*.{js,css,json}`)) {
    return [`${plugins}/${file.split("/")[3]}/README.md`, "template/.obsidian/README.md"];
  }
  return rules.find(([glob]) => matchesGlob(file, glob))?.[1];
}

function git(...args: string[]) {
  return execFileSync("git", args, { encoding: "utf8" });
}

function changes(base: string, head: string) {
  const ancestor = git("merge-base", base, head).trim();
  const fields = git("diff", "--name-status", "-z", "--find-renames", ancestor, head, "--").split("\0");
  const code = new Set<string>();
  const docs: string[] = [];
  function content(rev: string, path: string) {
    return git("cat-file", "blob", `${rev}:${path}`).replace(/\s/g, "");
  }
  for (let i = 0; fields[i];) {
    const status = fields[i++]!;
    const before = fields[i++]!;
    const after = status.startsWith("R") ? fields[i++]! : before;
    code.add(before);
    code.add(after);
    if (status === "D" || !after.endsWith(".md")) continue;
    const text = content(head, after);
    if (text && (status === "A" || text !== content(ancestor, before))) docs.push(after);
  }
  return { code, docs };
}

function exemption(body: string) {
  const visible = body.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  const reason = /^Docs-Not-Needed:(.*)$/im.exec(visible)?.[1]?.trim();
  if (!reason || !/[\p{L}\p{N}]/u.test(reason) || /^(<.*>|\[.*\]|TODO|TBD|N\/A|none|reason|具体理由)$/i.test(reason)) return;
  return reason;
}

const [base, head, mode] = process.argv.slice(2);
if (!base || !head || ![base, head].every(sha => /^[a-f\d]{7,64}$/i.test(sha)) ||
    (mode && mode !== "--warn-only")) {
  throw new Error("Usage: node scripts/ci/check-docs.ts BASE_SHA HEAD_SHA [--warn-only]");
}

const { code, docs } = changes(base, head);
const checked: string[] = [];
const gaps = new Set<string>();
for (const file of code) {
  const options = docsFor(file);
  if (!options) continue;
  checked.push(file);
  const covered = options.some(pattern => pattern.startsWith(plugins)
    ? docs.includes(pattern)
    : docs.some(doc => matchesGlob(doc, pattern)));
  if (!covered) gaps.add(options.join(" or "));
}
const reason = exemption(process.env.PR_BODY ?? "");
const lines = [
  `Code: ${checked.join(", ") || "none"}`,
  `Docs: ${docs.join(", ") || "none"}`,
  ...[...gaps].map(key => `Missing: ${key}`),
  `Docs-Not-Needed: ${reason ?? "none"}`,
];
const summary = "## Documentation sync\n\n" + lines.map(line =>
  "    " + line.replace(/[\r\n]/g, " ")).join("\n") + "\n";
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
if (gaps.size && !reason) {
  const warn = mode === "--warn-only";
  console.log(`::${warn ? "warning" : "error"}::Update the missing docs or explain Docs-Not-Needed in the PR body.`);
  if (!warn) process.exitCode = 1;
}
