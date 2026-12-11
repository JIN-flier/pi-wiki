#!/usr/bin/env node
/**
 * Create a knowledge base by copying `template/` — the terminal entry point for
 * the same writer the `/wiki-init` command uses.
 *
 *   node scripts/init-vault.ts ~/wiki
 *
 * The copy is what ships: index.md, inbox/, sources/, wiki/, maps/, .wiki/config.yaml.
 * Runtime state (index.db, manifest, ledger, staging, transactions) is never copied.
 */
import { resolve } from "node:path";
import { TEMPLATE_ROOT } from "../core/bootstrap/create-services.ts";
import { describeInit, initialiseVault } from "../core/application/init-service.ts";

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename);

if (invokedDirectly) {
  const target = process.argv[2];
  if (!target) {
    console.error("usage: node scripts/init-vault.ts <directory>");
    process.exitCode = 1;
  } else {
    try {
      const outcome = await initialiseVault(target, { templateRoot: TEMPLATE_ROOT });
      const report = describeInit(outcome);
      for (const line of report.lines) console.log(line);
      process.exitCode = outcome.kind === "refused" ? 1 : 0;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
