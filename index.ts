/**
 * Pi Agent plugin entry.
 *
 * It only wires resources: Core services are created lazily per project, so
 * loading this extension never touches the vault.
 */
import { CONFIG_DIR_NAME, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ServiceCache } from "./core/bootstrap/create-services.ts";
import { registerIngestCommand } from "./commands/wiki-ingest.ts";
import { registerInitCommand } from "./commands/wiki-init.ts";
import { registerQueryCommand } from "./commands/wiki-query.ts";
import { registerLintTool } from "./tools/wiki-lint.ts";
import { registerStagingTools } from "./tools/wiki-staging.ts";

export default function piWiki(pi: ExtensionAPI): void {
  const cache = new ServiceCache({ configDirName: CONFIG_DIR_NAME });

  registerIngestCommand(pi, cache);
  registerInitCommand(pi);
  registerQueryCommand(pi, cache);
  registerLintTool(pi, cache);
  registerStagingTools(pi, cache);

  pi.on("session_shutdown", () => {
    cache.closeAll();
  });
}
