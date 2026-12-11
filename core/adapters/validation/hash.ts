/**
 * Content hashing. Duplicate detection and commit-time staleness checks both
 * rest on this one function.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  hash.update(await readFile(path));
  return hash.digest("hex");
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Stable hash of a parsed document. Key order is normalized so an update check
 * compares content, not YAML formatting.
 */
export function sha256Document(doc: { frontmatter: Record<string, unknown>; body: string }): string {
  const sorted = Object.keys(doc.frontmatter)
    .sort()
    .map((key) => [key, doc.frontmatter[key]] as const);
  return sha256Text(JSON.stringify([sorted, doc.body]));
}

