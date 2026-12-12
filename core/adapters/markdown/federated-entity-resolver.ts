/**
 * Resolve hits against whichever library produced them.
 *
 * One snapshot per vault, not one per hit, and a hit whose library is not
 * mounted is reported missing instead of guessed at, so a stale index in one
 * vault can never make another vault's note answer for it.
 */
import type { RetrievalHit } from "../../domain/retrieval.ts";
import type { EntityResolution, EntityResolver, ResolvedEntity } from "../../ports/entity-resolver.ts";
import type { VaultRepository } from "../../ports/vault-repository.ts";
import { VaultEntityResolver } from "./vault-entity-resolver.ts";

export class FederatedEntityResolver implements EntityResolver {
  private readonly vaults: Map<string, VaultRepository>;

  constructor(vaults: Map<string, VaultRepository>) {
    this.vaults = vaults;
  }

  async resolve(hits: RetrievalHit[]): Promise<EntityResolution> {
    const byLibrary = new Map<string, RetrievalHit[]>();
    for (const hit of hits) {
      const group = byLibrary.get(hit.library);
      if (group) group.push(hit);
      else byLibrary.set(hit.library, [hit]);
    }

    const parts = await Promise.all(
      [...byLibrary].map(async ([library, group]) => {
        const vault = this.vaults.get(library);
        if (!vault) return { resolved: [], missing: group };
        return new VaultEntityResolver(library, vault).resolve(group);
      }),
    );

    const resolved: ResolvedEntity[] = [];
    const missing: RetrievalHit[] = [];
    for (const part of parts) {
      resolved.push(...part.resolved);
      missing.push(...part.missing);
    }
    return { resolved, missing };
  }
}
