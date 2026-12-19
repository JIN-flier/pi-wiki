/**
 * Core init: one transaction over a vault directory, the user registry and the
 * target project file.
 *
 * Validation happens before any write. The three writes are not atomic across
 * files, so a journal in the runtime state directory records what this
 * operation owns. A failure rolls back only what this attempt created; an
 * interrupted process leaves a journal that the next init reconciles before
 * doing anything else. Replaying the same request is idempotent.
 */
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { ConfigError, TEMPLATE_ROOT, loadConfig } from "../bootstrap/config.ts";
import {
  canonicalizePath,
  globalConfigPath,
  homeDirectory,
  isInsidePath,
  projectConfigPath,
  resolveConfigPath,
  rootsOverlap,
  runtimeStateDir,
} from "../bootstrap/paths.ts";
import {
  assertLabelAccess,
  readProjectConfigDisk,
  serializeProjectConfig,
  validateProjectReferences,
  type ProjectConfig,
} from "../bootstrap/project-config.ts";
import {
  buildSnapshot,
  describeLabelFormat,
  emptyGlobalConfig,
  isValidVaultLabel,
  readRegistryDisk,
  serializeGlobalConfig,
  type GlobalConfig,
  type RegistrySnapshot,
  type RegistryStore,
} from "../bootstrap/registry.ts";
import { withLocks } from "../bootstrap/lock.ts";
import { writeJsonAtomic } from "../adapters/atomic-json.ts";
import { WikiError } from "../domain/errors.ts";
import { existsSync } from "node:fs";
import { isInitialisedVault } from "../domain/vault-layout.ts";

const NON_BLOCKING_ENTRIES = new Set([".git", ".pi", ".agent"]);
/** `.wiki` template entries that init copies; the rest is vault runtime state. */
const TEMPLATE_WIKI_ENTRIES = new Set(["config.yaml", "index.db"]);

export type InitSource = "pi" | "mcp" | "cli";

export interface InitRequest {
  vault_label: string;
  vault_path: string;
  /** Host-provided project context. MCP has none. */
  project?: { root: string };
  source: InitSource;
  /** Internal test seam: observe progress or simulate a crash. */
  testHooks?: { afterStep?: (step: InitStep) => void | Promise<void> };
}

export type InitStep = "vault" | "registry" | "project" | "verify";

export interface InitResult {
  vault_label: string;
  vault_root: string;
  vault_status: "created" | "already-initialised";
  registry_path: string;
  registry_status: "created" | "updated" | "unchanged";
  project_path: string | null;
  project_status: "created" | "updated" | "unchanged" | "no-project-context";
  verified: true;
  notices: string[];
}

interface InitJournal {
  version: 1;
  id: string;
  home: string;
  vault_label: string;
  vault_root: string;
  global_config: string;
  project_config: string | null;
  created_root: boolean;
  created_entries: Array<{ path: string; type: "file" | "dir"; sha256?: string }>;
  registry_before: string | null;
  registry_written: string | null;
  project_before: string | null;
  project_written: string | null;
  registry_dir_created: boolean;
  project_dir_created: boolean;
  status: "in-progress" | "failed";
}

