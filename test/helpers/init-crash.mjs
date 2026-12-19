import { runInit } from "../../core/application/vault-init.ts";

const options = JSON.parse(process.argv[2]);
await runInit(
  {
    vault_label: options.label,
    vault_path: options.path,
    ...(options.project ? { project: { root: options.project } } : {}),
    source: options.source ?? "cli",
    testHooks: {
      afterStep(step) {
        if (step === options.exitAfter) process.exit(99);
      },
    },
  },
  { home: options.home },
);
