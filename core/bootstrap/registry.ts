/**
 * User-level registry: the only place a vault_label maps to a path.
 *
 * `~/.pi/pi-wiki.yaml` is global and machine-local. A project file only
 * references labels, never paths. Reload is a full parse and validation; a new
 * snapshot is published in one reference swap. An invalid edit keeps the last
 * valid snapshot alive and reports why, so a typo cannot empty the registry.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseDocument, stringify as stringifyYaml } from "yaml";
import { WikiError } from "../domain/errors.ts";
import {
  canonicalizePath,
  globalConfigPath,
  homeDirectory,
  resolveConfigPath,
  rootsOverlap,
} from "./paths.ts";

export const GLOBAL_CONFIG_VERSION = 1;
export const DEFAULT_SERVER_PORT = 43127;

/** Stable label format, documented in README and checked by migration. */
export const VAULT_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

export function describeLabelFormat(): string {
  return "lowercase letters, digits, '.', '_' or '-'; must start and end with a letter or digit; at most 64 characters";
}

export function isValidVaultLabel(value: unknown): value is string {
  return typeof value === "string" && VAULT_LABEL_PATTERN.test(value);
}

export interface GlobalVaultConfig {
  /** Absolute path after resolution, used for opening and comparisons. */
  path: string;
  /** Path as written in the file, preserved when the file is rewritten. */
  rawPath: string;
}

export interface GlobalConfig {
  version: typeof GLOBAL_CONFIG_VERSION;
  server: { port: number; hadServer: boolean; hadPort: boolean };
  vaults: Record<string, GlobalVaultConfig>;
  /** Top-level key order from the source; new keys append cleanly. */
  hadVaultsKey: boolean;
}

export interface RegistrySnapshot {
  readonly file: string;
  readonly textHash: string;
  readonly config: Readonly<GlobalConfig>;
  /** Canonical real-ish path per label, compared segment by segment. */
  readonly canonical: Readonly<Record<string, string>>;
  readonly loadedAt: string;
}

export type DiskRead =
  | { status: "missing" }
  | { status: "ok"; snapshot: RegistrySnapshot }
  | { status: "invalid"; error: WikiError; textHash: string };

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function fail(file: string, reason: string): never {
  throw new WikiError("INVALID_CONFIG", `${file}: ${reason}`);
}

/**
 * Parse and type-check YAML text. Paths are resolved against the YAML file's
 * own directory; duplicate real roots and nesting are checked separately once
 * the paths can be canonicalized.
 */
