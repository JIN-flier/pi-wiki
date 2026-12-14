/**
 * The write server's surface: one vault this project owns and may change.
 *
 * One writer per vault, by convention: no lock, no lease. `mcp/README.md` says
 * what that does and does not protect.
 */
import { ServiceCache } from "../../core/bootstrap/create-services.ts";
import type { Capability } from "../contract.ts";
import { writeTools } from "../tools/write.ts";

export function writeCapability(project: string): Capability {
  const cache = new ServiceCache();
  return {
    name: "pi-wiki-write",
    tools: writeTools(project, () => cache.get({ cwd: project })),
    resources: [],
    close: () => cache.closeAll(),
  };
}
