/**
 * What a vault looks like on disk, owned by one file.
 *
 * Two callers ask two different questions and the difference matters. Init asks
 * "is this directory already a vault?", and the answer has to be strict: a
 * half-copied directory must be refused, never merged into. Query asks "may I
 * read this vault?", and the answer has to be permissive: a vault missing its
 * inbox or maps is still readable, and refusing it would hide knowledge the
 * user can see with `ls`.
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { INDEX_DOC_PATH, VAULT_DIRS } from "./identity.ts";

export const VAULT_SCAN_DIRS = [VAULT_DIRS.source, VAULT_DIRS.knowledge, VAULT_DIRS.map] as const;

/** Plain maps and index.md are public unless their frontmatter says otherwise. */
export function isPublishedNavigation(doc: { frontmatter: Record<string, unknown>; parseError?: string }): boolean {
  return !doc.parseError && (doc.frontmatter.status === undefined || doc.frontmatter.status === "published");
}

/** All of these must exist for a directory to count as an initialised vault. */
export const VAULT_MARKERS: readonly string[] = [
  ".wiki/config.yaml",
  INDEX_DOC_PATH,
  VAULT_DIRS.inbox,
  ...VAULT_SCAN_DIRS,
];

/** Init's question: is this a complete vault, so a second init must refuse? */
export function isInitialisedVault(root: string): boolean {
  if (!lstatSync(join(root, ".wiki"), { throwIfNoEntry: false })?.isDirectory()) return false;
  return VAULT_MARKERS.every(marker => {
    const entry = lstatSync(join(root, marker), { throwIfNoEntry: false });
    return marker === INDEX_DOC_PATH || marker === ".wiki/config.yaml" ? entry?.isFile() : entry?.isDirectory();
  });
}

/** Query's question: is there anything here to read? */
export function isReadableVault(root: string): boolean {
  if (!lstatSync(join(root, ".wiki"), { throwIfNoEntry: false })?.isDirectory()) return false;
  const config = lstatSync(join(root, ".wiki", "config.yaml"), { throwIfNoEntry: false });
  if (!config || config.isSymbolicLink()) return false;
  return VAULT_SCAN_DIRS.some((dir) => lstatSync(join(root, dir), { throwIfNoEntry: false })?.isDirectory());
}
