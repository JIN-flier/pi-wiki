import type { DuplicatePolicy } from "../domain/duplicates.ts";
import type { LibraryFusionName } from "../ports/library-fusion.ts";

export const DEFAULT_LIBRARY_FUSION: LibraryFusionName = "global-rrf";

// Keep distinct notes with matching titles and preserve their provenance.
export const DEFAULT_DUPLICATE_POLICY: DuplicatePolicy = "keep-all";

// Single-vault queries have no total body limit.
export const FEDERATED_TOTAL_CHARS = 24_000;
