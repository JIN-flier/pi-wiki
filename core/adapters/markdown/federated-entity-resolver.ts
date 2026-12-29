import type { RetrievalHit } from "../../domain/retrieval.ts";
import type { EntityResolver, ResolvedEntity } from "../../ports/entity-resolver.ts";
import type { VaultReader } from "../../ports/vault-repository.ts";
import { VaultEntityResolver } from "./vault-entity-resolver.ts";

export class FederatedEntityResolver implements EntityResolver {
  private readonly vaults: Map<string, VaultReader>;

  constructor(vaults: Map<string, VaultReader>) {
    this.vaults = vaults;
  }

  async resolve(hits: RetrievalHit[]): Promise<ResolvedEntity[]> {
    const byLibrary = new Map<string, RetrievalHit[]>();
    for (const hit of hits) {
      const group = byLibrary.get(hit.library);
      if (group) group.push(hit);
      else byLibrary.set(hit.library, [hit]);
    }

    const parts = await Promise.all(
      [...byLibrary].map(([library, group]) => {
        const vault = this.vaults.get(library);
        if (!vault) return [];
        return new VaultEntityResolver(library, vault).resolve(group);
      }),
    );

    return parts.flat();
  }
}
