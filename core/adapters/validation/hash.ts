/**
 * Content hashing. Duplicate detection and commit-time staleness checks both
 * rest on this one function.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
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

/** Missing and unreadable files require different recovery decisions. */
export async function fileDigest(path: string): Promise<string | null> {
  try {
    return await sha256File(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
