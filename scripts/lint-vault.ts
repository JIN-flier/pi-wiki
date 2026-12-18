#!/usr/bin/env node
/**
 * Vault-wide lint from the terminal through Core, selected by vault_label.
 *
 *   npm run lint:vault -- <vault_label> [--project <dir>]
 *
 * Exit code 1 means the published vault is inconsistent (or the label/config
 * is invalid).
 */
import { resolve } from "node:path";
import { createWikiCore } from "../core/application/core.ts";
import { describeWikiError } from "../core/domain/errors.ts";

function parseArgs(argv: string[]): { label: string; project: string } | { error: string } {
  const positional: string[] = [];
  let project = process.cwd();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--project") {
      const value = argv[index + 1];
      if (!value) return { error: "--project needs a directory" };
      project = resolve(value);
      index += 1;
    } else if (arg.startsWith("--")) {
      return { error: `unknown option ${arg}` };
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) {
    return {
      error:
        "usage: npm run lint:vault -- <vault_label> [--project <dir>]\n" +
        "Direct vault root paths are no longer accepted; register the vault and pass its vault_label.",
    };
  }
  return { label: positional[0]!, project };
}

const parsed = parseArgs(process.argv.slice(2));
if ("error" in parsed) {
  console.error(parsed.error);
  process.exitCode = 2;
} else {
  const core = createWikiCore();
  try {
    const report = await core.lint({
      vault_label: parsed.label,
      scope: "vault",
      project: { root: parsed.project },
    });
    console.log(
      `${report.ok ? "PASS" : "FAIL"} vault lint (${report.checked} documents, ${report.errors.length} errors, ${report.warnings.length} warnings)`,
    );
    for (const issue of report.errors) {
      console.log(`ERROR ${issue.code} ${issue.file}${issue.field ? `#${issue.field}` : ""}: ${issue.message}`);
      if (issue.suggestion) console.log(`      fix: ${issue.suggestion}`);
    }
    for (const warning of report.warnings) {
      console.log(`WARN ${warning.code} ${warning.file}: ${warning.message}`);
    }
    process.exitCode = report.ok ? 0 : 1;
  } catch (error) {
    console.error(describeWikiError(error));
    process.exitCode = 1;
  } finally {
    core.close();
  }
}
