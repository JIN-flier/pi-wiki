/**
 * The write server's surface: one vault this project owns and may change.
 *
 * The service container is created on the first tool call, never at startup,
 * for the same reason the extension does it lazily: constructing it writes
 * `.wiki/index.db`, and `wiki_write_init` needs a directory it can still copy
 * the template into.
 *
 * One writer per vault, by convention: no lock, no lease. `mcp/README.md` says
 * what that does and does not protect.
 */
import { createServices, type WikiServices } from "../../core/bootstrap/create-services.ts";
import type { Capability } from "../contract.ts";
import { writeTools } from "../tools/write.ts";

export function writeCapability(project: string): Capability {
  let pending: Promise<WikiServices> | undefined;
  const getServices = (): Promise<WikiServices> => (pending ??= createServices({ cwd: project }));

  return {
    name: "pi-wiki-write",
    tools: writeTools(project, getServices),
    resources: [],
    close: () => {
      const opened = pending;
      pending = undefined;
      opened?.then((services) => services.close()).catch(() => undefined);
    },
  };
}
