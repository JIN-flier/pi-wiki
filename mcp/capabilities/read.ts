/**
 * The read server's surface: federated search, read, and the vault listing.
 *
 * Nothing here can write. The container behind every library is
 * `createQueryContainer`, which holds no manifest, journal, ledger, staging or
 * indexer, so following a link in `pi-wiki.json` cannot change the linked vault.
 */
import type { Capability, ResourceSpec } from "../contract.ts";
import { ReadSide } from "../federation.ts";
import { readTools } from "../tools/read.ts";

export const LIBRARIES_URI = "wiki://libraries";

export function readCapability(project: string, { allowLinked = false } = {}): Capability {
  const side = new ReadSide({ allowLinked });
  return {
    name: "pi-wiki-read",
    tools: readTools(project, side),
    resources: [librariesResource(project, side)],
    close: () => side.closeAll(),
  };
}

/**
 * `{ local, linked[], issues[] }` for this project, as JSON.
 *
 * A client reads it once to learn what it can ask, so it is a resource and not
 * a tool: fetching it costs no tool call and mutates nothing.
 */
function librariesResource(project: string, side: ReadSide): ResourceSpec {
  return {
    name: "libraries",
    uri: LIBRARIES_URI,
    title: "Wiki libraries",
    mimeType: "application/json",
    async read() {
      const libraries = await side.libraries(project);
      return JSON.stringify(
        { local: libraries.local, linked: libraries.linked, issues: libraries.issues },
        null,
        2,
      );
    },
  };
}
