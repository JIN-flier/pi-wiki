#!/usr/bin/env node
/**
 * Rebuild the SQLite index from published Markdown.
 *
 *   npm run rebuild:index -- /path/to/vault
 *
 * Safe to run at any time; the index is never a source of truth.
 */
import { createServices } from "../core/bootstrap/create-services.ts";

const services = await createServices({ root: process.argv[2] });
try {
  const status = await services.indexService.rebuild();
  console.log(`rebuilt index: ${status.documents} documents at ${status.rebuiltAt}`);
  if (status.vectorError) console.warn("Vector unavailable:", status.vectorError);
} finally {
  services.close();
}
