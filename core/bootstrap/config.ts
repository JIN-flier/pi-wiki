/** One configuration contract for writable vaults and read-only libraries. */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { parse as parseYaml } from "yaml";
import { VAULT_MARKERS } from "../domain/vault-layout.ts";
import { DEFAULT_FUSED_TOP_K, DEFAULT_RETRIEVER_TOP_K, DEFAULT_RRF_K } from "../domain/retrieval.ts";
import { isSafeRelativePath, VAULT_DIRS } from "../domain/identity.ts";

const SCHEMA_VERSION = 1;
const section = { default: {}, additionalProperties: false };
const fixed = <T extends string>(value: T) => Type.Literal(value, { default: value });
const count = (value: number) => Type.Integer({ minimum: 1, default: value });
const retriever = {
  enabled: Type.Boolean({ default: true }),
  top_k: count(DEFAULT_RETRIEVER_TOP_K),
};
const retrieverEntry = Type.Object(retriever, section);
const disabledRetriever = Type.Object({ enabled: Type.Literal(false), top_k: retriever.top_k });
const configSchema = Type.Object({
  vault: Type.Object({ root: fixed(".") }, section),
  paths: Type.Object({
    inbox: fixed(VAULT_DIRS.inbox),
    sources: fixed(VAULT_DIRS.source),
    wiki: fixed(VAULT_DIRS.knowledge),
    maps: fixed(VAULT_DIRS.map),
    staging: Type.String({ default: ".wiki/staging" }),
    transactions: Type.String({ default: ".wiki/transactions" }),
  }, section),
  index: Type.Object({
    provider: fixed("qmd"),
    database: fixed(".wiki/index.db"),
  }, section),
  retrieval: Type.Object({
    retrievers: Type.Object({
      bm25: Type.Object({ ...retriever, provider: fixed("qmd") }, section),
      wiki: retrieverEntry,
      vector: Type.Object({
        mode: Type.Union([Type.Literal("off"), Type.Literal("local"), Type.Literal("remote")], { default: "off" }),
        profile: Type.String({ default: "default", pattern: "^[A-Za-z0-9_-]+$" }),
        top_k: Type.Integer({ minimum: 1, maximum: 100, default: 3 }),
        timeout_ms: Type.Integer({ minimum: 1, maximum: 2147483647, default: 30000 }),
      }, section),
    }, { default: {}, additionalProperties: disabledRetriever }),
    fusion: Type.Object({
      strategy: fixed("rrf"),
      rrf_k: Type.Number({ minimum: 0, default: DEFAULT_RRF_K }),
    }, section),
    fused_top_k: count(DEFAULT_FUSED_TOP_K),
  }, section),
  ingest: Type.Object({
    max_lint_retries: Type.Integer({ minimum: 0, default: 3 }),
    max_attempts: count(2),
    recover_incomplete_runs: Type.Boolean({ default: true }),
    keep_transactions: Type.Boolean({ default: false }),
  }, section),
  schema: Type.Object({ version: Type.Integer({ default: SCHEMA_VERSION }) }, section),
}, { additionalProperties: false });

export type RetrievalConfigEntry = Partial<Static<typeof retrieverEntry>>;
export type WikiConfig = Static<typeof configSchema> & {
  retrieval: { retrievers: Record<string, RetrievalConfigEntry> };
};
export const PACKAGE_ROOT = resolve(import.meta.dirname, "..", "..");
// The npm extension and compiled MCP share the packaged template under dist/.
const template = join(PACKAGE_ROOT, "template");
export const TEMPLATE_ROOT = existsSync(template) ? template : join(PACKAGE_ROOT, "dist", "template");

export class ConfigError extends Error {
  readonly code: "CONFIG_UNREADABLE" | "CONFIG_INVALID" | "SCHEMA_INCOMPATIBLE";

  constructor(code: ConfigError["code"], file: string, reason: string) {
    super(`${file}: ${reason}`);
    this.code = code;
  }
}

/** Missing files and omitted settings use defaults. Invalid settings stop a writer. */
export async function loadConfig(root: string): Promise<WikiConfig> {
  const file = join(root, ".wiki", "config.yaml");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return structuredClone(DEFAULT_CONFIG);
    }
    throw new ConfigError("CONFIG_UNREADABLE", file, String(error));
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    throw new ConfigError("CONFIG_INVALID", file, `invalid YAML: ${error}`);
  }
  return validateConfig(parsed, file);
}

function validateConfig(parsed: unknown, file: string): WikiConfig {
  const config = Value.Default(configSchema, parsed);
  if (!Value.Check(configSchema, config)) {
    const [error] = Value.Errors(configSchema, config);
    const field = error?.instancePath.slice(1).replaceAll("/", ".") || "config";
    const reason = error?.keyword === "const"
      ? `is fixed at ${JSON.stringify(error.params.allowedValue)}`
      : error?.message;
    throw new ConfigError("CONFIG_INVALID", file, `${field} ${reason}`);
  }
  const { version } = config.schema;
  if (version !== SCHEMA_VERSION) {
    throw new ConfigError("SCHEMA_INCOMPATIBLE", file, `schema version ${version}, this build reads ${SCHEMA_VERSION}`);
  }
  const reserved = [...VAULT_MARKERS, config.index.database, ".wiki/manifest.json", ".wiki/ingest-ledger.json"];
  for (const [field, path] of Object.entries({
    "paths.staging": config.paths.staging,
    "paths.transactions": config.paths.transactions,
  })) {
    if (!isSafeRelativePath(path)) {
      throw new ConfigError("CONFIG_INVALID", file, `${field} must be a vault-relative path`);
    }
    const overlap = reserved.find(other =>
      path === other || path.startsWith(`${other}/`) || other.startsWith(`${path}/`),
    );
    if (overlap) throw new ConfigError("CONFIG_INVALID", file, `${field} overlaps ${overlap}`);
    reserved.push(path);
  }
  return config;
}

export const DEFAULT_CONFIG = validateConfig({}, "defaults");
