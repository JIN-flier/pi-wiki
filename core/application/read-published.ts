import { documentKind, isSafeRelativePath, MAP_LIST_PATH } from "../domain/identity.ts";
import { isPublishedNavigation } from "../domain/vault-layout.ts";
import { asStringArray, renderMarkdown } from "../adapters/validation/frontmatter.ts";
import { WikiError } from "../domain/errors.ts";
import type { SourceEntity } from "../domain/source.ts";
import type { KnowledgeEntity } from "../domain/knowledge.ts";
import type { PublishedReader, VaultReader, VaultRepository, VaultSnapshot } from "../ports/vault-repository.ts";

export type ReadEntity = KnowledgeEntity | SourceEntity | { path: string; body: string; id?: never };

export function renderReadEntity(entity: ReadEntity): string {
  return "frontmatter" in entity ? renderMarkdown({ ...entity.frontmatter }, entity.body) : entity.body;
}

function publishedDocuments({ sources, knowledge }: VaultSnapshot) {
  return {
    sources: sources.filter((entry) => entry.frontmatter.status === "published"),
    knowledge: knowledge.filter((entry) => entry.frontmatter.status === "published"),
  };
}

function hasStringFields<K extends string>(fm: Record<string, unknown>, ...keys: K[]): fm is typeof fm & Record<K, string> {
  return keys.every(key => typeof fm[key] === "string");
}

function sharedFields({ tags, schema_version }: Record<string, unknown>) {
  return {
    status: "published" as const,
    tags: asStringArray(tags),
    schema_version: typeof schema_version === "number" ? schema_version : undefined,
  };
}

function publishedEntities(snapshot: VaultSnapshot) {
  const docs = publishedDocuments(snapshot);
  const sources: SourceEntity[] = [];
  const knowledge: KnowledgeEntity[] = [];
  for (const { id, path, body, originalPath, frontmatter: fm } of docs.sources) {
    if (fm.type !== "source" || !hasStringFields(fm, "title", "original_file", "sha256", "ingested_at")) continue;
    sources.push({
      id, path, body, originalPath,
      frontmatter: {
        ...fm, ...sharedFields(fm), id, type: "source",
        authors: asStringArray(fm.authors),
        published_at: typeof fm.published_at === "string" ? fm.published_at : undefined,
      },
    });
  }
  for (const { id, type, path, body, frontmatter: fm } of docs.knowledge) {
    if (!hasStringFields(fm, "title", "summary", "created_at", "updated_at")) continue;
    knowledge.push({
      id, path, body,
      frontmatter: {
        ...fm, ...sharedFields(fm), id, type,
        aliases: asStringArray(fm.aliases),
        related: asStringArray(fm.related), source_refs: asStringArray(fm.source_refs),
      },
    });
  }
  return { sources, knowledge };
}

/** Linked lint needs raw fields, including invalid ones, but only from published documents. */
export function publishedSnapshot(snapshot: VaultSnapshot): VaultSnapshot {
  const { sources, knowledge } = publishedDocuments(snapshot);
  const paths = new Set([...sources, ...knowledge].map((entry) => entry.path));
  const documents = new Map([...snapshot.documents].filter(([path, doc]) => {
    const kind = documentKind(path);
    return kind === "map" || kind === "index" ? isPublishedNavigation(doc) : paths.has(path);
  }));
  const maps = snapshot.maps.filter((map) => documents.has(map.path));
  return { root: snapshot.root, sources, knowledge, maps, documents };
}

/** The BM25 and wiki retrievers share the scan only while it is running. */
export function publishedVault(vault: VaultRepository): PublishedReader {
  let pending: ReturnType<VaultReader["snapshot"]> | undefined;
  return {
    readNavigation: (path) => vault.readNavigation(path),
    snapshot() {
      pending ??= vault.snapshot().then(publishedEntities).finally(() => { pending = undefined; });
      return pending;
    },
  };
}

export async function readPublished(
  vault: PublishedReader,
  { id, path }: { id?: string; path?: string },
): Promise<ReadEntity> {
  if (!id && !path) throw new WikiError("INVALID_INPUT", "pass id or path");
  if (path !== undefined && path !== MAP_LIST_PATH && !isSafeRelativePath(path)) {
    throw new WikiError("INVALID_INPUT", "unsafe vault path");
  }
  if (path !== undefined) {
    const kind = documentKind(path);
    if (kind === "map" || kind === "index") {
      const body = id === undefined ? await vault.readNavigation(path) : null;
      if (body === null) throw new WikiError("NOT_FOUND", "no published navigation page matches the given path");
      return { path, body };
    }
  }
  const entity = await findPublishedEntity(vault, { id, path });
  if (entity) return entity;
  throw new WikiError("NOT_FOUND", "no published entity matches the given id or path");
}

export async function findPublishedEntity(vault: VaultReader, { id, path }: { id?: string; path?: string }) {
  const { sources, knowledge } = await vault.snapshot();
  return [...sources, ...knowledge].find(
    (entry) => (id === undefined || entry.id === id) && (path === undefined || entry.path === path),
  );
}
