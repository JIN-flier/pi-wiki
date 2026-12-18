import { isSafeRelativePath } from "../domain/identity.ts";
import { renderMarkdown } from "../adapters/validation/frontmatter.ts";
import { WikiError } from "../domain/errors.ts";
import type { SourceEntity } from "../domain/source.ts";
import type { KnowledgeEntity } from "../domain/knowledge.ts";
import type { VaultReader, VaultRepository } from "../ports/vault-repository.ts";

export type ReadEntity = KnowledgeEntity | SourceEntity | { path: string; body: string; id?: never };

export function renderReadEntity(entity: ReadEntity): string {
  return "frontmatter" in entity ? renderMarkdown({ ...entity.frontmatter }, entity.body) : entity.body;
}

/** The BM25 and wiki retrievers share the scan only while it is running. */
export function publishedVault(vault: VaultRepository): VaultReader {
  let pending: ReturnType<VaultReader["snapshot"]> | undefined;
  return {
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
  vaults: VaultReader[],
  { id, path }: { id?: string; path?: string },
) {
  if (!id && !path) throw new Error("pass id or path");
  if (path !== undefined && !isSafeRelativePath(path)) throw new Error("unsafe vault path");

  for (const vault of vaults) {
    const { sources, knowledge } = await vault.snapshot();
    const entity = [...sources, ...knowledge].find(
      (entry) =>
        (id === undefined || entry.id === id) &&
        (path === undefined || entry.path === path),
    );
    if (entity) return entity;
  }
  throw new WikiError("NOT_FOUND", "no published entity matches the given id or path");
}
