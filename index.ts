/**
 * Pi Agent plugin entry.
 *
 * The extension creates one Core business interface and passes it to commands
 * and tools. Adapters never receive a writable service container, vault,
 * manifest, ledger, journal or indexer.
 */
import { CONFIG_DIR_NAME, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createWikiCore } from "./core/application/core.ts";
import { registerIngestCommand } from "./commands/wiki-ingest.ts";
import { registerInitCommand } from "./commands/wiki-init.ts";
import { registerQueryCommand } from "./commands/wiki-query.ts";
import { registerLintTool } from "./tools/wiki-lint.ts";
import { registerStagingTools } from "./tools/wiki-staging.ts";

export default function piWiki(pi: ExtensionAPI): void {
  // CONFIG_DIR_NAME is the host's project config directory for its own files;
  // pi-wiki's project file is fixed at .pi/pi-wiki.json.
  void CONFIG_DIR_NAME;
  const core = createWikiCore();

  registerIngestCommand(pi, core);
  registerInitCommand(pi, core);
  registerQueryCommand(pi, core);
  registerLintTool(pi, core);
  registerStagingTools(pi, core);

  pi.on("session_shutdown", () => {
    core.close();
  });
}
