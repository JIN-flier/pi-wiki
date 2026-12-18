/**
 * Markdown vault adapter: the only writer of published knowledge.
 *
 * Every write goes through a temporary file plus rename. Files about to be
 * replaced are copied into a backup directory first, so the journal can undo a
 * partially applied commit.
 */
import { constants } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { INDEX_DOC_PATH, isKnowledgeId, isSafeRelativePath, isSourceId } from "../../domain/identity.ts";
import type { KnowledgeEntity, KnowledgeFrontmatter, KnowledgeType } from "../../domain/knowledge.ts";
import { isKnowledgeType } from "../../domain/knowledge.ts";
import type { SourceEntity, SourceFrontmatter } from "../../domain/source.ts";
import type {
  MapEntity,
  PublishOptions,
  VaultChange,
  VaultDocument,
  VaultRepository,
  VaultSnapshot,
} from "../../ports/vault-repository.ts";
import { assertConfinedAbsoluteSync } from "../../bootstrap/paths.ts";
import { fileDigest, sha256File } from "../validation/hash.ts";
import { parseMarkdown } from "../validation/frontmatter.ts";

const SCAN_ROOTS = ["sources", "wiki", "maps"] as const;

export class MarkdownVault implements VaultRepository {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  absolute(relPath: string): string {
    if (!isSafeRelativePath(relPath)) {
      throw new Error(`unsafe vault path: ${relPath}`);
    }
    // Reject symbolic links in any existing segment below the vault root, so
    // a managed content write or read cannot escape the vault.
    return assertConfinedAbsoluteSync(this.root, join(this.root, relPath));
  }

  toRelative(pathOrRelative: string): string {
    const absolute = isAbsolute(pathOrRelative) ? pathOrRelative : resolve(this.root, pathOrRelative);
    const rel = relative(this.root, absolute);
    return isSafeRelativePath(rel) ? rel : absolute;
  }

  async read(relPath: string): Promise<VaultDocument | null> {
    const text = await this.readText(relPath);
    return text === null ? null : toDocument(relPath, text);
  }

  private async readText(relPath: string): Promise<string | null> {
    const absolute = this.absolute(relPath);
    try {
      return await readFile(absolute, "utf8");
    } catch {
      return null;
    }
  }

  async readNavigation(path: string): Promise<string | null> {
    if (path === "maps/") {
      const paths: string[] = [];
      for (const file of await listMarkdown(this.absolute("maps"))) {
        const rel = toPosix(relative(this.root, file));
        if (await this.readNavigation(rel) !== null) paths.push(rel);
      }
      return paths.join("\n") || "No published maps.";
    }
    if (path !== INDEX_DOC_PATH && !(path.startsWith("maps/") && path.endsWith(".md"))) return null;
    const text = await this.readText(path);
    if (text === null) return null;
    const { frontmatter, parseError } = parseMarkdown(text);
    if (parseError || (frontmatter.status !== undefined && frontmatter.status !== "published")) return null;
    return text;
  }

  async exists(relPath: string): Promise<boolean> {
    try {
      await stat(this.absolute(relPath));
      return true;
    } catch {
      return false;
    }
  }

