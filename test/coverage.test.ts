import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { coverageArgs, inspectCoverage } from "../scripts/ci/coverage.ts";

test("coverage distinguishes tracked runtime gaps from erased declarations", () => {
  const sources: Record<string, string> = {
    "index.ts": "export const status = 'ok';",
    "core/ports/read.ts": "/* port */ export interface Read { id: string }",
    "scripts/ci/helper.ts": "console.log(1)",
    "test/setup.ts": "console.log(1)",
  };
  const lcov = "SF:commands/init.ts\nLF:10\nLH:9\nBRF:5\nBRH:4\nFNF:10\nFNH:9\nend_of_record\n";
  assert.deepEqual(inspectCoverage(lcov, ["commands/init.ts", ...Object.keys(sources)], file => sources[file]!), {
    loaded: ["commands/init.ts"], missing: ["index.ts"], types: ["core/ports/read.ts"],
    percentages: { lines: 90, branches: 80, functions: 90 },
  });
});

test("empty or unrelated LCOV cannot pass", () => {
  for (const data of ["", "TN:\n", "SF:index.ts\n", "SF:test/x.ts\nLF:1\nLH:1\n"]) {
    assert.throws(() => inspectCoverage(data, ["index.ts"], () => "export const x = 1;"), /Empty coverage/);
  }
});

test("native coverage accepts equality and retains LCOV on each failed threshold", t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-wiki-coverage-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "coverage"));
  mkdirSync(join(cwd, "test"));
  writeFileSync(join(cwd, "test/example.test.ts"), 'import "../index.ts";\n');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_V8_COVERAGE;
  function run(limits: Parameters<typeof coverageArgs>[0], expected: number) {
    const report = join(cwd, "coverage/lcov.info");
    rmSync(report, { force: true });
    const result = spawnSync(process.execPath, coverageArgs(limits), { cwd, env, encoding: "utf8" });
    assert.equal(result.status, expected, JSON.stringify(limits) + readFileSync(report, "utf8"));
    assert.match(readFileSync(report, "utf8"), /^SF:index.ts$/m);
  }
  writeFileSync(join(cwd, "index.ts"), "function f() { return 1; }\nf();\n");
  run({ lines: 100, branches: 100, functions: 100 }, 0);
  writeFileSync(join(cwd, "index.ts"), "function f() {\n  return 1;\n}\nfunction g(x) { return x ? 1 : 2; }\ng(true);\n");
  for (const metric of ["lines", "branches", "functions"]) {
    run({ lines: 0, branches: 0, functions: 0, [metric]: 100 }, 1);
  }
});
