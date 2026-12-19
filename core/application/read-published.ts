import { documentKind, isSafeRelativePath, MAP_LIST_PATH } from "../domain/identity.ts";
import { renderMarkdown } from "../adapters/validation/frontmatter.ts";
import { WikiError } from "../domain/errors.ts";
import type { SourceEntity } from "../domain/source.ts";
import type { KnowledgeEntity } from "../domain/knowledge.ts";
import type { PublishedReader, VaultReader, VaultRepository } from "../ports/vault-repository.ts";

export type ReadEntity = KnowledgeEntity | SourceEntity | { path: string; body: string; id?: never };

export function renderReadEntity(entity: ReadEntity): string {
  return "frontmatter" in entity ? renderMarkdown({ ...entity.frontmatter }, entity.body) : entity.body;
}

/** The BM25 and wiki retrievers share the scan only while it is running. */
export function publishedVault(vault: VaultRepository): PublishedReader {
  let pending: ReturnType<VaultReader["snapshot"]> | undefined;
  return {
    readNavigation: (path) => vault.readNavigation(path),
    snapshot() {
      pending ??= vault.snapshot().then(({ sources, knowledge }) => ({
        sources: sources.filter((entry) => entry.frontmatter.status === "published"),
        knowledge: knowledge.filter((entry) => entry.frontmatter.status === "published"),
      })).finally(() => { pending = undefined; });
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
