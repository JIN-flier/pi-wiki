/**
 * Stable identity for vault entities.
 *
 * Identity never derives from a title or a file name, so renaming a note cannot
 * break a reference. UUIDv7 keeps IDs lexicographically sortable by creation
 * time.
 *
 * A file name is a *display* name: `<prefix>-<slug>-<tail>`, where `tail` is the
 * last hex field of the id. The slug makes a directory listing readable; the
 * tail makes the name provably belong to its id; links ignore both and point at
 * the id. Nothing here stores a slug: the caller keeps it stable, the ingest
 * service in the run's staged target and afterwards in the published path.
 */
import { randomBytes } from "node:crypto";
import type { KnowledgeType } from "./knowledge.ts";
import { KNOWLEDGE_DIRS } from "./knowledge.ts";

export type EntityId = string;

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let lastTimestamp = 0;
let sequence = 0;

/** Generate a UUIDv7 string, monotonic within one process and millisecond. */
export function uuidv7(now: number = Date.now()): string {
  if (now > lastTimestamp) {
    lastTimestamp = now;
    sequence = 0;
  } else {
    sequence = (sequence + 1) & 0x0fff;
    if (sequence === 0) lastTimestamp += 1;
  }
  const time = BigInt(lastTimestamp).toString(16).padStart(12, "0");
  const random = randomBytes(8);
  const randA = (0x7000 | sequence).toString(16).padStart(4, "0");
  const randB = (0x8000 | (random.readUInt16BE(0) & 0x3fff)).toString(16).padStart(4, "0");
  return `${time.slice(0, 8)}-${time.slice(8, 12)}-${randA}-${randB}-${random.subarray(2, 8).toString("hex")}`;
}

export const SOURCE_ID_PREFIX = "src-";
export const KNOWLEDGE_ID_PREFIX = "kn-";

export function newSourceId(now?: number): EntityId {
  return `${SOURCE_ID_PREFIX}${uuidv7(now)}`;
}

export function newKnowledgeId(now?: number): EntityId {
  return `${KNOWLEDGE_ID_PREFIX}${uuidv7(now)}`;
}

export function isUuidV7(value: string): boolean {
  return UUID_V7_RE.test(value);
}

export function isSourceId(value: string): boolean {
  return value.startsWith(SOURCE_ID_PREFIX) && isUuidV7(value.slice(SOURCE_ID_PREFIX.length));
}

export function isKnowledgeId(value: string): boolean {
  return value.startsWith(KNOWLEDGE_ID_PREFIX) && isUuidV7(value.slice(KNOWLEDGE_ID_PREFIX.length));
}

/** `/`-joined relative path without `.` or `..` segments and without a leading `/`. */
export function isSafeRelativePath(value: string): boolean {
  if (value.length === 0 || value.startsWith("/") || value.includes("\\")) return false;
  const segments = value.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

export function normalizeRelativePath(value: string): string {
  return value.replace(/^\.\//, "").replace(/\/+$/, "");
}

/*
 * Path conventions. One place decides where an entity lives, so the vault
 * adapter, the staging workspace and lint cannot drift apart.
 */

export const VAULT_DIRS = { source: "sources", knowledge: "wiki", map: "maps", inbox: "inbox" } as const;
export const MAP_LIST_PATH = `${VAULT_DIRS.map}/`;
export const INDEX_DOC_PATH = "index.md";

export function documentKind(path: string) {
  if (path === INDEX_DOC_PATH) return "index";
  if (path.startsWith(MAP_LIST_PATH)) return "map";
  if (path.startsWith(`${VAULT_DIRS.source}/`)) return "source";
  if (path.startsWith(`${VAULT_DIRS.knowledge}/`)) return "knowledge";
}

export function isSourceNotePath(path: string): boolean {
  const segments = path.split("/");
  return segments.length === 3 && segments[0] === VAULT_DIRS.source && segments[2] === `${segments[1]}.md`;
}

export function sourceDir(id: EntityId, slug = ""): string {
  return `${VAULT_DIRS.source}/${entityStem("src", id, slug)}`;
}

export function sourceDocPath(id: EntityId, slug = ""): string {
  const stem = entityStem("src", id, slug);
  return `${VAULT_DIRS.source}/${stem}/${stem}.md`;
}

export function sourceOriginalPath(id: EntityId, originalFile: string, slug = ""): string {
  return `${sourceDir(id, slug)}/${originalFile}`;
}

export const SLUG_MAX_CHARS = 60;

/**
 * Readable half of a display name: ASCII lowercase words joined by `-`.
 * A title with no Latin letters yields "" on purpose, so the caller has to
 * supply one instead of silently shipping an unreadable name.
 */
export function slugify(title: string): string {
  const folded = title
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
  const words = folded.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (words.length <= SLUG_MAX_CHARS) return words;
  const cut = words.slice(0, SLUG_MAX_CHARS);
  const boundary = cut.lastIndexOf("-");
  return (boundary > 0 ? cut.slice(0, boundary) : cut).replace(/-+$/, "");
}

/** The last hex field of an id: 12 chars for uuidv7, unique within the vault. */
export function entityTail(id: EntityId): string {
  const parts = id.split("-");
  return parts[parts.length - 1] ?? id;
}

export type EntityPrefix = "kn" | "src";

export interface EntityStem {
  prefix: EntityPrefix;
  slug: string;
  tail: string;
}

const STEM_RE = /^(kn|src)-(?:([a-z0-9]+(?:-[a-z0-9]+)*)-)?([0-9a-f]{12})$/;

/**
 * The slug-less `kn-<tail>` is what a writer gets when it has no title yet; lint
 * rejects it in a published vault, so it must not reach one.
 */
export function entityStem(prefix: EntityPrefix, id: EntityId, slug = ""): string {
  const readable = slugify(slug);
  return readable ? `${prefix}-${readable}-${entityTail(id)}` : `${prefix}-${entityTail(id)}`;
}

export function parseEntityStem(stem: string): EntityStem | null {
  const match = STEM_RE.exec(stem);
  if (!match) return null;
  // A bare id is not a display name: `kn-<uuidv7>` would otherwise read as a
  // slug of hex groups and hide an unreadable file.
  if (match[2] !== undefined && isUuidV7(stem.slice(match[1]!.length + 1))) return null;
  return { prefix: match[1] as EntityStem["prefix"], slug: match[2] ?? "", tail: match[3]! };
}

/** True when `stem` is a display name this id is allowed to own. */
export function stemBelongsToId(stem: string, id: EntityId, prefix: EntityPrefix): boolean {
  const parsed = parseEntityStem(stem);
  return parsed !== null && parsed.prefix === prefix && parsed.tail === entityTail(id);
}

export function knowledgePath(type: KnowledgeType, id: EntityId, slug = ""): string {
  return `${VAULT_DIRS.knowledge}/${KNOWLEDGE_DIRS[type]}/${entityStem("kn", id, slug)}.md`;
}

export function mapPath(name: string): string {
  return `${MAP_LIST_PATH}${name}.md`;
}