export function parseGlobalConfig(text: string, file: string, home = homeDirectory()): GlobalConfig {
  const doc = parseDocument(text, { uniqueKeys: true });
  if (doc.errors.length > 0) fail(file, `invalid YAML: ${doc.errors[0]!.message}`);
  const parsed = doc.toJS() as unknown;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail(file, "top level must be a mapping");
  }
  const top = parsed as Record<string, unknown>;
  const allowedTop = new Set(["version", "server", "vaults"]);
  for (const key of Object.keys(top)) {
    if (!allowedTop.has(key)) fail(file, `unknown field "${key}"`);
  }
  if (!("version" in top)) fail(file, `version is required (must be ${GLOBAL_CONFIG_VERSION})`);
  if (top.version !== GLOBAL_CONFIG_VERSION) {
    fail(file, `version must be the integer ${GLOBAL_CONFIG_VERSION}`);
  }

  let server: GlobalConfig["server"] = {
    port: DEFAULT_SERVER_PORT,
    hadServer: false,
    hadPort: false,
  };
  if ("server" in top) {
    const raw = top.server;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      fail(file, "server must be a mapping");
    }
    const serverObj = raw as Record<string, unknown>;
    for (const key of Object.keys(serverObj)) {
      if (key !== "port") fail(file, `unknown field "server.${key}"`);
    }
    let port = DEFAULT_SERVER_PORT;
    if ("port" in serverObj) {
      const value = serverObj.port;
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
        fail(file, "server.port must be an integer between 1 and 65535");
      }
      port = value;
    }
    server = { port, hadServer: true, hadPort: "port" in serverObj };
  }

  if (!("vaults" in top)) fail(file, "vaults is required (use {} for an empty registry)");
  const rawVaults = top.vaults;
  if (rawVaults === null || typeof rawVaults !== "object" || Array.isArray(rawVaults)) {
    fail(file, "vaults must be a mapping from label to { path }");
  }
  const vaults: Record<string, GlobalVaultConfig> = {};
  const baseDir = dirname(file);
  for (const [label, value] of Object.entries(rawVaults as Record<string, unknown>)) {
    if (!isValidVaultLabel(label)) {
      fail(file, `vaults label ${JSON.stringify(label)} is invalid; expected ${describeLabelFormat()}`);
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      fail(file, `vaults.${label} must be a mapping with a single path field`);
    }
    const entry = value as Record<string, unknown>;
    for (const key of Object.keys(entry)) {
      if (key !== "path") fail(file, `unknown field "vaults.${label}.${key}"`);
    }
    if (typeof entry.path !== "string" || entry.path.trim().length === 0) {
      fail(file, `vaults.${label}.path must be a non-empty string`);
    }
    const rawPath = entry.path;
    const resolved = resolveConfigPath(rawPath, baseDir, home);
    vaults[label] = { path: resolved, rawPath };
  }
  return {
    version: GLOBAL_CONFIG_VERSION,
    server,
    vaults,
    hadVaultsKey: true,
  };
}

/** Reject duplicate or nested real vault roots; paths need not exist yet. */
export async function validateRegistryRoots(config: GlobalConfig, file: string): Promise<Record<string, string>> {
  const canonical: Record<string, string> = {};
  const entries = Object.entries(config.vaults);
  for (const [label, entry] of entries) {
    const real = await canonicalizePath(entry.path);
    for (const [otherLabel, otherReal] of Object.entries(canonical)) {
      if (real === otherReal) {
        fail(file, `vaults.${label} and vaults.${otherLabel} resolve to the same real path ${real}`);
      }
      if (rootsOverlap(real, otherReal)) {
        fail(file, `vaults.${label} (${real}) and vaults.${otherLabel} (${otherReal}) are nested`);
      }
    }
    canonical[label] = real;
  }
  return canonical;
}

export async function buildSnapshot(config: GlobalConfig, file: string, textHash: string): Promise<RegistrySnapshot> {
  const canonical = await validateRegistryRoots(config, file);
  return Object.freeze({
    file,
    textHash,
    config: Object.freeze(config),
    canonical: Object.freeze(canonical),
    loadedAt: new Date().toISOString(),
  });
}

/** Read and validate the file exactly as it is on disk, without any cache. */
export async function readRegistryDisk(
  file = globalConfigPath(),
  home = homeDirectory(),
): Promise<DiskRead> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    return {
      status: "invalid",
      textHash: "",
      error: new WikiError("INVALID_CONFIG", `${file}: cannot read: ${String(error)}`),
    };
  }
  const textHash = sha256(text);
  try {
    const config = parseGlobalConfig(text, file, home);
    return { status: "ok", snapshot: await buildSnapshot(config, file, textHash) };
  } catch (error) {
    const wikiError = error instanceof WikiError
      ? error
      : new WikiError("INVALID_CONFIG", `${file}: ${String(error)}`);
    return { status: "invalid", error: wikiError, textHash };
  }
}

/**
 * Snapshot store with content-change detection.
 *
 * Every refresh hashes the bytes; mtime and size are never trusted, so a
 * same-size replacement inside one timestamp tick is still noticed. Parsing
 * and validation finish before the new immutable snapshot is assigned.
 */
export class RegistryStore {
  private readonly file: string;
  private readonly home: string;
  private current: RegistrySnapshot | null = null;
  private rejectedHash: string | null = null;
  private rejectedError: WikiError | null = null;
  private notices: string[] = [];

