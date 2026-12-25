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
import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ConfigError, TEMPLATE_ROOT, loadConfig } from "../bootstrap/config.ts";
import {
  assertConfinedAbsoluteSync,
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
  parseProjectConfig,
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

export interface InitRequest {
  vault_label: string;
  vault_path: string;
  /** Host-provided project context. MCP has none. */
  project?: { root: string };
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
  created_entries: Array<{ path: string; source?: string; type: "file" | "dir"; sha256?: string }>;
  registry_before: string | null;
  /** Planned bytes, persisted before the rename. Null means no write. */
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

async function replaceConfig(file: string, expected: string | null, text: string | null): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    if (text !== null) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(temp, text, { encoding: "utf8", flag: "wx" });
    }
    if (await readTextIfExists(file) !== expected) throw new Error(`${file} changed by someone else`);
    if (text === null) await rm(file);
    else await rename(temp, file);
  } finally {
    if (text !== null) await rm(temp, { force: true });
  }
}

function assertSafeConfigFilePath(file: string, root: string): void {
  try {
    assertConfinedAbsoluteSync(root, file, "configuration path");
  } catch (cause) {
    throw new WikiError("CONFLICT", String(cause), { cause });
  }
}

async function templateManifest(root: string): Promise<InitJournal["created_entries"]> {
  const result: InitJournal["created_entries"] = [];
  async function walk(dir: string, prefix: string): Promise<void> {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (prefix === ".wiki" && !TEMPLATE_WIKI_ENTRIES.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new WikiError("CONFLICT", `template must not contain symbolic links: ${full}`);
      }
      if (entry.isDirectory()) {
        result.push({ path: rel, type: "dir" });
        await walk(full, rel);
      } else if (entry.isFile()) {
        // npm rewrites .gitignore on install. Record the final name for rollback.
        const target = rel === "gitignore.template" ? { path: ".gitignore", source: rel } : { path: rel };
        result.push({ ...target, type: "file", sha256: sha256Text(await readFile(full)) });
      }
    }
  }
  await walk(root, "");
  return result;
}

function stagingName(journal: InitJournal): string {
  return `.wiki-init-${journal.id}`;
}

async function copyTemplate(templateRoot: string, journal: InitJournal): Promise<void> {
  const target = journal.vault_root;
  const scratch = join(target, stagingName(journal));
  await mkdir(scratch);
  for (const entry of journal.created_entries) {
    const to = join(scratch, entry.path);
    if (entry.type === "dir") await mkdir(to);
    else await copyFile(join(templateRoot, entry.source ?? entry.path), to);
  }
  for (const name of await readdir(scratch)) {
    const to = join(target, name);
    if (existsSync(to)) throw new Error(`${to} appeared during init`);
    await rename(join(scratch, name), to);
  }
  await rmdir(scratch);
}

interface TargetClassification {
  kind: "missing" | "empty" | "vault" | "occupied";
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
      return { kind: "missing", blocking: [] };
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
    return { kind: "vault", blocking: [] };
  }
  const blocking = entries.filter((entry) => !NON_BLOCKING_ENTRIES.has(entry));
  if (blocking.length === 0) return { kind: "empty", blocking: [] };
  return { kind: "occupied", blocking };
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

// A crash can leave some top-level entries in staging and others in the
// target. Validate both locations before changing any file or configuration.
async function ownedEntries(journal: InitJournal): Promise<InitJournal["created_entries"]> {
  const entries = journal.created_entries;
  const scratch = stagingName(journal);
  const root = journal.vault_root;
  if (!existsSync(root)) return [];
  if (!(await lstat(root)).isDirectory()) throw new Error(`${root} is no longer a directory`);
  const expected = new Map(entries.map((entry) => [entry.path, entry]));
  const owned: InitJournal["created_entries"] = [];
  const seen = new Set<string>();
  async function visit(path: string, rel: string): Promise<void> {
    const full = join(root, path);
    const entry = expected.get(rel);
    if (!entry || seen.has(rel)) throw new Error(`${full} was not created by this init`);
    seen.add(rel);
    const info = await lstat(full);
    owned.push({ ...entry, path });
    if (entry.type === "dir") {
      if (!info.isDirectory()) throw new Error(`${full} is no longer a directory`);
      for (const name of await readdir(full)) await visit(`${path}/${name}`, `${rel}/${name}`);
    } else if (!info.isFile() || sha256Text(await readFile(full)) !== entry.sha256) {
      throw new Error(`${full} changed after creation`);
    }
  }
  for (const name of await readdir(root)) {
    if (name === scratch && entries.length) {
      const dir = join(root, name);
      if (!(await lstat(dir)).isDirectory()) throw new Error(`${dir} is no longer a directory`);
      owned.push({ path: name, type: "dir" });
      for (const child of await readdir(dir)) await visit(`${name}/${child}`, child);
    } else if (journal.created_root || expected.has(name)) {
      await visit(name, name);
    }
  }
  return owned;
}