function sha256Text(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

function journalDir(home: string): string {
  return join(runtimeStateDir(home), "init");
}

function journalFile(home: string, label: string, target: string, projectFile: string | null): string {
  return join(journalDir(home), `${sha256Text(`${label}\0${target}\0${projectFile ?? ""}`)}.json`);
}

async function readTextIfExists(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function writeTextAtomic(file: string, text: string): Promise<void> {
  const temp = `${file}.${process.pid}-${Math.random().toString(16).slice(2)}.tmp`;
  await mkdir(dirname(file), { recursive: true });
  try {
    await writeFile(temp, text, { encoding: "utf8", flag: "wx" });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

async function assertSafeConfigFilePath(file: string, root: string): Promise<void> {
  const realRoot = await canonicalizePath(root);
  const canonical = await canonicalizePath(file);
  if (!isInsidePath(realRoot, canonical)) {
    throw new WikiError("CONFLICT", `configuration path escapes its root: ${file}`);
  }
  const rel = relative(realRoot, canonical);
  let current = realRoot;
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new WikiError("CONFLICT", `configuration path contains a symbolic link: ${current}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
  }
}

async function treeManifest(root: string): Promise<Array<{ path: string; type: "file" | "dir"; sha256?: string }>> {
  const result: Array<{ path: string; type: "file" | "dir"; sha256?: string }> = [];
  async function walk(dir: string, prefix: string): Promise<void> {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new WikiError("CONFLICT", `template must not contain symbolic links: ${full}`);
      }
      if (entry.isDirectory()) {
        result.push({ path: rel, type: "dir" });
        await walk(full, rel);
      } else if (entry.isFile()) {
        result.push({ path: rel, type: "file", sha256: sha256Text(await readFile(full)) });
      }
    }
  }
  await walk(root, "");
  return result;
}

async function copyTemplateTracked(templateRoot: string, target: string): Promise<InitJournal["created_entries"]> {
  const created: InitJournal["created_entries"] = [];
  const scratch = join(target, `.wiki-init-${process.pid}-${Math.random().toString(16).slice(2, 10)}`);
  const moved: string[] = [];
  try {
    await mkdir(scratch, { recursive: true });
    await copyTemplateContents(templateRoot, scratch, "");
    for (const entry of (await readdir(scratch)).sort()) {
      const from = join(scratch, entry);
      const to = join(target, entry);
      await rename(from, to);
      moved.push(entry);
      const info = await lstat(to);
      if (info.isDirectory()) {
        created.push({ path: entry, type: "dir" });
        const manifest = await treeManifest(to);
        for (const item of manifest) created.push({ ...item, path: `${entry}/${item.path}` });
      } else if (info.isFile()) {
        created.push({ path: entry, type: "file", sha256: sha256Text(await readFile(to)) });
      }
    }
  } catch (error) {
    for (const entry of moved) await rm(join(target, entry), { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
    throw error;
  }
  await rm(scratch, { recursive: true, force: true });
  return created;
}

async function copyTemplateContents(source: string, destination: string, prefix: string): Promise<void> {
  for (const entry of (await readdir(source, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (prefix === ".wiki" && !TEMPLATE_WIKI_ENTRIES.has(entry.name)) continue;
    if (entry.isSymbolicLink()) {
      throw new WikiError("CONFLICT", `template must not contain symbolic links: ${join(source, entry.name)}`);
    }
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) {
      await mkdir(to, { recursive: true });
      await copyTemplateContents(from, to, rel);
    } else {
      await copyFile(from, to);
    }
  }
}

interface TargetClassification {
  kind: "missing" | "empty" | "vault" | "occupied";
  existed: boolean;
  blocking: string[];
}

async function classifyTarget(canonicalTarget: string, templateRoot: string): Promise<TargetClassification> {
  if (canonicalTarget === templateRoot || isInsidePath(templateRoot, canonicalTarget)) {
    throw new WikiError("CONFLICT", "refusing to initialise over the shipped template");
  }
  let info;
  try {
    info = await lstat(canonicalTarget);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing", existed: false, blocking: [] };
    }
    throw error;
  }
  if (info.isSymbolicLink()) {
    throw new WikiError("CONFLICT", `${canonicalTarget} is a symbolic link; refuse to initialise through it`);
  }
  if (!info.isDirectory()) {
    throw new WikiError("CONFLICT", `${canonicalTarget} exists and is not a directory`);
  }
  const entries = (await readdir(canonicalTarget)).sort();
  if (isInitialisedVault(canonicalTarget)) {
    try {
      const config = await loadConfig(canonicalTarget);
      if (config.schema.version !== 1) throw new Error("unsupported schema");
    } catch (error) {
      throw new WikiError(
        "CONFLICT",
        `${canonicalTarget} looks like a vault but its .wiki/config.yaml is invalid: ${String(error)}`,
      );
    }
    return { kind: "vault", existed: true, blocking: [] };
  }
  const blocking = entries.filter((entry) => !NON_BLOCKING_ENTRIES.has(entry));
  if (blocking.length === 0) return { kind: "empty", existed: true, blocking: [] };
  return { kind: "occupied", existed: true, blocking };
}

/** All `.wiki` config markers are checked again after a copy. */
async function assertVaultComplete(root: string): Promise<void> {
  if (!isInitialisedVault(root)) {
    throw new WikiError("CONFLICT", `${root} is not a complete vault after initialisation`);
  }
  try {
    await loadConfig(root);
  } catch (error) {
    throw new WikiError(
      "CONFLICT",
      `${root} has an invalid .wiki/config.yaml after initialisation: ${error instanceof ConfigError ? error.message : String(error)}`,
    );
  }
}


async function assertCreatedTreeOwned(journal: InitJournal): Promise<string[]> {
  const problems: string[] = [];
  const createdSet = new Set(journal.created_entries.map((entry) => entry.path));
  for (const entry of journal.created_entries) {
    if (entry.type !== "dir") continue;
    const full = join(journal.vault_root, entry.path);
    try {
      for (const child of await readdir(full)) {
        const rel = `${entry.path}/${child}`;
        if (!createdSet.has(rel)) problems.push(`${full} contains ${child}, which this init did not create`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") problems.push(`${full}: ${String(error)}`);
    }
  }
  if (journal.created_root) {
    const topLevel = new Set(journal.created_entries.map((entry) => entry.path.split("/")[0]!));
    try {
      for (const child of await readdir(journal.vault_root)) {
        if (!topLevel.has(child)) problems.push(`${journal.vault_root} contains ${child}, which this init did not create`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") problems.push(`${journal.vault_root}: ${String(error)}`);
    }
  }
  return problems;
}

async function reconcileJournal(journal: InitJournal, registryStore: RegistryStore | undefined): Promise<void> {
  const hashes = sha256Text(`${journal.vault_label}\0${journal.vault_root}\0${journal.project_config ?? ""}`);
  const file = journal.global_config;
  // Determine whether the operation completed.
  const registryRead = await readRegistryDisk(file);
  const registryHas = registryRead.status === "ok" &&
    registryRead.snapshot.canonical[journal.vault_label] === journal.vault_root;
  let projectHas = journal.project_config === null;
  if (journal.project_config) {
    const projectRead = await readProjectConfigDisk(journal.project_config);
    projectHas = projectRead.status === "ok" && projectRead.config.managed.includes(journal.vault_label);
  }
  let vaultOk = false;
  try {
    vaultOk = isInitialisedVault(journal.vault_root);
    if (vaultOk) await assertVaultComplete(journal.vault_root);
  } catch {
    vaultOk = false;
  }

  if (registryHas && projectHas && vaultOk) {
    await rm(journalPathFromJournal(journal), { force: true });
    if (registryStore && registryRead.status === "ok") registryStore.adopt(registryRead.snapshot);
    return;
  }

  // Try to roll back only when the current bytes still match what this
  // transaction wrote (or its recorded pre-image).
  let safe = true;
  const rollbackBlocks: string[] = [];
  const currentRegistry = await readTextIfExists(file);
  if (journal.registry_written !== null) {
    if (currentRegistry !== journal.registry_written && currentRegistry !== journal.registry_before) {
      safe = false;
      rollbackBlocks.push(`${file} changed by someone else`);
    }
  }
  if (journal.project_config && journal.project_written !== null) {
    const currentProject = await readTextIfExists(journal.project_config);
    if (currentProject !== journal.project_written && currentProject !== journal.project_before) {
      safe = false;
      rollbackBlocks.push(`${journal.project_config} changed by someone else`);
    }
  }
  // Every entry this operation created must still be byte-identical before removal.
  for (const entry of journal.created_entries) {
    const full = join(journal.vault_root, entry.path);
    try {
      const info = await lstat(full);
      if (entry.type === "file") {
        if (!info.isFile() || sha256Text(await readFile(full)) !== entry.sha256) {
          safe = false;
          rollbackBlocks.push(`${full} changed after creation`);
        }
      } else if (!info.isDirectory()) {
        safe = false;
        rollbackBlocks.push(`${full} is no longer a directory`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        safe = false;
        rollbackBlocks.push(String(error));
      }
    }
  }
  if (safe) {
    const foreign = await assertCreatedTreeOwned(journal);
    if (foreign.length > 0) {
      safe = false;
      rollbackBlocks.push(...foreign);
    }
  }
  if (!safe) {
    throw new WikiError(
      "CONFLICT",
      `an interrupted init for "${journal.vault_label}" at ${journal.vault_root} cannot be rolled back automatically`,
      { details: `left untouched: ${rollbackBlocks.join("; ")}. Inspect ${journalPathFromJournal(journal)} and retry the same init request after resolving it.` },
    );
  }

  // Remove created files first, then created directories only when empty.
  const created = [...journal.created_entries].sort((a, b) => {
    if (a.type !== b.type) return a.type === "file" ? -1 : 1;
    return b.path.length - a.path.length;
  });
  for (const entry of created) {
    const full = join(journal.vault_root, entry.path);
    try {
      if (entry.type === "file") await rm(full, { force: true });
      else await rmdir(full);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new WikiError("CONFLICT", `init rollback could not remove ${full}: ${String(error)}`);
      }
    }
  }
  if (journal.created_root && existsSync(journal.vault_root)) {
    try {
      await rmdir(journal.vault_root);
    } catch (error) {
      throw new WikiError("CONFLICT", `init rollback could not remove ${journal.vault_root}: ${String(error)}`);
    }
  }
  if (journal.registry_written !== null) {
    if (journal.registry_before === null) await rm(file, { force: true });
    else await writeTextAtomic(file, journal.registry_before);
  }
  if (journal.project_config && journal.project_written !== null) {
    if (journal.project_before === null) await rm(journal.project_config, { force: true });
    else await writeTextAtomic(journal.project_config, journal.project_before);
  }
  if (journal.registry_dir_created) await rmdir(dirname(journal.global_config)).catch(() => undefined);
  if (journal.project_config && journal.project_dir_created) {
    await rmdir(dirname(journal.project_config)).catch(() => undefined);
  }
  await rm(journalPathFromJournal(journal), { force: true });
  // Verify the rollback really restored the pre-state.
  const after = await readTextIfExists(file);
  if (after !== journal.registry_before) {
    throw new WikiError(
      "CONFLICT",
      `init rollback did not restore ${file}; inspect it before retrying`,
      { details: `journal retained at ${journalPathFromJournal(journal)} (${hashes})` },
    );
  }
}

function journalPathFromJournal(journal: InitJournal): string {
  return journalFile(journal.home, journal.vault_label, journal.vault_root, journal.project_config);
}

async function recoverPending(home: string, registryStore: RegistryStore | undefined): Promise<void> {
  let files: string[] = [];
  try {
    files = await readdir(journalDir(home));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return;
  }
  for (const name of files.sort()) {
    if (!name.endsWith(".json")) continue;
    const file = join(journalDir(home), name);
    let journal: InitJournal;
    try {
      journal = JSON.parse(await readFile(file, "utf8")) as InitJournal;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new WikiError("CONFLICT", `Cannot read init journal ${file}: ${String(error)}`, { cause: error });
    }
    if (journal?.version !== 1 || typeof journal.vault_root !== "string" || typeof journal.global_config !== "string") {
      throw new WikiError("CONFLICT", `Invalid init journal: ${file}`);
    }
    const keys = [journal.global_config, journal.vault_root];
    if (journal.project_config) keys.push(journal.project_config);
    await withLocks(keys, async () => {
      await reconcileJournal(journal, registryStore);
    }, { stateDir: runtimeStateDir(home) });
  }
}

export interface InitDeps {
  templateRoot?: string;
  home?: string;
  registryStore?: RegistryStore;
}

export async function runInit(request: InitRequest, deps: InitDeps = {}): Promise<InitResult> {
  const home = deps.home ?? homeDirectory();
  const registryPath = globalConfigPath(home);

  if (!isValidVaultLabel(request.vault_label)) {
    throw new WikiError(
      "INVALID_INPUT",
      `invalid vault_label ${JSON.stringify(request.vault_label)}: expected ${describeLabelFormat()}`,
    );
  }
  const label = request.vault_label;
  const rawPath = request.vault_path;
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new WikiError("INVALID_INPUT", "vault_path is required");
  }

  let projectRoot: string | null = null;
  let projectFile: string | null = null;
  if (request.project) {
    const root = resolveConfigPath(request.project.root, process.cwd(), home);
    let info;
    try {
      info = await stat(root);
    } catch {
      throw new WikiError("INVALID_INPUT", `project context does not exist: ${root}`);
    }
    if (!info.isDirectory()) throw new WikiError("INVALID_INPUT", `project context is not a directory: ${root}`);
    projectRoot = await canonicalizePath(root);
    projectFile = projectConfigPath(projectRoot);
  }

  let resolvedTarget: string;
  const expanded = rawPath === "~" || rawPath.startsWith("~/") ? resolveConfigPath(rawPath, process.cwd(), home) : null;
  if (expanded) {
    resolvedTarget = expanded;
  } else if (rawPath.startsWith("/")) {
    resolvedTarget = rawPath;
  } else if (projectRoot) {
    resolvedTarget = resolveConfigPath(rawPath, projectRoot, home);
  } else {
    throw new WikiError(
      "INVALID_INPUT",
      "vault_path must be absolute (or start with ~/) when no project context is available; relative paths have no defined base",
    );
  }

  // The final component must not be a symlink; existing ancestors are resolved
  // through realpath so duplicate/nesting checks use real paths.
  try {
    const targetInfo = await lstat(resolvedTarget);
    if (targetInfo.isSymbolicLink()) {
      throw new WikiError("CONFLICT", `${resolvedTarget} is a symbolic link; refuse to initialise through it`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const canonicalTarget = await canonicalizePath(resolvedTarget);
  const templateRoot = await canonicalizePath(deps.templateRoot ?? TEMPLATE_ROOT);

  await assertSafeConfigFilePath(registryPath, home);
  if (projectFile && projectRoot) await assertSafeConfigFilePath(projectFile, projectRoot);

  const lockKeys = [registryPath, canonicalTarget];
  if (projectFile) lockKeys.push(projectFile);

  await recoverPending(home, deps.registryStore);

  return withLocks(lockKeys, async () => {
    // Re-read everything under the locks.
    const registryRead = await readRegistryDisk(registryPath, home);
    if (registryRead.status === "invalid") throw registryRead.error;
    let registryConfig: GlobalConfig;
    let registryBefore: string | null;
    let registryTextHash: string;
    if (registryRead.status === "ok") {
      registryConfig = structuredClone(registryRead.snapshot.config);
      registryBefore = await readTextIfExists(registryPath);
      registryTextHash = registryRead.snapshot.textHash;
    } else {
      registryConfig = emptyGlobalConfig(false);
      registryBefore = null;
      registryTextHash = "";
    }
    if (registryBefore === null && registryRead.status === "ok") {
      throw new WikiError("INVALID_CONFIG", `${registryPath}: changed while being read`);
    }

    let projectConfig: ProjectConfig = {
      managed: [],
      linked: [],
      hadManagedKey: false,
      hadLinkedKey: false,
    };
    let projectBefore: string | null = null;
    if (projectFile) {
      const projectRead = await readProjectConfigDisk(projectFile);
      if (projectRead.status === "invalid") throw projectRead.error;
      if (projectRead.status === "ok") {
        projectConfig = { ...projectRead.config };
        projectBefore = await readTextIfExists(projectFile);
      }
    }

    // Validate existing project references against the on-disk registry,
    // allowing the label this init will add.
    const preSnapshot: RegistrySnapshot = registryRead.status === "ok"
      ? registryRead.snapshot
      : await buildSnapshot(registryConfig, registryPath, registryTextHash);
    validateProjectReferences(projectConfig, preSnapshot, { allowLabel: label });

    // Existing registry root conflicts.
    const existingCanonical: Record<string, string> = { ...preSnapshot.canonical };
    const existingLabelRoot = existingCanonical[label];
    if (existingLabelRoot && existingLabelRoot !== canonicalTarget) {
      throw new WikiError(
        "CONFLICT",
        `vault label "${label}" already maps to ${existingLabelRoot}; refusing to remap it to ${canonicalTarget}`,
      );
    }
    if (projectConfig.linked.includes(label)) {
      throw new WikiError(
        "CONFLICT",
        `vault label "${label}" is already linked in ${projectFile}; refusing to promote a linked vault to managed`,
      );
    }
    for (const [otherLabel, otherRoot] of Object.entries(existingCanonical)) {
      if (otherLabel === label) continue;
      if (otherRoot === canonicalTarget) {
        throw new WikiError(
          "CONFLICT",
          `real vault root ${canonicalTarget} is already registered as "${otherLabel}"`,
        );
      }
      if (rootsOverlap(otherRoot, canonicalTarget)) {
        throw new WikiError(
          "CONFLICT",
          `target ${canonicalTarget} and registered vault "${otherLabel}" (${otherRoot}) are nested`,
        );
      }
    }

    const classification = await classifyTarget(canonicalTarget, templateRoot);
    if (classification.kind === "occupied") {
      throw new WikiError(
        "CONFLICT",
        `${canonicalTarget} is not empty and is not a valid vault; blocking entries: ${classification.blocking.join(", ")}; nothing was written`,
      );
    }

    // Determine what actually needs changing.
    const registryNeedsLabel = !(label in registryConfig.vaults);
    const projectNeedsLabel = projectFile !== null && !projectConfig.managed.includes(label);
    const needsTemplate = classification.kind === "missing" || classification.kind === "empty";
    const projectExists = projectBefore !== null;
    if (!registryNeedsLabel && !projectNeedsLabel && !needsTemplate) {
      // Idempotent replay: still verify and refresh.
      const finalConfig = registryConfig;
      const snapshot = await buildSnapshot(finalConfig, registryPath, sha256Text(registryBefore ?? ""));
      deps.registryStore?.adopt(snapshot);
      await assertVaultComplete(canonicalTarget);
      return {
        vault_label: label,
        vault_root: canonicalTarget,
        vault_status: "already-initialised",
        registry_path: registryPath,
        registry_status: "unchanged",
        project_path: projectFile,
        project_status: projectFile === null ? "no-project-context" : "unchanged",
        verified: true,
        notices: projectFile === null
          ? ["project configuration was not updated: no project context was supplied to init"]
          : [],
      };
    }

    const journalPath = journalFile(home, label, canonicalTarget, projectFile);
    const registryDirCreated = !existsSync(dirname(registryPath));
    const projectDirCreated = projectFile !== null && !existsSync(dirname(projectFile));
    let journal: InitJournal = {
      version: 1,
      id: sha256Text(`${Date.now()}-${Math.random()}`).slice(0, 16),
      home,
      vault_label: label,
      vault_root: canonicalTarget,
      global_config: registryPath,
      project_config: projectFile,
      created_root: false,
      created_entries: [],
      registry_before: registryBefore,
      registry_written: null,
      project_before: projectBefore,
      project_written: null,
      registry_dir_created: registryDirCreated,
      project_dir_created: projectDirCreated,
      status: "in-progress",
    };
    await writeJsonAtomic(journalPath, journal);

    let registryWritten: string | null = null;
    let projectWritten: string | null = null;
    let stage: InitStep = "vault";
    try {
      if (needsTemplate) {
        if (classification.kind === "missing") {
          await mkdir(canonicalTarget, { recursive: true });
          journal.created_root = true;
        }
        // Keep journal updated with the creation marker before copying, so a
        // process exit mid-copy leaves an ownership record.
        await writeJsonAtomic(journalPath, journal);
        journal.created_entries = await copyTemplateTracked(templateRoot, canonicalTarget);
        await writeJsonAtomic(journalPath, journal);
        await request.testHooks?.afterStep?.("vault");
        await assertVaultComplete(canonicalTarget);
      }
      stage = "registry";
      const nextRegistry: GlobalConfig = structuredClone(registryConfig);
      if (registryNeedsLabel) {
        nextRegistry.vaults[label] = { path: canonicalTarget, rawPath: canonicalTarget };
      }
      const newText = registryNeedsLabel
        ? serializeGlobalConfig(nextRegistry, { includeServerOnCreate: registryBefore === null })
        : (registryBefore as string);
      if (registryNeedsLabel) {
        await writeTextAtomic(registryPath, newText);
        registryWritten = newText;
        journal.registry_written = newText;
        await writeJsonAtomic(journalPath, journal);
      }
      await request.testHooks?.afterStep?.("registry");
      stage = "project";
      if (projectFile && projectNeedsLabel) {
        const nextProject: ProjectConfig = {
          managed: [...projectConfig.managed, label],
          linked: [...projectConfig.linked],
          hadManagedKey: true,
          hadLinkedKey: projectConfig.hadLinkedKey || !projectExists,
        };
        const newProjectText = serializeProjectConfig(nextProject, !projectExists);
        await writeTextAtomic(projectFile, newProjectText);
        projectWritten = newProjectText;
        journal.project_written = newProjectText;
        await writeJsonAtomic(journalPath, journal);
      }
      await request.testHooks?.afterStep?.("project");
      stage = "verify";

      // Final verification reads both files again from disk.
      const verifyRegistry = await readRegistryDisk(registryPath, home);
      if (verifyRegistry.status !== "ok") {
        throw new WikiError("CONFLICT", `registry verification failed: ${registryPath}`);
      }
      if (verifyRegistry.snapshot.canonical[label] !== canonicalTarget) {
        throw new WikiError("CONFLICT", `registry verification found label "${label}" mapped elsewhere`);
      }
      await assertVaultComplete(canonicalTarget);
      if (projectFile) {
        const verifyProject = await readProjectConfigDisk(projectFile);
        if (verifyProject.status !== "ok") {
          throw new WikiError("CONFLICT", `project config verification failed: ${projectFile}`);
        }
        assertLabelAccess(
          { root: projectRoot!, config: verifyProject.config, trusted: true, file: projectFile },
          label,
          "maintain",
        );
      }
      await request.testHooks?.afterStep?.("verify");
      deps.registryStore?.adopt(verifyRegistry.snapshot);
      await rm(journalPath, { force: true });

      const notices: string[] = [];
      if (!projectFile) {
        notices.push(
          "project configuration was not updated: MCP init has no project context (no project directory was guessed or taken from the server cwd)",
        );
      }
      return {
        vault_label: label,
        vault_root: canonicalTarget,
        vault_status: needsTemplate ? "created" : "already-initialised",
        registry_path: registryPath,
        registry_status: registryBefore === null ? "created" : registryNeedsLabel ? "updated" : "unchanged",
        project_path: projectFile,
        project_status: projectFile === null
          ? "no-project-context"
          : !projectExists
            ? "created"
            : projectNeedsLabel
              ? "updated"
              : "unchanged",
        verified: true,
        notices,
      };
    } catch (error) {
      // Roll back what this attempt wrote, only when the bytes still match.
      journal.status = "failed";
      const problems: string[] = [];
      try {
        await writeJsonAtomic(journalPath, journal);
      } catch {
        // journal already on disk; recovery still sees the prior state
      }
      const projectCurrent = projectFile ? await readTextIfExists(projectFile) : null;
      const registryCurrent = await readTextIfExists(registryPath);
      const canRestoreRegistry = registryWritten === null || registryCurrent === registryWritten || registryCurrent === registryBefore;
      const canRestoreProject = projectWritten === null || projectCurrent === projectWritten || projectCurrent === projectBefore;
      if (projectFile && projectWritten !== null && canRestoreProject) {
        try {
          if (projectBefore === null) await rm(projectFile, { force: true });
          else await writeTextAtomic(projectFile, projectBefore);
        } catch (rollbackError) {
          problems.push(`project rollback: ${String(rollbackError)}`);
        }
      } else if (projectWritten !== null) {
        problems.push(`${projectFile} changed after init wrote it`);
      }
      if (registryWritten !== null && canRestoreRegistry) {
        try {
          if (registryBefore === null) await rm(registryPath, { force: true });
          else await writeTextAtomic(registryPath, registryBefore);
        } catch (rollbackError) {
          problems.push(`registry rollback: ${String(rollbackError)}`);
        }
      } else if (registryWritten !== null) {
        problems.push(`${registryPath} changed after init wrote it`);
      }
      if (needsTemplate && problems.length === 0) {
        try {
          await rollbackCreated(canonicalTarget, journal);
        } catch (rollbackError) {
          problems.push(`vault rollback: ${String(rollbackError)}`);
        }
      }
      if (problems.length === 0) {
        if (registryDirCreated) await rmdir(dirname(registryPath)).catch(() => undefined);
        if (projectFile && projectDirCreated) await rmdir(dirname(projectFile)).catch(() => undefined);
        await rm(journalPath, { force: true }).catch(() => undefined);
        throw new WikiError(
          "CONFLICT",
          `init failed while ${stage === "vault" ? "copying the template" : stage === "registry" ? "writing the registry" : stage === "project" ? "writing the project config" : "verifying"}; all changes from this attempt were rolled back`,
          { cause: error, details: `safe to retry: ${error instanceof Error ? error.message : String(error)}` },
        );
      }
      throw new WikiError(
        "CONFLICT",
        `init failed and could not be fully rolled back`,
        {
          cause: error,
          details: [
            `problem: ${error instanceof Error ? error.message : String(error)}`,
            ...problems,
            `journal kept at ${journalPath}; re-run the same init after resolving the reported paths`,
          ].join("\n"),
        },
      );
    }
  }, { stateDir: runtimeStateDir(home) });
}

async function rollbackCreated(target: string, journal: InitJournal): Promise<void> {
  const foreign = await assertCreatedTreeOwned(journal);
  if (foreign.length > 0) throw new Error(foreign.join("; "));
  const created = [...journal.created_entries].sort((a, b) => {
    if (a.type !== b.type) return a.type === "file" ? -1 : 1;
    return b.path.length - a.path.length;
  });
  for (const entry of created) {
    const full = join(target, entry.path);
    try {
      const info = await lstat(full);
      if (entry.type === "file") {
        if (!info.isFile() || sha256Text(await readFile(full)) !== entry.sha256) {
          throw new Error(`${full} changed after creation`);
        }
        await rm(full, { force: true });
      } else {
        if (!info.isDirectory()) throw new Error(`${full} changed after creation`);
        await rmdir(full);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (journal.created_root) {
    await rmdir(target);
  }
}

export function renderInitResult(result: InitResult): { level: "info" | "warning"; lines: string[] } {
  const lines = [
    `vault label: ${result.vault_label}`,
    `vault root: ${result.vault_root} (${result.vault_status})`,
    `registry: ${result.registry_path} (${result.registry_status})`,
    `project config: ${result.project_path ?? "(none)"} (${result.project_status})`,
    ...(result.notices.length > 0 ? result.notices : []),
    `verified: true`,
  ];
  return {
    level: result.notices.length > 0 ? "warning" : "info",
    lines,
  };
}

