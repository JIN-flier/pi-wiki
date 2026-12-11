/**
 * Stable identity for vault entities.
 *
 * IDs never derive from titles or file names, so renaming a note cannot break a
 * reference. UUIDv7 keeps IDs lexicographically sortable by creation time.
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


export function sourceDir(id: EntityId): string {
  return `sources/${id}`;
}

export function sourceDocPath(id: EntityId): string {
  return `${sourceDir(id)}/${id}.md`;
}

export function sourceOriginalPath(id: EntityId, originalFile: string): string {
  return `${sourceDir(id)}/${originalFile}`;
}

export function knowledgePath(type: KnowledgeType, id: EntityId): string {
  return `wiki/${KNOWLEDGE_DIRS[type]}/${id}.md`;
}

export function mapPath(name: string): string {
  return `maps/${name}.md`;
}

export const INDEX_DOC_PATH = "index.md";
