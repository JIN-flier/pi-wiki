/**
 * Path normalization for config targets and runtime state.
 *
 * Config paths are compared by real path, segment by segment, not by string
 * prefix: `/vault-2` is not inside `/vault`, and a symlink in the path must
 * not let a write land outside the root that was validated. Missing targets
 * are resolved from their nearest existing real parent plus the remaining
 * segments, so init can validate a directory it is about to create.
 */
import { lstatSync, realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";

export function homeDirectory(): string {
  return process.env.HOME && process.env.HOME.length > 0 ? process.env.HOME : homedir();
}

/** `~/` or a bare `~`; no other environment expansion is performed. */
export function expandHome(raw: string, home = homeDirectory()): string {
  if (raw === "~") return home;
  if (raw.startsWith("~/") || raw.startsWith(`~${sep}`)) return join(home, raw.slice(2));
  return raw;
}

/** Resolve a path stored in a config file against that file's own directory. */
export function resolveConfigPath(raw: string, baseDir: string, home = homeDirectory()): string {
  const expanded = expandHome(raw, home);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded);
}

/**
 * Canonical path for comparison and locking. Existing components are resolved
 * through `realpath`; missing tail segments are appended lexically.
 * A trailing slash is ignored.
 */
export async function canonicalizePath(input: string): Promise<string> {
  let current = resolve(input);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return tail.length === 0 ? real : join(real, ...tail.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        // ENOTDIR or EACCES: fall back to the lexical parent, but keep the error
        // for callers that only need a comparison key.
        if ((error as NodeJS.ErrnoException).code === "ENOTDIR") {
          const parent = dirname(current);
          if (parent === current) return resolve(input);
          tail.push(current.slice(parent.length).replace(/^[/\\]+/, ""));
          current = parent;
          continue;
        }
        return resolve(input);
      }
      const parent = dirname(current);
      if (parent === current) return resolve(input);
      tail.push(current.slice(parent.length).replace(/^[/\\]+/, ""));
      current = parent;
    }
  }
}

/** True when `child` equals `parent` or is below it, comparing path segments. */
export function isInsidePath(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** True when two canonical roots overlap by nesting (equal counts as overlap). */
export function rootsOverlap(a: string, b: string): boolean {
  return isInsidePath(a, b) || isInsidePath(b, a);
}

/** Synchronous containment check for adapters that write vault-owned files. */
export function assertConfinedAbsoluteSync(root: string, target: string, label = "vault path"): string {
  const absolute = resolve(target);
  const realRoot = (() => {
    try {
      return realpathSync(root);
    } catch {
      return resolve(root);
    }
  })();
  if (!isInsidePath(realRoot, absolute) && !isInsidePath(resolve(root), absolute)) {
    throw new Error(`unsafe ${label}: ${absolute} is outside ${root}`);
  }
  const rel = relative(resolve(root), absolute);
  if (!rel || rel.startsWith("..")) {
    if (rel === "") return absolute;
    throw new Error(`unsafe ${label}: ${absolute}`);
  }
  let current = resolve(root);
  for (const segment of rel.split(sep)) {
    current = join(current, segment);
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new Error(`symbolic link is not allowed in a managed path: ${rel}`);
    }
  }
  return absolute;
}

export function runtimeStateDir(home = homeDirectory()): string {
  return join(home, ".pi", "pi-wiki");
}

export function globalConfigPath(home = homeDirectory()): string {
  return join(home, ".pi", "pi-wiki.yaml");
}

export function projectConfigPath(projectRoot: string): string {
  return join(projectRoot, ".pi", "pi-wiki.json");
}
