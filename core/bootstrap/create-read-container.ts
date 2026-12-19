/**
 * Read-only container for one labelled vault.
 *
 * It holds nothing that can write published content, staging, manifest,
 * ledger, journal or the index. Search may open the SQLite index through the
 * SDK (which can touch SQLite cache/journal files), but cannot create, rebuild
 * or repair it, and reads never trigger transaction recovery.
 */
import { ManifestJson } from "../adapters/manifest/manifest-json.ts";
import { loadSchemas } from "../adapters/validation/schema-validator.ts";
import { LintService } from "../application/lint-service.ts";
import type { LibraryRef } from "../domain/library.ts";
import type { PublishedReader } from "../ports/vault-repository.ts";
import { openQueryVault, buildQueryContainer, type QueryContainer } from "./create-query-container.ts";

export interface ReadContainer {
  /** Published-only reader: drafts never leak through read/search. */
  vault: PublishedReader;
  indexStatus: "ready" | "missing" | "unusable";
  forQuery(ref: LibraryRef): QueryContainer;
  lintService: LintService;
}

export async function createReadContainer(root: string): Promise<ReadContainer> {
  const { config, rawVault, published, opened } = await openQueryVault(root);
  const schemas = await loadSchemas();
  const lintService = new LintService(rawVault, new ManifestJson(root), schemas, async () => null);
  return {
    vault: published,
    indexStatus: opened.status,
    forQuery(ref) {
      // A query shares one scan across retrieval, citations and conflict checks.
      let scan: ReturnType<PublishedReader["snapshot"]> | undefined;
      return buildQueryContainer(ref, config, { snapshot: () => scan ??= published.snapshot() }, opened);
    },
    lintService,
  };
}
