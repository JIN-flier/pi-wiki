#!/usr/bin/env node
/**
 * Rename published notes of a labelled managed vault to their readable stems.
 *
 *   node scripts/migrate-filenames.ts <vault_label> [--project <dir>] [--apply]
 *
 * The label must be a managed vault of the local project context.
 *
 * The operation runs inside Core with the vault lock; this script only parses
 * arguments and renders the result.
 */
import { resolve } from "node:path";
import { createWikiCore } from "../core/application/core.ts";
import { describeWikiError } from "../core/domain/errors.ts";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
let project = process.cwd();
let label: string | undefined;
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index]!;
  if (arg === "--apply") continue;
  if (arg === "--project") {
    const value = args[index + 1];
    if (!value) {
      console.error("--project needs a directory");
      process.exit(2);
    }
    project = resolve(value);
    index += 1;
  } else if (arg.startsWith("--")) {
    console.error(`unknown option ${arg}`);
    process.exit(2);
  } else if (!label) {
    label = arg;
  } else {
    console.error("usage: migrate-filenames.ts <vault_label> [--project <dir>] [--apply]");
    process.exit(2);
  }
}
if (!label) {
  console.error("usage: migrate-filenames.ts <vault_label> [--project <dir>] [--apply]");
  process.exit(2);
}

const core = createWikiCore();
try {
  const result = await core.migrateFilenames({ vault_label: label, apply, project: { root: project } });
  for (const line of result.unreadable) console.error(`  ${line}`);
  if (result.unreadable.length > 0) {
    console.error("cannot derive a readable name for these entities; rename them by hand, or give each one an ASCII title, and rerun.");
    process.exitCode = 1;
  }
  if (result.moves.length === 0) console.log("nothing to rename; every name already matches the contract");
  for (const move of result.moves) {
    console.log(`${apply ? "rename" : "would rename"} ${move.kind} ${move.id}`);
    console.log(`  ${move.from}`);
    console.log(`  -> ${move.to}`);
  }
  if (result.rebuilt) {
    console.log(
      `rebuilt manifest (${result.rebuilt.knowledge} knowledge, ${result.rebuilt.sources} sources)` +
        ` and index (${result.rebuilt.documents} documents)`,
    );
  }
  console.log(`lint: ${result.lint.ok ? "PASS" : "FAIL"} (${result.lint.checked} documents, ${result.lint.errors.length} errors)`);
  for (const error of result.lint.errors.slice(0, 10)) {
    console.log(`  ${error.code} ${error.file}${error.field ? `#${error.field}` : ""}: ${error.message}`);
  }
  if (!result.lint.ok) process.exitCode = 1;
  console.log(result.hint);
} catch (error) {
  console.error(describeWikiError(error));
  process.exitCode = 1;
} finally {
  core.close();
}
