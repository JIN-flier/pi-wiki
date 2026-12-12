/**
 * Which vault a project means.
 *
 * The write path keeps today's semantics: an explicit root wins, then the
 * environment, then the project itself, then the shipped template when the
 * package runs inside its own tree, then a best guess so init and ingest have
 * somewhere to aim. The read path asks the narrower question and is allowed to
 * answer "none".
 */
import { isAbsolute, relative, resolve } from "node:path";
import { TEMPLATE_ROOT, PACKAGE_ROOT } from "./config.ts";
import { isReadableVault } from "../domain/vault-layout.ts";

/**
 * The vault this project would read from, or null when this project has none.
 * `PI_WIKI_ROOT` is honoured without a stat, exactly as before.
 */
export function findLocalVaultRoot(cwd: string): string | null {
  const fromEnv = process.env.PI_WIKI_ROOT;
  if (fromEnv) return resolve(fromEnv);
  if (isReadableVault(cwd)) return resolve(cwd);
  if (isInside(PACKAGE_ROOT, cwd) && isReadableVault(TEMPLATE_ROOT)) return TEMPLATE_ROOT;
  return null;
}

/** The vault a write targets. Never null: an unreadable project still resolves. */
export function resolveVaultRoot(cwd: string, override?: string): string {
  if (override) return resolve(override);
  return findLocalVaultRoot(cwd) ?? resolve(cwd);
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
