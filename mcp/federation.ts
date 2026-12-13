/**
 * The read side of the MCP server: every vault this project may answer from.
 *
 * This mirrors `ServiceCache.federation()` in `core/bootstrap/create-services.ts`
 * without importing it. That module is the composition root for the vault a
 * process owns and may write to, and the read server must not hold a writer for
 * anything. What is left is the same three pieces: `resolveLibraries` decides
 * which vaults, `createQueryContainer` opens each one read-only, and
 * `FederatedQueryService` fuses their answers.
 *
 * The values below are copied from that file because importing it would drag
 * the write graph in. They are documented defaults, not per-project settings:
 * a project's `.wiki/config.yaml` still decides retrieval inside each vault.
 */
import { ContextBuilder } from "../core/application/context-builder.ts";
import { FederatedQueryService } from "../core/application/federated-query-service.ts";
import { FederatedEntityResolver } from "../core/adapters/markdown/federated-entity-resolver.ts";
import { createLibraryFusion } from "../core/adapters/retrieval/library-fusion.ts";
import { createQueryContainer, type QueryContainer } from "../core/bootstrap/create-query-container.ts";
import { resolveLibraries } from "../core/bootstrap/libraries.ts";
import type { LibraryRef, LibrarySet } from "../core/domain/library.ts";
import type { DuplicatePolicy, LibraryFusionName } from "../core/ports/library-fusion.ts";

/** Same `.pi` the extension reads; `CONFIG_DIR_NAME` in the Pi package. */
const CONFIG_DIR_NAME = ".pi";

/** From `DEFAULT_LIBRARY_FUSION` in `core/bootstrap/create-services.ts`. */
const DEFAULT_LIBRARY_FUSION: LibraryFusionName = "global-rrf";

/** From `DEFAULT_DUPLICATE_POLICY` in `core/bootstrap/create-services.ts`. */
const DEFAULT_DUPLICATE_POLICY: DuplicatePolicy = "keep-all";

/** From `FEDERATED_TOTAL_CHARS` in `core/bootstrap/create-services.ts`. */
const FEDERATED_TOTAL_CHARS = 24_000;

/** Everything one question needs: which libraries, and the fused querier. */
export interface ReadScope {
  libraries: LibrarySet;
  containers: QueryContainer[];
  query: FederatedQueryService;
}

/**
 * Read-only containers, cached by root and id for the process lifetime.
 *
 * Opening an index is the expensive part and a question must not pay it twice.
 * Libraries themselves are re-resolved on every call, because `pi-wiki.json`
 * can change while the server is running.
 */
export class ReadSide {
  private readonly byLibrary = new Map<string, Promise<QueryContainer>>();

  /**
   * Trust: the links in `pi-wiki.json` are followed unconditionally.
   *
   * The file sits next to the `mcp.json` that started this process, so it is
   * user config the operator wrote after deciding to trust the project. There is
   * no session-level trust left to check here, and refusing to follow it would
   * silently answer from one vault out of several.
   */
  libraries(project: string): Promise<LibrarySet> {
    return resolveLibraries(project, { configDirName: CONFIG_DIR_NAME, trusted: true });
  }

  async open(project: string): Promise<ReadScope> {
    const libraries = await this.libraries(project);
    const refs: LibraryRef[] = [...(libraries.local ? [libraries.local] : []), ...libraries.linked];
    const containers = await Promise.all(refs.map((ref) => this.container(ref)));
    const vaults = new Map(containers.map((container) => [container.ref.id, container.vault]));
    const local = containers.find((container) => container.ref.origin === "local") ?? containers[0];

    const query = new FederatedQueryService({
      containers,
      issues: libraries.issues,
      fusion: createLibraryFusion(DEFAULT_LIBRARY_FUSION),
      context: new ContextBuilder(new FederatedEntityResolver(vaults), {
        totalChars: FEDERATED_TOTAL_CHARS,
      }),
      duplicatePolicy: DEFAULT_DUPLICATE_POLICY,
      fusedTopK: local?.fusedTopK ?? 10,
    });
    return { libraries, containers, query };
  }

  /** Containers opened so far, local first so a bare path resolves locally. */
  ordered(scope: ReadScope): QueryContainer[] {
    return [...scope.containers].sort(
      (a, b) => Number(b.ref.origin === "local") - Number(a.ref.origin === "local"),
    );
  }

  closeAll(): void {
    for (const entry of this.byLibrary.values()) {
      entry.then((container) => container.close()).catch(() => undefined);
    }
    this.byLibrary.clear();
  }

  /** Keyed by root and id: a relabelled library is a different citation name. */
  private container(ref: LibraryRef): Promise<QueryContainer> {
    const key = `${ref.root}\u0000${ref.id}`;
    let entry = this.byLibrary.get(key);
    if (!entry) {
      entry = createQueryContainer(ref);
      this.byLibrary.set(key, entry);
    }
    return entry;
  }
}
