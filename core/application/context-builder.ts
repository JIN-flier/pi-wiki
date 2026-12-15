/**
 * Context builder: turn fused ids into prose the LLM can answer from.
 *
 * It asks a resolver for the entities behind the ids, keeps sources and
 * knowledge apart, states the retrieval provenance, and spends a character
 * budget in fused order, so an answer can cite what it used and one long note
 * cannot crowd out the rest.
 */
import { federatedKey, type RetrievalHit } from "../domain/retrieval.ts";
import type { EntityResolver, ResolvedEntity } from "../ports/entity-resolver.ts";

export interface BuiltContext {
  text: string;
  used: RetrievalHit[];
  missing: RetrievalHit[];
  /** Hits that did not fit the character budget; the scan continued after them. */
  truncated: RetrievalHit[];
}

export interface ContextBuildOptions {
  /**
   * One rendered line per library that answered. Omitted for a single library,
   * which keeps the prompt identical to a project-only query.
   */
  libraries?: string[];
}

export interface ContextBuilderOptions {
  maxBodyChars?: number;
  /** Body characters across every used entity. Unlimited by default. */
  totalChars?: number;
}

const MAX_BODY_CHARS = 6000;
/**
 * No ceiling by default: a project-only query keeps the prompt size it always
 * had. Only a federated answer passes a budget, so linking a vault can never
 * shrink a single-vault answer.
 */
const NO_TOTAL_LIMIT = Number.POSITIVE_INFINITY;

export class ContextBuilder {
  private readonly resolver: EntityResolver;
  private readonly maxBodyChars: number;
  private readonly totalChars: number;

  constructor(resolver: EntityResolver, options: ContextBuilderOptions = {}) {
    this.resolver = resolver;
    this.maxBodyChars = options.maxBodyChars ?? MAX_BODY_CHARS;
    this.totalChars = options.totalChars ?? NO_TOTAL_LIMIT;
  }

  async build(
    question: string,
    hits: RetrievalHit[],
    options: ContextBuildOptions = {},
  ): Promise<BuiltContext> {
    const libraries = options.libraries ?? [];
    const multi = libraries.length > 1;
    const resolution = await this.resolver.resolve(hits);
    const byKey = new Map(resolution.resolved.map((entity) => [federatedKey(entity), entity]));
    const used: RetrievalHit[] = [];
    const missing: RetrievalHit[] = [];
    const truncated: RetrievalHit[] = [];
    const knowledgeBlocks: string[] = [];
    const sourceBlocks: string[] = [];
    const attempted = new Set<string>();
    let spent = 0;

    for (const hit of hits) {
      const key = federatedKey(hit);
      if (attempted.has(key)) continue;
      attempted.add(key);
      const entity = byKey.get(key);
      if (!entity) {
        missing.push(hit);
        continue;
      }
      const cost = Math.min(entity.body.length, this.maxBodyChars);
      if (spent + cost > this.totalChars) {
        truncated.push(hit);
        continue;
      }
      spent += cost;
      used.push(hit);
      const block = render(entity, this.maxBodyChars, multi);
      if (entity.entityType === "knowledge") knowledgeBlocks.push(block);
      else sourceBlocks.push(block);
    }

    const sections = [
      ...(multi ? [`Libraries:\n${libraries.join("\n")}`] : []),
      `Question:\n${question}`,
      knowledgeBlocks.length > 0
        ? `Retrieved Knowledge:\n\n${knowledgeBlocks.join("\n\n")}`
        : "Retrieved Knowledge:\n(none)",
      sourceBlocks.length > 0 ? `Retrieved Sources:\n\n${sourceBlocks.join("\n\n")}` : "Retrieved Sources:\n(none)",
      `Retrieval Metadata:\n${renderMetadata(used, multi)}`,
    ];
    return { text: sections.join("\n\n"), used, missing, truncated };
  }
}

function citationId(entity: Pick<RetrievalHit, "library" | "id">, multi: boolean): string {
  return multi ? `${entity.library}:${entity.id}` : entity.id;
}

function render(entity: ResolvedEntity, maxBodyChars: number, multi: boolean): string {
  const header = `### ${citationId(entity, multi)} | ${entity.title}`;
  const body = truncate(entity.body.trim(), maxBodyChars);
  if (entity.entityType === "knowledge") {
    const related = entity.related.map((ref) => (ref.title ? `${ref.id} (${ref.title})` : ref.id));
    const lines = [
      header,
      entity.type ? `- Type: ${entity.type}` : undefined,
      `- Path: ${entity.path}`,
      entity.summary ? `- Summary: ${entity.summary}` : undefined,
      related.length > 0 ? `- Related: ${related.join(", ")}` : undefined,
      entity.sourceRefs.length > 0 ? `- Sources: ${entity.sourceRefs.join(", ")}` : undefined,
      "",
      body,
    ];
    return lines.filter((line): line is string => line !== undefined).join("\n");
  }
  const lines = [
    header,
    `- Path: ${entity.path}`,
    entity.authors && entity.authors.length > 0 ? `- Authors: ${entity.authors.join(", ")}` : undefined,
    entity.publishedAt ? `- Published: ${entity.publishedAt}` : undefined,
    entity.ingestedAt ? `- Ingested: ${entity.ingestedAt}` : undefined,
    entity.originalPath ? `- Original: ${entity.originalPath}` : undefined,
    "",
    body,
  ];
  return lines.filter((line): line is string => line !== undefined).join("\n");
}

/**
 * One line per used hit. With several libraries the id alone is ambiguous, so
 * the library prefixes it; a single library keeps the bare id, which is what
 * the citation instruction asks for.
 */
function renderMetadata(hits: RetrievalHit[], multi: boolean): string {
  if (hits.length === 0) return "(no results)";
  return hits
    .map((hit) => {
      const id = citationId(hit, multi);
      const fusion = (hit.fusionScore ?? 0).toFixed(4);
      return `- ${id} | rank ${hit.rank} | via ${hit.retrievedBy.join(", ")} | fusion ${fusion}`;
    })
    .join("\n");
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n[...truncated]` : text;
}
