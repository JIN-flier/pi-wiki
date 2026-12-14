import { isSafeRelativePath } from "../domain/identity.ts";
import type { VaultReader, VaultRepository } from "../ports/vault-repository.ts";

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
  throw new Error("no published entity matches the given id or path");
}