function configWrites(journal: InitJournal) {
  const configs = [
    { file: journal.global_config, before: journal.registry_before, written: journal.registry_written },
  ];
  if (journal.project_config) {
    configs.push({ file: journal.project_config, before: journal.project_before, written: journal.project_written });
  }
  return configs;
}

async function rollback(journal: InitJournal): Promise<void> {
  const configs = configWrites(journal);
  const owned = await ownedEntries(journal);
  const restore = [];
  for (const config of configs) {
    const current = await readTextIfExists(config.file);
    if (current === config.before) continue;
    if (config.written === null || current !== config.written) {
      throw new Error(`${config.file} changed by someone else`);
    }
    restore.push(config);
  }
  // Restore references before deleting the vault. A failed restore must leave
  // both the vault and the journal available for a subsequent recovery.
  for (const { file, before, written } of restore.reverse()) {
    await replaceConfig(file, written, before);
  }
  for (const { file, before } of configs) {
    if (await readTextIfExists(file) !== before) throw new Error(`rollback did not restore ${file}`);
  }
  for (const entry of owned.reverse()) {
    const full = join(journal.vault_root, entry.path);
    if (entry.type === "dir") await rmdir(full);
    else await rm(full);
  }
  if (journal.created_root && existsSync(journal.vault_root)) await rmdir(journal.vault_root);
  if (journal.registry_dir_created) await rmdir(dirname(journal.global_config)).catch(() => undefined);
  if (journal.project_config && journal.project_dir_created) {
    await rmdir(dirname(journal.project_config)).catch(() => undefined);
  }
  await rm(journalPathFromJournal(journal), { force: true });
}