  async listInbox(): Promise<string[]> {
    const inbox = join(this.root, "inbox");
    let entries;
    try {
      entries = await readdir(inbox, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
      .map((entry) => join(inbox, entry.name))
      .sort();
  }

  async snapshot(): Promise<VaultSnapshot> {
    const documents = new Map<string, VaultDocument>();
    for (const root of SCAN_ROOTS) {
      for (const file of await listMarkdown(join(this.root, root))) {
        const relPath = toPosix(relative(this.root, file));
        if (root === "sources" && !isSourceNotePath(relPath)) continue;
        const doc = toDocument(relPath, await readFile(file, "utf8"));
        documents.set(relPath, doc);
      }
    }
    const indexDoc = await this.read("index.md");
    if (indexDoc) documents.set("index.md", indexDoc);

    const sources: SourceEntity[] = [];
    const knowledge: KnowledgeEntity[] = [];
    const maps: MapEntity[] = [];

    for (const doc of documents.values()) {
      if (doc.parseError) continue;
      if (doc.path.startsWith("sources/")) {
        const partial = asPartialSource(doc);
        if (partial) sources.push(partial);
      } else if (doc.path.startsWith("wiki/")) {
        const partial = asPartialKnowledge(doc);
        if (partial) knowledge.push(partial);
      } else if (doc.path.startsWith("maps/")) {
        maps.push(asMap(doc));
      }
    }

    return {
      root: this.root,
      sources: sources.sort((a, b) => a.id.localeCompare(b.id)),
      knowledge: knowledge.sort((a, b) => a.id.localeCompare(b.id)),
      maps: maps.sort((a, b) => a.path.localeCompare(b.path)),
      documents,
    };
  }

  async publish(changes: VaultChange[], options: PublishOptions = {}): Promise<void> {
    for (const change of changes) {
      const target = this.absolute(change.target);
      let before = options.beforeSha256;
      if (options.backupDir && before === undefined) before = await fileDigest(target);
      if (options.backupDir && before) {
        const backup = join(options.backupDir, change.target);
        const saved = await fileDigest(backup);
        if (saved === null) {
          await writeFileAtomic(backup, { sourcePath: target }, before, null);
        } else if (saved !== before) {
          throw new Error(`Damaged backup: ${backup}`);
        }
      }
      await writeFileAtomic(target, change.content, options.sha256, before);
    }
  }

  async copyIntoVault(sourcePath: string, target: string, options?: PublishOptions): Promise<void> {
    await this.publish([{ target, content: { sourcePath } }], options);
  }

  async remove(relPath: string): Promise<void> {
    await rm(this.absolute(relPath), { force: true });
  }
}

async function writeFileAtomic(
  target: string, content: VaultChange["content"], expected?: string, before?: string | null,
): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  try {
    if (typeof content === "string") await writeFile(temporary, content, { flag: "wx" });
    else await copyFile(content.sourcePath, temporary, constants.COPYFILE_EXCL);
    if (expected && await sha256File(temporary) !== expected) throw new Error(`Hash mismatch for ${target}`);
    if (before !== undefined && await fileDigest(target) !== before) throw new Error(`Target changed: ${target}`);
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function listMarkdown(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listMarkdown(full)));
    else if (entry.isFile() && entry.name.endsWith(".md")) files.push(full);
  }
  return files.sort();
}

function toDocument(relPath: string, text: string): VaultDocument {
  const parsed = parseMarkdown(text);
  const doc: VaultDocument = {
    path: relPath,
    frontmatter: parsed.frontmatter,
    body: parsed.body,
    hasFrontmatter: parsed.hasFrontmatter,
  };
  if (parsed.parseError) doc.parseError = parsed.parseError;
  return doc;
}

function toPosix(path: string): string {
  return path.split("\\").join("/");
}

/**
 * A source note is `sources/<stem>/<stem>.md`, next to the stored original. The
 * note name must equal its directory name, so a half-renamed directory hides
 * its note from every reader; that is why the migration renames the note last.
 * Only the note is a vault document: a Markdown original has no frontmatter and
 * would be reported as a broken source note by vault lint.
 */
function isSourceNotePath(relPath: string): boolean {
  const segments = relPath.split("/");
  return segments.length === 3 && segments[0] === "sources" && segments[2] === `${segments[1]}.md`;
}

function asPartialSource(doc: VaultDocument): SourceEntity | null {
  const id = doc.frontmatter.id;
  if (typeof id !== "string" || !isSourceId(id)) return null;
  const originalFile = doc.frontmatter.original_file;
  // The note's own directory names its stem; the id no longer rebuilds it.
  const dir = doc.path.split("/").slice(0, 2).join("/");
  const originalPath = typeof originalFile === "string" ? `${dir}/${originalFile}` : dir;
  return {
    id,
    path: doc.path,
    frontmatter: doc.frontmatter as unknown as SourceFrontmatter,
    body: doc.body,
    originalPath,
  };
}

function asPartialKnowledge(doc: VaultDocument): KnowledgeEntity | null {
  const id = doc.frontmatter.id;
  if (typeof id !== "string" || !isKnowledgeId(id)) return null;
  const type = doc.frontmatter.type;
  if (!isKnowledgeType(type)) return null;
  const entity: KnowledgeEntity = {
    id,
    path: doc.path,
    frontmatter: doc.frontmatter as unknown as KnowledgeFrontmatter,
    body: doc.body,
  };
  // Type is also encoded in the directory; callers rely on one of them only.
  (entity.frontmatter as { type: KnowledgeType }).type = type;
  return entity;
}

function asMap(doc: VaultDocument): MapEntity {
  const name = doc.path.split("/").pop()?.replace(/\.md$/, "") ?? doc.path;
  const heading = /^#\s+(.+)$/m.exec(doc.body)?.[1]?.trim();
  return { name, path: doc.path, title: heading ?? name, body: doc.body };
}
