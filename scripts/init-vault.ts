#!/usr/bin/env node
/**
 * Create a knowledge base by copying `template/`.
 *
 *   node scripts/init-vault.ts ~/wiki
 *   node scripts/init-vault.ts ./notes --force
 *
 * The copy is what ships: index.md, inbox/, sources/, wiki/, maps/, .wiki/config.yaml.
 */
import { cp, mkdir, readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { TEMPLATE_ROOT } from "../core/bootstrap/create-services.ts";

export interface InitResult {
  root: string;
  entries: string[];
}

export async function initVault(target: string, options: { force?: boolean } = {}): Promise<InitResult> {
  const root = resolve(target);
  if (root === TEMPLATE_ROOT) throw new Error("refusing to initialise over the shipped template");

  const existing = await entriesOf(root);
  if (existing.length > 0 && !options.force) {
    throw new Error(`${root} is not empty; pass --force to copy into it anyway`);
  }
  await mkdir(root, { recursive: true });
  await cp(TEMPLATE_ROOT, root, { recursive: true });

  const entries = await readdir(root, { withFileTypes: true });
  return { root, entries: entries.map((entry) => entry.name).sort() };
}

async function entriesOf(path: string): Promise<string[]> {
  try {
    const info = await stat(path);
    if (!info.isDirectory()) throw new Error(`${path} exists and is not a directory`);
    return await readdir(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename);

if (invokedDirectly) {
  const args = process.argv.slice(2).filter((arg) => arg !== "--force");
  const target = args[0];
  if (!target) {
    console.error("usage: node scripts/init-vault.ts <directory> [--force]");
    process.exitCode = 1;
  } else {
    try {
      const result = await initVault(target, { force: process.argv.includes("--force") });
      console.log(`vault initialised at ${result.root}`);
      console.log(`  ${result.entries.join("  ")}`);
      console.log(`next: cd ${result.root} && pi  then  /wiki-ingest`);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