  constructor(options: { file?: string; home?: string } = {}) {
    this.home = options.home ?? homeDirectory();
    this.file = options.file ?? globalConfigPath(this.home);
  }

  get path(): string {
    return this.file;
  }

  snapshot(): RegistrySnapshot {
    if (!this.current) {
      throw new WikiError("INVALID_CONFIG", `${this.file}: no valid global configuration has been loaded yet`);
    }
    return this.current;
  }

  /** Startup path: an existing, valid global file is required. */
  async loadInitial(): Promise<RegistrySnapshot> {
    const read = await readRegistryDisk(this.file, this.home);
    if (read.status === "missing") {
      throw new WikiError("INVALID_CONFIG", `${this.file} is missing; create a version: 1 registry first`);
    }
    if (read.status === "invalid") throw read.error;
    this.current = read.snapshot;
    this.rejectedHash = null;
    this.rejectedError = null;
    return read.snapshot;
  }

  /**
   * Refresh before a business operation. Returns the snapshot to use and a
   * warning when a newly read file was invalid and the previous snapshot is
   * still in force.
   */
  async refresh(): Promise<{ snapshot: RegistrySnapshot; warning?: string }> {
    const read = await readRegistryDisk(this.file, this.home);
    if (read.status === "ok") {
      if (!this.current || this.current.textHash !== read.snapshot.textHash) {
        this.current = read.snapshot;
      }
      this.rejectedHash = null;
      this.rejectedError = null;
      return { snapshot: this.current };
    }
    if (read.status === "missing") {
      if (this.current) {
        return {
          snapshot: this.current,
          warning: `INVALID_CONFIG: ${this.file} disappeared; keeping the last valid snapshot`,
        };
      }
      throw new WikiError("INVALID_CONFIG", `${this.file} is missing; create a version: 1 registry first`);
    }
    if (this.current) {
      const warning = `INVALID_CONFIG: reload of ${this.file} rejected (${read.error.message}); keeping the last valid snapshot`;
      if (this.rejectedHash !== read.textHash) {
        this.rejectedHash = read.textHash;
        this.rejectedError = read.error;
      }
      return { snapshot: this.current, warning };
    }
    throw read.error;
  }

  /** Last reload error, if any. */
  lastError(): WikiError | null {
    return this.rejectedError;
  }

  /** Mark the snapshot as refreshed after a successful init write. */
  adopt(snapshot: RegistrySnapshot): void {
    this.current = snapshot;
    this.rejectedHash = null;
    this.rejectedError = null;
  }

  setNotices(notices: string[]): void {
    this.notices = notices;
  }

  getNotices(): string[] {
    return [...this.notices];
  }
}

export interface WriteGlobalConfigOptions {
  /** Include an explicit server block when creating a new file. */
  includeServerOnCreate?: boolean;
}

/**
 * Serialize the config back to YAML, preserving raw path strings, server
 * settings and the order of other vault entries.
 */
export function serializeGlobalConfig(config: GlobalConfig, options: WriteGlobalConfigOptions = {}): string {
  const out: Record<string, unknown> = { version: GLOBAL_CONFIG_VERSION };
  if (config.server.hadServer || (options.includeServerOnCreate ?? false)) {
    const server: Record<string, number> = {};
    if (config.server.hadPort || (options.includeServerOnCreate ?? false)) {
      server.port = config.server.port;
    }
    out.server = server;
  }
  const vaults: Record<string, { path: string }> = {};
  for (const [label, entry] of Object.entries(config.vaults)) {
    vaults[label] = { path: entry.rawPath };
  }
  out.vaults = vaults;
  return stringifyYaml(out, { lineWidth: 0 });
}

export function emptyGlobalConfig(includeServer = false): GlobalConfig {
  return {
    version: GLOBAL_CONFIG_VERSION,
    server: {
      port: DEFAULT_SERVER_PORT,
      hadServer: includeServer,
      hadPort: includeServer,
    },
    vaults: {},
    hadVaultsKey: true,
  };
}
