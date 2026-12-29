/**
 * Markdown + YAML frontmatter in, Markdown + YAML frontmatter out.
 *
 * Parsing is forgiving on purpose: a broken file still yields its raw body so
 * lint can report the problem instead of the vault scan dying.
 */
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export interface ParsedMarkdown {
  frontmatter: Record<string, unknown>;
  body: string;
  hasFrontmatter: boolean;
  parseError?: string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export function parseMarkdown(text: string): ParsedMarkdown {
  const match = FRONTMATTER_RE.exec(text);
  if (!match) return { frontmatter: {}, body: text, hasFrontmatter: false };
  const body = text.slice(match[0].length);
  try {
    const parsed = parseYaml(match[1] ?? "");
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        frontmatter: {},
        body,
        hasFrontmatter: true,
        parseError: "Frontmatter is not a YAML mapping",
      };
    }
    return { frontmatter: normalizeScalars(parsed) as Record<string, unknown>, body, hasFrontmatter: true };
  } catch (error) {
    return {
      frontmatter: {},
      body,
      hasFrontmatter: true,
      parseError: error instanceof Error ? error.message : String(error),
    };
  }
}

/** YAML has no Date type in the core schema, but guard against readers that add one. */
function normalizeScalars(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (Array.isArray(value)) return value.map(normalizeScalars);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = normalizeScalars(inner);
    }
    return out;
  }
  return value;
}

export function asStringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
}

export function renderMarkdown(frontmatter: Record<string, unknown>, body: string): string {
  const ordered = orderKeys(frontmatter);
  const yaml = stringifyYaml(ordered, { lineWidth: 0, defaultStringType: "PLAIN" }).trimEnd();
  const normalizedBody = body.startsWith("\n") ? body.slice(1) : body;
  return `---\n${yaml}\n---\n\n${normalizedBody.replace(/\s+$/, "")}\n`;
}

/** Keep the frontmatter order stable so re-rendering does not churn diffs. */
const KEY_ORDER = [
  "id",
  "type",
  "title",
  "aliases",
  "summary",
  "authors",
  "published_at",
  "ingested_at",
  "original_file",
  "sha256",
  "source_refs",
  "related",
  "tags",
  "created_at",
  "updated_at",
  "status",
  "schema_version",
];

function orderKeys(frontmatter: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of KEY_ORDER) {
    if (frontmatter[key] !== undefined) out[key] = frontmatter[key];
  }
  for (const [key, value] of Object.entries(frontmatter)) {
    if (value !== undefined && !(key in out)) out[key] = value;
  }
  return out;
}
