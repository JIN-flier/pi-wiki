/**
 * Which vaults a project means.
 *
 * The write path keeps today's semantics: an explicit root wins, then the
 * environment, then the project itself, then the shipped template when the
 * package runs inside its own tree, then a best guess so init and ingest have
 * somewhere to aim.
 *
 * The read path is the interesting one. `<config-dir>/pi-wiki.json` lists other
 * vaults to answer from, and every one of them is optional: a missing file, a
 * broken file, an untrusted project, a path that moved, a vault from an older
 * schema — each one is an issue that names itself, and the question is still
 * answered from whatever is left.
 */
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { ConfigError, PACKAGE_ROOT, TEMPLATE_ROOT, loadConfig } from "./config.ts";
import { isReadableVault } from "../domain/vault-layout.ts";
import type { LibraryIssue, LibraryRef, LibrarySet } from "../domain/library.ts";

/** File name inside the project config directory that lists linked vaults. */
export const LIBRARIES_FILE = "pi-wiki.json";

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

export interface ResolveLibrariesOptions {
  /** Project config directory name, `.pi` in a Pi project. */
  configDirName: string;
  /** False when the project is not trusted: its links are not followed. */
  trusted: boolean;
}

/** The project's vault plus every linked vault that resolved. */
export async function resolveLibraries(
  cwd: string,
  options: ResolveLibrariesOptions,
): Promise<LibrarySet> {
  const issues: LibraryIssue[] = [];
  const localRoot = findLocalVaultRoot(cwd);
  const localIssue = localRoot && await configIssue(localRoot);
  if (localIssue) issues.push(localIssue);
  const local: LibraryRef | null = localRoot && !localIssue
    ? { id: "local", label: basename(localRoot), root: localRoot, origin: "local" }
    : null;
  const linked: LibraryRef[] = [];
  const configPath = join(cwd, options.configDirName, LIBRARIES_FILE);

  let text: string;
  try {
    text = await readFile(configPath, "utf8");
  } catch (error) {
    // No file is the normal case: a project with no linked libraries.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      issues.push({ root: configPath, code: "CONFIG_UNREADABLE", message: messageOf(error) });
    }
    return { local, linked, issues };
  }

  // A project config lists paths this process will open, so the file is only
  // honoured when Pi trusts the project. The local vault never depends on it.
  if (!options.trusted) {
    issues.push({
      root: configPath,
      code: "UNTRUSTED_PROJECT",
      message: "project is not trusted, so its linked libraries were skipped",
    });
    return { local, linked, issues };
  }

  const entries = parseEntries(text, configPath, issues);
  if (!entries) return { local, linked, issues };

  const configDir = dirname(configPath);
  const taken = new Set<string>(["local"]);
  for (const entry of entries) {
    // Relative paths are relative to the config file, not to the process cwd.
    const root = isAbsolute(entry.path) ? resolve(entry.path) : resolve(configDir, entry.path);
    const label = entry.label?.trim() || basename(root);
    const rejection = await reject(root, label, taken);
    if (rejection) {
      issues.push(rejection);
      continue;
    }
    taken.add(label);
    linked.push({ id: label, label, root, origin: "linked" });
  }
  return { local, linked, issues };
}

interface LibraryEntry {
  path: string;
  label?: string;
}

/** `{ "libraries": [ { "path": ..., "label"?: ... } ] }`; unknown keys ignored. */
function parseEntries(text: string, configPath: string, issues: LibraryIssue[]): LibraryEntry[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    issues.push({ root: configPath, code: "CONFIG_INVALID", message: `not JSON: ${messageOf(error)}` });
    return null;
  }
  const libraries = (parsed as { libraries?: unknown } | null)?.libraries;
  if (libraries === undefined) return [];
  if (!Array.isArray(libraries)) {
    issues.push({ root: configPath, code: "CONFIG_INVALID", message: "`libraries` must be an array" });
    return null;
  }

  const entries: LibraryEntry[] = [];
  libraries.forEach((raw: unknown, index: number) => {
    const candidate = raw as { path?: unknown; label?: unknown } | null;
    if (typeof candidate !== "object" || candidate === null || typeof candidate.path !== "string") {
      issues.push({
        root: configPath,
        code: "CONFIG_INVALID",
        message: `libraries[${index}] needs a string \`path\``,
      });
      return;
    }
    if (candidate.label !== undefined && typeof candidate.label !== "string") {
      issues.push({
        root: configPath,
        code: "CONFIG_INVALID",
        message: `libraries[${index}].label must be a string`,
      });
      return;
    }
    entries.push({ path: candidate.path, ...(candidate.label === undefined ? {} : { label: candidate.label }) });
  });
  return entries;
}

/** The first reason this candidate cannot be a library, in the documented order. */
async function reject(root: string, id: string, taken: Set<string>): Promise<LibraryIssue | null> {
  let isDirectory = false;
  try {
    isDirectory = (await stat(root)).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) return { root, code: "PATH_MISSING", message: `${root} is not a directory` };
  if (!isReadableVault(root)) {
    return {
      root,
      code: "NOT_A_VAULT",
      message: `${root} has no .wiki/config.yaml, or no sources/, wiki/ or maps/`,
    };
  }
  const issue = await configIssue(root);
  if (issue) return issue;
  if (taken.has(id)) return { root, code: "DUPLICATE", message: `library id "${id}" is already in use` };
  return null;
}

async function configIssue(root: string): Promise<LibraryIssue | null> {
  try {
    await loadConfig(root);
    return null;
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return { root, code: error.code, message: error.message };
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
