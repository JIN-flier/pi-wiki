#!/usr/bin/env node
/**
 * Report-only migration helper for old project files.
 *
 *   node scripts/migrate-config.ts <project-dir> [--draft <dir>]
 *
 * Reads `<project>/.pi/pi-wiki.json` in the old `{ libraries: [{path,label}] }`
 * shape, resolves each relative path against the old JSON file's directory,
 * and reports real paths, incompatible labels and conflicts with the global
 * registry. It never edits the project file, the registry or any vault, and it
 * never infers managed ownership: valid entries are offered as linked-vaults
 * candidates only. With `--draft <dir>` it writes draft files into that
 * separate directory.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseJsonStrict, JsonSyntaxError } from "../core/bootstrap/json-strict.ts";
import { canonicalizePath, projectConfigPath, resolveConfigPath, rootsOverlap } from "../core/bootstrap/paths.ts";
import { describeLabelFormat, isValidVaultLabel, readRegistryDisk } from "../core/bootstrap/registry.ts";

function usage(): never {
  console.error("usage: node scripts/migrate-config.ts <project-dir> [--draft <dir>]");
  process.exit(2);
}

const argv = process.argv.slice(2);
let projectArg: string | undefined;
let draftDir: string | undefined;
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index]!;
  if (arg === "--draft") {
    draftDir = argv[index + 1];
    if (!draftDir) usage();
    index += 1;
  } else if (arg.startsWith("--")) {
    usage();
  } else if (!projectArg) {
    projectArg = arg;
  } else {
    usage();
  }
}
if (!projectArg) usage();
const projectRoot = await canonicalizePath(resolve(projectArg));
const file = projectConfigPath(projectRoot);
let text: string;
try {
  text = await readFile(file, "utf8");
} catch (error) {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") {
    console.log(`No project config at ${file}; nothing to migrate.`);
    process.exit(0);
  }
  console.error(`Cannot read ${file}: ${String(error)}`);
  process.exit(1);
}

let parsed: unknown;
try {
  parsed = parseJsonStrict(text);
} catch (error) {
  console.error(`${file}: invalid JSON (${error instanceof JsonSyntaxError ? error.message : String(error)})`);
  process.exit(1);
}
if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
  console.error(`${file}: top level must be an object`);
  process.exit(1);
}
const raw = parsed as Record<string, unknown>;
if (!("libraries" in raw)) {
  const known = Object.keys(raw).every((key) => key === "managed-vaults" || key === "linked-vaults");
  console.log(known
    ? `${file}: already uses managed-vaults/linked-vaults; nothing to migrate.`
    : `${file}: no legacy "libraries" field found; fields present: ${Object.keys(raw).join(", ") || "(none)"}`);
  process.exit(0);
}
if (!Array.isArray(raw.libraries)) {
  console.error(`${file}: "libraries" must be an array`);
  process.exit(1);
}

const registryRead = await readRegistryDisk();
const registry = registryRead.status === "ok" ? registryRead.snapshot : null;

interface OldEntry { index: number; rawPath?: string; rawLabel?: string; label?: string; realPath?: string; issues: string[] }
const entries: OldEntry[] = [];
(raw.libraries as unknown[]).forEach((value, index) => {
  const entry: OldEntry = { index, issues: [] };
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    entry.issues.push("entry is not an object");
    entries.push(entry);
    return;
  }
  const object = value as Record<string, unknown>;
  if (typeof object.path !== "string" || object.path.trim().length === 0) {
    entry.issues.push("path is missing or not a string");
  } else {
    entry.rawPath = object.path;
  }
  if (object.label !== undefined && typeof object.label !== "string") {
    entry.issues.push("label is not a string");
  } else if (typeof object.label === "string") {
    entry.rawLabel = object.label;
  }
  entries.push(entry);
});

const baseDir = dirname(file);
const canonical: Array<{ index: number; label: string; realPath: string }> = [];
for (const entry of entries) {
  if (entry.rawPath !== undefined) {
    const lexical = resolveConfigPath(entry.rawPath, baseDir);
    entry.realPath = await canonicalizePath(lexical);
  }
  const label = entry.rawLabel?.trim() || (entry.realPath ? entry.realPath.split("/").pop() ?? "" : "");
  entry.label = label;
  if (!isValidVaultLabel(label)) {
    entry.issues.push(`incompatible label ${JSON.stringify(label)}: ${describeLabelFormat()}`);
  }
  if (entry.realPath) {
    for (const other of canonical) {
      if (other.realPath === entry.realPath && other.label === label) {
        entry.issues.push(`duplicate registration with libraries[${other.index}]`);
      } else if (other.realPath === entry.realPath) {
        entry.issues.push(`real path ${entry.realPath} already used by libraries[${other.index}] as "${other.label}"`);
      } else if (rootsOverlap(other.realPath, entry.realPath)) {
        entry.issues.push(`real path ${entry.realPath} is nested with libraries[${other.index}] (${other.realPath})`);
      }
    }
  }
  if (entry.label && entry.realPath && registry) {
    const registryRoot = registry.canonical[entry.label];
    if (registryRoot && registryRoot !== entry.realPath) {
      entry.issues.push(`label "${entry.label}" already maps to ${registryRoot} in ${registry.file}`);
    }
    for (const [otherLabel, otherRoot] of Object.entries(registry.canonical)) {
      if (otherLabel !== entry.label && otherRoot === entry.realPath) {
        entry.issues.push(`real path ${entry.realPath} is already registered as "${otherLabel}"`);
      }
    }
  }
  if (entry.label && entry.realPath && isValidVaultLabel(entry.label) && entry.issues.length === 0) {
    canonical.push({ index: entry.index, label: entry.label, realPath: entry.realPath });
  }
}

console.log(`Migration report for ${file}`);
console.log(`source format: legacy "libraries" (${entries.length} entries)`);
const suggested: string[] = [];
for (const entry of entries) {
  console.log("");
  console.log(`libraries[${entry.index}]`);
  console.log(`  source: ${entry.rawPath ?? "(missing)"} (relative paths resolved against ${baseDir})`);
  console.log(`  real path: ${entry.realPath ?? "(unresolved)"}`);
  console.log(`  label: ${entry.label ?? "(none)"}`);
  if (entry.issues.length === 0) {
    console.log("  status: candidate for linked-vaults only");
    suggested.push(entry.label!);
  } else {
    for (const issue of entry.issues) console.log(`  CONFLICT: ${issue}`);
  }
}
console.log("");
console.log("Draft project config (review before applying; managed-vaults is never inferred):");
console.log(JSON.stringify({ "managed-vaults": [], "linked-vaults": suggested }, null, 2));
console.log("");
console.log("No file was modified. Old project files remain valid only for migration; pi-wiki refuses them at runtime.");

if (draftDir) {
  const output = resolve(draftDir);
  await mkdir(output, { recursive: true });
  const draftFile = join(output, "pi-wiki.draft.json");
  const registryDraft = join(output, "pi-wiki.registry-draft.yaml");
  const registryLines = [
    "version: 1",
    "vaults:",
    ...suggested.map((label) => {
      const entry = entries.find((item) => item.label === label)!;
      return `  ${label}:\n    path: ${JSON.stringify(entry.realPath)}`;
    }),
  ].join("\n") + "\n";
  for (const [path, content] of [
    [draftFile, `${JSON.stringify({ "managed-vaults": [], "linked-vaults": suggested }, null, 2)}\n`],
    [registryDraft, registryLines],
  ] as const) {
    try {
      await writeFile(path, content, { encoding: "utf8", flag: "wx" });
      console.log(`draft written: ${path}`);
    } catch (error) {
      console.error(`cannot write draft ${path}: ${String(error)}`);
      process.exitCode = 1;
    }
  }
}
