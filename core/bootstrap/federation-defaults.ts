/**
 * How a project answers across more than one vault, decided once.
 *
 * These live in a leaf module with no imports because two compositions read
 * them: the full service container the extension owns (`create-services.ts`),
 * and the read-only MCP server, whose module graph must not reach a writer.
 * Copying the numbers into the second reader would let them drift while both
 * still look right.
 */
import type { DuplicatePolicy, LibraryFusionName } from "../ports/library-fusion.ts";

/**
 * Fusion used when a project links other vaults.
 *
 * Measured on three vaults (24/10/3 notes): `global-rrf` beats
 * `normalized-score` by 3% of owner top-3 coverage. A third strategy that
 * reserved slots per library first landed within run-to-run noise of
 * `global-rrf` because RRF already interleaves by rank, so it was dropped
 * instead of shipped; the bench (`scripts/lab/multi-vault-bench.ts`) still
 * measures the two survivors.
 */
export const DEFAULT_LIBRARY_FUSION: LibraryFusionName = "global-rrf";

/**
 * What to do when two libraries hold what looks like the same note.
 *
 * `merge-title` saved 0.4 slots and 8% of context but cost 3% of owner top-3
 * coverage, so the shipped default keeps both copies and their provenance.
 */
export const DEFAULT_DUPLICATE_POLICY: DuplicatePolicy = "keep-all";

/**
 * Body-character ceiling for a federated answer. A project-only query keeps no
 * ceiling, so linking a vault can only add an upper bound, never change the
 * single-vault prompt.
 */
export const FEDERATED_TOTAL_CHARS = 24_000;
