/**
 * Context builder: turn fused ids into prose the LLM can answer from.
 *
 * It reads full bodies from the vault, keeps sources and knowledge apart, and
 * states the retrieval provenance, so an answer can cite what it used.
 */
import type { RetrievalHit } from "../domain/retrieval.ts";
import type { VaultRepository, VaultSnapshot } from "../ports/vault-repository.ts";

export interface BuiltContext {
  text: string;
  used: RetrievalHit[];
  missing: RetrievalHit[];
}

const MAX_BODY_CHARS = 6000;

export class ContextBuilder {
  private readonly vault: VaultRepository;

  constructor(vault: VaultRepository) {
    this.vault = vault;
  }

  async build(question: string, hits: RetrievalHit[]): Promise<BuiltContext> {
    const snapshot = await this.vault.snapshot();
    const sources = new Map(snapshot.sources.map((source) => [source.id, source]));
    const knowledge = new Map(snapshot.knowledge.map((note) => [note.id, note]));
    const used: RetrievalHit[] = [];
    const missing: RetrievalHit[] = [];
    const knowledgeBlocks: string[] = [];
    const sourceBlocks: string[] = [];
    const attempted = new Set<string>();

    for (const hit of hits) {
      const key = `${hit.entityType}:${hit.id}`;
      if (attempted.has(key)) continue;
      attempted.add(key);
      if (hit.entityType === "knowledge") {
        const note = knowledge.get(hit.id);
        if (!note) {
          missing.push(hit);
          continue;
        }
        used.push(hit);
        knowledgeBlocks.push(renderKnowledge(note, snapshot));
      } else {
        const source = sources.get(hit.id);
        if (!source) {
          missing.push(hit);
          continue;
        }
        used.push(hit);
        sourceBlocks.push(renderSource(source));
      }
    }

    const sections = [
      `Question:\n${question}`,
      knowledgeBlocks.length > 0
        ? `Retrieved Knowledge:\n\n${knowledgeBlocks.join("\n\n")}`
        : "Retrieved Knowledge:\n(none)",
      sourceBlocks.length > 0 ? `Retrieved Sources:\n\n${sourceBlocks.join("\n\n")}` : "Retrieved Sources:\n(none)",
      `Retrieval Metadata:\n${renderMetadata(used)}`,
    ];
    return { text: sections.join("\n\n"), used, missing };
  }
}

function renderKnowledge(
  note: VaultSnapshot["knowledge"][number],
  snapshot: VaultSnapshot,
): string {
  const { id, type, title, summary } = note.frontmatter;
  const related = (note.frontmatter.related ?? []).map((ref) => {
    const target = snapshot.knowledge.find((candidate) => candidate.id === ref);
    return target ? `${ref} (${target.frontmatter.title})` : ref;
  });
  const refs = note.frontmatter.source_refs ?? [];
  const body = truncate(note.body.trim(), MAX_BODY_CHARS);
  const lines = [
    `### ${id} | ${title}`,
    `- Type: ${type}`,
    `- Path: ${note.path}`,
    summary ? `- Summary: ${summary}` : undefined,
    related.length > 0 ? `- Related: ${related.join(", ")}` : undefined,
    refs.length > 0 ? `- Sources: ${refs.join(", ")}` : undefined,
    "",
    body,
  ];
  return lines.filter((line): line is string => line !== undefined).join("\n");
}

function renderSource(source: VaultSnapshot["sources"][number]): string {
  const { id, title, authors, published_at, ingested_at } = source.frontmatter;
  const lines = [
    `### ${id} | ${title}`,
    `- Path: ${source.path}`,
    authors && authors.length > 0 ? `- Authors: ${authors.join(", ")}` : undefined,
    published_at ? `- Published: ${published_at}` : undefined,
    ingested_at ? `- Ingested: ${ingested_at}` : undefined,
    `- Original: ${source.originalPath}`,
    "",
    truncate(source.body.trim(), MAX_BODY_CHARS),
  ];
  return lines.filter((line): line is string => line !== undefined).join("\n");
}

function renderMetadata(hits: RetrievalHit[]): string {
  if (hits.length === 0) return "(no results)";
  return hits
    .map(
      (hit) =>
        `- ${hit.id} | rank ${hit.rank} | via ${hit.retrievedBy.join(", ")} | fusion ${(
          hit.fusionScore ?? 0
        ).toFixed(4)}`,
    )
    .join("\n");
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n[...truncated]` : text;
}
