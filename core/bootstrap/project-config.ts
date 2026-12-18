/**
 * Project-level configuration: labels only, never paths.
 *
 * `<project>/.pi/pi-wiki.json` separates `managed-vaults` (maintain and read)
 * from `linked-vaults` (query, read published content, lint published content).
 * The array order is preserved. A path is never accepted here, so "the vault
 * happens to live under this project" cannot silently grant write access.
 */
import { readFile } from "node:fs/promises";
import { WikiError } from "../domain/errors.ts";
import { parseJsonStrict, JsonSyntaxError } from "./json-strict.ts";
import { describeLabelFormat, isValidVaultLabel, type RegistrySnapshot } from "./registry.ts";

export const MANAGED_KEY = "managed-vaults";
export const LINKED_KEY = "linked-vaults";

export interface ProjectConfig {
  managed: string[];
  linked: string[];
  /** Whether each key existed in the source file, so a rewrite does not invent keys. */
  hadManagedKey: boolean;
  hadLinkedKey: boolean;
}

export type ProjectConfigRead =
  | { status: "missing"; file: string }
  | { status: "ok"; file: string; config: ProjectConfig }
  | { status: "invalid"; file: string; error: WikiError };

function fail(file: string, reason: string): never {
  throw new WikiError("INVALID_CONFIG", `${file}: ${reason}`);
}

export function parseProjectConfig(text: string, file: string): ProjectConfig {
  let parsed: unknown;
  try {
    parsed = parseJsonStrict(text);
  } catch (error) {
    if (error instanceof JsonSyntaxError) fail(file, `invalid JSON: ${error.message}`);
    fail(file, `invalid JSON: ${String(error)}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail(file, "top level must be an object");
  }
  const raw = parsed as Record<string, unknown>;
  if ("libraries" in raw) {
    fail(
      file,
      'legacy "libraries" format is no longer read; run scripts/migrate-config.ts for a report and rewrite the file using managed-vaults / linked-vaults labels',
    );
  }
  for (const key of Object.keys(raw)) {
    if (key !== MANAGED_KEY && key !== LINKED_KEY) fail(file, `unknown field "${key}"`);
  }
  const managed = readLabelArray(raw, MANAGED_KEY, file);
  const linked = readLabelArray(raw, LINKED_KEY, file);
  const seen = new Set<string>();
  for (const label of managed) {
    if (seen.has(label)) fail(file, `duplicate label "${label}" in ${MANAGED_KEY}`);
    seen.add(label);
  }
  for (const label of linked) {
    if (seen.has(label)) {
      fail(file, `label "${label}" appears in both managed-vaults and linked-vaults`);
    }
    seen.add(label);
  }
  return {
    managed,
    linked,
    hadManagedKey: MANAGED_KEY in raw,
    hadLinkedKey: LINKED_KEY in raw,
  };
}

function readLabelArray(raw: Record<string, unknown>, key: string, file: string): string[] {
  if (!(key in raw)) return [];
  const value = raw[key];
  if (!Array.isArray(value)) fail(file, `${key} must be an array of vault labels`);
  const labels: string[] = [];
  value.forEach((entry, index) => {
    if (!isValidVaultLabel(entry)) {
      fail(
        file,
        `${key}[${index}] is not a valid vault label (${describeLabelFormat()}): ${JSON.stringify(entry)}`,
      );
    }
    labels.push(entry);
  });
  return labels;
}

/** Every referenced label must exist in the global registry. */
export function validateProjectReferences(
  config: ProjectConfig,
  registry: RegistrySnapshot,
  options: { allowLabel?: string } = {},
): void {
  const known = new Set(Object.keys(registry.config.vaults));
  if (options.allowLabel) known.add(options.allowLabel);
  for (const [key, labels] of [[MANAGED_KEY, config.managed], [LINKED_KEY, config.linked]] as const) {
    for (const label of labels) {
      if (!known.has(label)) {
        throw new WikiError(
          "INVALID_CONFIG",
          `${registry.file}: project ${key} references unknown vault label "${label}"`,
        );
      }
    }
  }
}

export async function readProjectConfigDisk(file: string): Promise<ProjectConfigRead> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing", file };
    return {
      status: "invalid",
      file,
      error: new WikiError("INVALID_CONFIG", `${file}: cannot read: ${String(error)}`),
    };
  }
  try {
    return { status: "ok", file, config: parseProjectConfig(text, file) };
  } catch (error) {
    const wikiError = error instanceof WikiError
      ? error
      : new WikiError("INVALID_CONFIG", `${file}: ${String(error)}`);
    return { status: "invalid", file, error: wikiError };
  }
}

export function serializeProjectConfig(config: ProjectConfig, includeEmptyLinked = false): string {
  const out: Record<string, string[]> = {};
  out[MANAGED_KEY] = [...config.managed];
  if (config.hadLinkedKey || includeEmptyLinked) out[LINKED_KEY] = [...config.linked];
  return `${JSON.stringify(out, null, 2)}\n`;
}

export interface ProjectScope {
  root: string;
  config: ProjectConfig | null;
  /** False when the host reports the project untrusted. */
  trusted: boolean;
  file: string;
}

export type ProjectAccessKind = "read" | "maintain";

export function assertLabelAccess(
  scope: ProjectScope,
  label: string,
  kind: ProjectAccessKind,
): void {
  // No project file means the project has no declared access. MCP does not use
  // this scope at all; local hosts do.
  if (!scope.config) {
    throw new WikiError(
      "UNKNOWN_LIBRARY",
      `vault label "${label}" is not declared by ${scope.file}; run /wiki-init or add it to managed-vaults/linked-vaults`,
    );
  }
  const managed = scope.config.managed.includes(label);
  const linked = scope.config.linked.includes(label);
  if (!managed && !linked) {
    throw new WikiError(
      "UNKNOWN_LIBRARY",
      `vault label "${label}" is not declared by this project (${scope.file})`,
    );
  }
  if (linked && !scope.trusted) {
    throw new WikiError(
      "UNAVAILABLE",
      `project is not trusted, so linked vault "${label}" is not opened`,
    );
  }
  if (kind === "maintain" && !managed) {
    throw new WikiError(
      "INVALID_INPUT",
      `vault "${label}" is linked, not managed; linked vaults allow queries, published reads and published lint only`,
    );
  }
}
