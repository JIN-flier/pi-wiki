#!/usr/bin/env node
/**
 * Decision probe: does the read server's module graph contain anything that can
 * write?
 *
 * The read-only claim is only as good as the imports behind it. `create-services.ts`
 * is the composition root that owns a writer, so if it appears anywhere in the
 * read server's transitive imports, some tool on that server could reach a
 * vault it does not own. This walks the graph from the entry script and fails on
 * the first forbidden module.
 *
 *   node scripts/lab/probe-mcp-imports.ts
 */
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { PACKAGE_ROOT } from "../../core/bootstrap/config.ts";

/** Modules that hold or build a writer. None may reach the read server. */
const FORBIDDEN = [
  "core/bootstrap/create-services.ts",
  "core/application/ingest-service.ts",
  "core/application/lint-service.ts",
  "core/application/index-service.ts",
  "core/ports/transaction-store.ts",
  "core/adapters/markdown/staging-workspace.ts",
  "core/adapters/transaction/json-transaction-journal.ts",
];

const ENTRY = "mcp/serve-read.ts";
const failures: string[] = [];

function check(ok: boolean, message: string): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${message}`);
  if (!ok) failures.push(message);
}

const visited = new Set<string>();
const parents = new Map<string, string>();
const queue = [resolve(PACKAGE_ROOT, ENTRY)];
const offenders: Array<{ file: string; via: string[] }> = [];

while (queue.length > 0) {
  const file = queue.shift()!;
  const rel = file.slice(PACKAGE_ROOT.length + 1);
  if (visited.has(rel)) continue;
  visited.add(rel);

  if (FORBIDDEN.includes(rel)) {
    const chain: string[] = [];
    for (let at: string | undefined = file; at; at = parents.get(at)) {
      chain.unshift(at.slice(PACKAGE_ROOT.length + 1));
    }
    offenders.push({ file: rel, via: chain });
    continue;
  }

  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    continue;
  }
  for (const match of text.matchAll(/from\s+"(\.[^"]+)"/g)) {
    const next = resolve(dirname(file), match[1]!);
    if (!parents.has(next)) parents.set(next, file);
    queue.push(next);
  }
}

check(offenders.length === 0, `read server imports no writer (${FORBIDDEN.length} forbidden modules checked)`);
for (const offender of offenders) {
  console.log(`      ${offender.file}\n        via ${offender.via.join("\n         -> ")}`);
}
check(visited.size > 0, `import graph walked from ${ENTRY} (${visited.size} modules)`);
check(
  visited.has("mcp/federation.ts") && visited.has("core/bootstrap/create-query-container.ts"),
  "read server reaches the read-only composition root",
);

console.log(failures.length === 0 ? "\nread server is writer-free" : `\n${failures.length} violated`);
process.exit(failures.length === 0 ? 0 : 1);
