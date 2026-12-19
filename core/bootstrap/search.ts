import { ContextBuilder } from "../application/context-builder.ts";
import { FederatedQueryService } from "../application/federated-query-service.ts";
import { FederatedEntityResolver } from "../adapters/markdown/federated-entity-resolver.ts";
import { createLibraryFusion } from "../adapters/retrieval/library-fusion.ts";
import type { LibraryIssue } from "../domain/library.ts";
import type { QueryContainer } from "./create-query-container.ts";
import {
  DEFAULT_DUPLICATE_POLICY,
  DEFAULT_LIBRARY_FUSION,
  FEDERATED_TOTAL_CHARS,
} from "./federation-defaults.ts";

export function searchLibraries(containers: QueryContainer[], issues: LibraryIssue[], query: string, topK?: number) {
  const vaults = new Map(containers.map(c => [c.ref.id, c.vault]));
  const service = new FederatedQueryService({
    containers,
    issues,
    fusion: createLibraryFusion(DEFAULT_LIBRARY_FUSION),
    context: new ContextBuilder(new FederatedEntityResolver(vaults), {
      totalChars: containers.length > 1 ? FEDERATED_TOTAL_CHARS : undefined,
    }),
    duplicatePolicy: DEFAULT_DUPLICATE_POLICY,
    fusedTopK: containers.length === 1 ? containers[0]!.fusedTopK : undefined,
  });
  return service.query(query, { topK });
}
