import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { runInit } from "../../core/application/vault-init.ts";

const options = JSON.parse(process.argv[2]);
// Exit before control returns to init, even if its next line updates the journal.
if (options.exitOnRename) {
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    await rename(from, to);
    if (to === options.exitOnRename) process.exit(99);
  };
  syncBuiltinESMExports();
}
await runInit(
  {
    vault_label: options.label,
    vault_path: options.path,
    ...(options.project ? { project: { root: options.project } } : {}),
    testHooks: {
      afterStep(step) {
        if (step === options.exitAfter) process.exit(99);
      },
    },
  },
  { home: options.home },
);
