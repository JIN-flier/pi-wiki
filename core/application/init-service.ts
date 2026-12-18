/**
 * Vault initialisation: copy the shipped template into an eligible project.
 *
 * One writer for both entry points — the `/wiki-init` command and
 * `scripts/init-vault.ts` — so the policy, the template content and the message
 * cannot drift apart. No model is involved and nothing is written before the
 * target has been classified, so a refusal leaves the directory byte-identical.
 */
import { mkdir, readdir, rename, rm, cp } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve, sep } from "node:path";
import { isInitialisedVault } from "../domain/vault-layout.ts";

/**
 * Runtime state the vault derives for itself. A template copied from a working
 * tree may carry these; they are never template content and never copied.
 * The names mirror the adapters: QMD (config index.database),
 * `ManifestJson`, `IngestLedgerJson`, and config `paths.staging`/`paths.transactions`.
 */
export const DERIVED_VAULT_PATHS: readonly string[] = [
  ".wiki/index.db",
  ".wiki/previous-index",
  ".wiki/manifest.json",
  ".wiki/ingest-ledger.json",
  ".wiki/staging",
  ".wiki/transactions",
];

/**
 * Hidden entries that belong to the developer's tooling, not to the vault.
 *
 * A directory that has been `git init`ed, or that already carries the MCP
 * config in `.pi/`, is still empty as far as initialising is concerned. Without
 * this, the file that makes `wiki_write_init` reachable over MCP is the same
 * file that makes it refuse. Nothing here is copied or overwritten, so the
 * entries survive untouched.
 */
export const NON_BLOCKING_ENTRIES: readonly string[] = [".git", ".pi", ".agent"];

export type InitOutcome =
  | { kind: "initialised"; root: string; entries: string[] }
  | { kind: "already-initialised"; root: string; entries: string[] }
  | { kind: "refused"; root: string; blocking: string[] };

export interface InitOptions {
  /** Directory that holds the vault skeleton, normally the package `template/`. */
  templateRoot: string;
}

type Classification =
  | { kind: "empty" }
  | { kind: "vault"; entries: string[] }
  | { kind: "occupied"; entries: string[] };

export async function initialiseVault(target: string, options: InitOptions): Promise<InitOutcome> {
  const root = resolve(target);
  const templateRoot = resolve(options.templateRoot);
  if (root === templateRoot || root.startsWith(`${templateRoot}${sep}`)) {
    throw new Error("refusing to initialise over the shipped template");
  }

  const classification = await classify(root);
  if (classification.kind === "vault") {
    return { kind: "already-initialised", root, entries: classification.entries };
  }
  if (classification.kind === "occupied") {
    return { kind: "refused", root, blocking: classification.entries };
  }

  await mkdir(root, { recursive: true });
  const scratch = join(root, `.wiki-init-${randomUUID().slice(0, 8)}`);
  const moved: string[] = [];
  try {
    await mkdir(scratch, { recursive: true });
    await copyTemplate(templateRoot, scratch);
    for (const entry of (await readdir(scratch)).sort()) {
      await rename(join(scratch, entry), join(root, entry));
      moved.push(entry);
    }
  } catch (error) {
    for (const entry of moved) await rm(join(root, entry), { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
    throw error;
  }
  await rm(scratch, { recursive: true, force: true });

  return { kind: "initialised", root, entries: (await readdir(root)).sort() };
}

/** True for template-relative paths that are runtime state, never content. */
export function isDerivedVaultPath(path: string): boolean {
  return DERIVED_VAULT_PATHS.some(
    (derived) => path === derived || path.startsWith(`${derived}/`) || path.startsWith(`${derived}-`),
  );
}

export async function classify(root: string): Promise<Classification> {
  let entries: string[];
  try {
    entries = (await readdir(root)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "empty" };
    throw error;
  }
  if (entries.length === 0) return { kind: "empty" };
  if (isInitialisedVault(root)) return { kind: "vault", entries };
  const blocking = entries.filter((entry) => !NON_BLOCKING_ENTRIES.includes(entry));
  return blocking.length === 0 ? { kind: "empty" } : { kind: "occupied", entries: blocking };
}

export async function copyTemplate(source: string, destination: string, prefix = ""): Promise<void> {
  const entries = (await readdir(source, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (isDerivedVaultPath(rel)) continue;
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) {
      await mkdir(to, { recursive: true });
      await copyTemplate(from, to, rel);
    } else {
      await cp(from, to);
    }
  }
}

/** One rendering for both entry points: the command notifies it, the CLI prints it. */
export function describeInit(outcome: InitOutcome): {
  level: "info" | "warning";
  lines: string[];
} {
  switch (outcome.kind) {
    case "initialised":
      return {
        level: "info",
        lines: [
          `Initialised a wiki vault at ${outcome.root}`,
          `  ${outcome.entries.join("  ")}`,
          `Next: /wiki-ingest`,
        ],
      };
    case "already-initialised":
      return {
        level: "info",
        lines: [`${outcome.root} is already a wiki vault; nothing to do`],
      };
    case "refused":
      return {
        level: "warning",
        lines: [
          `Not initialised: ${outcome.root} is not empty. Nothing was written.`,
          `Blocking entries: ${outcome.blocking.join(", ")}`,
          `Use an empty directory or one containing only ${NON_BLOCKING_ENTRIES.join(", ")}.`,
        ],
      };
  }
}
