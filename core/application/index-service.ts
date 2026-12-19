/** Rebuild or sync the search index from the current published Markdown. */
import type { Indexer, IndexStatus } from "../ports/indexer.ts";
import type { VaultReader } from "../ports/vault-repository.ts";
import { indexDocuments, type IndexDocument } from "../domain/index-documents.ts";

export class IndexService {
  private readonly indexer: Indexer;
  private readonly vault: VaultReader;

  constructor(indexer: Indexer, vault: VaultReader) {
    this.indexer = indexer;
    this.vault = vault;
  }

  async sync(): Promise<IndexStatus> {
    return this.indexer.sync(await this.collect());
  }

  async rebuild(): Promise<IndexStatus> {
    return this.indexer.rebuild(await this.collect());
  }

  async collect(): Promise<IndexDocument[]> {
    return indexDocuments(await this.vault.snapshot());
  }
}
