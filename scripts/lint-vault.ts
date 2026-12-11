#!/usr/bin/env node
/**
 * Vault-wide lint from the terminal.
 *
 *   npm run lint:vault -- /path/to/vault
 *
 * Exit code 1 means the published vault is inconsistent.
 */
import { createServices } from "../core/bootstrap/create-services.ts";

const services = await createServices({ root: process.argv[2] });
try {
  const report = await services.lintService.lint({ scope: "vault" });
  console.log(
    `${report.ok ? "PASS" : "FAIL"} vault lint (${report.checked} documents, ${report.errors.length} errors, ${report.warnings.length} warnings)`,
  );
  for (const error of report.errors) {
    console.log(`ERROR ${error.code} ${error.file}${error.field ? `#${error.field}` : ""}: ${error.message}`);
    if (error.suggestion) console.log(`      fix: ${error.suggestion}`);
  }
  for (const warning of report.warnings) {
    console.log(`WARN ${warning.code} ${warning.file}: ${warning.message}`);
  }
  process.exitCode = report.ok ? 0 : 1;
} finally {
  services.close();
}
