/**
 * Knowledge = one structured note extracted from sources.
 * The type decides the shape of the body template, the frontmatter stays shared.
 */
import type { EntityStatus } from "./source.ts";

export const KNOWLEDGE_TYPES = ["concept", "method", "topic", "question"] as const;
export type KnowledgeType = (typeof KNOWLEDGE_TYPES)[number];

/** Vault subdirectory per knowledge type. */
export const KNOWLEDGE_DIRS: Record<KnowledgeType, string> = {
  concept: "concepts",
  method: "methods",
  topic: "topics",
  question: "questions",
};

export interface KnowledgeFrontmatter {
  id: string;
  type: KnowledgeType;
  title: string;
  aliases?: string[];
  summary: string;
  source_refs?: string[];
  related?: string[];
  tags?: string[];
  created_at: string;
  updated_at: string;
  status: EntityStatus;
  schema_version?: number;
}

export interface KnowledgeEntity {
  id: string;
  /** Vault-relative Markdown path. */
  path: string;
  frontmatter: KnowledgeFrontmatter;
  body: string;
}

export function isKnowledgeType(value: unknown): value is KnowledgeType {
  return typeof value === "string" && (KNOWLEDGE_TYPES as readonly string[]).includes(value);
}