async function reconcileJournal(journal: InitJournal, registryStore: RegistryStore | undefined): Promise<void> {
  const file = journalPathFromJournal(journal);
  try {
    assertSafeConfigFilePath(journal.global_config, journal.home);
    if (journal.project_config) assertSafeConfigFilePath(journal.project_config, dirname(dirname(journal.project_config)));
    if (journal.status === "in-progress" && isInitialisedVault(journal.vault_root) &&
        !existsSync(join(journal.vault_root, stagingName(journal)))) {
      const registry = await readRegistryDisk(journal.global_config, journal.home);
      const project = journal.project_config ? await readProjectConfigDisk(journal.project_config) : null;
      if (registry.status === "ok" && registry.snapshot.canonical[journal.vault_label] === journal.vault_root &&
          (!project || (project.status === "ok" && project.config.managed.includes(journal.vault_label)))) {
        await assertVaultComplete(journal.vault_root);
        for (const { file, before, written } of configWrites(journal)) {
          if (await readTextIfExists(file) !== (written ?? before)) throw new Error(`${file} changed by someone else`);
        }
        registryStore?.adopt(registry.snapshot);
        await rm(file, { force: true });
        return;
      }
    }
    await rollback(journal);
  } catch (error) {
    throw new WikiError("CONFLICT", `interrupted init for "${journal.vault_label}" could not be recovered`, {
      cause: error,
      details: `${String(error)}. Inspect ${file} and retry the same init request after resolving it.`,
    });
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
  async function readJournal(file: string): Promise<InitJournal | null> {
    let journal: InitJournal;
    try {
      journal = JSON.parse(await readFile(file, "utf8")) as InitJournal;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new WikiError("CONFLICT", `Cannot read init journal ${file}: ${String(error)}`, { cause: error });
    }
    if (journal?.version !== 1 || journal.home !== home || journal.global_config !== globalConfigPath(home) ||
        typeof journal.vault_root !== "string" || !Array.isArray(journal.created_entries) ||
        journalPathFromJournal(journal) !== file) {
      throw new WikiError("CONFLICT", `Invalid init journal: ${file}`);
    }
    return journal;
  }
  for (const name of files.sort()) {
    if (!name.endsWith(".json")) continue;
    const file = join(journalDir(home), name);
    const journal = await readJournal(file);
    if (!journal) continue;
    const keys = [journal.global_config, journal.vault_root];
    if (journal.project_config) keys.push(journal.project_config);
    await withLocks(keys, async () => {
      // The active writer may have finished or failed while we waited.
      const current = await readJournal(file);
      if (current) await reconcileJournal(current, registryStore);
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

  assertSafeConfigFilePath(registryPath, home);
  if (projectFile && projectRoot) assertSafeConfigFilePath(projectFile, projectRoot);

  const lockKeys = [registryPath, canonicalTarget];
  if (projectFile) lockKeys.push(projectFile);

  await recoverPending(home, deps.registryStore);

  return withLocks(lockKeys, async () => {
    // Re-read everything under the locks.
    assertSafeConfigFilePath(registryPath, home);
    if (projectFile && projectRoot) assertSafeConfigFilePath(projectFile, projectRoot);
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
    if (registryRead.status === "ok" && (registryBefore === null || sha256Text(registryBefore) !== registryTextHash)) {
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
      projectBefore = await readTextIfExists(projectFile);
      if (projectBefore !== null) projectConfig = parseProjectConfig(projectBefore, projectFile);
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
    const notices = projectFile === null
      ? ["project configuration was not updated: no project context was supplied to init"]
      : [];
    if (!registryNeedsLabel && !projectNeedsLabel && !needsTemplate) {
      // Idempotent replay: still verify and refresh.
      await assertVaultComplete(canonicalTarget);
      deps.registryStore?.adopt(preSnapshot);
      return {
        vault_label: label,
        vault_root: canonicalTarget,
        vault_status: "already-initialised",
        registry_path: registryPath,
        registry_status: "unchanged",
        project_path: projectFile,
        project_status: projectFile === null ? "no-project-context" : "unchanged",
        verified: true,
        notices,
      };
    }

    const journalPath = journalFile(home, label, canonicalTarget, projectFile);
    if (registryNeedsLabel) registryConfig.vaults[label] = { path: canonicalTarget, rawPath: canonicalTarget };
    const journal: InitJournal = {
      version: 1,
      id: randomUUID(),
      home,
      vault_label: label,
      vault_root: canonicalTarget,
      global_config: registryPath,
      project_config: projectFile,
      created_root: classification.kind === "missing",
      created_entries: [],
      registry_before: registryBefore,
      registry_written: registryNeedsLabel
        ? serializeGlobalConfig(registryConfig, { includeServerOnCreate: registryBefore === null })
        : null,
      project_before: projectBefore,
      project_written: projectNeedsLabel ? serializeProjectConfig({
        managed: [...projectConfig.managed, label],
        linked: projectConfig.linked,
        hadManagedKey: true,
        hadLinkedKey: projectConfig.hadLinkedKey || !projectExists,
      }, !projectExists) : null,
      registry_dir_created: !existsSync(dirname(registryPath)),
      project_dir_created: projectFile !== null && !existsSync(dirname(projectFile)),
      status: "in-progress",
    };
    // Record the complete plan before the first mkdir or rename. Missing
    // entries and unchanged config bytes are valid at every interruption.
    if (needsTemplate) {
      try {
        journal.created_entries = await templateManifest(templateRoot);
      } catch (error) {
        throw new WikiError("CONFLICT", `init failed while copying the template: ${String(error)}`, { cause: error });
      }
    }
    await writeJsonAtomic(journalPath, journal);
    let stage: InitStep = "vault";
    try {
      if (needsTemplate) {
        if (journal.created_root) await mkdir(canonicalTarget, { recursive: true });
        await copyTemplate(templateRoot, journal);
        await request.testHooks?.afterStep?.("vault");
        await assertVaultComplete(canonicalTarget);
      }
      stage = "registry";
      if (journal.registry_written !== null) {
        await replaceConfig(registryPath, registryBefore, journal.registry_written);
      }
      await request.testHooks?.afterStep?.("registry");
      stage = "project";
      if (projectFile && journal.project_written !== null) {
        await replaceConfig(projectFile, projectBefore, journal.project_written);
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
      journal.status = "failed";
      await writeJsonAtomic(journalPath, journal).catch(() => undefined);
      try {
        await rollback(journal);
      } catch (rollbackError) {
        throw new WikiError("CONFLICT", "init failed and could not be fully rolled back", {
          cause: error,
          details: `${String(error)}; ${String(rollbackError)}; journal kept at ${journalPath}; retry after resolving it`,
        });
      }
      const action = {
        vault: "copying the template",
        registry: "writing the registry",
        project: "writing the project config",
        verify: "verifying",
      }[stage];
      throw new WikiError("CONFLICT", `init failed while ${action}; all changes from this attempt were rolled back`, {
        cause: error, details: `safe to retry: ${String(error)}`,
      });
    }
  }, { stateDir: runtimeStateDir(home) });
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

