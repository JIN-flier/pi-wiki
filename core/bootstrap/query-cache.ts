import { ContextBuilder } from "../application/context-builder.ts";
import { FederatedQueryService } from "../application/federated-query-service.ts";
import { FederatedEntityResolver } from "../adapters/markdown/federated-entity-resolver.ts";
import { createLibraryFusion } from "../adapters/retrieval/library-fusion.ts";
import type { LibraryRef, LibrarySet } from "../domain/library.ts";
import { createQueryContainer, type QueryContainer } from "./create-query-container.ts";
import {
  DEFAULT_DUPLICATE_POLICY,
  DEFAULT_LIBRARY_FUSION,
  FEDERATED_TOTAL_CHARS,
} from "./federation-defaults.ts";

export class QueryCache {
  private readonly byLibrary = new Map<string, Promise<QueryContainer>>();

  async open(libraries: LibrarySet) {
    const refs = [...(libraries.local ? [libraries.local] : []), ...libraries.linked];
    const containers = await Promise.all(refs.map((ref) => this.container(ref)));
    const vaults = new Map(containers.map((container) => [container.ref.id, container.vault]));
    const query = new FederatedQueryService({
      containers,
      issues: libraries.issues,
      fusion: createLibraryFusion(DEFAULT_LIBRARY_FUSION),
      context: new ContextBuilder(new FederatedEntityResolver(vaults), {
        totalChars: containers.length > 1 ? FEDERATED_TOTAL_CHARS : undefined,
      }),
      duplicatePolicy: DEFAULT_DUPLICATE_POLICY,
      fusedTopK: containers[0]?.fusedTopK,
    });
    return { libraries, containers, query };
  }

  closeAll(): void {
    for (const entry of this.byLibrary.values()) {
      entry.then((container) => container.close()).catch(() => undefined);
    }
    this.byLibrary.clear();
  }

  private container(ref: LibraryRef): Promise<QueryContainer> {
    const key = `${ref.root}\u0000${ref.id}`;
    const cached = this.byLibrary.get(key);
    if (cached) return cached;

    const pending = createQueryContainer(ref);
    this.byLibrary.set(key, pending);
    const evict = () => {
      if (this.byLibrary.get(key) === pending) this.byLibrary.delete(key);
    };
    pending.then((container) => {
      // Degraded containers own no database handle. Retry on the next query.
      if (container.indexStatus !== "ready") evict();
    }, evict);
    return pending;
  }
}
