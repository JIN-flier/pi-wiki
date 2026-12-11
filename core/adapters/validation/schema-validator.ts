/**
 * Frontmatter validation driven by `resources/schemas/*.yaml`.
 *
 * The schema files are the authority. This adapter only knows how to apply the
 * small vocabulary they use (type, enum, const, pattern, format, min_length,
 * items), so extending validation means editing YAML, not code.
 */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";

export type SchemaIssueCode =
  | "FRONTMATTER_PARSE"
  | "FIELD_MISSING"
  | "FIELD_TYPE"
  | "FIELD_ENUM"
  | "FIELD_PATTERN"
  | "FIELD_FORMAT"
  | "FIELD_CONST";

export interface SchemaIssue {
  code: SchemaIssueCode;
  field?: string;
  message: string;
}

export interface FieldSpec {
  type?: "string" | "number" | "boolean" | "array" | "object";
  enum?: unknown[];
  const?: unknown;
  pattern?: string;
  format?: "date";
  min_length?: number;
  items?: "string" | "number";
}

export interface EntitySchema {
  version: number;
  kind: "source" | "knowledge";
  id_prefix: string;
  required: string[];
  types?: string[];
  fields: Record<string, FieldSpec>;
}

export interface Schemas {
  source: EntitySchema;
  knowledge: EntitySchema;
}

const SCHEMA_DIR = join(dirname(import.meta.dirname), "..", "..", "resources", "schemas");

async function loadSchema(file: string): Promise<EntitySchema> {
  const parsed = parseYaml(await readFile(join(SCHEMA_DIR, file), "utf8")) as EntitySchema;
  if (!parsed || typeof parsed !== "object" || !parsed.fields) {
    throw new Error(`schema ${file} is not a mapping with fields`);
  }
  return parsed;
}

let cached: Schemas | undefined;

export async function loadSchemas(): Promise<Schemas> {
  cached ??= {
    source: await loadSchema("source.schema.yaml"),
    knowledge: await loadSchema("knowledge.schema.yaml"),
  };
  return cached;
}

export function validateFrontmatter(
  schema: EntitySchema,
  frontmatter: Record<string, unknown>,
): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  for (const field of schema.required) {
    if (frontmatter[field] === undefined || frontmatter[field] === null) {
      issues.push({ code: "FIELD_MISSING", field, message: `${field} is required` });
    }
  }
  for (const [field, value] of Object.entries(frontmatter)) {
    const spec = schema.fields[field];
    if (!spec || value === undefined || value === null) continue;
    issues.push(...validateValue(field, value, spec));
  }
  return issues;
}

function validateValue(field: string, value: unknown, spec: FieldSpec): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  if (spec.const !== undefined && value !== spec.const) {
    issues.push({
      code: "FIELD_CONST",
      field,
      message: `${field} must be ${JSON.stringify(spec.const)}`,
    });
  }
  if (spec.enum && !spec.enum.includes(value)) {
    issues.push({
      code: "FIELD_ENUM",
      field,
      message: `${field} must be one of ${spec.enum.map((item) => String(item)).join(", ")}`,
    });
  }
  if (spec.type && !matchesType(value, spec.type)) {
    issues.push({ code: "FIELD_TYPE", field, message: `${field} must be a ${spec.type}` });
    return issues;
  }
  if (typeof value === "string") {
    if (spec.min_length !== undefined && value.trim().length < spec.min_length) {
      issues.push({
        code: "FIELD_TYPE",
        field,
        message: `${field} must be at least ${spec.min_length} character(s)`,
      });
    }
    if (spec.pattern && !new RegExp(spec.pattern).test(value)) {
      issues.push({ code: "FIELD_PATTERN", field, message: `${field} does not match ${spec.pattern}` });
    }
    if (spec.format === "date" && !/^\d{4}-\d{2}-\d{2}([T ][\d:.]+Z?)?$/.test(value)) {
      issues.push({ code: "FIELD_FORMAT", field, message: `${field} must be an ISO date (YYYY-MM-DD)` });
    }
  }
  if (Array.isArray(value) && spec.items) {
    for (const item of value) {
      if (!matchesType(item, spec.items)) {
        issues.push({
          code: "FIELD_TYPE",
          field,
          message: `${field} items must be ${spec.items}`,
        });
        break;
      }
    }
  }
  return issues;
}

function matchesType(value: unknown, type: NonNullable<FieldSpec["type"]>): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
  }
}
