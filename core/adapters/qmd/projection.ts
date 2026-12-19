import { indexDocuments } from "../../application/index-service.ts";
import type { IndexDocument } from "../../ports/indexer.ts";
import type { VaultReader } from "../../ports/vault-repository.ts";
import { sha256Text } from "../validation/hash.ts";

const CHUNK_SIZE = 352;
const CHUNK_OVERLAP = 32;

// Bound short-model inputs without inserting spaces into Chinese text. The
// overlap keeps terms crossing a chunk boundary searchable in either chunk.
export function projections(doc: IndexDocument) {
  const title = doc.title.replace(/[\r\n]+/g, " ");
  const text = [...new Set([doc.tags.join(" "), doc.aliases.join(" "), doc.summary, doc.body.trim()])]
    .filter(value => value && value !== title).join("\n\n");
  const chars = Array.from(text);
  const digest = sha256Text(JSON.stringify(doc));
  const parts = [];
  for (let start = 0; ; start += CHUNK_SIZE - CHUNK_OVERLAP) {
    const markdown = "# " + title + "\n\n" + chars.slice(start, start + CHUNK_SIZE).join("");
    const filename = doc.id + "--" + sha256Text(digest + ":" + start) + ".md";
    parts.push({ filename, markdown });
    if (start + CHUNK_SIZE >= chars.length) return parts;
  }
}

export function projectedDocuments(snapshot: Awaited<ReturnType<VaultReader["snapshot"]>>) {
  const map = new Map<string, IndexDocument>();
  for (const doc of indexDocuments(snapshot)) {
    for (const part of projections(doc)) map.set(part.filename, doc);
  }
  return map;
}
