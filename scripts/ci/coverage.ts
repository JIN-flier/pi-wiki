import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { matchesGlob, relative } from "node:path";
import ts from "typescript";

const include = ["index.ts", "{commands,core,tools,mcp}/**/*.ts", "scripts/*.ts"];
const minimum = { lines: 90, branches: 100, functions: 90 };
const report = "coverage/lcov.info";

export function coverageArgs(limits = minimum): string[] {
  return [
    "--test", "--experimental-test-coverage",
    ...include.map(glob => `--test-coverage-include=${glob}`),
    ...Object.entries(limits).map(([metric, value]) => `--test-coverage-${metric}=${value}`),
    "--test-reporter=spec", "--test-reporter-destination=stdout",
    "--test-reporter=lcov", `--test-reporter-destination=${report}`,
    "test/**/*.test.ts",
  ];
}

function onlyTypes(source: string): boolean {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext,
      removeComments: true, verbatimModuleSyntax: true,
    },
  });
  return ["", "export {};"].includes(outputText.trim());
}

interface Coverage {
  loaded: string[];
  missing: string[];
  types: string[];
  percentages: Record<keyof typeof minimum, number>;
}

export function inspectCoverage(lcov: string, tracked: string[], read: (file: string) => string): Coverage {
  const recorded = new Set([...lcov.matchAll(/^SF:(.+)$/gm)].map(m => relative(process.cwd(), m[1]!)));
  const loaded: string[] = [], missing: string[] = [], types: string[] = [];
  for (const file of tracked) {
    if (!include.some(glob => matchesGlob(file, glob))) continue;
    if (recorded.has(relative(process.cwd(), file))) loaded.push(file);
    else if (onlyTypes(read(file))) types.push(file);
    else missing.push(file);
  }

  const totals = new Map<string, number>();
  for (const [, key, count] of lcov.matchAll(/^(LF|LH|BRF|BRH|FNF|FNH):(\d+)$/gm)) {
    totals.set(key!, (totals.get(key!) ?? 0) + Number(count));
  }
  if (!loaded.length || !totals.get("LF")) throw new Error("Empty coverage report for tracked sources");
  function percentage(prefix: string): number {
    const found = totals.get(prefix + "F");
    return found ? 100 * (totals.get(prefix + "H") ?? 0) / found : 100;
  }
  return { loaded, missing, types, percentages: {
    lines: percentage("L"), branches: percentage("BR"), functions: percentage("FN"),
  } };
}

function summarize({ loaded, missing, types, percentages }: Coverage): string {
  return [
    "## Test coverage",
    ...Object.entries(minimum).map(([name, limit]) =>
      `- ${name}: ${percentages[name as keyof typeof minimum].toFixed(2)}% (minimum ${limit}%)`),
    `- Tracked files in LCOV: ${loaded.length}/${loaded.length + missing.length + types.length}`,
    `- Missing runtime files: ${missing.join(", ") || "none"}`,
    `- Type-only files outside LCOV: ${types.join(", ") || "none"}`,
    "",
  ].join("\n");
}

if (import.meta.main) {
  mkdirSync("coverage", { recursive: true });
  rmSync(report, { force: true });
  const result = spawnSync(process.execPath, coverageArgs(), { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
  const tracked = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0");
  const summary = summarize(inspectCoverage(readFileSync(report, "utf8"), tracked, file => readFileSync(file, "utf8")));
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}
