import { resolveLibraries } from "../core/bootstrap/libraries.ts";
import { QueryCache } from "../core/bootstrap/query-cache.ts";
import type { LibrarySet } from "../core/domain/library.ts";

export type ReadScope = Awaited<ReturnType<QueryCache["open"]>>;

export class ReadSide {
  private readonly cache = new QueryCache();
  private readonly allowLinked: boolean;

  /** Programmatic callers own their trust decision. The CLI opts in explicitly. */
  constructor({ allowLinked = true } = {}) {
    this.allowLinked = allowLinked;
  }

  libraries(project: string): Promise<LibrarySet> {
    return resolveLibraries(project, { configDirName: ".pi", trusted: this.allowLinked });
  }

  async open(project: string): Promise<ReadScope> {
    return this.cache.open(await this.libraries(project));
  }

  closeAll(): void {
    this.cache.closeAll();
  }
}
